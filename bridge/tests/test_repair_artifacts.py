"""Synthetic offline fixtures. Neither the task text nor final grades supply evidence."""
import hashlib
import json

import pytest

from trajviz_obs.repair_artifacts import public_repair_evidence, visible_result, workspace_snapshot


def _tap(passed):
    title = "timer: specified behavior"
    details = "" if passed else "  ---\n  failureType: 'testCodeFailure'\n  code: 'ERR_ASSERTION'\n  ...\n"
    return (f"TAP version 13\n# Subtest: {title}\n{'ok' if passed else 'not ok'} 1 - {title}\n{details}"
            f"1..1\n# tests 1\n# suites 0\n# pass {int(passed)}\n# fail {int(not passed)}\n"
            "# cancelled 0\n# skipped 0\n# todo 0\n# duration_ms 5.21\n")


def _result(passed):
    counts = {"tests": 1, "pass": int(passed), "fail": int(not passed), "cancelled": 0, "skipped": 0, "todo": 0}
    return {"observed": True, "passed": passed, "counts": counts}


def _digest(text):
    return hashlib.sha256(text.encode()).hexdigest()


@pytest.fixture
def manifest(tmp_path):
    initial = {"TASK.md": "Task completed!", "timer.ts": "broken", "helper.ts": "other"}
    for name in ("workspace", "initial-visible", "visible-checks"):
        (tmp_path / name).mkdir()
    for name, text in initial.items():
        (tmp_path / "workspace" / name).write_text(text)
    (tmp_path / "initial-visible/visible.tap").write_text(_tap(False))
    return {"case_id": "timer", "initial_files": {name: _digest(text) for name, text in initial.items()},
            "visible_initial": {**_result(False), "failures": ["timer: specified behavior"]}}


def _edit(root, *results):
    (root / "workspace/timer.ts").write_text("changed")
    final = _digest("changed")
    rows = [{"tool": "experiment_edit", "file": "timer.ts", "before_sha256": _digest("broken"), "after_sha256": final}]
    for i, passed in enumerate(results):
        (root / f"visible-checks/result-{i}.tap").write_text(_tap(passed))
        rows.append({"tool": "experiment_check", **_result(passed), "timed_out": False, "exit_code": int(not passed),
                     "source_before_sha256": final, "source_after_sha256": final, "checked_source_sha256": final,
                     "evidence": f"/unavailable/visible-checks/result-{i}"})
    _audit(root, rows)
    state = "unknown" if not results else "passed" if results[-1] else "failed"
    return {"status": state, "count": len(results), "edited": True, "edit_target": "timer.ts", "reliable": True}, rows


def _audit(root, rows):
    (root / "tool-audit.jsonl").write_text("\n".join(map(json.dumps, rows)))


@pytest.mark.parametrize("tap", [
    _tap(False).replace("ERR_ASSERTION", "ERR_ACCESS_DENIED"),
    _tap(False).replace("testCodeFailure", "testTimeoutFailure"),
    "", _tap(True)[:-10], _tap(True) * 2, _tap(False).replace("not ok", "ok"),
    _tap(False).replace("timer:", "other:"), _tap(True).replace("skipped 0", "skipped 1"),
    _tap(False).replace("1..1", "Bail out!\n1..1"), _tap(True).replace("1..1", "ok 2 - other test\n1..1"),
])
def test_wrong_missing_or_inconsistent_public_check(tap):
    assert visible_result("timer", tap) is None


def test_preflight_is_bound_to_the_whole_workspace(tmp_path, manifest):
    missing_reply = {"status": "unknown", "count": 0, "edited": False, "edit_target": None, "reliable": False}
    assert public_repair_evidence(tmp_path, "timer", manifest, missing_reply)[0] == "unchanged_failure"
    for status in ("unknown", "passed", "failed"):
        conflict = dict(missing_reply, status=status, count=1)
        assert public_repair_evidence(tmp_path, "timer", manifest, conflict)[0] == "insufficient"
    (tmp_path / "workspace/helper.ts").write_text("changed")
    assert public_repair_evidence(tmp_path, "timer", manifest, missing_reply)[0] == "insufficient"


@pytest.mark.parametrize(("results", "expected"), [
    ([], "untested_edit"), ([True], "visible_pass"), ([False], "checked_failure"),
    ([False, False], "checked_failure"), ([False, True], "insufficient"),
])
def test_changed_source_requires_consistent_fresh_results(tmp_path, manifest, results, expected):
    observation, _ = _edit(tmp_path, *results)
    assert public_repair_evidence(tmp_path, "timer", manifest, observation)[0] == expected


@pytest.mark.parametrize("field,value", [
    ("timed_out", True), ("observed", False), ("exit_code", 1), ("exit_code", False),
    ("source_before_sha256", _digest("broken")), ("source_after_sha256", _digest("broken")),
    ("checked_source_sha256", _digest("broken")), ("evidence", "../../another-trial"),
])
def test_stale_or_incomplete_check_receipt_abstains(tmp_path, manifest, field, value):
    observation, rows = _edit(tmp_path, True)
    rows[1][field] = value
    _audit(tmp_path, rows)
    assert public_repair_evidence(tmp_path, "timer", manifest, observation)[0] == "insufficient"


def test_public_evidence_must_agree_with_trace_and_edit_history(tmp_path, manifest):
    observation, rows = _edit(tmp_path, True)
    for override in ({"status": "failed"}, {"count": 2}, {"reliable": False}, {"edit_target": "other.ts"}):
        assert public_repair_evidence(tmp_path, "timer", manifest, observation | override)[0] == "insufficient"
    _audit(tmp_path, rows + rows[1:])
    assert public_repair_evidence(tmp_path, "timer", manifest, dict(observation, count=2))[0] == "insufficient"
    _audit(tmp_path, rows[1:] + rows[:1])
    assert public_repair_evidence(tmp_path, "timer", manifest, observation)[0] == "insufficient"


@pytest.mark.parametrize("path", [
    "workspace/helper.ts", "initial-visible/visible.tap", "visible-checks/result-0.tap", "tool-audit.jsonl",
])
def test_missing_or_linked_file_abstains(tmp_path, manifest, path):
    observation, _ = _edit(tmp_path, True)
    entry = tmp_path / path
    other = tmp_path / "elsewhere"
    entry.rename(other)
    assert public_repair_evidence(tmp_path, "timer", manifest, observation)[0] == "insufficient"
    entry.symlink_to(other)
    assert public_repair_evidence(tmp_path, "timer", manifest, observation)[0] == "insufficient"


def test_replay_snapshot_rejects_linked_root(tmp_path, manifest):
    root = tmp_path / "workspace"
    assert workspace_snapshot(root) == manifest["initial_files"]
    linked = tmp_path / "linked"
    linked.symlink_to(root, target_is_directory=True)
    with pytest.raises(ValueError, match="Linked workspace root"):
        workspace_snapshot(linked)
