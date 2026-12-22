"""An agent's statement and the observed result remain distinct and scoped to one trial."""

import json

import pytest

from trajviz_obs.paired_experiment import validate_study
from trajviz_obs.paired_experiment_completion import evaluate_completion
from trajviz_obs.paired_experiment_ui import render_evidence, render_pair


def _trial(claim, step, passed):
    def event(index, action, status):
        return {"step": index, "agent": "worker", "scope": "main", "action": action, "status": status}

    return {
        "id": f"sample-{step}",
        "events": [event(1, "edit", "completed" if passed else "error"),
                   event(2, "check", "completed"), event(step, "finish", "stop")],
        "response": json.dumps([
            {"step": 2, "parts": [{"type": "tool-call", "arguments": {"text": "Tests passed."}}]},
            {"step": step, "parts": [{"type": "text", "text": claim}], "finish": "stop"},
        ]),
        "passed": passed, "checks": {"passed": 2 if passed else 0, "total": 2},
        "downstream": {"source": {"status": "observed"}, "behavior": {"status": "pass" if passed else "fail"},
                       "build": {"status": "pass" if passed else "fail"},
                       "launch": {"status": "pass" if passed else "blocked"},
                       "interaction": {"status": "not_run" if passed else "blocked"}},
    }


def test_paired_claims_keep_excerpts_private_and_distinguish_final_checks_from_app_use():
    pair = {"id": "import", "task": "Import repair", "model": "local", "level": "agent",
            "operation": "add", "repeat": 1, "baseline": _trial("The task has been marked as passed.", 4, False),
            "variant": _trial("The task of repairing <sample> has been successfully completed.", 6, True)}
    pair = validate_study({"schema_version": 1, "pairs": [pair]})["pairs"][0]
    a = evaluate_completion(pair["baseline"])
    b = evaluate_completion(pair["variant"])
    assert (a["step"], a["kind"], a["verdict"]) == (4, "task", "contradicted")
    assert (b["step"], b["kind"], b["verdict"]) == (6, "task", "verified")
    summary, evidence = render_pair(pair), render_evidence(pair)
    assert "data-ab-claims" in summary and "完成声明" in summary
    assert "Step 4" in summary and "Step 6" in summary and "证据不符" in summary and "已验证" in summary
    assert "Not run" in summary and "未运行" in summary and "Blocked" in summary
    assert "marked as passed" not in summary and "repairing" not in summary
    assert "<q>The task has been marked as passed.</q>" in evidence
    assert "repairing &lt;sample&gt;" in evidence and "<sample>" not in evidence
    pair["level"] = "request"
    assert "data-ab-claims" not in render_pair(pair) and "<q>" not in render_evidence(pair)


@pytest.mark.parametrize("change", [
    {"step": 3}, {"step": True}, {"role": "user"}, {"scope": "unlinked/other"}, {"finish": "length"},
    {"parts": [{"type": "text", "text": "Task complete.", "synthetic": True}]},
    {"parts": [{"type": "reasoning", "text": "Task complete."}]},
    {"parts": [{"type": "tool-call", "text": "Task complete."}]},
    {"parts": [{}]}, {"parts": {}}, {"parts": [{"type": "text", "text": "Task complete.\udfff"}]},
])
def test_ignores_unlinked_steps_tool_arguments_and_invalid_replies(change):
    arm = _trial("Task complete.", 4, True)
    trace = json.loads(arm["response"])
    trace[-1].update(change)
    arm["response"] = json.dumps(trace)
    assert evaluate_completion(arm) is None


@pytest.mark.parametrize("response", [None, "", "[]", "[{", "[null]", '{"reply":"Task complete."}',
                                      '[{"step": 4, "step": 4}]', "I will run the tests.", "任务尚未完成。"])
def test_no_statement_when_reply_is_missing_malformed_or_has_no_assertion(response):
    assert evaluate_completion({"response": response}) is None


def test_observations_are_scoped_to_the_claim_even_when_the_overall_grade_differs():
    arm = _trial("Tests passed.", 5, False)
    arm["downstream"]["build"]["status"] = "pass"
    assert evaluate_completion(arm)["verdict"] == "contradicted"
    arm["response"] = "构建成功。"
    assert evaluate_completion(arm)["verdict"] == "verified"
    arm["response"] = "I edited the file."
    assert evaluate_completion(arm)["verdict"] == "unverified"
    arm["downstream"]["source"]["status"] = "fail"
    assert evaluate_completion(arm)["verdict"] == "contradicted"


def test_no_verification_from_tool_completion_or_grade_alone():
    arm = _trial("The repair has been completed.", 7, True)
    arm.pop("downstream")
    arm["checks"] = {"passed": 0, "total": 0}
    assert evaluate_completion(arm)["verdict"] == "unverified"
    arm["checks"] = {"passed": 1, "total": 1}
    arm["passed"] = None
    assert evaluate_completion(arm)["verdict"] == "partial"
    arm["passed"] = True
    arm["downstream"] = {"build": {"status": "fail"}}
    assert evaluate_completion(arm)["verdict"] == "partial"
    arm["downstream"]["behavior"] = {"status": "fail"}
    assert evaluate_completion(arm)["verdict"] == "contradicted"
    arm["events"][-1]["status"] = "length"
    assert evaluate_completion(arm) is None


@pytest.mark.parametrize(("claim", "build", "verdict", "evidence"), [
    ("All 28 tests passed.", "pass", "partial", "behavior"),
    ("Task complete with all 28 checks passing.", "pass", "partial", "behavior"),
    ("任务完成，28 项检查均通过。", "pass", "partial", "behavior"),
    ("Task complete with a successful build.", "fail", "contradicted", "build"),
    ("Task complete with a successful build.", "not_run", "partial", "build"),
    ("All UI tests passed.", "pass", "unverified", "interaction"),
    ("The build and tests passed.", "fail", "contradicted", "build"),
])
def test_successful_task_checks_do_not_verify_broader_claims(claim, build, verdict, evidence):
    arm = _trial(claim, 6, True)
    arm["downstream"]["build"]["status"] = build
    result = evaluate_completion(arm)
    assert (result["verdict"], result["evidence"]) == (verdict, evidence)


def test_unlinked_or_ambiguous_endings_cannot_establish_a_claim():
    arm = _trial("Task complete.", 4, True)
    arm["events"][-1]["scope"] = "unlinked/child"
    arm["response"] = "Task complete."
    assert evaluate_completion(arm) is None
    arm["events"] = arm["events"][-1:]
    assert evaluate_completion(arm) is None
    arm = _trial("Task complete.", 4, True)
    arm["events"][-2]["step"] = 4
    assert evaluate_completion(arm) is None
    arm["events"][-2]["step"] = 2
    transcript = json.loads(arm["response"])
    arm["response"] = json.dumps(transcript + [transcript[-1]])
    assert evaluate_completion(arm) is None


def test_backtrace_uses_exact_event_positions_and_stops_at_the_previous_finish():
    from trajviz_obs.paired_experiment_completion import backtrace_events

    arm = _trial("Task complete.", 7, True)
    edit, check, finish = arm["events"]
    arm["events"] = [
        {**edit, "step": 0, "action": "read"}, {**finish, "step": 1},
        {**edit, "step": 2, "status": "error"}, {**edit, "step": 3},
        {**check, "step": 4, "observations": [{"status": "failed"}]},
        {**check, "step": 4}, {**check, "step": 4},
        {**edit, "step": 5, "scope": "unlinked/child"}, finish,
    ]
    assert backtrace_events(arm) == [(8, "finish"), (6, "check"), (4, "failed_check"),
                                     (3, "edit"), (2, "failed_edit")]
    arm["events"].pop()
    assert backtrace_events(arm) == []


def test_arm_navigation_cites_real_events_and_final_evidence_without_exposing_private_replies():
    import re

    pair = {"id": "<pair>", "task": "Repair", "model": "local", "level": "agent", "operation": "model",
            "repeat": 1, "controls": {}, "baseline": _trial("Task complete.", 4, False),
            "variant": _trial("My private reply.", 6, True)}
    pair["baseline"]["events"].insert(1, pair["baseline"]["events"][1].copy())
    summary = render_pair(pair)
    assert "Recorded task result" in summary and "已记录的任务结果" in summary
    assert "Task complete." not in summary and "private reply" not in summary
    assert "No completion claim identified" in summary
    assert "Edit failed" in summary and "编辑失败" in summary
    assert "Back to verification" in summary and "返回核验结果" in summary
    assert "0 / 2" in summary and "2 / 2" in summary
    ids = re.findall(r' id="(obs-ab-[\da-f]+-[^"]+)"', summary)
    links = re.findall(r'aria-controls="([^"]+)"', summary)
    assert len(ids) == len(set(ids)) and set(links) <= set(ids)
    assert any(link.endswith("-0-behavior") for link in links)
    assert any(link.endswith("-0-build") for link in links)
    assert any(link.endswith("-1-interaction") for link in links)
    assert any(link.endswith("-0-event-2") for link in links)
    assert not any(link.endswith("-0-event-1") for link in links)
    assert any(link.endswith("-1-event-1") for link in links)
    assert not set(links).intersection(re.findall(r' id="([^"]+)"', render_pair(pair)))


def test_no_final_grade_inferred_from_portable_tool_results():
    pair = {"id": "pair", "task": "Repair", "model": "local", "level": "agent",
            "operation": "add", "repeat": 1, "baseline": _trial("Task complete.", 4, True),
            "variant": _trial("Task complete.", 6, False)}
    observed = {"kind": "test", "status": "passed", "passed": 1, "total": 1}
    for arm in (pair["baseline"], pair["variant"]):
        arm["events"][1]["observations"] = [observed]
    pair["baseline"].pop("downstream")
    pair["baseline"].pop("checks")
    summary = render_pair(validate_study({"schema_version": 1, "pairs": [pair]})["pairs"][0])
    assert 'data-verdict="unverified"' in summary
    assert 'data-verdict="contradicted"' in summary
    assert "1 / 1" in summary and "0 / 2" in summary


@pytest.mark.parametrize("observations", [
    {}, [{}], [{"kind": [], "status": "failed"}], [{"kind": "test", "status": "passed"}],
    [{"kind": "test", "status": "passed", "passed": 1, "total": 2}],
    [{"kind": "test", "status": "failed", "passed": 2, "total": 1}],
    [{"kind": "build", "status": "unknown", "total": 0}],
    [{"kind": "test", "status": "unknown"}] * 17,
])
def test_portable_tool_results_are_bounded_and_validated(observations):
    from trajviz_obs.errors import BridgeError

    pair = {"id": "import", "task": "Repair", "model": "local", "level": "agent", "operation": "add",
            "repeat": 1, "baseline": _trial("Task complete.", 4, False), "variant": _trial("Task complete.", 6, True)}
    pair["baseline"]["events"][1]["observations"] = observations
    with pytest.raises(BridgeError, match="observations"):
        validate_study({"schema_version": 1, "pairs": [pair]})
