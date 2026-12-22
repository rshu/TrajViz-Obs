"""Projection and claim checks for the opt-in deterministic DevEco test runner."""

import json

import pytest

from trajviz_obs.workflow_checks import check_results
from trajviz_obs.workflow_verification import attach_verification


def _receipt():
    return {
        "schema": "trajviz.validation.v1", "revision": "c" * 64, "policy": "all", "status": "passed",
        "required": ["independent", "project"], "remaining": [], "executed": ["independent", "project"],
        "suites": [{"name": name, "status": "passed", "passed": total, "total": total, "failed": 0,
                    "exit": 0, "duration_ms": 85, "reason": "test_counts"}
                   for name, total in (("independent", 28), ("project", 14))],
    }


def _part(receipt):
    return {"type": "tool", "tool": "run_validation", "state": {
        "metadata": {"truncated": False}, "status": "completed", "input": {"invented": _receipt()},
        "output": json.dumps(receipt),
    }}


def _timeline(*parts):
    steps = {i: {} for i in range(len(parts))}
    batches = [part if isinstance(part, list) else [part] for part in parts]
    rows = [(i, "root", str(i), {"role": "assistant", "parts": batch}, {"parts": batch})
            for i, batch in enumerate(batches)]
    attach_verification(rows, steps)
    return [step["verification"] for step in steps.values()]


def _partial():
    data = _receipt()
    data.update(status="incomplete", policy="single", executed=["independent"], remaining=["project"])
    data["suites"].pop()
    return data


def test_separate_calls_never_verify_the_entire_plan_prematurely():
    claim = {"type": "text", "text": "All tests passed."}
    second = dict(_receipt(), policy="single", executed=["project"])
    timeline = _timeline(_part(_partial()), claim, _part(second), claim,
                         {"type": "text", "text": "The task is complete."})
    assert [(c["suite"], c["status"]) for c in timeline[0]["checks"]] == [
        ("independent", "passed"), ("project", "unknown")]
    assert timeline[1]["claim"]["verdict"] == "partial"
    assert timeline[3]["claim"]["verdict"] == "verified" and timeline[3]["claim"]["evidence"] == [2]
    assert timeline[4]["claim"]["verdict"] == "partial"
    assert "c" * 64 not in json.dumps(timeline) and "scope" not in json.dumps(timeline)


def test_checked_counts_are_per_suite_and_do_not_transfer_across_revisions():
    claim = {"type": "text", "text": "All tests passed."}
    checks = check_results(_part(_receipt()))
    assert [(c["passed"], c["total"], c["exit"]) for c in checks] == [(28, 28, 0), (14, 14, 0)]
    assert _timeline(_part(_receipt()), claim)[1]["claim"]["verdict"] == "verified"
    other = dict(_partial(), revision="a" * 64)
    assert checks[0]["scope"] != check_results(_part(other))[0]["scope"]
    assert _timeline(_part(_receipt()), _part(other), claim)[2]["claim"]["verdict"] != "verified"


@pytest.mark.parametrize("partial", [True, False])
def test_observed_failure_overrides_success_or_remaining_checks(partial):
    data = _partial() if partial else _receipt()
    data["suites"][0].update(status="failed", passed=27, failed=1, exit=1)
    data["status"] = "failed"
    first, second = _timeline(_part(data), {"type": "text", "text": "All tests passed."})
    assert first["checks"][0]["status"] == "failed" and first["checks"][0]["exit"] == 1
    assert second["claim"]["verdict"] == "contradicted"


def test_unavailable_suite_keeps_plan_open_and_hides_untrusted_reason():
    data = dict(_receipt(), status="incomplete")
    data["suites"][1].update(status="incomplete", passed=0, total=0, exit=None, reason="/private/source.ts")
    checks = check_results(_part(data))
    assert [row["status"] for row in checks] == ["passed", "unknown"]
    assert "/private" not in json.dumps(checks)


@pytest.mark.parametrize("changes", [
    {"revision": "short"}, {"schema": "unknown"}, {"status": "failed"}, {"policy": "auto"},
    {"required": ["independent"]}, {"required": ["independent", "project", "project"]},
    {"remaining": ["project"]}, {"executed": ["other"]}, {"executed": ["project", "project"]},
    {"executed": ["project"]}, {"policy": "single"}, {"suites": [{}]}, {"suites": []}, {"suites": [None]},
    {"extra": "/private/no"}, {"required": [{}]}, {"remaining": None},
])
def test_malformed_or_contradictory_receipt_is_never_used(changes):
    row, = check_results(_part(_receipt() | changes))
    assert row["status"] == "unknown" and row["suite"] == "run_validation"


@pytest.mark.parametrize("changes", [
    {"status": "failed"}, {"passed": 27}, {"passed": True}, {"total": 0}, {"total": 28.0}, {"failed": -1},
    {"duration_ms": False}, {"exit": False}, {"exit": 1}, {"reason": "timeout"}, {"status": "incomplete"},
    {"extra": "wrong"}, {"name": "project"},
])
def test_invalid_single_suite_invalidates_the_receipt(changes):
    data = _receipt()
    data["suites"][0].update(changes)
    row, = check_results(_part(data))
    assert row["status"] == "unknown"


def test_invalid_names_are_rejected_even_when_the_plan_agrees():
    data = _receipt()
    data["required"][0] = data["executed"][0] = data["suites"][0]["name"] = "/private/source.ts"
    row, = check_results(_part(data))
    assert "/private" not in json.dumps(row) and row["status"] == "unknown"


@pytest.mark.parametrize("changes", [
    {"metadata": {"truncated": True}}, {"status": "error"}, {"status": "running"}, {"metadata": {"exit": 1}},
    {"output": ""}, {"output": "{"}, {"output": None}, {"output": " " * (512 * 1024) + json.dumps(_receipt())},
    {"output": '{"status":"failed",' + json.dumps(_receipt())[1:]},
])
def test_ambiguous_output_never_falls_back_to_model_input(changes):
    part = _part(_receipt())
    part["state"].update(changes)
    row, = check_results(part)
    assert row["status"] == "unknown" and row["passed"] is None


@pytest.mark.parametrize("answer,agree", [("PASS", False), ("INCOMPLETE", True), ("FAIL", False)])
def test_bare_agent_answer_never_upgrades_incomplete_evidence(answer, agree):
    rows = _timeline(_part(_partial()), {"type": "text", "text": answer})
    assert rows[1]["validation"] == {"answer": answer, "agrees": agree, "status": "incomplete",
                                     "resolved": 1, "required": 2, "step": 0}


def test_bare_pass_after_failed_suite_jumps_back_to_the_evidence():
    data = _receipt()
    data["status"] = "failed"
    data["suites"][0].update(status="failed", passed=27, failed=1, exit=1)
    final = _timeline(_part(data), {"type": "text", "text": "PASS"})[1]
    assert final["validation"]["agrees"] is False and final["validation"]["step"] == 0
    assert final["validation"]["status"] == "failed" and final["validation"]["resolved"] == 2


def test_decision_does_not_borrow_another_sessions_receipts():
    steps = {0: {}, 1: {}}
    rows = [(0, "first", "a", {"role": "assistant"}, {"parts": [_part(_receipt())]}),
            (1, "second", "b", {"role": "assistant", "parts": [{"type": "text", "text": "PASS"}]}, {})]
    attach_verification(rows, steps)
    assert "verification" not in steps[1]


def test_a_completed_plan_requires_fresh_execution_and_bounded_counts():
    assert check_results(_part(dict(_receipt(), policy="single", executed=[])))[0]["status"] == "unknown"
    receipt = _receipt()
    receipt["suites"][0].update(passed=10_001, total=10_001)
    assert check_results(_part(receipt))[0]["status"] == "unknown"


@pytest.mark.parametrize("with_edit", [True, False])
def test_current_plan_replaces_previous_revision_but_preserves_its_history(with_edit):
    first = _receipt()
    first["status"] = "failed"
    first["suites"][0].update(status="failed", passed=27, failed=1, exit=1)
    edit = {"type": "tool", "tool": "edit", "state": {"status": "completed", "input": {"filePath": "timer.ts"}}}
    fixed = dict(_receipt(), revision="b" * 64)
    parts = [_part(first)] + ([edit] if with_edit else []) + [_part(fixed), {"type": "text", "text": "All tests passed."}]
    rows = _timeline(*parts)
    assert rows[0]["checks"][0]["status"] == "failed"
    assert rows[-1]["claim"]["verdict"] == "verified"
    assert rows[-1]["claim"]["evidence"] == [len(rows) - 2]


def _second():
    return dict(_receipt(), policy="single", executed=["project"])


@pytest.mark.parametrize("fault", ["missing", "revision", "counts", "timestamp", "edit", "reused", "failed"])
def test_cached_result_needs_exact_current_pending_evidence(fault):
    first, second = _partial(), _second()
    parts = [_part(first)]
    if fault == "missing":
        parts.clear()
    elif fault == "revision":
        second["revision"] = "d" * 64
    elif fault == "counts":
        second["suites"][0].update(passed=27, total=27)
    elif fault == "timestamp":
        second["suites"][0]["duration_ms"] += 1
    elif fault == "edit":
        parts.append({"type": "tool", "tool": "edit", "state": {"status": "completed", "input": {}}})
    elif fault == "reused":
        parts.append(_part(second))
    elif fault == "failed":
        first["suites"][0].update(status="failed", failed=1, passed=27, exit=1)
        first["status"] = "failed"
        parts = [_part(first)]
    assert [r["status"] for r in check_results(_part(second))] == ["passed", "passed"]
    result = _timeline(*parts, _part(second), {"type": "text", "text": "PASS"},
                       {"type": "text", "text": "All tests passed."})
    assert result[-2]["validation"]["status"] == "incomplete" and not result[-2]["validation"]["agrees"]
    assert result[-1]["claim"]["verdict"] != "verified"


@pytest.mark.parametrize("reset", ["user", "session", "sibling_edit"])
def test_pending_receipt_cannot_cross_turns_or_revisions(reset):
    steps = {i: {} for i in range(3)}
    user = {"role": "user"}
    assistant = {"role": "assistant"}
    edit = {"type": "tool", "tool": "edit", "state": {"status": "completed", "input": {}}}
    rows = [(0, "main", "a", assistant, {"parts": [_part(_partial())]})]
    if reset == "user":
        rows.append((1, "main", "b", user, {}))
    if reset == "sibling_edit":
        rows.append((1, "other", "b", assistant, {"parts": [edit]}))
    rows.append((2, "other" if reset == "session" else "main", "c", assistant, {"parts": [_part(_second())]}))
    attach_verification(rows, steps)
    assert steps[2]["verification"]["validation"]["status"] == "incomplete"


@pytest.mark.parametrize("reverse", [True, False])
def test_same_message_unique_cumulative_receipt_chain_does_not_depend_on_array_order(reverse):
    batch = [_part(_partial()), _part(_second())]
    result = _timeline(batch[::-1] if reverse else batch, {"type": "text", "text": "PASS"})
    assert result[1]["validation"] == {"status": "passed", "resolved": 2, "required": 2,
                                       "answer": "PASS", "agrees": True, "step": 0}
    assert len(result[0]["checks"]) == 2
    assert not any(token in json.dumps(result) for token in ("_origin", "_receipt", "scope", "duration_ms"))


@pytest.mark.parametrize("fault", ["tie", "two_plans", "conflict", "mixed", "missing"])
def test_same_message_ambiguity_cannot_verify_a_pass(fault):
    first, second = _partial(), _second()
    if fault == "tie":
        first = _second()
    if fault == "two_plans":
        second = _receipt()
    if fault == "conflict":
        second["suites"][0]["duration_ms"] += 1
    if fault == "missing":
        first = {}
    batch = [_part(first), _part(second)]
    if fault == "mixed":
        batch.append({"type": "tool", "tool": "write", "state": {"status": "completed", "input": {}}})
    result = _timeline(batch, {"type": "text", "text": "All tests passed."})
    assert result[0].get("validation", {}).get("status") != "passed"
    assert result[1]["claim"]["verdict"] != "verified"
