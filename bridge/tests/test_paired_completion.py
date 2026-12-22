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
    ("All UI tests passed.", "pass", "unverified", "interaction"),
    ("The build and tests passed.", "fail", "contradicted", "build"),
])
def test_successful_task_checks_do_not_verify_broader_claims(claim, build, verdict, evidence):
    arm = _trial(claim, 6, True)
    arm["downstream"]["build"]["status"] = build
    result = evaluate_completion(arm)
    assert (result["verdict"], result["evidence"]) == (verdict, evidence)
