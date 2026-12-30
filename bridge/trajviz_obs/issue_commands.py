"""Issue exports and opt-in, single-instruction remediation in detached Git worktrees."""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import re
import secrets
import shlex
import subprocess
import time
from pathlib import Path

from agent_trajviz import Trajectory

from .cli import register
from .compat import EmptySession, protect_run_outputs
from .errors import BridgeError
from .fix_comparison import (
    MARKER,
    active_baseline,
    comparison,
    forget_fork,
    preview_warning,
    prompt_attachments,
    read_marker,
    record_baseline,
    retry_prompt,
    summary,
    worktrees_root,
)
from .issue_guidance import applied_category, instruction_for, issue_export, issue_title
from .native_records import local_command_text, text_content
from .views_cmd import _artifacts, _load, _session_args, _write_json


def add_parser(sub: argparse._SubParsersAction) -> None:
    p = sub.add_parser("issue_export", help="Export ranked dashboard findings with bilingual remediation guidance.")
    _session_args(p)
    p.add_argument("--out", type=Path)
    p = sub.add_parser("auto_fix", help="Preview or apply one reviewed project instruction in a session fork.")
    _session_args(p)
    p.add_argument("--host", choices=("claude", "opencode", "pi"), required=True)
    p.add_argument("--current-id", required=True)
    p.add_argument("--issue", type=int)
    action = p.add_mutually_exclusive_group()
    action.add_argument("--apply")
    action.add_argument("--retry", action="store_true", help="Show the original prompt in its fork without sending it.")
    action.add_argument("--finish", action="store_true", help="Review the retry and how to keep or remove the copy.")
    action.add_argument("--cleanup", metavar="COPY", help="Review cleanup in the original session.")
    p.add_argument("--confirm", help="Confirm a specific cleanup preview.")
    # Only the native host may finish or release a prepared worktree.
    p.add_argument("--fork-token", help=argparse.SUPPRESS)
    completion = p.add_mutually_exclusive_group()
    completion.add_argument("--fork-id", help=argparse.SUPPRESS)
    completion.add_argument("--discard-unforked", action="store_true", help=argparse.SUPPRESS)


@register("issue_export")
def export_issues(args: argparse.Namespace) -> dict:
    try:
        run = _load(args)
    except EmptySession as exc:
        return {"empty": True, "reason": exc.reason}
    path = (args.out or _artifacts(args) / "issues.json").expanduser().absolute()
    if path.suffix.lower() != ".json" or path.is_symlink() or (path.exists() and not path.is_file()):
        raise BridgeError("bad_output", "Choose a regular .json file for the issue export.")
    protect_run_outputs(run, [path])
    report = issue_export(run)
    observation = comparison(run)
    if observation:
        report["auto_fix_comparison"] = observation
    if path.exists():
        # A typo such as "-o package.json" must not destroy project configuration.
        try:
            with path.open(encoding="utf-8") as stream:
                previous = json.load(stream)
        except (OSError, ValueError, RecursionError):
            previous = None
        if (not isinstance(previous, dict) or previous.get("schema") != report["schema"]
                or not isinstance(previous.get("issues"), list) or previous.get("issue_count") != len(previous["issues"])):
            raise BridgeError("bad_output", "This file is not an Obs issue export. Choose a new .json path.", path=str(path))
    path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    size = _write_json(path, report)
    count = report["issue_count"]
    note = f" (first {report['steps_shown']} of {report['steps_total']} steps)" if report["truncated"] else ""
    lines = [f"Exported {count} dashboard issue{'' if count == 1 else 's'}{note} to {path}"]
    if observation:
        lines.append(summary(observation))
    index = []
    live = args.kind == "current" and args.session_id is None
    applied = applied_category(run) if live else None
    # Use only the predefined title and step numbers, never diagnostic excerpts.
    for issue in report["issues"]:
        steps = issue["related_steps"]
        first = steps[0] if steps and type(steps[0]) is int and steps[0] >= 0 else None
        location = f" · step {first}" if first is not None else ""
        if location and len(steps) > 1:
            location += f" +{len(steps) - 1}"
        eligible = live and issue["has_predefined_instruction"] and not report["truncated"] and issue["category"] != applied
        marker = " [auto-fix]" if eligible else ""
        lines.append(f"#{issue['id']} {issue['title']}{location}{marker}")
        index.append({"id": issue["id"], "category": issue["category"], "auto_fix": eligible, "step": first})
    return {"path": str(path), "bytes": size, "issue_count": count, "index": index, "text": "\n".join(lines)}


def _git(cwd: Path, *args: str) -> str:
    # Never inherit an index/worktree override or run the project's checkout hook.
    env = {k: v for k, v in os.environ.items() if not k.startswith("GIT_")}
    env.update(GIT_TERMINAL_PROMPT="0", GIT_OPTIONAL_LOCKS="0", GIT_NO_LAZY_FETCH="1", GIT_LFS_SKIP_SMUDGE="1")
    try:
        result = subprocess.run(
            ["git", "-c", f"core.hooksPath={os.devnull}", "-c", "core.fsmonitor=false", *args],
            cwd=cwd, env=env, stdin=subprocess.DEVNULL, capture_output=True, timeout=60, check=False,
        )
        # check-ignore returns 1 when the given path is not ignored.
        if not (args[0] == "check-ignore" and result.returncode == 1):
            result.check_returncode()
        return os.fsdecode(result.stdout).rstrip("\n")
    except (OSError, subprocess.SubprocessError) as exc:
        raise BridgeError("auto_fix", "Git could not verify or create a clean local worktree. "
                          "Check that this is a Git checkout with a commit and Git is available.") from exc


def _dirty(root: Path) -> bool:
    return bool(_git(root, "status", "--porcelain", "--untracked-files=normal"))


def _check_copy_inputs(root: Path, head: str, name: str) -> None:
    """Git status omits ignored files and empty directories. Neither will be copied."""
    if _git(root, "check-ignore", "--", name):
        raise BridgeError("auto_fix", f"Git ignores {name}. Review the suggestion manually instead.")
    relative = Path.cwd().relative_to(root)
    if relative.parts and not _git(root, "--literal-pathspecs", "ls-tree", "-d", "-z", head, "--", relative.as_posix()):
        raise BridgeError("auto_fix", "This directory is absent from HEAD. Run /obs auto_fix from the project root.")


def _contents(path: Path, *, reviewed: bool = False) -> bytes:
    # Allow the appended instruction on top of a full-sized source file.
    limit = (257 if reviewed else 256) * 1024
    if path.is_symlink() or (path.exists() and (not path.is_file() or path.stat().st_size > limit)):
        raise BridgeError("auto_fix", f"Expected a small, regular {path.name} file, without symlinks.")
    if not path.exists():
        return b""
    data = path.read_bytes()
    try:
        data.decode("utf-8")
        if b"\0" in data:
            raise ValueError
    except ValueError as exc:
        raise BridgeError("auto_fix", f"{path.name} must be UTF-8 text.") from exc
    return data


def _verify_head(root: Path, tree: Path, head: str) -> None:
    if (tree.resolve() != tree or Path(_git(tree, "rev-parse", "--show-toplevel")).resolve() != tree
            or _git(tree, "rev-parse", "HEAD") != head or _git(tree, "rev-parse", "--abbrev-ref", "HEAD") != "HEAD"
            or _git(tree, "rev-parse", "--path-format=absolute", "--git-common-dir")
            != _git(root, "rev-parse", "--path-format=absolute", "--git-common-dir")):
        raise BridgeError("auto_fix", "The detached worktree no longer matches the preview.")


def _verify_tree(root: Path, tree: Path, head: str) -> None:
    _verify_head(root, tree, head)
    if _dirty(tree):
        raise BridgeError("auto_fix", "The detached worktree has local changes.")


def _discard_unforked_copy(root: Path, tree: Path, head: str, *, created: bool) -> bool:
    """Release this attempt's reservation only while its copy is still pristine."""
    try:
        if created:
            _verify_head(root, tree, head)
            if _copy_status(tree):
                return False
            _git(root, "worktree", "remove", "--", str(tree))
        tree.parent.rmdir()
        return True
    except (BridgeError, OSError):
        return False


def _worktree(root: Path, token: str) -> Path:
    if not re.fullmatch("[a-f0-9]{24}", token):
        raise BridgeError("auto_fix", "Invalid worktree approval.")
    tree = worktrees_root() / f"obs-{token}" / root.name
    if tree.is_relative_to(root) or tree.resolve() != tree:
        raise BridgeError("auto_fix", "The worktree must be outside the source repository and free of symlinks.")
    return tree


def _pending_fork(args: argparse.Namespace, root: Path, tree: Path, head: str, nonce: str) -> Path:
    """Unlinking this marker claims one attempt, even if a retry reuses the same preview and path."""
    gitfile = (tree / ".git").lstat()
    attempt = [nonce, args.host, args.current_id, str(root), head, gitfile.st_dev, gitfile.st_ino, gitfile.st_mtime_ns]
    digest = hashlib.sha256(json.dumps(attempt).encode()).hexdigest()
    return tree.parent / f".obs-pending-{digest}"


def _release_pending_fork(args: argparse.Namespace) -> bool:
    # The capture, source checkout or approval may have changed during a failed fork.
    # Only the original pending copy is eligible. No user-supplied path is accepted.
    root = Path(_git(Path.cwd(), "rev-parse", "--show-toplevel")).resolve()
    tree = _worktree(root, args.apply)
    head = _git(tree, "rev-parse", "--verify", "HEAD")
    try:
        _pending_fork(args, root, tree, head, args.fork_token).unlink()
    except OSError as exc:
        raise BridgeError("auto_fix", f"Cannot verify the pending fork. Inspect {tree}.") from exc
    return _discard_unforked_copy(root, tree, head, created=True)


def _quote(path: Path, *, powershell: bool) -> str:
    """Quote a local path for display in a copyable shell command."""
    value = str(path)
    if not value.isprintable() or (powershell and any(c in value for c in "‘’‚‛")):
        raise BridgeError("auto_fix", "The checkout path cannot be displayed safely in a shell command.")
    return "'" + value.replace("'", "''") + "'" if powershell else shlex.quote(value)


def _resume(host: str, directory: Path, fork_id: str, *, powershell: bool) -> str:
    program = {"claude": "claude --resume", "pi": "pi --session", "opencode": "opencode --session"}[host]
    path = _quote(directory, powershell=powershell)
    if powershell:
        return f"if (Set-Location -LiteralPath {path} -PassThru -ErrorAction Stop) {{ {program} {fork_id} }}"
    return f"cd -- {path} && {program} {fork_id}"


def _apply(tree: Path, directory: Path, name: str, previous: bytes, line: str, fork_id: str,
           args: argparse.Namespace) -> tuple[dict, bytes]:
    path = tree / name
    if _contents(path) != previous:
        raise BridgeError("auto_fix", f"{name} changed since the preview.")
    # Never follow a symlink, touch another inode or replace any existing text.
    newline = b"\r\n" if b"\r\n" in previous else b"\n"
    suffix = (newline if previous and not previous.endswith(b"\n") else b"") + line.encode() + newline
    flags = os.O_WRONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_BINARY", 0)
    flags |= os.O_APPEND if path.exists() else os.O_CREAT | os.O_EXCL
    with os.fdopen(os.open(path, flags, 0o600), "wb") as stream:
        info = os.fstat(stream.fileno())
        if info.st_nlink != 1 or info.st_size != len(previous):
            raise BridgeError("auto_fix", f"Unsafe or changed {name}.")
        stream.write(suffix)
    resume = _resume(args.host, directory, fork_id, powershell=os.name == "nt")
    return {"worktree": str(tree), "directory": str(directory), "fork_id": fork_id, "path": str(path),
            "issue": args.issue,
            "applied": True, "launch_command": resume,
            "text": f"Added one instruction for #{args.issue} to {name} in a detached worktree.\n{line}\n"
                    f"Review {path}. Nothing was committed or merged."}, previous + suffix


def _source_id(path: Path) -> str:
    return hashlib.sha256(os.fsencode(path)).hexdigest()


def _finish(run: Trajectory, baseline: dict) -> str:
    """Offer a read-only handoff. Never run a promotion, reset or removal here."""
    report = comparison(run)
    if not report:
        raise BridgeError("auto_fix", "Could not verify the current fork for comparison.")
    lines = [summary(report, actions=False)]
    tree, checkout = baseline["tree"], baseline.get("checkout")
    if not isinstance(checkout, dict) or not (tree / ".git").is_file() or (tree / ".git").is_symlink():
        return "\n".join([*lines, "Cannot verify this worktree. Review the changes and cleanup manually."])
    # Look up the source in Git. A marker may hold fingerprints, never paths
    # to follow or commands to execute.
    records = _git(tree, "worktree", "list", "--porcelain", "-z").split("\0")
    source = next((Path(item[9:]) for item in records if item.startswith("worktree ")
                   and _source_id(Path(item[9:])) == checkout.get("source")), None)
    if (not source or source == tree or not source.is_dir() or source.resolve() != source
            or Path(_git(tree, "rev-parse", "--show-toplevel")).resolve() != tree
            or _git(tree, "rev-parse", "HEAD") != checkout.get("head")
            or _git(tree, "rev-parse", "--abbrev-ref", "HEAD") != "HEAD"
            or _git(tree, "rev-parse", "--path-format=absolute", "--git-common-dir")
            != _git(source, "rev-parse", "--path-format=absolute", "--git-common-dir")):
        return "\n".join([*lines, "The original checkout or detached HEAD changed. Preserve the fork for manual review."])

    name = "CLAUDE.md" if run.format == "claude_code" else "AGENTS.md"
    destination = _quote(source / name, powershell=os.name == "nt")
    copy = _quote(tree, powershell=os.name == "nt")
    status = _git(tree, "status", "--porcelain", "-z", "--ignored", "--untracked-files=all")
    source_digest = hashlib.sha256(_contents(source / name, reviewed=True)).hexdigest()
    tree_digest = hashlib.sha256(_contents(tree / name, reviewed=True)).hexdigest()
    original = source_digest == checkout.get("before") and (source / name).exists() == checkout.get("existed")
    restored = tree_digest == checkout.get("before") and (tree / name).exists() == checkout.get("existed")
    reviewed = tree_digest == checkout.get("after")
    if source_digest == checkout.get("after"):
        lines.append("Promote · The original file already contains the reviewed change.")
    elif report["status"] == "improved" and original and reviewed and _git(source, "rev-parse", "HEAD") == checkout["head"]:
        lines.extend([f"Promote · Verify the task result. To keep the fix, append only this line to {destination}",
                      f"- {instruction_for(baseline['category'])}"])
    else:
        lines.append("Promote · Keep the original unchanged until the retry and both instruction files are verified.")
    if checkout.get("owner") and ((not status and restored)
                                  or (reviewed and status in (f" M {name}\0", f"?? {name}\0"))):
        lines.extend(["Cleanup · Close the fork. In the original session, review removal with", _cleanup_command(tree)])
    elif not status and restored:
        origin = _quote(source, powershell=os.name == "nt")
        lines.extend(["Cleanup · The copy is clean. Close the fork and recheck for new or ignored files before removal.",
                      f"git -C {copy} status --short --ignored --untracked-files=all",
                      f"git -C {origin} worktree remove -- {copy}"])
    elif reviewed and status in (f" M {name}\0", f"?? {name}\0"):
        undo = f"delete the new {name}" if status.startswith("??") else f"undo only the added line in {name}"
        lines.append(f"Cleanup · In the fork, review and {undo}. Then run /obs auto_fix --finish again.")
    else:
        lines.extend(["Cleanup paused · Save any new work, including ignored files, before removing the fork.",
                      f"git -C {copy} status --short --ignored --untracked-files=all"])
    return "\n".join(lines)


def _owner(args: argparse.Namespace) -> str:
    """Bind removal to the original host and session without saving the parent ID."""
    return hashlib.sha256(json.dumps([args.host, args.current_id]).encode()).hexdigest()


def _identity(tree: Path) -> str:
    gitfile = tree / ".git"
    try:
        info = gitfile.lstat()
        if gitfile.is_symlink() or not gitfile.is_file() or info.st_size > 8192:
            raise BridgeError("auto_fix", "Cannot verify the managed worktree.")
        return hashlib.sha256(f"{info.st_dev}:{info.st_ino}:".encode() + gitfile.read_bytes()).hexdigest()
    except OSError as exc:
        raise BridgeError("auto_fix", "Cannot read the managed worktree ID.") from exc


def _cleanup_command(tree: Path) -> str:
    return f"/obs auto_fix cleanup {tree.parent.name.removeprefix('obs-')}"


def _receipt(args: argparse.Namespace, root: Path, tree: Path) -> dict | None:
    marker = read_marker(tree.parent)
    checkout = (marker or {}).get("checkout")
    if (isinstance(checkout, dict) and checkout.get("source") == _source_id(root)
            and checkout.get("owner") == _owner(args)
            and type(checkout.get("existed")) is bool
            and isinstance(checkout.get("head"), str)
            and all(isinstance(checkout.get(key), str) and re.fullmatch(r"[0-9a-f]{64}", checkout[key])
                    for key in ("identity", "before", "after"))):
        return marker
    return None


def _cleanup_current(args: argparse.Namespace, root: Path) -> dict:
    """Never remove a running host's own working directory."""
    if root.parent.parent == worktrees_root() and re.fullmatch(r"obs-[a-f0-9]{24}", root.parent.name):
        marker = read_marker(root.parent)
        checkout = (marker or {}).get("checkout")
        if (not isinstance(checkout, dict) or not checkout.get("owner")
                or marker["fork_id"] != args.current_id):
            raise BridgeError("auto_fix", "No cleanup receipt for this fork. Review /obs auto_fix --finish.")
        return {"text": "Close the fork, then review removal from your original session.\n" + _cleanup_command(root)}
    copies = []
    for record in _git(root, "worktree", "list", "--porcelain", "-z").split("\0"):
        if not record.startswith("worktree "):
            continue
        tree = Path(record[9:])
        if (tree.parent.parent == worktrees_root() and tree.name == root.name
                and tree.resolve() == tree and (receipt := _receipt(args, root, tree))):
            copies.append((tree, receipt))
    if not copies:
        return {"text": "No managed copy found for this session. Run cleanup from the original project and session."}
    if len(copies) == 1:
        return _review_copy(args, root, copies[0][0])
    lines = ["Close the fork, then choose a copy to review."]
    for tree, receipt in copies:
        lines.extend([_copy_label(receipt), _cleanup_command(tree)])
    return {"text": "\n".join(lines)}


def _copy_label(receipt: dict) -> str:
    title = issue_title(receipt["category"])[0]
    return f"{title} · fork {receipt['fork_id']}"


def _copy_status(tree: Path) -> str:
    gitdir = Path(_git(tree, "rev-parse", "--absolute-git-dir"))
    if (gitdir / "locked").exists() or (gitdir / "index.lock").exists():
        raise BridgeError("auto_fix", "Cleanup paused. The worktree is locked.")
    # Git can remove ignored files even without --force. Reject hidden index changes too.
    if any(entry and not entry.startswith("H ") for entry in _git(tree, "ls-files", "-v", "-z").split("\0")):
        raise BridgeError("auto_fix", "Cleanup paused. Review hidden or unmerged files in the copy.")
    return _git(tree, "status", "--porcelain", "-z", "--ignored", "--untracked-files=all",
                "--ignore-submodules=none")


def _cleanup(args: argparse.Namespace) -> dict:
    root = Path(_git(Path.cwd(), "rev-parse", "--show-toplevel")).resolve()
    if args.cleanup == "current":
        if args.confirm is not None:
            raise BridgeError("auto_fix", "Select a copy before confirming cleanup.")
        return _cleanup_current(args, root)
    return _review_copy(args, root, _worktree(root, args.cleanup))


def _review_copy(args: argparse.Namespace, root: Path, tree: Path) -> dict:
    receipt = _receipt(args, root, tree)
    if not receipt or not tree.is_dir():
        raise BridgeError("auto_fix", "Cannot verify the copy. Review cleanup in the original session.")
    checkout = receipt["checkout"]
    head = checkout["head"]
    if checkout["identity"] != _identity(tree):
        raise BridgeError("auto_fix", "Cleanup paused. The worktree was moved or replaced.")
    _verify_head(root, tree, head)
    name = "CLAUDE.md" if args.host == "claude" else "AGENTS.md"
    path = tree / name
    status = _copy_status(tree)
    current = _contents(path, reviewed=True)
    fingerprint = hashlib.sha256(current).hexdigest()
    reviewed = fingerprint == checkout.get("after") and status == (
        f" M {name}\0" if checkout["existed"] else f"?? {name}\0")
    restored = (not status and fingerprint == checkout.get("before")
                and path.exists() == checkout["existed"])
    if not (restored or reviewed) or _git(tree, "diff", "--summary"):
        raise BridgeError("auto_fix", f"Cleanup paused. Save or move all other changes, including ignored files, in {tree}.")
    _quote(tree, powershell=os.name == "nt")
    approval = _approval(["cleanup", str(tree), receipt, fingerprint, status], args.confirm,
                         review=_cleanup_command(tree))
    if args.confirm is None:
        effect = f"Only the reviewed change to {name} will be discarded." if reviewed else "The copy is clean."
        preview = (
            f"Remove this detached copy?\n{_copy_label(receipt)}\n{tree}\n"
            f"{effect} The original checkout stays unchanged.\nClose the fork first."
        )
        copy_id = tree.parent.name.removeprefix("obs-")
        return {
            "text": f"{preview} To confirm within 15 minutes, run\n{_cleanup_command(tree)} --confirm {approval}",
            "cleanup_id": copy_id,
            "cleanup_token": approval,
            "cleanup_preview": preview,
        }
    _remove_copy(root, tree, path, checkout, reviewed)
    try:
        _retire_approval(tree.parent.name.removeprefix("obs-"))
        forget_fork(receipt["format"], receipt["fork_id"], tree)
        (tree.parent / MARKER).unlink()
        tree.parent.rmdir()
    except OSError:
        return {"text": f"Removed the detached worktree. Check remaining metadata in {tree.parent}."}
    return {"text": "Removed the detached worktree. The original checkout is unchanged."}


def _retire_approval(token: str) -> None:
    """Closing a copy must not make its still-valid apply command reusable."""
    root = worktrees_root()
    cutoff = int(time.time()) - 900
    if int(token[:8], 16) > cutoff:
        (root / f".used-{token}").touch(mode=0o600, exist_ok=False)
    # Keep only empty receipts inside the short approval window.
    for path in root.glob(".used-*"):
        if (re.fullmatch(r"\.used-[a-f0-9]{24}", path.name) and int(path.name[6:14], 16) <= cutoff
                and not path.is_symlink() and path.is_file() and path.stat().st_size == 0):
            path.unlink(missing_ok=True)


def _remove_copy(root: Path, tree: Path, path: Path, checkout: dict, reviewed: bool) -> None:
    """Restore only our exact edit. Never force-remove, reset, or clean a checkout."""
    backup = tree.parent / (".reviewed-" + secrets.token_hex(12))
    try:
        if reviewed:
            # A change racing the confirmation is kept outside the tree, never discarded.
            path.rename(backup)
            if hashlib.sha256(_contents(backup, reviewed=True)).hexdigest() != checkout["after"]:
                raise BridgeError("auto_fix", "The instruction file changed during cleanup.")
            if checkout["existed"]:
                # Without -f checkout-index refuses to overwrite an intervening editor save.
                _git(tree, "checkout-index", "--", path.name)
        _verify_head(root, tree, checkout["head"])
        if (_identity(tree) != checkout["identity"] or _copy_status(tree) or path.exists() != checkout["existed"]
                or hashlib.sha256(_contents(path)).hexdigest() != checkout["before"]):
            raise BridgeError("auto_fix", "The copy changed during cleanup.")
        _git(root, "worktree", "remove", "--", str(tree))
    except (BridgeError, OSError) as exc:
        note = f" Review the saved instructions at {backup}." if backup.exists() else ""
        raise BridgeError("auto_fix", f"Cleanup stopped. Inspect {tree}.{note}") from exc
    if reviewed and hashlib.sha256(_contents(backup, reviewed=True)).hexdigest() == checkout["after"]:
        backup.unlink()


def _preview(run: Trajectory, issue: dict, head: str, name: str, line: str) -> str:
    # Show the trigger without exposing commands, paths, tool output or attachment contents.
    steps = list(dict.fromkeys(i for i in issue["related_steps"] if type(i) is int and 0 <= i < len(run.steps)))
    lines = [f"Preview · #{issue['id']} {issue['title']}"]
    if steps:
        index = steps[-1]
        calls = run.steps[index].get("tool_calls") or []
        tools = dict.fromkeys(str(c["tool_name"]) for c in calls
                              if re.fullmatch(r"[\w.-]{1,40}", str(c.get("tool_name") or "")))
        evidence = [f"Step {index}", *list(tools)[:3]]
        if issue["category"] == "oversized_output":
            size = max((len(c["output"]) for c in calls if isinstance(c.get("output"), str)), default=0)
            if size:
                evidence.append(f"{size:,} output characters")
        if len(steps) > 1:
            evidence.append(f"{len(steps)} affected steps")
        lines.append(" · ".join(evidence))
        lines.append(f"Inspect with /obs step {index}")
    warning = preview_warning(run, issue)
    if warning:
        lines.append(f"⚠ {warning}")
    lines.extend([f"Source: {Path.cwd()} ({head[:10]})", f"Detached copy · {name}", f"+ {line}",
                  "Only the fork would receive this line. No model calls, source edits, commits or merges."])
    return "\n".join(lines)


def _history_digest(run: Trajectory) -> str:
    """Bind approval to the conversation, independently of capture paths, timings and UI records."""
    digest = hashlib.sha256()
    fields = ("type", "text", "summary", "tool_id", "tool_name", "status", "input", "output", "error")
    for step in run.steps:
        role, parts = step.get("role"), step.get("parts") or []
        # A running slash command may already have an entry but no matching stdout yet.
        attachments = prompt_attachments(step) if role == "user" else []
        if (run.format == "claude_code" and role == "user" and len(parts) == 1 and not attachments
                and local_command_text(text_content(parts), is_meta=True, confirmed_command=True)):
            continue
        content = [{key: part[key] for key in fields if key in part} for part in parts]
        record = [role, step.get("session_id"), step.get("id"), step.get("message_id"),
                  content or step.get("text_preview")]
        if attachments:
            record.append(attachments)
            # Pi normalizes images into MIME-only placeholders. Bind approval
            # to the native content without adding it to the exported views.
            if run.format == "pi":
                entries = run.raw.get("_pi_entries") or []
                index = step.get("raw_index")
                if isinstance(index, int) and 0 <= index < len(entries):
                    record.append(entries[index].get("message", {}).get("content"))
        digest.update(json.dumps(record, sort_keys=True, separators=(",", ":")).encode())
    return digest.hexdigest()


def _approval(plan: list, supplied: str | None, *, review: str = "/obs auto_fix") -> str:
    """A fresh preview can retry failed forks. The same approval cannot create a second worktree."""
    now = int(time.time())
    if supplied is not None and not re.fullmatch("[a-f0-9]{24}", supplied):
        raise BridgeError("auto_fix", f"Invalid approval. Run {review} to review a fresh preview.")
    issued = int(supplied[:8], 16) if supplied else now
    digest = hashlib.sha256(json.dumps([issued, *plan], sort_keys=True).encode()).hexdigest()
    token = f"{issued:08x}{digest[:16]}"
    # A fresh preview in the same second must still get a usable, distinct ID.
    while (worktrees_root() / f".used-{token}").exists():
        digest = hashlib.sha256(digest.encode()).hexdigest()
        token = f"{issued:08x}{digest[:16]}"
    if supplied is not None and (supplied != token or not 0 <= now - issued < 900):
        raise BridgeError("auto_fix", f"Stale approval. Run {review} to review a fresh preview.")
    return token


@register("auto_fix")
def auto_fix(args: argparse.Namespace) -> dict:
    if args.kind != "current" or args.session_id is not None or not args.current_id:
        raise BridgeError("auto_fix", "Auto-fix requires the current native session.")
    if args.cleanup is not None or args.confirm is not None:
        if not args.cleanup or args.issue is not None or args.fork_token or args.fork_id or args.discard_unforked:
            raise BridgeError("auto_fix", "Use /obs auto_fix cleanup on its own.")
        return _cleanup(args)
    if (args.retry or args.finish) and args.issue is not None:
        raise BridgeError("auto_fix", "Use --retry or --finish by itself in the forked session.")
    if args.apply is not None and args.issue is None:
        raise BridgeError("auto_fix", "Use the exact --issue N --apply TOKEN command from the preview.")
    completing = args.fork_id is not None or args.discard_unforked
    if completing != (args.fork_token is not None) or (completing and (not args.apply or args.host == "claude")):
        raise BridgeError("auto_fix", "Expected a pending native fork and its approval.")
    if args.discard_unforked:
        return {"discarded": _release_pending_fork(args)}
    try:
        # Claude reads the live transcript again after checkout. Pin its revision before loading.
        transcript = Path(args.transcript)
        revision = transcript.stat() if args.host == "claude" and args.apply is not None else None
        run = _load(args)
        if args.retry or args.finish:
            baseline = active_baseline(run, args.host, args.current_id)
            return {"text": retry_prompt(run, baseline) if args.retry else _finish(run, baseline)}
        report = issue_export(run)
    except EmptySession as exc:
        return {"empty": True, "reason": exc.reason}
    except OSError as exc:
        raise BridgeError("auto_fix", "Could not read the current session. Preview the fix again.") from exc
    if report["truncated"]:
        raise BridgeError("auto_fix", "Only part of this session is visible. Review /obs issue_export manually.")
    candidates = [i for i in report["issues"] if args.issue is None or i["id"] == args.issue]
    if args.issue is not None and not candidates:
        raise BridgeError("auto_fix", f"Unknown issue #{args.issue}. Check the current IDs with /obs issues.")
    if not candidates:
        return {"text": "No dashboard issues to fix.", "text_zh": "当前没有需要修复的问题。"}
    eligible = [(i, instruction) for i in candidates if (instruction := instruction_for(i["category"]))]
    if not eligible:
        if args.issue is not None:
            issue = candidates[0]
            return {"issue": args.issue, "text": (
                f"#{args.issue} {issue['title']} needs manual review.\n{issue['guidance']['en']['fix']}\n"
                "Choose a finding marked [auto-fix] in /obs issues."),
                "text_zh": (f"#{args.issue} {issue['title_zh']}需要人工检查。\n{issue['guidance']['zh']['fix']}\n"
                            "如需自动修复，请在 /obs issues 中选择标有 [auto-fix] 的问题。")}
        return {"text": "No safe automatic change for these findings. Review /obs issue_export for manual steps.",
                "text_zh": "这些问题不适合自动修复。请用 /obs issue_export 查看人工处理建议。"}
    review = "/obs auto_fix" + (f" --issue {args.issue}" if args.issue is not None else "")
    root = Path(_git(Path.cwd(), "rev-parse", "--show-toplevel")).resolve()
    _quote(Path.cwd(), powershell=os.name == "nt")
    head = _git(root, "rev-parse", "--verify", "HEAD")
    dirty = _dirty(root)
    if dirty and args.apply is not None:
        raise BridgeError("auto_fix", "Commit or set aside local changes before applying a fix. "
                          f"Then run {review} again to review a fresh preview.")
    name = "CLAUDE.md" if args.host == "claude" else "AGENTS.md"
    # Read the current instructions even for previews of uncommitted edits.
    # Only a verified clean file may participate in approval.
    if not dirty:
        _check_copy_inputs(root, head, name)
    try:
        previous = _contents(root / name)
    except (BridgeError, OSError):
        if not dirty:
            raise
        previous = None
    existing = {row.strip().lstrip(b"-*+ ") for row in (previous or b"").splitlines()}
    choices = [(i, fix) for i, fix in eligible if fix.encode() not in existing]
    if not choices:
        if args.issue is not None:
            return {"issue": args.issue, "text": f"The instruction for #{args.issue} is already in {name}.",
                    "text_zh": f"{name} 已包含问题 #{args.issue} 的修复指令。"}
        return {"text": f"The suggested instructions are already in {name}.",
                "text_zh": f"{name} 已包含所有建议的修复指令。"}
    if len(choices) > 1:
        # Multiple findings can cite the same step. Present the original dashboard
        # IDs, never the position in this filtered list. No approval exists yet.
        lines = ["Choose one issue to preview. No changes made."]
        lines_zh = ["请选择一个问题预览修复。尚未做任何更改。"]
        for item, _ in choices:
            steps = list(dict.fromkeys(i for i in item["related_steps"] if type(i) is int and i >= 0))
            more = f" +{len(steps) - 1}" if len(steps) > 1 else ""
            where = f" · step {steps[0]}{more}" if steps else ""
            where_zh = f" · 步骤 {steps[0]}{more}" if steps else ""
            lines.append(f"/obs auto_fix #{item['id']}  {item['title']}{where}")
            lines_zh.append(f"/obs auto_fix #{item['id']}  {item['title_zh']}{where_zh}")
        return {"text": "\n".join(lines), "text_zh": "\n".join(lines_zh)}
    issue, instruction = choices[0]
    line = f"- {instruction}"
    review = f"/obs auto_fix --issue {issue['id']}"

    preview = _preview(run, issue, head, name, line)
    if dirty:
        warning = f"⚠ Could not safely check {name} for duplicates.\n" if previous is None else ""
        return {"text": f"{preview}\n{warning}Read-only preview. Commit or set aside local changes before applying. "
                f"Then run {review} to review the clean checkout.\nOr copy this line into {name} manually\n{line}",
                "issue": issue["id"], "dirty": True, "instruction": line}
    assert previous is not None

    # Include the destination so approvals cannot be replayed after a worktree layout change.
    plan = [args.host, args.current_id, str(root), str(Path.cwd()), str(worktrees_root()), head, issue, name, line,
            hashlib.sha256(previous).hexdigest(), _history_digest(run)]
    token = _approval(plan, args.apply, review=review)
    tree = _worktree(root, token)
    _quote(tree, powershell=os.name == "nt")
    if args.apply is None:
        return {"text": f"{preview}\nTo approve within 15 minutes, run\n"
                        f"{review} --apply {token}",
                "preview": preview, "token": token, "issue": issue["id"], "instruction": line}
    if args.fork_id is None:
        try:
            tree.parent.mkdir(mode=0o700, parents=True, exist_ok=False)
        except FileExistsError as exc:
            raise BridgeError("auto_fix", f"This preview already has a worktree. Inspect {tree}.") from exc
    created = False
    fork_id = args.fork_id
    try:
        if fork_id is None:
            _git(root, "worktree", "add", "--detach", "--", str(tree), head)
            created = True
        _verify_tree(root, tree, head)
        if _contents(tree / name) != previous:
            raise BridgeError("auto_fix", f"The copied {name} does not match the preview.")
        directory = tree / Path.cwd().relative_to(root)
        if not directory.is_dir() or directory.resolve() != directory:
            raise BridgeError("auto_fix", "The current directory is unavailable in the copy.")
        if args.host == "claude":
            from .claude_fork import fork_session
            fork_id = fork_session(transcript, args.current_id, directory, expected=revision)
        elif fork_id is None:
            nonce = secrets.token_hex(16)
            _pending_fork(args, root, tree, head, nonce).touch(mode=0o600, exist_ok=False)
            return {"directory": str(directory), "worktree": str(tree), "needs_fork": True,
                    "fork_token": nonce}
        if not fork_id or fork_id == args.current_id or not re.fullmatch(r"[A-Za-z0-9_][A-Za-z0-9_-]{0,199}", fork_id):
            raise BridgeError("auto_fix", "Could not verify a distinct forked session.")
        if args.host != "claude":
            _pending_fork(args, root, tree, head, args.fork_token).unlink()
        result, updated = _apply(tree, directory, name, previous, line, fork_id, args)
        try:
            checkout = {"source": _source_id(root), "owner": _owner(args), "identity": _identity(tree),
                        "head": head, "existed": (root / name).exists(),
                        "before": hashlib.sha256(previous).hexdigest(),
                        "after": hashlib.sha256(updated).hexdigest()}
            note = record_baseline(run, issue, fork_id, tree, checkout=checkout)
        except (OSError, ValueError, TypeError, KeyError, IndexError, AttributeError, OverflowError, RecursionError):
            # The reviewed instruction has already been written. Never ask the user to apply it again.
            note = "The instruction was applied, but the automatic comparison baseline could not be saved."
        shell = "PowerShell" if os.name == "nt" else "a terminal"
        result["text"] += f"\n{note}\nResume the fork in {shell} on this machine\nNext: {result['launch_command']}"
        return result
    except (BridgeError, OSError) as exc:
        if fork_id is None and _discard_unforked_copy(root, tree, head, created=created):
            raise BridgeError("auto_fix", f"{exc} No copy was kept. Run {review} to retry.") from exc
        raise BridgeError("auto_fix", f"{exc} Inspect the isolated worktree at {tree}.") from exc
