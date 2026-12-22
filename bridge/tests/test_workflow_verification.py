"""Replay representative migration scenarios using synthetic DevEco records."""
from __future__ import annotations

import json

import pytest
from test_workflow_navigation_model import _call, _load, _message, _session

from trajviz_obs.workflow_navigation_model import workflow_navigation_data
from trajviz_obs.workflow_verification import extract_claim


def _check(call, passed, *, total=28, suite="timer.test.mjs", directory="/private/project"):
    tool = _call(call, "", tool="bash")
    tool["state"].update(
        input={"command": f"cd {directory} && node --test {suite} 2>&1 | tail -40"},
        output=f"ℹ tests {total}\nℹ pass {passed}\nℹ fail {total - passed}\n",
        metadata={"exit": 0},
    )
    return tool


def _edit(call, target="CountdownModel.ts"):
    tool = _call(call, "", tool="edit")
    tool["state"]["input"] = {"filePath": "/private/project/" + target, "newString": "secret patch text"}
    return tool


def _say(text):
    return {"type": "text", "text": text}


def _replay(tmp_path, *records):
    messages = [_message("root", "message-" + str(i), i + 1, *parts) for i, parts in enumerate(records)]
    run = _load(tmp_path, _session("root", messages))
    steps = workflow_navigation_data(run)["steps"]
    return [step.get("verification", {}) for step in steps.values()]


@pytest.mark.parametrize(("text", "kind"), [
    ("The repair has been completed.", "task"),
    ("The task has been marked as passed.", "task"),
    ("All checks passed. The task of repairing the page has been successfully completed.", "task"),
    ("Model fix verified. Now checking compilation.", "test"),
    ("All tests passed.", "test"),
    ("测试全部通过。", "test"),
    ("构建成功。", "build"),
    ("迁移已完成。", "task"),
    ("I updated Index.ets.", "edit"),
])
def test_extract_positive_claim(text, kind):
    assert extract_claim(text)["kind"] == kind


@pytest.mark.parametrize("text", [
    "The task is almost complete.", "Tests passed except one.", "The task is 80% complete.",
    "No tests passed.", "Tests aren't passing.", "The task wasn’t completed.",
    "I will verify when the tests pass.", "I have not completed the repair.", "Tests failed.",
    "Can we tell whether the task is complete?", "If tests pass, the task is done.", "The report said tests passed.",
    "任务尚未完成。", "检查是否通过？", "如果测试通过，就提交。", "测试未通过。",
    "\x60\x60\x60text\nAll tests passed.\n\x60\x60\x60", "> The task is complete.", '“Tests passed.”',
    r'Output: {\"counts\": {\"tests\": 1, \"pass\": 0, \"fail\": 1}}', None, 42,
])
def test_ignore_plans_negations_output_and_quotes(text):
    assert extract_claim(text) is None


def test_failure_fix_rerun_claim_and_late_edit_are_separate(tmp_path):
    timeline = _replay(
        tmp_path,
        [_check("first", 27)],
        [_say("All tests passed.")],
        [_edit("repair")],
        [_say("All tests passed."), _check("second", 28)],
        [_say("All tests passed.")],
        [_say("The repair has been completed.")],
        [_edit("change")],
        [_say("Tests passed.")],
    )
    first = timeline[0]["checks"][0]
    assert first["status"] == "failed" and first["exit"] == 0
    assert first["recovery"] == 3 and timeline[3]["checks"][0]["recovers"] == 0
    assert "scope" not in first and "/private" not in json.dumps(timeline) and "secret" not in json.dumps(timeline)
    assert [(event["claim"]["verdict"], event["claim"]["evidence"]) for event in timeline if "claim" in event] == [
        ("contradicted", [0]), ("stale", [0]), ("verified", [3]), ("partial", [3]), ("stale", [3])
    ]


def test_rerun_after_assertion_change_is_flagged_not_silently_recovered(tmp_path):
    first, changed, last = _replay(
        tmp_path, [_check("one", 27)], [_edit("change", "timer.test.mjs")], [_check("two", 28)]
    )
    assert changed["test_edit"]
    assert first["checks"][0]["rerun"] == 2 and last["checks"][0]["changed_tests"]
    assert "recovery" not in first["checks"][0]


def test_different_scope_and_different_test_counts(tmp_path):
    events = _replay(
        tmp_path, [_check("one", 27)], [_check("two", 28, directory="/second/project")],
        [_say("Tests passed.")], [_check("three", 27, total=27)],
    )
    assert events[2]["claim"]["verdict"] == "contradicted"
    assert events[0]["checks"][0]["rerun"] == 3
    assert "recovers" not in events[1]["checks"][0]
    assert events[3]["checks"][0]["changed_tests"]


def test_unrelated_suite_change_preserves_matched_recovery(tmp_path):
    first, _, last = _replay(
        tmp_path, [_check("one", 27)], [_edit("change", "project.test.ts")], [_check("two", 28)]
    )
    assert first["checks"][0]["recovery"] == 2
    assert last["checks"][0]["recovers"] == 0


def test_failure_cannot_be_cleared_by_different_successful_check(tmp_path):
    events = _replay(
        tmp_path, [_check("one", 27)], [_check("two", 14, total=14, suite="project.test.ts")],
        [_say("All tests passed.")], [_say("Build succeeded.")],
    )
    assert "recovery" not in events[0]["checks"][0]
    assert events[2]["claim"]["verdict"] == "contradicted"
    assert events[3]["claim"]["verdict"] == "unverified"


def test_no_reuse_across_sessions_or_user_turns(tmp_path):
    child = _session("review", [
        _message("review", "child-claim", 3, _say("Tests passed.")),
        _message("review", "child-check", 4, _check("r", 27)),
    ], parent="main")
    native = _session("main", [
        _message("main", "test", 1, _check("m", 28)),
        _message("main", "delegate", 2, _call("review", "review")),
        _message("main", "claim", 5, _say("Tests passed.")),
        _message("main", "new", 6, _say("New task"), role="user"),
        _message("main", "final", 7, _say("Tests passed.")),
    ], children=[child])
    data = workflow_navigation_data(_load(tmp_path, native))
    claims = [step["verification"]["claim"]["verdict"] for step in data["steps"].values()
              if "claim" in step.get("verification", {})]
    assert claims == ["unverified", "verified", "unverified"]


def test_incomplete_check_and_repeated_checks_with_inflated_claim(tmp_path):
    missing = _check("missing", 28)
    missing["state"].pop("output")
    events = _replay(tmp_path, [missing], [_say("Tests passed.")], [_check("one", 1, total=1)],
                     [_check("two", 1, total=1)], [_say("28/28 tests passed.")])
    assert events[1]["claim"]["verdict"] == "unverified"
    assert events[3]["repeated"]
    assert events[4]["claim"]["verdict"] == "partial"


def test_assistant_reasoning_and_synthetic_text_never_become_claims(tmp_path):
    events = _replay(tmp_path, [{"type": "reasoning", "text": "Tests passed."}],
                     [{**_say("The repair has been completed."), "synthetic": True}])
    assert not any("claim" in result for result in events)


def test_external_report_retry_does_not_invalidate_the_project_checks(tmp_path):
    failed = _edit("one", "reports/migration/manifest.json")
    failed["state"]["status"] = "error"
    retry = _edit("two", "reports/migration/manifest.json")
    records = _replay(tmp_path, [_check("run", 28)], [failed], [retry], [_say("The task is complete.")])
    assert records[1]["checks"][0]["status"] == "failed"
    assert records[-1]["claim"]["verdict"] == "partial"
    assert records[-1]["claim"]["evidence"] == [0]


def test_narrow_suite_does_not_prove_compound_or_device_claims(tmp_path):
    results = _replay(tmp_path, [_check("one", 28)], [_say("All UI tests passed.")],
                      [_say("The build and tests passed.")])
    assert results[1]["claim"]["verdict"] == "unverified"
    assert results[2]["claim"]["verdict"] == "partial"


def test_conflicting_results_or_code_edits_within_a_step_cannot_certify_a_claim(tmp_path):
    results = _replay(tmp_path, [_check("one", 27), _check("two", 28)], [_say("All tests passed.")],
                      [_check("three", 28)], [_edit("change"), _say("All tests passed.")],
                      [_edit("more"), _check("four", 28)], [_say("All tests passed.")])
    assert results[1]["claim"]["verdict"] == "unverified"
    assert results[3]["claim"]["verdict"] == "stale"
    assert results[5]["claim"]["verdict"] == "unverified"


def test_failed_run_cannot_recover_on_a_step_with_conflicting_results(tmp_path):
    results = _replay(tmp_path, [_check("first", 27)], [_check("second", 28), _check("third", 27)],
                      [_say("Tests passed.")], [_check("fourth", 28)])
    assert results[0]["checks"][0]["recovery"] == 3
    assert not any("recovers" in c for c in results[1]["checks"])
    assert results[2]["claim"]["verdict"] == "unverified"


def test_tests_named_in_a_claim_must_match_the_observed_suite(tmp_path):
    results = _replay(tmp_path, [_check("one", 28)], [_say("Tests passed in missing.test.ts.")],
                      [_say("Tests passed in timer.test.mjs.")], [_say("全部60项测试通过。")])
    assert results[1]["claim"]["verdict"] == "unverified"
    assert results[2]["claim"]["verdict"] == "verified"
    assert results[3]["claim"]["verdict"] == "partial"



@pytest.mark.parametrize("statement", ["All 28 checks passed.", "28 项检查均通过。"])
def test_counted_checks_and_multipart_assertions(tmp_path, statement):
    events = _replay(tmp_path, [_check("one", 1, total=1)], [_say(statement)],
                     [_say("I updated the file."), _say("The task is complete.")],
                     [_say("~~~"), _say("Task complete."), _say("~~~")])
    assert events[1]["claim"]["verdict"] == "partial"
    assert events[2]["claim"]["kind"] == "task"
    assert "claim" not in events[3]
