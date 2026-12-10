"""Exercise adjacent-step summaries using scoped native captures."""
from __future__ import annotations

import json
import os

import pytest
from agent_trajviz.insight import assistant
from agent_trajviz.insight.llm_config import AnalysisLLMConfig, AnalysisSettings
from requests import Timeout
from test_deveco import BASE, message, native, task, write
from test_deveco_requests import captured

from trajviz_obs.compat import load_run
from trajviz_obs.deveco_request_scope import bind_request_scope, captured_view
from trajviz_obs.errors import BridgeError
from trajviz_obs.prompt_diff_summary import prompt_diff_pair, summarize_prompt_diff

pytestmark = pytest.mark.skipif(os.name != "posix", reason="Private request evidence requires POSIX")


def _message(mid, offset, **kwargs):
    row = message(mid, **kwargs)
    row["info"]["time"] = {"created": BASE + offset, "completed": BASE + offset + 1}
    return row


def _trace(tmp_path):
    child = native("child", parent="root", messages=[_message("child-a", 25, sid="child")])
    source = native(messages=[
        _message("u", 10, role="user"), _message("a", 20, parts=[task("child")]),
        _message("b", 30, parts=[{
            "type": "tool", "id": "part-check", "callID": "call-check", "tool": "bash",
            "state": {"status": "completed", "title": "Check the shortened plan",
                      "input": {"command": "PRIVATE_COMMAND_INPUT"}, "output": "PRIVATE_COMMAND_RESULT"},
        }]), _message("c", 40),
    ], children=[child])
    return load_run(str(write(tmp_path, source)))


def _capture(tmp_path, assistant_id, offset, instructions, **kwargs):
    return captured(tmp_path, aid=assistant_id, observed_at=f"2026-11-26T10:00:{offset:02d}Z",
                    body={"messages": [
                        {"role": "system", "content": instructions},
                        {"role": "user", "content": "UNCHANGED_REQUEST_TEXT"},
                    ]}, **kwargs)[:2]


def _detail(run, request):
    return captured_view(run, "prompt_construction", request_id=request["request_id"]).data["selected_request"]


def test_only_adjacent_assistant_steps_in_the_same_session_are_compared(tmp_path):
    run = _trace(tmp_path)
    root, first = _capture(tmp_path, "a", 1, "Write a plan.")
    _, second = _capture(tmp_path, "b", 2, "Write a short plan.")
    _, distant = _capture(tmp_path, "c", 3, "Run tests.", previous_request_id=first["request_id"])
    bind_request_scope(run, root, "root")
    assert prompt_diff_pair(_detail(run, first), run) is None
    assert prompt_diff_pair(_detail(run, second), run) == {
        "before_step": 1, "after_step": 3, "basis": "previous_verified_native_assistant_request",
    }
    assert prompt_diff_pair(_detail(run, distant), run) is None


def test_child_summary_compares_its_own_requests_across_interleaved_agents(tmp_path, monkeypatch):
    reviewer = native("reviewer", parent="root", messages=[
        _message("review-user", 21, sid="reviewer", role="user"),
        _message("review-first", 22, sid="reviewer"),
        _message("review-second", 40, sid="reviewer"),
    ])
    tester = native("tester", parent="root", messages=[
        _message("test-user", 25, sid="tester", role="user"),
        _message("test-first", 30, sid="tester"),
    ])
    test_call = task("tester")
    test_call.update(id="part-test", callID="call-test")
    source = native(messages=[
        _message("u", 10, role="user"),
        _message("a", 20, parts=[task("reviewer"), test_call]),
        _message("b", 35),
    ], children=[reviewer, tester])
    run = load_run(str(write(tmp_path, source)))
    root, _ = _capture(tmp_path, "a", 20, "ROOT_PLAN")
    _, first = _capture(tmp_path, "review-first", 22, "REVIEW_BEFORE",
                        sid="reviewer", user_message_id="review-user")
    _capture(tmp_path, "test-first", 30, "SIBLING_TEST", sid="tester", user_message_id="test-user")
    _capture(tmp_path, "b", 35, "ROOT_FOLLOWUP")
    _, last = _capture(tmp_path, "review-second", 40, "REVIEW_AFTER",
                       sid="reviewer", user_message_id="review-user")
    bind_request_scope(run, root, "root")

    indices = {step["id"]: step["index"] for step in run.steps}
    assert indices["review-first"] < indices["test-first"] < indices["review-second"]
    assert prompt_diff_pair(_detail(run, first), run) is None
    assert prompt_diff_pair(_detail(run, last), run) == {
        "before_step": indices["review-first"], "after_step": indices["review-second"],
        "basis": "previous_verified_native_assistant_request",
    }
    calls = []

    def model(config, system, messages):
        calls.append(messages[0]["content"])
        return json.dumps({"signal": "Review changed.", "implication": "Recheck the plan.", "verify": "Read the tests."})

    monkeypatch.setattr(assistant, "complete_chat", model)
    config = AnalysisLLMConfig("https://example.test/v1", "fixture-key", "fixture-model", "openai",
                               None, 1024, 30, "session")
    result = summarize_prompt_diff(run, last["request_id"], "en",
                                   settings=AnalysisSettings(config=config, language="en"),
                                   expected_baseline=first["request_id"])
    assert "Review changed." in result
    assert len(calls) == 1 and all(value in calls[0] for value in ("REVIEW_BEFORE", "REVIEW_AFTER"))
    assert not any(value in calls[0] for value in ("ROOT_PLAN", "SIBLING_TEST", "ROOT_FOLLOWUP"))


def test_summary_uses_exact_selection_and_only_changed_modules(tmp_path, monkeypatch):
    run = _trace(tmp_path)
    root, first = _capture(tmp_path, "a", 1, "Write a plan.")
    _, second = _capture(tmp_path, "b", 2, "Write a short plan.", previous_request_id=first["request_id"])
    _capture(tmp_path, "c", 3, "LATER_REQUEST_TEXT")
    bind_request_scope(run, root, "root")
    calls = []

    def model(config, system, messages):
        calls.append((config.model, system, messages))
        return json.dumps({
            "signal": "The requested plan is now short.",
            "implication": "The next answer can focus on decisions that block the repair.",
            "verify": "Check that the shorter plan still covers every repair requirement.",
        })

    monkeypatch.setattr(assistant, "complete_chat", model)
    monkeypatch.setenv("ANALYZE_BASE_URL", "https://example.test/v1")
    monkeypatch.setenv("ANALYZE_API_KEY", "fixture-key")
    monkeypatch.setenv("ANALYZE_MODEL", "fixture-model")
    with pytest.raises(BridgeError, match="No exact prompt diff"):
        summarize_prompt_diff(run, second["request_id"], "zh", expected_baseline="previously-displayed-id")
    result = summarize_prompt_diff(run, second["request_id"], "zh", expected_baseline=first["request_id"])
    assert result.startswith("关键信息\nThe requested plan")
    assert "对下一步的意义\n" in result and "需要验证的问题\n" in result
    assert "轨迹中的证据\n后续步骤记录了「Check the shortened plan」。" in result
    assert len(calls) == 1
    assert calls[0][0] == "fixture-model" and "Simplified Chinese" in calls[0][1]
    content = calls[0][2][0]["content"]
    payload = json.loads(content)
    assert payload["basis"] == "recorded_request_predecessor"
    assert payload["before_step"] == 1 and payload["after_step"] == 3
    assert payload["later_step_activity"]["tool_calls"] == [
        {"tool": "bash", "status": "completed", "recorded_title": "Check the shortened plan"},
    ]
    assert "short" in content
    assert "UNCHANGED_REQUEST_TEXT" not in content and "LATER_REQUEST_TEXT" not in content
    assert "PRIVATE_COMMAND_INPUT" not in content and "PRIVATE_COMMAND_RESULT" not in content
    assert first["request_id"] not in content and second["request_id"] not in content


def test_missing_stale_and_ambiguous_baselines_never_dispatch(tmp_path, monkeypatch):
    run = _trace(tmp_path)
    root, first = _capture(tmp_path, "a", 1, "First.")
    _, last = _capture(tmp_path, "c", 4, "Last.")
    monkeypatch.setattr(assistant, "complete_chat", lambda *_: pytest.fail("Unexpected model request"))
    with pytest.raises(BridgeError, match="No exact prompt diff"):
        summarize_prompt_diff(run, last["request_id"], "en")
    bind_request_scope(run, root, "root")
    for invalid in (first["request_id"], last["request_id"], "stale-selection", ""):
        with pytest.raises(BridgeError, match="No exact prompt diff"):
            summarize_prompt_diff(run, invalid, "en")
    _capture(tmp_path, "b", 2, "First attempt.")
    _capture(tmp_path, "b", 3, "Second attempt.")
    with pytest.raises(BridgeError, match="No exact prompt diff"):
        summarize_prompt_diff(run, last["request_id"], "en")


def test_identical_adjacent_prompts_return_locally(tmp_path, monkeypatch):
    run = _trace(tmp_path)
    root, _ = _capture(tmp_path, "a", 1, "Same prompt.")
    _, second = _capture(tmp_path, "b", 2, "Same prompt.")
    bind_request_scope(run, root, "root")
    monkeypatch.setattr(assistant, "complete_chat", lambda *_: pytest.fail("Unexpected model request"))
    assert summarize_prompt_diff(run, second["request_id"], "en") == "No prompt modules changed between these steps."


def test_model_errors_keep_connection_details_private(tmp_path, monkeypatch):
    run = _trace(tmp_path)
    root, _ = _capture(tmp_path, "a", 1, "First prompt.")
    _, second = _capture(tmp_path, "b", 2, "Second prompt.")
    bind_request_scope(run, root, "root")
    config = AnalysisLLMConfig("https://example.test/v1", "fixture-key", "settings-model", "openai",
                               None, 1024, 30, "session")
    settings = AnalysisSettings(config=config, language="en")

    def failed(active, *_):
        assert active.model == "settings-model"
        raise Timeout("private upstream details")

    monkeypatch.setattr(assistant, "complete_chat", failed)
    with pytest.raises(BridgeError) as error:
        summarize_prompt_diff(run, second["request_id"], "en", settings=settings)
    assert error.value.code == "prompt_diff_summary_failed"
    assert "private upstream" not in str(error.value)
