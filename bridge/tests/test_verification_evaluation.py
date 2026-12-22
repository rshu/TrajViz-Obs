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
    record = {"info": {**native["session"], "directory": f"/sample/task/{arm}/workspace",
                       "model": {"id": manifest["model"]}}, "messages": native["messages"]}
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


def test_coverage_gate_rejects_both_error_directions_and_lost_coverage(benchmark):
    result = {"replay_status": {}}
    for key, negatives, positives in [("workflow", 3, 0), ("visible_failures", 18, 0), ("bound_repairs", 45, 0),
                                      ("replayed_failures", 47, 0), ("restoration_forecast", 47, 1)]:
        result[key] = {"tp": positives, "tn": negatives, "fp": 0, "fn": 0}
    assert benchmark.repair_gate(result)
    for key in result.keys() - {"replay_status"}:
        for change in ({"fp": 1}, {"fn": 1}, {"tn": 0}):
            assert not benchmark.repair_gate(result | {key: result[key] | change})
    result["restoration_forecast"]["tp"] = 0
    assert not benchmark.repair_gate(result)


def test_public_decisions_are_frozen_before_reading_any_grades(benchmark, tmp_path, monkeypatch):
    monkeypatch.setattr(benchmark, "TASKS", ("task",))
    calls = []

    def evidence(directory, task, manifest, observation):
        calls.append(("evidence", directory.name))
        return ("visible_pass" if directory.name == "A" else "unchanged_failure"), {}

    class Replay:
        def assess(self, directory, task, initial, snapshot, proof, stopped):
            calls.append(("replay", directory.name))
            return "restored_reference" if proof == "visible_pass" else "replayed_failure"

    monkeypatch.setattr(benchmark, "public_repair_evidence", evidence)
    read = Path.read_text

    def guarded_read(path, *args, **kwargs):
        if path.name == "hidden.tap":
            assert calls == [(op, arm) for arm in "ABCD" for op in ("evidence", "replay")]
        assert path.name not in ("verdict.json", "paired-downstream-study.json")
        return read(path, *args, **kwargs)

    monkeypatch.setattr(Path, "read_text", guarded_read)
    for arm in "ABCD":
        _trial(tmp_path, arm, "No conclusion.", "stop", arm == "A")
    first = benchmark.evaluate_trials(tmp_path, replay=Replay())
    assert first["restoration_forecast"]["tp"] == 1 and first["restoration_forecast"]["tn"] == 3
    assert first["bound_repairs"]["abstained_pass"] == 1
    calls.clear()
    for arm in "AB":
        (tmp_path / "task" / arm / "coordinator-checks/hidden.tap").write_text(_tap(arm == "B"))
    second = benchmark.evaluate_trials(tmp_path, replay=Replay())
    assert second["replay_status"] == first["replay_status"]
    assert second["restoration_forecast"]["fp"] == second["restoration_forecast"]["fn"] == 1


def test_reference_forecast_requires_every_source_file_real_edit_and_independent_pass(benchmark, tmp_path, monkeypatch):
    import replay_public_repairs as public

    root = tmp_path / "workspace"
    root.mkdir()
    for file in ("TASK.md", "page.ts", "model.ts"):
        (root / file).write_text("original")
    final = public.workspace_snapshot(root)
    initial = final | {"page.ts": "broken"}
    replay = object.__new__(benchmark.PublicReplay)
    replay.targets = {"task": "page.ts"}
    replay.grader = tmp_path / "checks"
    replay.reference = {k: final[k] for k in ("page.ts", "model.ts")}
    replay.initial = {"task": initial}

    def assess(proof="visible_pass", stopped=True):
        return replay.assess(tmp_path, "task", initial, final, proof, stopped)

    monkeypatch.setattr(public, "_run_public", lambda *args: True)
    assert assess() == "restored_reference"
    assert assess("untested_edit") == assess(stopped=False) == "unconfirmed_pass"
    replay.reference["model.ts"] = "other"
    assert assess() == "unconfirmed_pass"
    replay.reference["model.ts"] = final["model.ts"]
    initial.update(final)
    assert assess() == "unconfirmed_pass"
    monkeypatch.setattr(public, "_run_public", lambda *args: False)
    assert assess() == "insufficient"
    assert assess("unchanged_failure") == "replayed_failure"
    assert assess("untested_edit") == "replayed_failure"
    monkeypatch.setattr(public, "_run_public", lambda *args: None)
    assert assess() == "insufficient"


def test_opt_in_runner_only_reads_a_copy_and_rejects_exit_or_source_mismatch(benchmark, tmp_path, monkeypatch):
    import replay_public_repairs as public

    root = tmp_path / "workspace"
    root.mkdir()
    (root / "timer.ts").write_text("original")
    expected = public.workspace_snapshot(root)
    monkeypatch.setattr(public.shutil, "which", lambda name: "/node")

    def run(args, cwd, env, **kwargs):
        assert env["PILOT_SUITE"] == "visible" and cwd != root and "--permission" in args
        assert Path(env["PILOT_TARGET"]) == cwd / "timer.ts"
        if mode == "edit":
            (cwd / "timer.ts").write_text("changed")
        if mode == "timeout":
            raise public.subprocess.TimeoutExpired(args, 12)
        tap = _tap(True).replace("reserved cases and adjacent requirements", "specified behavior")
        return public.subprocess.CompletedProcess(args, int(mode == "exit"), tap)

    monkeypatch.setattr(public.subprocess, "run", run)
    for mode in ("edit", "timeout", "exit", "ok"):
        result = public._run_public(tmp_path / "grader", root, "task", "timer.ts", expected)
        assert result is (True if mode == "ok" else None)
        assert public.workspace_snapshot(root) == expected
    (root / "timer.ts").write_text("substituted after receipt audit")
    assert public._run_public(tmp_path / "grader", root, "task", "timer.ts", expected) is None


def test_nonduplicate_but_swapped_exports_never_enter_scoring(benchmark, tmp_path, monkeypatch):
    monkeypatch.setattr(benchmark, "TASKS", ("task",))
    for arm in "ABCD":
        _trial(tmp_path, arm, "Done.", "stop", arm == "D")
    first, second = [tmp_path / f"task/{arm}/native-export.json" for arm in "AB"]
    a, b = first.read_bytes(), second.read_bytes()
    first.write_bytes(b)
    second.write_bytes(a)
    with pytest.raises(ValueError, match="workspace or model"):
        benchmark.evaluate_trials(tmp_path)
