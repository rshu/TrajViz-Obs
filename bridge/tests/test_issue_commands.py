"""Exercise the command boundary against a real local Git repository."""

import json
import os
import shlex
import subprocess
from pathlib import Path
from uuid import uuid4

import pytest

from trajviz_obs.issue_guidance import issue_export
from trajviz_obs.paths import project_slug


def git(cwd, *args):
    return subprocess.check_output(["git", "-C", str(cwd), *args], text=True).strip()


@pytest.fixture
def checkout(tmp_path, monkeypatch):
    for key in list(os.environ):
        if key.startswith("GIT_"):
            monkeypatch.delenv(key)
    monkeypatch.setenv("HOME", str(tmp_path))
    monkeypatch.setenv("USERPROFILE", str(tmp_path))
    root = tmp_path / "test project"
    root.mkdir()
    git(root, "init", "-q")
    (root / "AGENTS.md").write_bytes(b"Existing instructions\n")
    git(root, "add", "AGENTS.md")
    git(root, "-c", "user.email=qa@example.invalid", "-c", "user.name=Test", "commit", "-qm", "base")
    hook = root / ".git" / "hooks" / "post-checkout"
    hook.write_text("#!/bin/sh\ntouch HOOK_RAN\n")
    hook.chmod(0o700)
    monkeypatch.chdir(root)
    return root


@pytest.fixture
def command(tmp_session):
    path = Path(tmp_session.transcript)
    text = path.read_text().replace("1 failed", "private trace output. " * 5000)
    path.write_text(text)
    return ["auto_fix", "--transcript", str(path), "--host", "pi", "--current-id", tmp_session.id, "--kind", "current"]


def test_issue_export_matches_live_projection_and_protects_sources(run_cli, fixture_run, fixture_session, tmp_path):
    source = tmp_path / "session.jsonl"
    source.write_bytes(fixture_session.read_bytes())
    argv = ["issue_export", "--transcript", str(source), "--artifacts", str(tmp_path)]
    code, result = run_cli(argv)
    path = tmp_path / "issues.json"
    assert code == 0 and path == Path(result["path"]) and result["bytes"] == path.stat().st_size
    assert json.loads(path.read_text()) == issue_export(fixture_run)
    assert "#1 System tool error · step 4" in result["text"] and "[auto-fix]" not in result["text"]
    assert result["index"] == [{"id": 1, "category": "system_error", "step": 4, "auto_fix": False}]
    if os.name != "nt":
        assert path.stat().st_mode & 0o077 == 0
    out = tmp_path / "subdir" / "my issues.json"
    assert run_cli([*argv, "--out", str(out)])[0] == 0
    assert out.read_bytes() == path.read_bytes()
    alias = tmp_path / "alias.json"
    os.link(source, alias)
    for dest in (source, alias, tmp_path / "bad.txt"):
        assert run_cli([*argv, "--out", str(dest)])[0] == 1


def test_export_shows_approval_ids_without_source_text(run_cli, checkout, command, tmp_path):
    current = [*command[1:3], "--artifacts", str(tmp_path), "--kind", "current"]
    code, result = run_cli(["issue_export", *current])
    assert code == 0
    report = json.loads(Path(result["path"]).read_text())
    assert report["issue_count"] > 0 and "private trace" not in result["text"]
    assert "fix the tests" not in result["text"]
    for row, item, line in zip(report["issues"], result["index"], result["text"].splitlines()[1:], strict=True):
        assert item == {"id": row["id"], "category": row["category"], "auto_fix": row["has_predefined_instruction"],
                        "step": next(iter(row["related_steps"]), None)}
        assert line.startswith(f"#{row['id']} {row['title']}")
        assert ("[auto-fix]" in line) is row["has_predefined_instruction"]
    _, plan = run_cli(command)
    code, page = run_cli(["view", *current, "issues"])
    assert code == 0
    assert f"#{plan['issue']} [auto-fix]" in page["inline"]["table"]
    assert f"+ {plan['instruction']}" in plan["preview"]
    assert "output characters" in plan["preview"] and "Inspect with /obs step" in plan["preview"]
    assert f"#{plan['issue']} Oversized tool output" in result["text"] and "[auto-fix]" in result["text"]


def test_saved_issue_drilldown_keeps_ids_and_guidance_without_live_actions(run_cli, checkout, command, tmp_path):
    _, plan = run_cli(command)
    issue_id = plan["issue"]
    saved = [*command[1:3], "--kind", "other", "--artifacts", str(tmp_path)]
    _, snap = run_cli(["snapshot", *saved])
    issue = next(row for row in snap["issues"] if row["issue_id"] == issue_id)
    assert issue["suggestion"] and issue["auto_fix_id"] is None
    _, page = run_cli(["view", *saved, "issues"])
    table = page["inline"]["table"]
    assert f"#{issue_id}" in table and "[auto-fix]" not in table
    _, export = run_cli(["issue_export", *saved])
    assert f"#{issue_id} Oversized tool output" in export["text"] and "[auto-fix]" not in export["text"]
    assert all(not item["auto_fix"] for item in export["index"])
    report = json.loads(Path(export["path"]).read_text())
    assert report["issues"][issue_id - 1]["has_predefined_instruction"]


def approval(run_cli, command):
    code, preview = run_cli(command)
    assert code == 0 and "token" in preview, preview
    assert preview["text"].startswith(preview["preview"] + "\n")
    assert preview["token"] not in preview["preview"] and "--apply" not in preview["preview"]
    assert f"--issue {preview['issue']} --apply {preview['token']}" in preview["text"]
    assert "private trace" not in preview["text"]
    return [*command, "--issue", str(preview["issue"]), "--apply", preview["token"]]


@pytest.mark.parametrize("host", ["claude", "opencode", "pi"])
def test_select_second_fix_with_same_step_and_verify_exact_instruction(run_cli, checkout, command, host, tmp_path):
    # A single shell read triggers two safe fixes. Both IDs refer to step 1.
    command[4] = host
    source = Path(command[2])
    rows = [json.loads(line) for line in source.read_text().splitlines()][3:7]
    rows[1]["message"]["content"][0]["input"]["command"] = "cat project.py"
    parent = tmp_path / "projects" / "source" / source.name
    parent.parent.mkdir(parents=True)
    previous = None
    for row in rows:
        row.update(uuid=str(uuid4()), parentUuid=previous, cwd=str(checkout))
        previous = row["uuid"]
    parent.write_text("".join(json.dumps(row) + "\n" for row in rows))
    command[2] = str(parent)
    current = [*command[1:3], "--artifacts", str(tmp_path), "--kind", "current"]
    _, export = run_cli(["issue_export", *current])
    assert [(item["id"], item["step"], item["category"]) for item in export["index"]] == [
        (1, 1, "bash_read"), (2, 1, "oversized_output")]
    _, snap = run_cli(["snapshot", *current])
    assert [item["auto_fix_id"] for item in snap["issues"]] == [1, 2]
    _, page = run_cli(["view", *current, "issues", "--limit", "1", "--offset", "1"])
    assert "#2 [auto-fix]" in page["inline"]["table"] and "#1" not in page["inline"]["table"]
    code, menu = run_cli(command)
    assert code == 0 and "token" not in menu and "preview" not in menu
    assert "/obs auto_fix #1" in menu["text"] and "/obs auto_fix #2" in menu["text"]
    assert "private trace" not in menu["text"] and "cat project" not in menu["text"]
    assert "/obs auto_fix #2  工具输出过长 · 步骤 1" in menu["text_zh"]
    assert "private trace" not in menu["text_zh"] and "cat project" not in menu["text_zh"]
    _, first = run_cli([*command, "--issue", "1"])
    selected = [*command, "--issue", "2"]
    _, second = run_cli(selected)
    assert second["issue"] == 2 and "#2 Oversized tool output" in second["preview"]
    assert "For large results" in second["instruction"] and "file reader" in first["instruction"]
    assert run_cli([*selected, "--apply", first["token"]])[0] == 1
    assert run_cli([*command, "--apply", second["token"]])[0] == 1
    assert not (tmp_path / ".trajviz-obs").exists()
    argv = [*selected, "--apply", second["token"]]
    code, applied = run_cli(argv)
    assert code == 0, applied
    if host != "claude":
        assert applied["needs_fork"]
        code, applied = run_cli([*argv, "--fork-token", applied["fork_token"], "--fork-id", "child"])
    assert code == 0 and applied["applied"] and applied["issue"] == 2, applied
    content = Path(applied["path"]).read_text()
    assert second["instruction"] in content and first["instruction"] not in content
    marker = Path(applied["worktree"]).parent / "auto-fix.json"
    assert json.loads(marker.read_text())["category"] == "oversized_output"
    assert git(checkout, "status", "--porcelain") == ""


def test_multiple_fix_choices_never_substitute_a_different_issue(run_cli, checkout, command):
    session = Path(command[2])
    session.write_text(session.read_text().replace("pytest -q", "cat project.py"))
    _, second = run_cli([*command, "--issue", "2"])
    (checkout / "AGENTS.md").write_text(second["instruction"] + "\n")
    _, duplicate = run_cli([*command, "--issue", "2"])
    assert duplicate["issue"] == 2 and "already" in duplicate["text"] and "instruction" not in duplicate
    assert "AGENTS.md 已包含问题 #2" in duplicate["text_zh"]
    _, first = run_cli(command)
    assert first["issue"] == 1 and first["dirty"] and "/obs auto_fix --issue 1" in first["text"]
    assert "token" not in first and "file reader" in first["instruction"]
    code, error = run_cli([*command, "--issue", "17"])
    assert code == 1 and "Unknown issue #17" in error["error"]["message"]


def test_preview_and_single_instruction_only_after_fork(run_cli, checkout, command):
    original = Path(command[2]).read_bytes()
    tree_root = checkout.parent / ".trajviz-obs"
    argv = approval(run_cli, command)
    assert not tree_root.exists()
    code, plan = run_cli(argv)
    assert code == 0 and plan["needs_fork"], plan
    tree = Path(plan["directory"])
    assert tree == tree_root / "worktrees" / f"obs-{argv[-1]}" / checkout.name
    assert not (checkout.parent / ".codex").exists()
    marker = tree.parent / "auto-fix.json"
    assert not marker.exists()
    assert tree.is_relative_to(tree_root) and git(tree, "rev-parse", "--abbrev-ref", "HEAD") == "HEAD"
    assert git(tree, "status", "--porcelain") == ""
    pending = [*argv, "--fork-token", plan["fork_token"]]
    assert run_cli([*pending, "--fork-id", command[6]])[0] == 1
    assert git(tree, "status", "--porcelain") == ""
    code, result = run_cli([*pending, "--fork-id", "new-child"])
    assert code == 0 and result["fork_id"] == "new-child", result
    assert result["text"].splitlines()[-1] == "Next: " + result["launch_command"]
    if os.name != "nt":
        assert shlex.split(result["launch_command"]) == ["cd", "--", str(tree), "&&", "pi", "--session", "new-child"]
    assert "Turn 1 excerpt · fix the tests" in result["text"]
    assert "fix the tests" not in marker.read_text()
    assert json.loads(marker.read_text())["fork_id"] == "new-child"
    assert "private trace" not in marker.read_text()
    assert git(tree, "diff", "--name-only") == "AGENTS.md"
    assert git(tree, "rev-parse", "HEAD") == git(checkout, "rev-parse", "HEAD")
    assert len((tree / "AGENTS.md").read_text().splitlines()) == 2
    assert "private trace" not in (tree / "AGENTS.md").read_text()
    assert git(checkout, "status", "--porcelain") == ""
    assert Path(command[2]).read_bytes() == original
    assert run_cli(argv)[0] == 1
    assert run_cli([*pending, "--fork-id", "repeated"])[0] == 1


@pytest.mark.parametrize("host", ["opencode", "pi"])
def test_host_fork_failure_releases_only_its_own_reservation(run_cli, checkout, command, host):
    argv = approval(run_cli, [*command, "--host", host])
    code, plan = run_cli(argv)
    assert code == 0 and plan["needs_fork"]
    tree = Path(plan["worktree"])
    rollback = [*argv, "--discard-unforked", "--fork-token", plan["fork_token"]]
    assert run_cli([*rollback[:-1], "wrong"])[0] == 1
    assert tree.is_dir()
    assert run_cli(rollback) == (0, {"discarded": True})
    assert not tree.parent.exists()
    assert str(tree) not in git(checkout, "worktree", "list", "--porcelain")
    assert run_cli(rollback)[0] == 1 and not tree.parent.exists()
    code, retry = run_cli(argv)
    assert code == 0 and retry["fork_token"] != plan["fork_token"]
    assert run_cli(rollback)[0] == 1 and tree.is_dir()
    assert run_cli([*argv, "--fork-id", "old-child", "--fork-token", plan["fork_token"]])[0] == 1
    assert run_cli([*argv, "--fork-id", "new-child", "--fork-token", retry["fork_token"]])[0] == 0
    # Even a reverted instruction does not make an attached worktree disposable.
    (tree / "AGENTS.md").write_bytes((checkout / "AGENTS.md").read_bytes())
    assert git(tree, "status", "--porcelain") == ""
    assert run_cli([*rollback[:-1], retry["fork_token"]])[0] == 1
    assert tree.is_dir()


@pytest.mark.parametrize(("filename", "index_flag"), [
    ("AGENTS.md", None), ("ignored", None), ("untracked", None),
    ("AGENTS.md", "--assume-unchanged"), ("AGENTS.md", "--skip-worktree"),
])
def test_host_fork_failure_preserves_changes(run_cli, checkout, command, filename, index_flag):
    (checkout / ".git/info/exclude").write_text("ignored\n")
    argv = approval(run_cli, command)
    _, plan = run_cli(argv)
    tree = Path(plan["worktree"])
    if index_flag:
        git(tree, "update-index", index_flag, filename)
    (tree / filename).write_text("keep me")
    if index_flag:
        assert git(tree, "status", "--porcelain") == ""
    rollback = [*argv, "--discard-unforked", "--fork-token", plan["fork_token"]]
    assert run_cli(rollback) == (0, {"discarded": False})
    assert (tree / filename).read_text() == "keep me"
    assert git(checkout, "status", "--porcelain") == ""


def test_failed_host_fork_can_release_copy_after_source_changes(run_cli, checkout, command, monkeypatch):
    from trajviz_obs import issue_commands

    argv = approval(run_cli, command)
    _, plan = run_cli(argv)
    rollback = [*argv, "--discard-unforked", "--fork-token", plan["fork_token"]]
    for invalid in [[*rollback, "--host", "opencode"], [*rollback, "--current-id", "other"],
                    [*rollback, "--apply", "../unknown"], [*rollback, "--host", "claude"]]:
        assert run_cli(invalid)[0] == 1
    Path(command[2]).unlink()
    (checkout / "AGENTS.md").write_text("new source edits")
    monkeypatch.setattr(issue_commands.time, "time", lambda: int(argv[-1][:8], 16) + 901)
    assert run_cli(rollback) == (0, {"discarded": True})
    assert not Path(plan["worktree"]).parent.exists()
    assert (checkout / "AGENTS.md").read_text() == "new source edits"


def test_failed_checkout_releases_empty_reservation(run_cli, checkout, command, monkeypatch):
    from trajviz_obs import issue_commands
    from trajviz_obs.errors import BridgeError

    argv = approval(run_cli, command)
    original = issue_commands._git

    def fail(directory, *args):
        if args[:2] == ("worktree", "add"):
            raise BridgeError("auto_fix", "Checkout failed.")
        return original(directory, *args)

    with monkeypatch.context() as patch:
        patch.setattr(issue_commands, "_git", fail)
        code, result = run_cli(argv)
        assert code == 1 and "No copy was kept" in result["error"]["message"]
    assert run_cli(argv)[1]["needs_fork"]


def test_failed_claude_fork_releases_worktree_and_allows_same_approval(run_cli, checkout, command, monkeypatch):
    from trajviz_obs import claude_fork
    from trajviz_obs.errors import BridgeError

    argv = approval(run_cli, [*command, "--host", "claude"])
    before = git(checkout, "worktree", "list", "--porcelain")

    def fail(*args, **kwargs):
        raise BridgeError("auto_fix", "Fork failed.")

    monkeypatch.setattr(claude_fork, "fork_session", fail)
    code, result = run_cli(argv)
    assert code == 1 and "Fork failed. No copy was kept." in result["error"]["message"]
    assert git(checkout, "worktree", "list", "--porcelain") == before
    assert not (checkout.parent / ".trajviz-obs" / "worktrees" / f"obs-{argv[-1]}").exists()
    monkeypatch.setattr(claude_fork, "fork_session", lambda *a, **kw: "new-child")
    code, result = run_cli(argv)
    assert code == 0 and result["fork_id"] == "new-child", result
    assert run_cli(argv)[0] == 1


@pytest.mark.parametrize("filename", ["AGENTS.md", "ignored", "untracked"])
def test_failed_claude_fork_preserves_changed_worktree(run_cli, checkout, command, monkeypatch, filename):
    from trajviz_obs import claude_fork

    (checkout / ".git/info/exclude").write_text("ignored\n")
    argv = approval(run_cli, [*command, "--host", "claude"])
    tree = checkout.parent / ".trajviz-obs" / "worktrees" / f"obs-{argv[-1]}" / checkout.name

    def fail(transcript, session_id, directory, **kwargs):
        (directory / filename).write_text("keep me")
        raise OSError("Fork failed.")

    monkeypatch.setattr(claude_fork, "fork_session", fail)
    code, result = run_cli(argv)
    assert code == 1 and str(tree) in result["error"]["message"]
    assert (tree / filename).read_text() == "keep me"
    assert run_cli(argv)[0] == 1


def test_baseline_failure_never_retries_or_overwrites_a_file(run_cli, checkout, command):
    argv = approval(run_cli, command)
    _, plan = run_cli(argv)
    tree = Path(plan["worktree"])
    marker = tree.parent / "auto-fix.json"
    marker.write_text("unrelated file")
    code, result = run_cli([*argv, "--fork-id", "child", "--fork-token", plan["fork_token"]])
    assert code == 0 and "baseline could not be saved" in result["text"]
    assert marker.read_text() == "unrelated file"
    assert len((tree / "AGENTS.md").read_text().splitlines()) == 2
    assert git(checkout, "status", "--porcelain") == ""


def test_auto_fix_fails_closed(run_cli, checkout, command):
    apply = approval(run_cli, command)
    for args in [apply[:-1] + ["deadbeef"], [*apply, "--current-id", "other"], [*apply, "--host", "opencode"],
                 [*apply, "--kind", "other"], [*command, "--issue", "1000000"]]:
        assert run_cli(args)[0] == 1, args
    (checkout / "untracked").write_text("work in progress")
    assert run_cli(apply)[0] == 1
    assert not (checkout.parent / ".trajviz-obs").exists()


@pytest.mark.parametrize(("host", "change"), [
    ("claude", "untracked"), ("opencode", "worktree"), ("pi", "staged"),
])
def test_dirty_preview_never_issues_or_accepts_approval(run_cli, checkout, command, host, change):
    command = [*command, "--host", host]
    apply = approval(run_cli, command)
    path = checkout / ("untracked" if change == "untracked" else "AGENTS.md")
    path.write_bytes(b"Uncommitted\x00work")
    if change == "staged":
        git(checkout, "add", path.name)
    before = git(checkout, "status", "--porcelain"), git(checkout, "worktree", "list", "--porcelain")
    code, preview = run_cli(command)
    assert code == 0 and preview["dirty"] and preview["issue"] == int(apply[-3])
    assert "Read-only preview" in preview["text"] and "local changes" in preview["text"]
    assert "For large results" in preview["text"] and "--apply" not in preview["text"]
    assert "token" not in preview and "Uncommitted" not in preview["text"]
    assert preview["text"].endswith("\n" + preview["instruction"])
    code, error = run_cli(apply)
    assert code == 1 and "local changes" in error["error"]["message"]
    assert not (checkout.parent / ".trajviz-obs").exists()
    assert before == (git(checkout, "status", "--porcelain"), git(checkout, "worktree", "list", "--porcelain"))
    assert path.read_bytes() == b"Uncommitted\x00work"


def test_changed_worktree_root_invalidates_approval(run_cli, checkout, command, monkeypatch):
    apply = approval(run_cli, command)
    other_home = checkout.parent / "other-home"
    other_home.mkdir()
    monkeypatch.setenv("HOME", str(other_home))
    monkeypatch.setenv("USERPROFILE", str(other_home))
    code, error = run_cli(apply)
    assert code == 1 and "Stale approval" in error["error"]["message"]
    assert not (other_home / ".trajviz-obs").exists()


def test_no_edit_on_advisory_only_findings(run_cli, fixture_session, tmp_path):
    command = ["auto_fix", "--host", "claude", "--current-id", "test", "--kind", "current",
               "--transcript", str(fixture_session)]
    code, result = run_cli(command)
    assert code == 0 and "token" not in result and "manual" in result["text"]
    code, result = run_cli([*command, "--issue", "1"])
    assert code == 0 and result["issue"] == 1 and "#1 System tool error needs manual review" in result["text"]
    assert "#1 系统工具错误需要人工检查" in result["text_zh"] and "保留权限设置" in result["text_zh"]
    assert "token" not in result and "Correct a confirmed" in result["text"]


def test_changed_copy_is_never_written_through(run_cli, checkout, command):
    apply = approval(run_cli, command)
    code, plan = run_cli(apply)
    assert code == 0, plan
    path = Path(plan["worktree"]) / "AGENTS.md"
    path.unlink()
    path.symlink_to(checkout / "AGENTS.md")
    assert run_cli([*apply, "--fork-id", "fork", "--fork-token", plan["fork_token"]])[0] == 1
    assert git(checkout, "status", "--porcelain") == ""


def test_expired_approval_and_changed_directory_are_rejected(run_cli, checkout, command, monkeypatch):
    from trajviz_obs import issue_commands

    monkeypatch.setattr(issue_commands.time, "time", lambda: 1800000000)
    argv = approval(run_cli, command)
    subdir = checkout / "nested"
    subdir.mkdir()
    monkeypatch.chdir(subdir)
    assert run_cli(argv)[0] == 1
    monkeypatch.chdir(checkout)
    monkeypatch.setattr(issue_commands.time, "time", lambda: 1800000900)
    assert run_cli(argv)[0] == 1
    assert not (checkout.parent / ".trajviz-obs").exists()
    assert approval(run_cli, command)[-1] != argv[-1]


def test_existing_instruction_is_not_duplicated(run_cli, checkout, command):
    code, preview = run_cli(command)
    assert code == 0
    line = preview["instruction"]
    (checkout / "AGENTS.md").write_text("  * " + line[2:] + "\n")
    code, dirty = run_cli([*command, "--issue", str(preview["issue"])])
    assert code == 0 and "already" in dirty["text"] and "token" not in dirty
    (checkout / "AGENTS.md").write_text(line + "\n")
    git(checkout, "-c", "user.email=qa@example.invalid", "-c", "user.name=Test", "commit", "-am", "instruction")
    code, result = run_cli([*command, "--issue", str(preview["issue"])])
    assert code == 0 and "already" in result["text"] and "token" not in result


@pytest.mark.parametrize("mutation", ["new_turn", "edited_request", "edited_output", "edited_attachment"])
def test_approval_rejects_history_changes_even_if_the_ranked_issue_is_unchanged(
        run_cli, checkout, command, mutation):
    path = Path(command[2])
    rows = [json.loads(line) for line in path.read_text().splitlines()]
    if mutation == "edited_attachment":
        rows[3]["message"]["content"].append({"type": "image", "source": {"type": "base64", "data": "YQ=="}})
        path.write_text("".join(json.dumps(row) + "\n" for row in rows))
        warning = run_cli(command)[1]["preview"]
        assert "⚠" in warning and "attachments" in warning and "YQ==" not in warning
    argv = approval(run_cli, command)
    if mutation == "new_turn":
        user, reply = rows[3], rows[6]
        rows.extend([{**user, "uuid": "new-user", "parentUuid": reply["uuid"],
                      "message": {"role": "user", "content": "Another request"}},
                     {**reply, "uuid": "new-response", "parentUuid": "new-user",
                      "message": {**reply["message"], "id": "new-answer"}}])
    elif mutation == "edited_request":
        rows[3]["message"]["content"][0]["text"] = "A different task"
    elif mutation == "edited_attachment":
        rows[3]["message"]["content"][1]["source"]["data"] = "Yg=="
    else:
        rows[5]["message"]["content"][0]["content"] += "different output beyond the preview"
    path.write_text("".join(json.dumps(row) + "\n" for row in rows))
    code, result = run_cli(argv)
    assert code == 1 and "Stale approval" in result["error"]["message"]
    assert not (checkout.parent / ".trajviz-obs").exists()


def test_approval_survives_local_claude_command_records(run_cli, checkout, command):
    path = Path(command[2])
    argv = approval(run_cli, command)
    for i, text in enumerate(("<command-name>/obs</command-name>\n<command-message>obs</command-message>",
                              "<local-command-stdout>Preview</local-command-stdout>")):
        with path.open("a") as out:
            out.write(json.dumps({"type": "user", "uuid": f"command-{i}", "sessionId": command[6],
                                  "message": {"role": "user", "content": text}}) + "\n")
    code, result = run_cli(argv)
    assert code == 0 and result["needs_fork"], result


@pytest.mark.parametrize("content", [
    '{"name":"important project"}', '', '[1, 2]', 'not json', '{"schema":"trajviz_obs.issues.v1"}',
])
def test_export_refuses_non_report_files(run_cli, tmp_path, fixture_session, content):
    output = tmp_path / "package.json"
    output.write_text(content)
    code, result = run_cli(["issue_export", "--transcript", str(fixture_session), "--out", str(output)])
    assert code == 1 and result["error"]["code"] == "bad_output"
    assert output.read_text() == content


def test_export_refreshes_prior_report_only(run_cli, tmp_path, fixture_session):
    args = ["issue_export", "--transcript", str(fixture_session), "--artifacts", str(tmp_path)]
    code, result = run_cli(args)
    path = Path(result["path"])
    assert code == 0
    original = path.read_bytes()
    assert run_cli(args)[0] == run_cli([*args, "--out", str(path)])[0] == 0
    assert path.read_bytes() == original
    path.write_text("unrelated")
    assert run_cli(args)[0] == 1 and path.read_text() == "unrelated"


def test_ignored_instructions_block_worktree_creation(run_cli, checkout, command):
    (checkout / ".git/info/exclude").write_text("CLAUDE.md\n")
    args = [*command, "--host", "claude"]
    for exists in (False, True):
        if exists:
            (checkout / "CLAUDE.md").write_text("ignored")
        code, result = run_cli(args)
        assert code == 1 and "Git ignores CLAUDE.md" in result["error"]["message"]
        assert not (checkout.parent / ".trajviz-obs").exists()


def test_untracked_subdirectory_rejected_before_approval(run_cli, checkout, command, monkeypatch):
    cwd = checkout / "empty"
    cwd.mkdir()
    monkeypatch.chdir(cwd)
    code, result = run_cli(command)
    assert code == 1 and "project root" in result["error"]["message"]
    assert not (checkout.parent / ".trajviz-obs").exists()


def test_resume_commands_quote_the_fork_directory_for_the_host_shell():
    from trajviz_obs.errors import BridgeError
    from trajviz_obs.issue_commands import _resume

    path = Path("/work/It's a $(project); #1")
    for host, flags in [("claude", ["claude", "--resume"]), ("pi", ["pi", "--session"]),
                        ("opencode", ["opencode", "--session"])]:
        command = _resume(host, path, "child", powershell=False)
        assert shlex.split(command) == ["cd", "--", str(path), "&&", *flags, "child"]
    command = _resume("pi", path, "child", powershell=True)
    assert "Set-Location -LiteralPath '" in command and "It''s a $(project); #1'" in command
    assert "-ErrorAction Stop) { pi --session child }" in command
    with pytest.raises(BridgeError):
        _resume("opencode", Path("project\nbad"), "child", powershell=False)


@pytest.fixture
def native_fork(run_cli, checkout, command, monkeypatch, tmp_path):
    """A real detached Git checkout and native Claude fork, without model calls."""
    parent = tmp_path / "projects" / "source" / f"{command[6]}.jsonl"
    parent.parent.mkdir(parents=True)
    rows = [json.loads(line) for line in Path(command[2]).read_text().splitlines()][3:7]
    rows[0]["message"]["content"][0]["text"] = "Please check the tests.\nShow the first error."
    previous = None
    for row in rows:
        row.update(uuid=str(uuid4()), parentUuid=previous, cwd=str(checkout))
        previous = row["uuid"]
    parent.write_text("".join(json.dumps(row) + "\n" for row in rows))
    command[2], command[4] = str(parent), "claude"
    code, applied = run_cli(approval(run_cli, command))
    assert code == 0 and "fork_id" in applied, applied
    tree, fork = Path(applied["worktree"]), applied["fork_id"]
    assert applied["text"].splitlines()[-1] == "Next: " + applied["launch_command"]
    assert f"claude --resume {fork}" in applied["launch_command"] and "/obs auto_fix --retry" in applied["text"]
    child = parent.parent.parent / project_slug(str(tree.resolve())) / f"{fork}.jsonl"
    command[2], command[6] = str(child), fork
    monkeypatch.chdir(tree)
    return command, tree, child


def test_retry_and_finish_are_read_only_and_never_copy_prompt_text_into_reports(
        run_cli, checkout, native_fork, tmp_path):
    command, tree, child = native_fork
    marker = tree.parent / "auto-fix.json"
    before = child.read_bytes(), marker.read_bytes(), (tree / "CLAUDE.md").read_bytes()
    assert run_cli([*command, "--retry"]) == (0, {"text": "Please check the tests.\nShow the first error."})
    assert "pending" in run_cli([*command, "--finish"])[1]["text"]
    assert before == (child.read_bytes(), marker.read_bytes(), (tree / "CLAUDE.md").read_bytes())
    assert b"Please check" not in before[1] and str(checkout) not in marker.read_text()

    rows = [json.loads(line) for line in child.read_text().splitlines()]
    previous = rows[-1]["uuid"]
    for i, row in enumerate(rows):
        row.update(uuid=str(uuid4()), parentUuid=previous, timestamp=f"2026-10-22T10:01:0{i}.000Z")
        previous = row["uuid"]
    rows[1]["message"]["id"], rows[3]["message"]["id"] = "tool-retry", "answer-retry"
    rows[1]["message"]["content"][0]["id"] = rows[2]["message"]["content"][0]["tool_use_id"] = "call-retry"
    rows[2]["message"]["content"][0]["content"] = "ok"
    with child.open("a") as output:
        output.writelines(json.dumps(row) + "\n" for row in rows)
    code, doc = run_cli([*command, "--finish"])
    assert code == 0 and "Auto-fix improved" in doc["text"], doc
    assert all(label in doc["text"] for label in ("Flagged steps", "Tool calls", "Tool errors", "Largest output", "Tokens", "Time"))
    assert "append only this line" in doc["text"] and (tree / "CLAUDE.md").read_text().strip() in doc["text"]
    assert "/obs auto_fix cleanup " in doc["text"] and "worktree remove" not in doc["text"]
    assert "Please check" not in doc["text"]
    _, report = run_cli(["issue_export", "--transcript", str(child), "--artifacts", str(tmp_path)])
    assert "Please check" not in json.dumps(json.loads(Path(report["path"]).read_text())["auto_fix_comparison"])
    inherited = next(row for row in report["index"] if row["category"] == "oversized_output")
    assert inherited["auto_fix"] is False
    _, view = run_cli(["view", "--transcript", str(child), "--artifacts", str(tmp_path), "issues"])
    assert f"| #{inherited['id']} |" in view["inline"]["table"]
    assert git(checkout, "status", "--porcelain") == ""

    (checkout / "CLAUDE.md").write_text("Independent edits\n")
    assert "append only this line" not in run_cli([*command, "--finish"])[1]["text"]
    (tree / "CLAUDE.md").unlink()
    finish = run_cli([*command, "--finish"])[1]["text"]
    assert "/obs auto_fix cleanup " in finish and "--force" not in finish
    assert tree.is_dir() and (checkout / "CLAUDE.md").read_text() == "Independent edits\n"


def test_retry_and_finish_refuse_ambiguous_or_unverified_forks(run_cli, native_fork):
    command, tree, child = native_fork
    for action in ("--retry", "--finish"):
        for args in [["--current-id", "other"], ["--kind", "other"], ["--host", "pi"],
                     ["--issue", "1"], ["--apply", "a" * 24], ["--retry", "--finish"]]:
            assert run_cli([*command, action, *args])[0] in (1, 2)
    child.write_text(child.read_text().replace("Please check", "Something else"))
    code, error = run_cli([*command, "--retry"])
    assert code == 1 and "history" in error["error"]["message"]
    (tree.parent / "auto-fix.json").write_text("[]")
    for action in ("--retry", "--finish"):
        assert run_cli([*command, action])[0] == 1


@pytest.mark.parametrize("change", ["ignored", "untracked", "staged", "edited", "committed"])
def test_finish_preserves_further_work_and_withholds_cleanup(run_cli, native_fork, checkout, change):
    command, tree, _ = native_fork
    if change == "ignored":
        (checkout / ".git/info/exclude").write_text("ignored\n")
    path = tree / ("CLAUDE.md" if change == "edited" else change)
    path.write_text("independent edit\n")
    if change in ("staged", "committed"):
        git(tree, "add", change)
    if change == "committed":
        git(tree, "-c", "user.email=qa@example.invalid", "-c", "user.name=Test", "commit", "-qm", "new work")
    code, result = run_cli([*command, "--finish"])
    assert code == 0 and "worktree remove" not in result["text"] and "delete the new" not in result["text"]
    assert "Cleanup paused" in result["text"] or "Preserve the fork" in result["text"]
    assert path.read_text() == "independent edit\n" and git(checkout, "status", "--porcelain") == ""


def cleanup_preview(run_cli, command, tree):
    key = tree.parent.name.removeprefix("obs-")
    review = [*command, "--cleanup", key]
    current = run_cli([*command, "--cleanup", "current"])[1]["text"]
    assert f"/obs auto_fix cleanup {key} --confirm " in current and str(tree) in current
    code, preview = run_cli(review)
    assert code == 0 and str(tree) in preview["text"], preview
    line = preview["text"].splitlines()[-1]
    assert line.startswith(f"/obs auto_fix cleanup {key} --confirm ") and tree.is_dir()
    return [*review, "--confirm", line.split()[-1]]


def test_cleanup_from_native_fork_points_back_to_original_session(run_cli, checkout, native_fork, monkeypatch, tmp_path):
    command, tree, _ = native_fork
    key = tree.parent.name.removeprefix("obs-")
    handoff = run_cli([*command, "--cleanup", "current"])[1]["text"]
    assert handoff.endswith(f"/obs auto_fix cleanup {key}")
    assert run_cli([*command, "--cleanup", key])[0] == 1
    source = next((tmp_path / "projects/source").glob("*.jsonl"))
    command[2], command[6] = str(source), source.stem
    monkeypatch.chdir(checkout)
    confirm = cleanup_preview(run_cli, command, tree)
    (checkout / "CLAUDE.md").write_text("Independent work\n")
    assert run_cli(confirm)[0] == 0
    assert not tree.parent.exists() and (checkout / "CLAUDE.md").read_text() == "Independent work\n"
    assert not list(tree.parent.parent.glob(".fork-*"))
    assert run_cli(confirm)[0] == 1


@pytest.fixture
def cleanup_copy(run_cli, checkout, command):
    argv = approval(run_cli, command)
    code, pending = run_cli(argv)
    assert code == 0
    code, result = run_cli([*argv, "--fork-token", pending["fork_token"], "--fork-id", "cleanup-fork"])
    assert code == 0
    return Path(result["worktree"])


@pytest.mark.parametrize("host", ["pi", "opencode"])
def test_cleanup_only_removes_reviewed_worktree_and_requires_fresh_confirmation(
        run_cli, checkout, command, host, monkeypatch):
    monkeypatch.setattr("trajviz_obs.issue_commands.time.time", lambda: 1800000000)
    command[4] = host
    argv = approval(run_cli, command)
    _, pending = run_cli(argv)
    code, result = run_cli([*argv, "--fork-token", pending["fork_token"], "--fork-id", "fork1"])
    assert code == 0
    tree = Path(result["worktree"])
    confirm = cleanup_preview(run_cli, command, tree)
    for extra in [["--current-id", "other"], ["--host", "claude"], ["--issue", "1"], ["--kind", "other"]]:
        assert run_cli([*confirm, *extra])[0] == 1
    assert run_cli([*confirm[:-1], argv[-1]])[0] == 1
    with monkeypatch.context() as patch:
        patch.setattr("trajviz_obs.issue_commands.time.time", lambda: int(confirm[-1][:8], 16) + 900)
        code, error = run_cli(confirm)
        assert code == 1 and "/obs auto_fix cleanup " in error["error"]["message"]
    if host == "opencode":
        git(tree, "-c", f"core.hooksPath={os.devnull}", "restore", "--", "AGENTS.md")
        assert run_cli(confirm)[0] == 1
        confirm = cleanup_preview(run_cli, command, tree)
    assert tree.exists()
    code, result = run_cli(confirm)
    assert code == 0 and "Removed the detached worktree" in result["text"], result
    assert not tree.parent.exists() and str(tree) not in git(checkout, "worktree", "list", "--porcelain")
    assert git(checkout, "status", "--porcelain") == ""
    assert "No managed copy" in run_cli([*command, "--cleanup", "current"])[1]["text"]
    assert run_cli(argv)[0] == 1
    assert approval(run_cli, command)[-1] != argv[-1]


@pytest.mark.parametrize("change", [
    "edited", "untracked", "staged", "ignored", "committed", "hidden", "locked", "metadata", "missing_git",
])
def test_cleanup_rechecks_changes_between_review_and_confirmation(run_cli, checkout, command, cleanup_copy, change):
    tree = cleanup_copy
    confirm = cleanup_preview(run_cli, command, tree)
    path = tree / "AGENTS.md"
    if change == "locked":
        git(checkout, "worktree", "lock", str(tree))
    elif change == "metadata":
        marker = tree.parent / "auto-fix.json"
        data = json.loads(marker.read_text())
        del data["checkout"]["existed"]
        marker.write_text(json.dumps(data))
    elif change == "missing_git":
        (tree / ".git").unlink()
    else:
        if change == "ignored":
            (checkout / ".git/info/exclude").write_text("ignored\n")
        if change == "hidden":
            git(tree, "update-index", "--assume-unchanged", "AGENTS.md")
        path = path if change in ("edited", "hidden") else tree / change
        path.write_text("Save my changes\n")
        if change in ("staged", "committed"):
            git(tree, "add", path.name)
        if change == "committed":
            git(tree, "-c", "user.email=qa@example.invalid", "-c", "user.name=Test", "commit", "-qm", "work")
    before = path.read_bytes()
    code, error = run_cli(confirm)
    assert code == 1 and error["error"]["code"] == "auto_fix", error
    assert tree.exists() and path.read_bytes() == before
    assert git(checkout, "status", "--porcelain") == ""


def test_cleanup_preserves_concurrent_editor_save(run_cli, checkout, command, cleanup_copy, monkeypatch):
    tree = cleanup_copy
    confirm = cleanup_preview(run_cli, command, tree)
    file = tree / "AGENTS.md"
    reviewed = file.read_bytes()
    rename = Path.rename

    def save_after_rename(path, target):
        result = rename(path, target)
        if path == file:
            file.write_text("New changes from the editor\n")
        return result

    monkeypatch.setattr(Path, "rename", save_after_rename)
    code, result = run_cli(confirm)
    assert code == 1 and "saved instructions" in result["error"]["message"]
    assert file.read_text() == "New changes from the editor\n"
    assert next(tree.parent.glob(".reviewed-*")).read_bytes() == reviewed
    assert git(checkout, "status", "--porcelain") == ""


def test_cleanup_accepts_full_size_source_plus_reviewed_line(run_cli, checkout, command):
    original = b"x" * (256 * 1024)
    (checkout / "AGENTS.md").write_bytes(original)
    git(checkout, "-c", "user.email=qa@example.invalid", "-c", "user.name=Test", "commit", "-am", "long")
    argv = approval(run_cli, command)
    _, pending = run_cli(argv)
    code, result = run_cli([*argv, "--fork-token", pending["fork_token"], "--fork-id", "limit"])
    assert code == 0
    tree = Path(result["worktree"])
    assert (tree / "AGENTS.md").stat().st_size > len(original)
    assert run_cli(cleanup_preview(run_cli, command, tree))[0] == 0
    assert (checkout / "AGENTS.md").read_bytes() == original and not tree.exists()


def test_multiple_copies_require_an_explicit_selection(run_cli, checkout, command, monkeypatch):
    trees = []
    for index in (1, 2):
        monkeypatch.setattr("trajviz_obs.issue_commands.time.time", lambda i=index: 1800000000 + i)
        argv = approval(run_cli, command)
        _, pending = run_cli(argv)
        _, result = run_cli([*argv, "--fork-token", pending["fork_token"], "--fork-id", f"fork-{index}"])
        trees.append(Path(result["worktree"]))
    code, doc = run_cli([*command, "--cleanup", "current"])
    assert code == 0 and "fork-1" in doc["text"] and "fork-2" in doc["text"]
    assert doc["text"].count("/obs auto_fix cleanup ") == 2 and "--confirm" not in doc["text"]
    assert run_cli([*command, "--cleanup", "current", "--confirm", argv[-1]])[0] == 1
    assert all(tree.exists() for tree in trees)


def test_auto_fix_menu_deduplicates_steps_and_cites_first_step(run_cli, checkout, command, monkeypatch):
    from trajviz_obs import issue_commands

    fake_report = {
        "schema": "trajviz_obs.issues.v1",
        "steps_total": 40,
        "steps_shown": 40,
        "truncated": False,
        "issue_count": 2,
        "issues": [
            {"id": 4, "kind": "antipattern", "category": "bash_read", "related_steps": [6, 23, 97, 97],
             "title": "Shell used to read files", "title_zh": "通过命令行读取文件", "has_predefined_instruction": True},
            {"id": 5, "kind": "antipattern", "category": "oversized_output", "related_steps": [54, 66],
             "title": "Oversized tool output", "title_zh": "工具输出过长", "has_predefined_instruction": True},
        ],
    }
    monkeypatch.setattr(issue_commands, "issue_export", lambda _run: fake_report)
    code, menu = run_cli(command)
    assert code == 0
    assert "/obs auto_fix #4  Shell used to read files · step 6 +2" in menu["text"]
    assert "/obs auto_fix #5  Oversized tool output · step 54 +1" in menu["text"]
    assert "/obs auto_fix #4  通过命令行读取文件 · 步骤 6 +2" in menu["text_zh"]
    assert "/obs auto_fix #5  工具输出过长 · 步骤 54 +1" in menu["text_zh"]
