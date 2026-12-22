"""Local-only Workflow retrieval and analysis tests. No model or private trace is needed."""
from __future__ import annotations

import json
from types import SimpleNamespace

import pytest
from agent_trajviz.insight import assistant, llm_config
from test_workflow_navigation import _navigation_payload
from test_workflow_navigation_model import _message, _session
from test_workflow_verification import _check, _edit, _say

from trajviz_obs import workflow_review
from trajviz_obs.compat import load_run
from trajviz_obs.errors import BridgeError
from trajviz_obs.workflow_experience import read_history
from trajviz_obs.workflow_navigation import _render_navigation


def _trace(tmp_path, name="current", *, start=100, passed=27, session=None, target="private.test.mjs",
           claim="Tests passed."):
    session = session or name
    rows = [_message(session, name + "-edit", start, _edit("e")),
            _message(session, name + "-test", start + 4, _check("t", passed, suite=target)),
            _message(session, name + "-claim", start + 6, _say(claim))]
    path = tmp_path / (name + ".json")
    path.write_text(json.dumps(_session(session, rows)))
    return path


def _load(path, earlier):
    state = {}
    history = read_history(earlier)
    run = load_run(str(path))
    data = _navigation_payload(_render_navigation(run, history, state)["value"])
    return data["steps"]["2"]["verification"], state


def test_history_is_ranked_by_relevance_deduplicated_and_never_proves_current_claim(tmp_path):
    old = _trace(tmp_path, "old", start=1, passed=28)
    prior = _trace(tmp_path, "prior", start=20, passed=28)
    negative = _trace(tmp_path, "negative", start=30, passed=26)
    current = _trace(tmp_path)
    original, _ = _load(current, [])
    record, state = _load(current, [old, prior, negative, prior, current])
    assert "history" not in original
    assert record["claim"] == original["claim"]
    assert record["claim"]["verdict"] == "contradicted"
    assert record["claim"]["evidence"] == [1]
    assert [(h["run"], h["status"], h["step"], h["match"]) for h in record["history"]] == [
        (3, "failed", 1, "suite"), (2, "passed", 1, "suite")]
    assert all(h["name"] == "private.test.mjs" for h in record["history"])
    brief = state["briefs"][2]
    assert len(brief["history"]) == 2
    assert "step" not in brief and all("step" not in item for item in brief["history"])
    for secret in ("private", "message", "old", "Tests passed", "CountdownModel", "secret patch"):
        assert secret not in json.dumps(state["briefs"])


def test_unrelated_future_overlapping_and_same_session_runs_excluded(tmp_path):
    current = _trace(tmp_path, passed=28)
    earlier = [_trace(tmp_path, "other", start=2, target="unrelated.test.mjs"),
               _trace(tmp_path, "overlap", start=96), _trace(tmp_path, "future", start=120),
               _trace(tmp_path, "self", start=1, session="current")]
    record, _ = _load(current, earlier)
    assert record["history"] == []
    assert record["claim"]["verdict"] == "verified"


def test_generic_runner_requires_file_match_in_same_turn(tmp_path):
    old = _trace(tmp_path, "old", start=1, target="")
    current = _trace(tmp_path, target="")
    assert _load(current, [old])[0]["history"][0]["match"] == "file"
    data = json.loads(current.read_text())
    data["messages"][0]["info"]["role"] = "user"
    current.write_text(json.dumps(data))
    assert _load(current, [old])[0]["history"] == []


def test_history_input_validation(tmp_path):
    incomplete = _trace(tmp_path)
    data = json.loads(incomplete.read_text())
    del data["messages"][1]["info"]["time"]["completed"]
    incomplete.write_text(json.dumps(data))
    bad = tmp_path / "non-native.json"
    bad.write_text("{}")
    for files in ([incomplete], [tmp_path], [bad], [bad] * 17, [tmp_path / "missing"]):
        with pytest.raises(BridgeError, match="DevEco|16") as error:
            read_history(files)
        assert error.value.code == "invalid_history"


def _model(monkeypatch, reply):
    sent = []

    def fake(config, prompt, messages):
        sent.append((prompt, json.loads(messages[0]["content"])))
        return reply
    monkeypatch.setattr(assistant, "complete_chat", fake)
    monkeypatch.setattr(llm_config, "resolve_session_settings",
                        lambda settings: SimpleNamespace(config=SimpleNamespace(ready=settings is True)))
    return sent


def _intent(state, **overrides):
    return json.dumps({"revision": state["revision"], "index": 2, "locale": "zh-CN", "token": 1, **overrides})


def test_advice_is_explicit_bound_to_server_evidence_and_never_changes_verdict(tmp_path, monkeypatch):
    sent = _model(monkeypatch, json.dumps({"steps": [1], "risk": "证据<img src=x>", "next_check": "重新运行测试。"}))
    path = _trace(tmp_path)
    run = load_run(str(path))
    record, state = _load(path, [_trace(tmp_path, "older", start=1)])
    before = json.dumps(state)
    assert "configure" in workflow_review._review(run, state, False, _intent(state))
    for bad in ({"index": 1}, {"index": True}, {"revision": "old"}, {"locale": "unbound"}):
        assert workflow_review._review(run, state, True, _intent(state, **bad)) == {"__type__": "update"}
    assert not sent
    result = workflow_review._review(run, state, True, _intent(state, evidence="untrusted content"))
    assert "ready" in result and "<img" not in result and "&lt;img" in result
    assert len(sent) == 1 and "Simplified Chinese" in sent[0][0]
    assert sent[0][1] == state["briefs"][2]
    assert before == json.dumps(state)
    assert record["claim"]["verdict"] == "contradicted"
    calls = iter([True, False])
    monkeypatch.setattr(workflow_review, "is_latest_run", lambda *_: next(calls))
    assert workflow_review._review(run, state, True, _intent(state)) == {"__type__": "update"}


@pytest.mark.parametrize("bad", [
    {"steps": [3]}, {"steps": [True]}, {"steps": []}, {"verdict": "verified"},
    {"risk": ""}, {"risk": "Wrong language."}, {"risk": "见 step 29."}, {"risk": "见第 32 步。"}, {"next_check": "x" * 451},
])
def test_ungrounded_model_answer_rejected(tmp_path, monkeypatch, bad):
    _model(monkeypatch, json.dumps({"steps": [1], "risk": "问题", "next_check": "复测", **bad}))
    path = _trace(tmp_path)
    _, state = _load(path, [])
    assert 'failed' in workflow_review._review(load_run(str(path)), state, True, _intent(state))



def test_analysis_deduplicates_multi_suite_references_without_dropping_observations(tmp_path, monkeypatch):
    path = _trace(tmp_path, claim="Review complete — 9 scenarios checked.")
    _, state = _load(path, [])
    brief = state["briefs"][2]
    assert brief["scenarios"] == 9
    sent = _model(monkeypatch, json.dumps({"steps": [1, 1], "risk": "Gap", "next_check": "Check"}))
    result = workflow_review.advise(brief, "en", True)
    assert result["steps"] == [1]
    assert "each scenario" in sent[0][0]
    assert "Earlier examples" not in sent[0][0]


def test_model_cannot_cite_a_missing_shell_status(monkeypatch):
    brief = {"scope": ["task"], "verdict": "partial", "observations": [{"kind": "test", "status": "passed",
             "step": 3}], "history": []}
    reply = {"steps": [3], "risk": "The shell exited with code zero.", "next_check": "Check the file."}
    sent = _model(monkeypatch, json.dumps(reply))
    with pytest.raises(ValueError, match="Missing exit status"):
        workflow_review.advise(brief, "en", True)
    assert "shell exit" not in sent[0][0]
