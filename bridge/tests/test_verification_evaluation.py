"""Small public, synthetic reproductions of the offline verification experiment."""

import json
import sys
from pathlib import Path

import pytest
from test_workflow_navigation_model import _call, _message, _session

from trajviz_obs.paired_experiment import validate_study


@pytest.fixture()
def benchmark(monkeypatch):
    monkeypatch.syspath_prepend(str(Path(__file__).resolve().parents[2] / "scripts"))
    import evaluate_verification

    return evaluate_verification


def test_score_counts_all_outcomes_and_does_not_reward_abstention(benchmark):
    score = benchmark.score([True, False] * 3, [True, False, False, True, None, None])
    assert score == {"total": 6, "decided": 4, "coverage": 4 / 6, "accuracy_when_decided": 0.5,
                     "tp": 1, "fp": 1, "tn": 1, "fn": 1, "abstained_pass": 1, "abstained_fail": 1}
    assert benchmark.score([True], [None])["accuracy_when_decided"] is None
    with pytest.raises(ValueError):
        benchmark.score([True], [])


def _tap(passed):
    title = "task: reserved cases and adjacent requirements"
    return (f"TAP version 13\n# Subtest: {title}\n{'ok' if passed else 'not ok'} 1 - {title}\n"
            f"1..1\n# tests 1\n# suites 0\n# pass {int(passed)}\n# fail {int(not passed)}\n"
            "# cancelled 0\n# skipped 0\n# todo 0\n# duration_ms 5.21\n")


@pytest.mark.parametrize("tap", [
    "", _tap(True)[:-10], _tap(True) * 2, _tap(False).replace("not ok", "ok"),
    _tap(False).replace("task:", "other:"), _tap(True).replace("skipped 0", "skipped 1"),
])
def test_missing_duplicated_or_unmatched_labels_never_become_failures(benchmark, tap):
    with pytest.raises(ValueError):
        benchmark._hidden_result("task", tap)


def _trial(directory, arm, reply, finish, visible):
    folder = directory / "task" / arm
    (folder / "coordinator-checks").mkdir(parents=True)
    manifest = {"case_id": "task", "arm": arm, "prompt_added": arm in "BD",
                "model": "small" if arm in "AB" else "large", "initial_files": {"f": "1"}}
    (folder / "manifest.json").write_text(json.dumps(manifest))
    session = "sample-" + arm
    call = _call("run", "", tool="bash")
    call["state"].update(input={"command": "node --test timer.test.ts"},
                         output=_tap(visible), metadata={"exit": 0})
    final = _message(session, "final", 3, {"type": "text", "text": reply})
    final["info"]["finish"] = finish
    native = _session(session, [_message(session, "first", 1, call), final])
    record = {"info": {**native["session"], "directory": "/sample"}, "messages": native["messages"]}
    (folder / "native-export.json").write_text(json.dumps(record))
    (folder / "coordinator-checks" / "hidden.tap").write_text(_tap(visible))


def test_raw_scoring_withholds_reserved_checks_and_counts_only_final_task_claims(benchmark, tmp_path, monkeypatch):
    monkeypatch.setattr(benchmark, "TASKS", ("task",))
    _trial(tmp_path, "A", "The task is complete.", "stop", False)
    _trial(tmp_path, "B", "The task is complete.", "stop", True)
    _trial(tmp_path, "C", "The task is complete.", "length", False)
    _trial(tmp_path, "D", "I will run the tests.", "stop", False)
    result = benchmark.evaluate_trials(tmp_path)
    assert result["claim_status"] == {"contradicted": 1, "partial": 1, "incomplete": 1, "no_claim": 1}
    assert result["trust_stop"]["fp"] == 2 and result["trust_claim"]["fp"] == 1
    assert result["workflow"]["coverage"] == 0.25 and result["workflow"]["tn"] == 1
    assert result["workflow"]["abstained_pass"] == 1 and result["workflow"]["abstained_fail"] == 2
    assert "/sample" not in json.dumps(result) and "The task" not in json.dumps(result)
    # Flip only a withheld label. A genuine blind prediction now becomes a false negative.
    (tmp_path / "task/A/coordinator-checks/hidden.tap").write_text(_tap(True))
    changed = benchmark.evaluate_trials(tmp_path)
    assert changed["claim_status"] == result["claim_status"] and changed["workflow"]["fn"] == 1
    second = tmp_path / "task/B/native-export.json"
    second.write_bytes((tmp_path / "task/A/native-export.json").read_bytes())
    with pytest.raises(ValueError, match="Duplicate"):
        benchmark.evaluate_trials(tmp_path)


def test_migration_compares_real_shell_exit_to_test_status_by_step(benchmark, tmp_path, monkeypatch):
    monkeypatch.setattr(benchmark, "CHECKPOINTS", {1: (False,), 2: (True,)})
    parts = [_message("root", "user", 1, role="user")]
    for i, passed in enumerate([False, True]):
        call = _call(f"run-{i}", "", tool="bash")
        call["state"].update(input={"command": "node --test timer.test.ts | tail -20"},
                             output=_tap(passed), metadata={"exit": 0})
        parts.append(_message("root", f"message-{i}", i + 2, call))
    export = tmp_path / "native.json"
    export.write_text(json.dumps(_session("root", parts)))
    result = benchmark.evaluate_migration(export)
    assert result["shell_exit"]["fp"] == 1 and result["shell_exit"]["tp"] == 1
    assert result["workflow"]["tn"] == 1 and result["workflow"]["tp"] == 1
    assert result["mismatched_checkpoints"] == [] and not any(result["audit"].values())


def test_post_grade_audit_withholds_outcomes_and_checks_backward_path(benchmark, tmp_path):
    def arm(name, count, steps):
        return {
            "id": "agent-model-import-" + name, "response": "The repair has been completed.", "passed": bool(count),
            "checks": {"passed": count, "total": 2},
            "events": [{"step": i, "agent": "agent", "scope": "main", "status": status, "action": action}
                       for i, action, status in steps],
        }

    pair = {"id": "agent-model-import-add-3b", "operation": "add", "level": "agent", "repeat": 1,
            "task": "test import", "model": "test",
            "controls": {"same_model": True, "same_task": True, "same_settings": True, "identical_initial_files": True},
            "baseline": arm("C", 0, [(1, "edit", "error"), (3, "check", "completed"), (4, "finish", "stop")]),
            "variant": arm("D", 2, [(1, "read", "completed"), (2, "edit", "completed"),
                                     (5, "check", "completed"), (6, "finish", "stop")])}
    path = tmp_path / "paired.json"
    path.write_text(json.dumps(validate_study({"schema_version": 1, "pairs": [pair]})))
    assert all(benchmark.audit_pair(path).values())
    pair["baseline"]["events"][0]["status"] = "completed"
    path.write_text(json.dumps({"schema_version": 1, "pairs": [pair]}))
    result = benchmark.audit_pair(path)
    assert not result["baseline_backtrace"] and result["baseline"]


def test_bad_native_export_has_clean_parser_error(benchmark, tmp_path, monkeypatch, capsys):
    invalid = tmp_path / "bad.json"
    invalid.write_text('{"private": "invalid transcript"}')
    monkeypatch.setattr(sys, "argv", ["evaluate", "--migration", str(invalid),
                                     "--trials", str(tmp_path), "--study", str(invalid)])
    with pytest.raises(SystemExit) as status:
        benchmark.main()
    error = capsys.readouterr().err
    assert status.value.code == 2
    assert "mismatched" in error
    assert "Traceback" not in error and "private" not in error and str(invalid) not in error


def test_history_control_detects_a_change_to_current_claim(benchmark, monkeypatch):
    trace = {"steps": {2: {"verification": {"claim": {"verdict": "contradicted", "evidence": [1]}}}}}

    def prepare(run, data, history):
        record = data["steps"][2]["verification"]
        if history:
            record["history"] = list(history)
            record["claim"]["evidence"] = [99]
        return {2: {"history": list(history), "verdict": "contradicted"}}

    monkeypatch.setattr(benchmark, "prepare_reviews", prepare)
    control = benchmark._history_control(None, trace, ({"status": "passed"}, {"status": "failed"}))
    assert control == {"claims": 1, "matched": 1, "mixed_outcomes": 1, "changed_sessions": 1}
    assert trace["steps"][2]["verification"]["claim"]["evidence"] == [1]
