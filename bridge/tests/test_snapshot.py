"""The snapshot document: TrajViz's numbers for the UI, bounded, with the bridge's own enrichments beside them."""

from __future__ import annotations

import copy
import json
from pathlib import Path
from types import SimpleNamespace

import agent_trajviz as tv
import pytest
from conftest import make_session

from trajviz_obs.bundle_cmd import bundle_session
from trajviz_obs.compat import load_run
from trajviz_obs.sidecars import agent_meta, scan_transcript
from trajviz_obs.snapshot import _merge_segments, _timeline, build_snapshot, downsample, empty_snapshot
from trajviz_obs.views_cmd import export

CONTRACT_KEYS = {
    "schema_version", "generated_at", "duration_ms", "transcript", "trajviz", "title", "task", "counts", "tokens",
    "timing", "tools", "health", "issues", "bottlenecks", "context", "series", "phases", "agents", "swimlane",
    "patterns", "timeline", "timeline_history", "diagnostics", "files", "plan", "skills", "artifacts", "text",
    "data_quality", "availability",
}


def _snapshot(path: str, **kwargs) -> dict:
    return build_snapshot(load_run(path, **kwargs), transcript_path=path, facts=scan_transcript(path),
                          agents_meta=agent_meta(path), artifacts=None)


@pytest.fixture
def native_cost_source(tmp_path):
    def session(sid, cost, content):
        return {"source_format": "opencode_v2", "schema_version": 1, "directory": "/controlled",
                "session": {"id": sid, "cost": cost, "time": {"created": 1790000000000, "updated": 1790000001000}},
                "messages": [{"id": "a", "type": "assistant", "content": content,
                              "tokens": {"input": 0, "output": 0, "reasoning": 0, "cache": {"read": 0, "write": 0}},
                              "time": {"created": 1790000000100, "completed": 1790000000900}}], "children": []}

    child = session("ses_child", .75, [{"type": "text", "text": "Checked"}])
    child["session"]["parentID"] = "ses_root"
    raw = session("ses_root", .25, [{"type": "tool", "id": "spawn", "name": "subagent",
                  "state": {"status": "completed", "input": {"prompt": "Check"}, "metadata": {"sessionID": "ses_child"}}}])
    raw["children"] = [child]
    path = tmp_path / "native.json"

    def write(value=None):
        path.write_text(json.dumps(raw if value is None else value))
        return path

    return raw, write


def test_reported_native_family_cost_survives_json_zip_and_portable_reload(native_cost_source, tmp_path):
    raw, write = native_cost_source
    source = write()
    before = source.read_bytes()
    zipped = bundle_session(str(source), tmp_path / "session.zip")["path"]
    portable = tmp_path / "trajectory.json"
    portable.write_text(json.dumps(load_run(str(source)).to_dict(include_raw=True)))
    for path in (source, zipped, portable):
        snapshot = _snapshot(str(path))
        assert snapshot["engine_usage"]["cost"]["usd"] == 1
        assert "context" not in snapshot["engine_usage"]
    assert source.read_bytes() == before and json.loads(before) == raw


def test_cost_hotspots_rank_native_steps_without_dividing_the_session_total(native_cost_source):
    raw, write = native_cost_source
    assert "costliest" not in _snapshot(str(write()))["patterns"]["hotspots"]
    raw["messages"][0]["cost"] = 0
    raw["children"][0]["messages"][0]["cost"] = .0012
    snap = _snapshot(str(write()))
    assert snap["patterns"]["hotspots"]["costliest"] == [{"index": 1, "usd": .0012}, {"index": 0, "usd": 0}]
    assert snap["engine_usage"]["cost"]["usd"] == 1


def test_cost_hotspots_are_bounded_and_skip_invalid_amounts(native_cost_source):
    raw, write = native_cost_source
    raw["children"] = []
    amounts = [True, -1, None, "3", .07, 0, .03, .02, .05, .05, .01]
    raw["messages"] = [dict(raw["messages"][0], id=f"m{i:02d}", cost=amount, content=[])
                       for i, amount in enumerate(amounts)]
    rows = _snapshot(str(write()))["patterns"]["hotspots"]["costliest"]
    assert rows == [{"index": i, "usd": amounts[i]} for i in (4, 8, 9, 6, 7)]


def test_native_cost_preserves_measured_zero_and_never_fills_a_missing_child(native_cost_source):
    raw, write = native_cost_source
    raw["session"]["cost"] = raw["children"][0]["session"]["cost"] = 0
    assert _snapshot(str(write()))["engine_usage"]["cost"]["usd"] == 0
    raw["children"][0]["session"].pop("cost")
    assert "engine_usage" not in _snapshot(str(write()))
    raw["children"] = []
    assert "engine_usage" not in _snapshot(str(write()))


def test_reported_native_cost_does_not_fabricate_context_usage(native_cost_source):
    raw, write = native_cost_source
    raw["messages"][0].pop("tokens")
    raw["children"][0]["messages"][0].pop("tokens")
    snapshot = _snapshot(str(write()))
    assert snapshot["engine_usage"] == {"cost": {"usd": 1}}
    assert snapshot["context"]["current_pct"] is None


@pytest.mark.parametrize("value", [None, "0.75", -.1, True, float("nan"), float("inf"), 10 ** 1000])
@pytest.mark.parametrize("member", ["root", "child"])
def test_invalid_native_cost_is_unknown_for_the_entire_family(native_cost_source, value, member):
    raw, write = native_cost_source
    target = raw if member == "root" else raw["children"][0]
    target["session"]["cost"] = value
    assert "engine_usage" not in _snapshot(str(write()))


def test_native_cost_rejects_overflow_and_conflicting_parent_identity(native_cost_source):
    raw, write = native_cost_source
    raw["session"]["cost"] = raw["children"][0]["session"]["cost"] = 1e308
    assert "engine_usage" not in _snapshot(str(write()))
    raw["session"]["cost"] = raw["children"][0]["session"]["cost"] = 1
    raw["children"][0]["session"]["parentID"] = "ses_unrelated"
    assert "engine_usage" not in _snapshot(str(write()))


def test_native_cost_counts_only_confirmed_sessions_and_excludes_forks(native_cost_source):
    raw, write = native_cost_source
    unrelated = copy.deepcopy(raw["children"][0])
    unrelated["session"].update(id="ses_unrelated", cost=999)
    raw["children"].append(unrelated)
    assert _snapshot(str(write()))["engine_usage"]["cost"]["usd"] == 1
    raw["children"][0]["session"]["fork"] = {"sessionID": "ses_root"}
    assert "engine_usage" not in _snapshot(str(write()))


def test_snapshot_keys_and_bounds(big_session):
    snap = build_snapshot(load_run(big_session, window_limit=200_000), transcript_path=big_session,
                          facts=scan_transcript(big_session), agents_meta={}, artifacts=None)
    assert set(snap) == CONTRACT_KEYS
    assert snap["schema_version"] == 1 and snap["counts"]["assistant_steps"] > 0
    assert len(snap["series"]["tokens"]["steps"]) <= 400 and len(snap["timeline"]) <= 60
    for series in snap["series"].values():
        assert all(len(values) <= 400 for values in series.values())
    assert len(snap["phases"]) <= 400 and len(snap["issues"]) <= 10 and len(snap["bottlenecks"]) <= 5
    assert all(len(lane["segments"]) <= 400 for lane in snap["swimlane"]["lanes"])
    assert snap["timeline"][-1]["step"] == snap["counts"]["records"] - 1
    assert snap["context"]["window"] == 200_000 and snap["context"]["window_source"] == "override"
    assert len(json.dumps(snap)) < 300_000


def test_timeline_preserves_main_turns_and_older_evidence():
    steps = [{"role": "assistant"} for _ in range(150)]
    for index in (0, 1, 2, 3, 100):
        steps[index] = {"role": "user", "id": str(index), "parts": [{"type": "text", "text": "Prompt"}]}
    steps[1]["is_sub_agent"] = True
    steps[2]["parts"][0]["metadata"] = {"native_role": "custom"}
    run = SimpleNamespace(format="claude_code", raw={"_trajviz_obs_turn_companions": ["3"]}, steps=steps)
    workflow = [{"step": i, "role": step["role"], "category": "text", "agent": "main", "tool_calls": 0,
                 "duration_s": None, "tokens": 0} for i, step in enumerate(steps)]
    workflow[3]["category"] = "system_error"
    result = _timeline(run, workflow, [{"step": 4, "ok": False}, {"step": 5, "ok": None}], [], {6, 120})
    assert [(row["step"], row["turn"]) for row in result["timeline_history"]["steps"]] == [(3, 1), (4, 1), (6, 1)]
    assert result["timeline_history"]["steps"][1]["errors"] == 1
    assert [row["turn"] for row in result["timeline"]] == [1] * 10 + [2] * 50
    assert result["timeline"][0]["step"] == 90
    findings = _timeline(run, workflow, [], [], set(range(20, 100)))["timeline_history"]
    assert len(findings["steps"]) == 60 and findings["steps"][0]["step"] == 3
    assert findings["omitted_errors"] == 0
    history = _timeline(run, workflow, [{"step": i, "ok": False} for i in range(150)], [], set())["timeline_history"]
    assert [row["step"] for row in history["steps"]] == list(range(30, 90))
    assert history["omitted_errors"] == 30


def test_snapshot_enrichment(tmp_session):  # title, prompts, agent label from meta
    snap = _snapshot(tmp_session.transcript)
    assert snap["title"] == "Build the obs plugin" and snap["counts"]["prompts"] == 1
    # Known local-command caveats and wrappers are not work records; actual and child prompts remain.
    assert snap["task"] == "fix the tests" and snap["counts"]["user_records"] == 2
    agent = next(a for a in snap["agents"] if a["id"] == "abc")
    assert agent["label"] == "Builder check" and agent["type"] == "general-purpose"
    assert any(lane["label"] == "Builder check" for lane in snap["swimlane"]["lanes"])
    assert snap["transcript"]["session_id"] == tmp_session.id and snap["text"].startswith("Health: ")


def test_opencode_charts_keep_real_zeros_but_skip_prompt_placeholders(native_cost_source):
    raw, write = native_cost_source
    raw["messages"].insert(0, {"id": "prompt", "type": "user", "content": [{"type": "text", "text": "Check"}],
                               "time": {"created": 1790000000000}})
    snap = _snapshot(str(write()))
    assert snap["timeline"][0]["role"] == "user"
    assert any(lane["id"] == "__user__" for lane in snap["swimlane"]["lanes"])
    for series in ("tokens", "durations"):
        assert 0 not in snap["series"][series]["steps"]
        assert 1 in snap["series"][series]["steps"]
    assert snap["series"]["tokens"]["fresh"][0] == 0


@pytest.mark.parametrize("spawned_by_step", [0, 6, None])
def test_snapshot_keeps_observed_agent_spawn_origin(tmp_session, monkeypatch, spawned_by_step):
    from trajviz_obs import snapshot as module

    original = module.project_view

    def project(run, view):
        projected = original(run, view)
        if projected.id != "agents":
            return projected
        rows = [{**row, "spawned_by_step": spawned_by_step if row["agent_id"] == "abc" else None}
                for row in projected.data]
        return tv.View(projected.id, projected.title, projected.kind, projected.description, rows,
                       projected.availability)

    monkeypatch.setattr(module, "project_view", project)
    snap = _snapshot(tmp_session.transcript)
    assert next(row for row in snap["agents"] if row["id"] == "abc")["spawned_by_step"] == spawned_by_step
    assert all(row["spawned_by_step"] is None for row in snap["agents"] if row["id"] != "abc")


def test_snapshot_directory_input_keeps_parent_enrichment(tmp_session, run_cli):
    code, file = run_cli(["snapshot", "--transcript", tmp_session.transcript])
    assert code == 0
    directory = tmp_session.dir / tmp_session.id
    code, tree = run_cli(["snapshot", "--transcript", str(directory)])
    assert code == 0
    assert tree["transcript"]["path"] == str(directory)
    for key in ("title", "task", "counts", "agents", "swimlane"):
        assert tree[key] == file[key]


def test_snapshot_issue_evidence(fixture_session):
    snap = _snapshot(str(fixture_session))
    issue = snap["issues"][0]
    assert issue["steps"] == [4]
    assert issue["evidence"] == "Read: /home/user/workdirs/django__django-11477/claude_code/tests/i18n/patterns/urls"
    assert snap["tools"]["by_tool"][0] == {"tool": "Grep", "calls": 6, "errors": 0, "unknown": 0}
    assert snap["context"]["window_source"] == "model" and snap["context"]["current_pct"] is not None
    assert snap["counts"]["issues"] == len(load_run(str(fixture_session)).view("issues").data)


def test_snapshot_bounds_megabyte_failed_command_previews_without_changing_full_views(tmp_path):
    """A long failed command becomes tool labels/signatures in several views, despite a small row count."""
    path = Path(make_session(tmp_path, steps=6))
    command = "failed-command-" + "x" * 1_050_000
    displayed_path = "/invalid-input-path-" + "z" * 1_050_000
    error = "Error: failed to run " + command
    records = [json.loads(line) for line in path.read_text().splitlines()]
    for record in records:
        for block in (record.get("message") or {}).get("content", []):
            if isinstance(block, dict) and block.get("type") == "tool_use" and block.get("name") == "Bash":
                block["input"]["command"] = command
            elif isinstance(block, dict) and block.get("type") == "tool_use" and block.get("name") == "Read":
                block["input"]["file_path"] = displayed_path
            elif isinstance(block, dict) and block.get("type") == "tool_result":
                block.update(content=error, is_error=True)
    path.write_text("".join(json.dumps(record) + "\n" for record in records))
    run = load_run(str(path))
    summary, metrics = run.view("summary").data, run.view("metrics").data
    snap = build_snapshot(run, transcript_path=str(path), facts=scan_transcript(str(path)), agents_meta={},
                          artifacts=None)
    assert len(json.dumps(snap).encode()) < 300_000
    assert snap["counts"]["assistant_steps"] == summary["assistant_steps"] == 6
    assert snap["counts"]["tool_calls"] == summary["tool_calls"] == 6
    assert snap["tools"]["failed"] == metrics["tool_fail"] == 6
    assert {key: value for key, value in snap["tokens"].items() if key != "reasoning"} == {
        key: summary["tokens"].get(key) for key in snap["tokens"] if key != "reasoning"}
    assert snap["tokens"]["reasoning"] is None  # This fixture never reports reasoning usage.
    assert any("Snapshot preview text clipped" in warning and "/obs json" in warning
               for warning in snap["trajviz"]["warnings"])
    assert all(len(row["tool"]) <= 512 for row in snap["tools"]["by_tool"])
    # Snapshot previews are independent copies; the full engine view/export must retain the original text.
    original_tools = run.view("tool_usage").data
    assert any(len(row["tool"]) > 1_000_000 for row in original_tools["tools"])
    folder = tmp_path / "full-views"
    export(run, folder, only=["tool_usage", "file_interactions"], with_trajectory=False)
    written = json.loads((folder / "tool_usage.json").read_text())
    assert written["data"] == original_tools
    assert (folder / "tool_usage.json").stat().st_size > 1_000_000
    files = json.loads((folder / "file_interactions.json").read_text())
    assert any(item["path"] == displayed_path for item in files["data"]["interactions"])
    assert all(len(row["file"]) <= 512 for row in snap["files"]["top"])


def test_snapshot_keeps_long_provenance_and_artifact_paths_exact(tmp_path):
    source = Path(make_session(tmp_path, steps=3))
    nested = tmp_path.joinpath(*["valid-folder-" + "x" * 70 + str(index) for index in range(7)])
    nested.mkdir(parents=True)
    transcript = nested / source.name
    source.rename(transcript)
    artifacts = nested / "artifacts"
    artifacts.mkdir()
    (artifacts / "labels.json").write_text("{}")
    run = load_run(str(transcript))
    snap = build_snapshot(run, transcript_path=str(transcript), facts=scan_transcript(str(transcript)),
                          agents_meta={}, artifacts=artifacts)
    assert len(str(transcript)) > 512
    assert snap["transcript"]["path"] == str(transcript)
    assert snap["transcript"]["sha256"] == run.sha256
    assert snap["artifacts"]["dir"] == str(artifacts)
    assert snap["artifacts"]["labels"] == str(artifacts / "labels.json")


def test_snapshot_cli_empty_current(run_cli, tmp_path):
    path = tmp_path / "s.jsonl"
    path.write_text('{"type":"ai-title","aiTitle":"x"}\n')
    code, out = run_cli(["snapshot", "--transcript", str(path), "--kind", "current"])
    assert code == 0 and out["empty"] is True and out["schema_version"] == 1
    assert out["transcript"]["path"] == str(path) and out["reason"]


def test_snapshot_cli_load_error_verbatim(run_cli, tmp_path):
    path = Path(make_session(tmp_path, steps=6))
    lines = path.read_text().splitlines()
    path.write_text("\n".join([*lines[:3], "{broken", *lines[3:]]) + "\n")
    with pytest.raises(tv.LoadError) as caught:
        tv.load(path)
    code, out = run_cli(["snapshot", "--transcript", str(path), "--kind", "current"])
    assert code == 1
    assert out["error"]["code"] == "load_error" and out["error"]["message"] == str(caught.value)
    assert out["error"]["path"] == str(path)


def test_snapshot_warnings_carry_skipped_children(tmp_session_with_bad_child):
    snap = _snapshot(tmp_session_with_bad_child.transcript)
    warnings = snap["trajviz"]["warnings"]
    assert len(warnings) == 2 and all("could not be read" in w for w in warnings)
    assert any("agent-bad1.jsonl" in w for w in warnings) and any("agent-bad2.jsonl" in w for w in warnings)


def test_snapshot_cli_on_fixture(run_cli, fixture_session, tmp_artifacts):
    code, out = run_cli(["snapshot", "--transcript", str(fixture_session), "--window", "1000000",
                         "--artifacts", str(tmp_artifacts), "--max-points", "10"])
    assert code == 0 and out["counts"]["assistant_steps"] == 23
    assert out["context"]["window"] == 1_000_000 and out["context"]["window_source"] == "override"
    assert out["artifacts"] == {"dir": str(tmp_artifacts), "views": None, "labels": None}
    assert len(out["series"]["tokens"]["output"]) <= 10 and out["duration_ms"] >= 0


def test_snapshot_cli_max_points_is_capped_at_2000(run_cli, fixture_session):
    base = ["snapshot", "--transcript", str(fixture_session)]
    code, out = run_cli([*base, "--max-points", "2001"])
    assert code == 2 and out["error"]["code"] == "usage" and "2000" in out["error"]["message"]
    assert "--max-points" in out["error"]["message"]
    assert run_cli([*base, "--max-points", "2000"])[0] == 0


def test_snapshot_small_max_points_merges_lanes_and_phases(tmp_path):
    path = make_session(tmp_path, steps=300, agents=30)
    run = load_run(path)
    raw_lanes = {lane["id"]: lane["segments"] for lane in run.view("agent_swimlane").data["lanes"]}
    assert len(raw_lanes[""]) > 10 and len(run.view("phases").data) > 10
    snap = build_snapshot(run, transcript_path=path, facts=scan_transcript(path), agents_meta={}, artifacts=None,
                          max_points=10)
    main = next(lane for lane in snap["swimlane"]["lanes"] if lane["id"] == "")
    assert len(main["segments"]) <= 10
    assert (main["segments"][0]["start"], main["segments"][-1]["end"]) == (raw_lanes[""][0]["start"],
                                                                           raw_lanes[""][-1]["end"])
    assert 0 < len(snap["phases"]) <= 10
    assert all(a["end"] < b["start"] for a, b in zip(snap["phases"], snap["phases"][1:], strict=False))
    assert all(len(values) <= 10 for series in snap["series"].values() for values in series.values())


def test_downsample_keeps_bucket_maxima():
    assert downsample([1, 5, 2, None, None, None, 3], 3) == [5, None, 3]


def test_snapshot_sampling_keeps_chart_measurements_with_their_recorded_steps(tmp_path):
    source = tmp_path / "native.json"
    base = 1_790_000_000_000
    source.write_text(json.dumps({
        "source_format": "opencode_v2", "schema_version": 1,
        "session": {"id": "sample", "time": {"created": base, "updated": base + 5000}},
        "messages": [{
            "id": f"step-{index}", "type": "assistant", "agent": "build",
            "content": [{"type": "text", "text": "Recorded output"}],
            "time": {"created": base + start, "completed": base + end},
            "tokens": {"input": fresh, "output": output, "reasoning": 0, "cache": {"read": 0, "write": 0}},
        } for index, (start, end, fresh, output) in enumerate([(0, 3000, 100, 0), (4000, 5000, 0, 110)])],
    }))
    path = str(source)
    snap = build_snapshot(load_run(path), transcript_path=path, facts=scan_transcript(path), agents_meta={},
                          artifacts=None, max_points=1)
    assert snap["series"]["tokens"] == {"steps": [1], "fresh": [0], "cache_read": [0], "cache_write": [0],
                                        "output": [110]}
    assert snap["series"]["durations"]["steps"] == [0]
    assert snap["series"]["durations"]["seconds"] == [3]
    assert snap["series"]["context"]["turns"] == [0]
    assert snap["series"]["context"]["occupancy"] == [100]


def test_swimlane_bucketing_keeps_measured_zero_and_unknown_tokens_distinct():
    spans = [{"start": i * 2, "end": i * 2, "tokens": tokens, "tool_calls": i}
             for i, tokens in enumerate([0, 0, None, 17])]
    assert _merge_segments(spans, 2) == [
        {"start": 0, "end": 2, "tokens": 0, "tool_calls": 1},
        {"start": 4, "end": 6, "tokens": None, "tool_calls": 5},
    ]
    assert downsample([1, 2], 5) == [1, 2]
    assert len(downsample(list(range(1001)), 400)) <= 400


def test_empty_snapshot_shape(tmp_path):
    path = tmp_path / "s.jsonl"
    path.write_text("{}\n")
    snap = empty_snapshot("no steps", str(path))
    assert snap["schema_version"] == 1 and snap["empty"] is True and snap["reason"] == "no steps"
    assert snap["transcript"]["size"] == 3 and snap["transcript"]["session_id"] == "s"


def test_step_reads_early_command_on_demand_without_terminal_controls(tmp_path, run_cli):
    transcript = Path(make_session(tmp_path, steps=55))
    command = "pytest " + "test_long.py " * 40 + "--last-option"
    transcript.write_text(transcript.read_text().replace("pytest -q tests/test_0.py",
                          json.dumps(command + "\u001b[0m\u202e")[1:-1], 1))
    base = ["step", "--transcript", str(transcript), "--step"]
    code, first = run_cli([*base, "0"])
    assert code == 0 and "Step 0" in first["text"]
    code, evidence = run_cli([*base, "1"])
    assert code == 0 and command in evidence["text"]
    assert "\x1b" not in evidence["text"] and "\u202e" not in evidence["text"]
    code, missing = run_cli([*base, "999"])
    assert code == 1 and missing["error"]["code"] == "bad_step"


def test_issue_actions_follow_export_order_and_require_exact_match(fixture_run, monkeypatch):
    from dataclasses import asdict, replace

    from agent_trajviz.insight.issues import OverviewIssue

    from trajviz_obs import issue_guidance

    issue = OverviewIssue("antipattern", "Read via shell", "details", steps=(2,), source_id="antipattern:bash_read")
    other = replace(issue, steps=(8,))
    monkeypatch.setattr(issue_guidance, "prepare_overview_issues", lambda _: [other, issue])
    rows = [asdict(issue), asdict(replace(issue, steps=(3,)))]
    matched, missing = issue_guidance.issue_actions(fixture_run, rows, live=True)
    assert matched["issue_id"] == matched["auto_fix_id"] == 2 and matched["suggestion"]
    assert matched["title_zh"] == "通过命令行读取文件" and "读取工具" in matched["suggestion_zh"]
    assert missing["issue_id"] is missing["auto_fix_id"] is None


def test_snapshot_window_note_uses_terminal_cli_guidance(fixture_run, monkeypatch):
    from trajviz_obs import snapshot as snap_mod

    monkeypatch.setattr(snap_mod, "window_info", lambda _run: {
        "window": None,
        "window_source": "unknown",
        "window_note": "No pressure percentage is shown. Enter the model's window to compute one.",
    })
    ctx, _ = snap_mod._context(fixture_run, fixture_run.view("context_pressure").data, 10)
    assert "Run /obs view context_pressure window_limit=<tokens> to compute pressure." in ctx["window_note"]
    assert "Enter the model's window" not in ctx["window_note"]


def test_snapshot_deduplicates_steps_and_matches_evidence_tool(fixture_run):
    from trajviz_obs import snapshot as snap_mod

    assert snap_mod._unique_steps([6, 23, 97, 97, 115, 23, -1, 120]) == [6, 23, 97, 115, 120]
    fixture_run.steps[1]["tool_calls"] = [
        {"tool_name": "Agent", "input": {"description": "subagent"}, "output": "ok"},
        {"tool_name": "Bash", "input": {"command": "sed -n '1,20p' foo.py"}, "output": "x" * 20},
        {"tool_name": "Read", "input": {"file_path": "/repo/big.log"}, "output": "y" * 5000},
    ]
    bash_ev = snap_mod._evidence(fixture_run, [1], kind="antipattern", title="Bash-for-reading (14×)", category="bash_read")
    assert bash_ev == "Bash: sed -n '1,20p' foo.py"
    big_ev = snap_mod._evidence(fixture_run, [1], kind="antipattern", title="Oversized tool outputs (5×)", category="oversized_output")
    assert big_ev == "Read: /repo/big.log"
    reread_ev = snap_mod._evidence(fixture_run, [1], kind="antipattern", title="Re-read an unchanged file (1×)", category="redundant_reread", detail="/repo/big.log re-read 2×")
    assert reread_ev == "Read: /repo/big.log"
    slow_ev = snap_mod._evidence(fixture_run, [1], kind="bottleneck", title="Tool bottleneck: Bash: sed ... (45s)", category="bottleneck_tool")
    assert slow_ev == "Bash: sed -n '1,20p' foo.py"
