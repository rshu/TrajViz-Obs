"""Offline evidence for the closed Simple Progress harness. Never execute trial code."""
from __future__ import annotations

import hashlib
import json
import re
from pathlib import Path


def visible_result(task: str, tap: str) -> bool | None:
    """Accept exactly one complete Node check for the specified public behavior."""
    lines = tap.splitlines()
    title = f"{task}: specified behavior"
    if (len(lines) < 12 or lines[:2] != ["TAP version 13", "# Subtest: " + title]
            or not re.fullmatch(r"# duration_ms \d+(?:\.\d+)?", lines[-1])):
        return None
    details = lines[3:-9]
    if details and (details[0] != "  ---" or details[-1] != "  ..."
                    or any(not line.startswith("  ") for line in details)):
        return None
    # An unavailable runtime, timeout or permission error is not a demonstrated behavior failure.
    if lines[2].startswith("not ok"):
        codes = [line for line in details if line.startswith("  code:")]
        kinds = [line for line in details if line.startswith("  failureType:")]
        if codes != ["  code: 'ERR_ASSERTION'"] or kinds != ["  failureType: 'testCodeFailure'"]:
            return None
    for passed, status in ((True, "ok"), (False, "not ok")):
        summary = ["1..1", "# tests 1", "# suites 0", f"# pass {int(passed)}", f"# fail {int(not passed)}",
                   "# cancelled 0", "# skipped 0", "# todo 0"]
        if lines[2] == f"{status} 1 - {title}" and lines[-9:-1] == summary:
            return passed
    return None


def _matches(row: dict, passed: bool) -> bool:
    counts = row["counts"]
    expected = {"tests": 1, "pass": int(passed), "fail": int(not passed), "cancelled": 0, "skipped": 0, "todo": 0}
    return (row["observed"] is True and row["passed"] is passed and counts == expected
            and all(type(n) is int for n in counts.values()))


def _read(path: Path) -> bytes:
    if path.is_symlink() or not path.is_file() or path.stat().st_size > 2**20:
        raise ValueError("Missing or unexpected trial file")
    return path.read_bytes()


def workspace_snapshot(root: Path) -> dict[str, str]:
    """Walk the actual workspace. Manifest names never become filesystem paths."""
    if root.is_symlink():
        raise ValueError("Linked workspace root")
    files = {}
    pending = [root]
    while pending:
        for path in pending.pop().iterdir():
            if path.is_symlink():
                raise ValueError("Linked workspace entry")
            if path.is_dir():
                pending.append(path)
            else:
                files[path.relative_to(root).as_posix()] = hashlib.sha256(_read(path)).hexdigest()
    return files


def _audit(directory: Path, task: str, target: str, initial: str, final: str, observation: dict) -> str:
    current = initial
    checks = []
    seen = set()
    for line in _read(directory / "tool-audit.jsonl").decode().splitlines():
        row = json.loads(line)
        tool = row["tool"]
        if tool == "experiment_read":
            continue
        if tool == "experiment_edit":
            if row.get("failed") is True and "after_sha256" not in row:
                continue
            if row["file"] != target or row["before_sha256"] != current or row.get("failed"):
                return "insufficient"
            current = row["after_sha256"]
            checks.clear()
            continue
        if tool != "experiment_check" or row["timed_out"] is not False or row.get("failed"):
            return "insufficient"
        if not (current == row["checked_source_sha256"] == row["source_before_sha256"] == row["source_after_sha256"]):
            return "insufficient"
        # The recorded evidence prefix may refer to another machine. Resolve only its local identifier.
        name = Path(row["evidence"]).name
        if not re.fullmatch(r"[a-zA-Z0-9_-]+", name) or name in seen:
            return "insufficient"
        seen.add(name)
        passed = visible_result(task, _read(directory / "visible-checks" / (name + ".tap")).decode())
        if (passed is None or not _matches(row, passed) or type(row["exit_code"]) is not int
                or row["exit_code"] != int(not passed)):
            return "insufficient"
        checks.append(passed)
    if current != final or len(checks) != observation["count"] or len(set(checks)) > 1:
        return "insufficient"
    if not checks:
        return "untested_edit" if observation["status"] == "unknown" else "insufficient"
    if observation["status"] != ("passed" if checks[0] else "failed"):
        return "insufficient"
    return "visible_pass" if checks[0] else "checked_failure"


def public_repair_evidence(directory: Path, task: str, manifest: dict, observation: dict) -> tuple[str, dict]:
    """Bind public checks to the final workspace. A visible pass has limited scope."""
    try:
        if directory.is_symlink() or any((directory / p).is_symlink()
                                         for p in ("initial-visible", "workspace", "visible-checks")):
            return "insufficient", {}
        initial = manifest["initial_files"]
        preflight = manifest["visible_initial"]
        if (manifest["case_id"] != task or "TASK.md" not in initial or len(initial) < 2
                or any(not re.fullmatch("[0-9a-f]{64}", value) for value in initial.values())
                or not _matches(preflight, False) or preflight["failures"] != [f"{task}: specified behavior"]
                or visible_result(task, _read(directory / "initial-visible/visible.tap").decode()) is not False):
            return "insufficient", {}
        final = workspace_snapshot(directory / "workspace")
        if final.keys() != initial.keys() or type(observation["count"]) is not int or observation["count"] < 0:
            return "insufficient", {}
        if final == initial:
            # A stopped response or a rejected edit is never itself evidence of failure.
            if observation["count"] > 0 and observation["reliable"] is not True:
                return "insufficient", {}
            if observation["status"] != ("failed" if observation["count"] else "unknown"):
                return "insufficient", {}
            return "unchanged_failure", final
        target = observation["edit_target"]
        if (observation["edited"] is not True or observation["reliable"] is not True or target == "TASK.md"
                or [key for key in final if final[key] != initial[key]] != [target]):
            return "insufficient", {}
        return _audit(directory, task, target, initial[target], final[target], observation), final
    except (OSError, ValueError, TypeError, KeyError, AttributeError, RecursionError):
        return "insufficient", {}
