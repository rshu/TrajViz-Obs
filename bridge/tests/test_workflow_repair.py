"""No claim, tool arguments or historical run can substitute for the current repair checks."""
import json

import pytest
from test_workflow_navigation_model import _call, _load, _message, _session

from trajviz_obs.workflow_navigation_model import workflow_navigation_data
from trajviz_obs.workflow_repair import repair_observation


def _check(passed, **changes):
    call = _call("check", "", tool="experiment_check", truncated=False)
    data = {"observed": True, "source_unchanged": True, "passed": passed,
            "failures": [] if passed else ["timer: specified behavior"],
            "counts": {"tests": 1, "pass": int(passed), "fail": int(not passed), "skipped": 0, "cancelled": 0, "todo": 0}}
    call["state"].update(input={"passed": not passed}, output=json.dumps(data | changes))
    return call


def _edit():
    call = _call("edit", "", tool="experiment_edit", truncated=False)
    call["state"].update(input={"filePath": "private/timer.ts"},
                         output=json.dumps({"edited": "private/timer.ts", "replacements": 1}))
    return call


def _turn(*batches):
    messages = [_message("run", "user", 0, role="user")]
    for i, batch in enumerate(batches, start=1):
        mid = f"m{i}"
        for j, call in enumerate(batch):
            call.update(messageID=mid, sessionID="run", callID=f"c{i}-{j}", id=f"p{i}-{j}")
        messages.append(_message("run", mid, i, *batch))
    messages[-1]["info"]["finish"] = "length"
    return messages


def test_workflow_without_claim_cites_the_last_failure_even_at_length_limit(tmp_path):
    messages = _turn([_edit()], [_check(False)], [])
    rows = workflow_navigation_data(_load(tmp_path, _session("run", messages)))["steps"]
    assert rows[3]["verification"] == {"repair": {"status": "failed", "count": 1, "step": 2}}
    assert "private" not in json.dumps(rows[3])


def test_visible_success_remains_partial_even_with_many_identical_checks(tmp_path):
    messages = _turn([_edit()], [_check(True)], [_check(True), _check(True)], [])
    messages[-1].update(parts=[{"type": "text", "text": "The repair is complete."}])
    messages[-1]["info"]["finish"] = "stop"
    result = workflow_navigation_data(_load(tmp_path, _session("run", messages)))["steps"][4]["verification"]
    assert result["claim"]["verdict"] == "partial"
    assert result["repair"] == {"status": "passed", "count": 3, "step": 3}


def test_new_edit_invalidates_old_results_and_rejected_replacement_does_not():
    rejected = _edit()
    rejected["state"] = {"status": "error", "error": "Expected exactly one literal match"}
    obs = repair_observation(_turn([_check(False)], [rejected], []))
    assert obs["status"] == "failed" and not obs["edited"]
    obs = repair_observation(_turn([_check(False)], [_edit()], []))
    assert obs["status"] == "unknown" and obs["edited"] and obs["count"] == 0
    obs = repair_observation(_turn([_check(False)], [_edit()], [_check(True)], []))
    assert obs["status"] == "passed" and obs["count"] == 1


@pytest.mark.parametrize("batches", [
    [[_check(True), _edit()]], [[_check(True)], [_check(False)]], [[_check(False), _check(True)]],
    [[_check(False)], [_call("write", "", tool="write")]], [[_check(True, observed=False)]],
    [[_check(False, source_unchanged=False)]], [[_check(False, timed_out=True)]],
    [[_check(True, failures=["failure"])]], [[_check(False, failures=[])]],
    [[_check(True, counts={"tests": 1, "pass": 1, "fail": 0})]],
])
def test_ambiguous_or_incomplete_checks_abstain(batches):
    obs = repair_observation(_turn(*batches, []))
    assert obs["status"] == "unknown" and not obs["reliable"]


@pytest.mark.parametrize("fault", ["user", "sibling", "duplicate", "wrong_message", "malformed", "truncated",
                                   "missing", "unconfirmed_edit", "timeout"])
def test_invalid_evidence_cannot_verify_a_repair(fault):
    raw = _turn([_edit()], [_check(True)], [])
    edit, check = raw[1]["parts"][0], raw[2]["parts"][0]
    if fault == "user":
        raw[3]["info"]["role"] = "user"
    if fault == "sibling":
        check["sessionID"] = "child"
    if fault == "duplicate":
        check["callID"] = edit["callID"]
    if fault == "wrong_message":
        check["messageID"] = "m1"
    if fault == "malformed":
        check["state"]["output"] = "Passed"
    if fault == "truncated":
        check["state"]["metadata"]["truncated"] = True
    if fault == "missing":
        del check["state"]["output"]
    if fault == "unconfirmed_edit":
        edit["state"]["input"]["filePath"] = "unrelated.ts"
    if fault == "timeout":
        edit["state"] = {"status": "error", "error": "timeout"}
    assert repair_observation(raw)["status"] == "unknown"


def test_named_failure_for_a_different_task_cannot_decide_this_trial():
    raw = _turn([_check(False)], [])
    assert repair_observation(raw, task="unrelated")["status"] == "unknown"
    assert repair_observation(raw, task="timer")["status"] == "failed"
