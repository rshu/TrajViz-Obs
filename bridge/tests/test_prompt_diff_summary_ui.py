from __future__ import annotations

import json
from html.parser import HTMLParser
from types import SimpleNamespace

import gradio as gr
import pytest
from agent_trajviz import dashboard
from agent_trajviz.insight.ui.shared import drop_latest_run, record_latest_run

from trajviz_obs import prompt_diff_summary_ui as ui
from trajviz_obs.errors import BridgeError


class Run:
    pass


def _read_attribute(markup, name):
    class Attributes(HTMLParser):
        value = None

        def handle_starttag(self, tag, attrs):
            self.value = dict(attrs).get(name, self.value)

    parser = Attributes()
    parser.feed(markup)
    return json.loads(parser.value)


def _intent(selection="request-2", locale="en"):
    return json.dumps({"request": selection, "baseline": "request-1", "locale": locale,
                       "token": 1, "revision": "current-revision"})


def test_render_only_enabled_for_verified_nonempty_changes(monkeypatch):
    run = Run()
    detail = {"id": 'request-2"<&', "component_delta": {"counts": {"updated": 1}, "baseline_request_id": "request-1"}}
    monkeypatch.setattr(ui, "prompt_diff_pair", lambda detail, active: {} if active is run else None)
    assert not ui.render_summary_control(detail, Run(), "en")
    assert not ui.render_summary_control({**detail, "component_delta": {"counts": {"unchanged": 2}}}, run, "en")
    first = ui.render_summary_control(detail, run, "zh-CN")
    second = ui.render_summary_control(detail, run, "zh-CN")
    assert "Summarize changes" in first and "总结提示词变化" in first
    marker = _read_attribute(first, "data-obs-prompt-diff")
    assert marker["request"] == detail["id"] and marker["locale"] == "zh-CN" and marker["baseline"] == "request-1"
    assert marker["revision"] != _read_attribute(second, "data-obs-prompt-diff")["revision"]


def test_on_demand_callback_validates_selection_and_escapes_model_output(monkeypatch):
    run = Run()
    calls = []
    settings = object()

    def summarize(active, selection, language, *, settings=None, expected_baseline=None):
        calls.append((active, selection, language, settings, expected_baseline))
        return '<img src=x onerror="alert(1)"> & visible'

    monkeypatch.setattr(ui, "summarize_prompt_diff", summarize)
    for selection, language in (("request-other", "en"), ("request-2", "zh-CN")):
        unavailable = ui._summarize(run, selection, language, settings, _intent())
        assert _read_attribute(unavailable, "data-obs-summary-response")["status"] == "unavailable"
    assert ui._summarize(run, "request-2", "en", settings, "{}") == gr.skip()
    assert calls == []
    result = ui._summarize(run, "request-2", "en", settings, _intent())
    assert calls == [(run, "request-2", "en", settings, "request-1")]
    assert "<img" not in result
    assert _read_attribute(result, "data-obs-summary-response") == {
        "status": "ready", "text": '<img src=x onerror="alert(1)"> & visible',
        "token": 1, "revision": "current-revision",
    }


@pytest.mark.parametrize("code,status", [("prompt_diff_unavailable", "unavailable"),
                                          ("llm_not_configured", "configure"),
                                          ("prompt_diff_summary_failed", "failed")])
def test_failures_expose_only_localized_status_keys(monkeypatch, code, status):
    def summarize(*args, **kwargs):
        raise BridgeError(code, "Private exception detail")

    monkeypatch.setattr(ui, "summarize_prompt_diff", summarize)
    result = ui._summarize(Run(), "request-2", "en", None, _intent())
    assert _read_attribute(result, "data-obs-summary-response")["status"] == status
    assert "Private exception detail" not in result


def test_replaced_loaded_run_drops_old_model_response(monkeypatch):
    run, next_run = Run(), Run()
    request = SimpleNamespace(session_hash="test-summary-browser")

    def summarize(*args, **kwargs):
        record_latest_run(request.session_hash, next_run)
        return "Result from the previous run"

    monkeypatch.setattr(ui, "summarize_prompt_diff", summarize)
    record_latest_run(request.session_hash, run)
    try:
        assert ui._summarize(run, "request-2", "en", None, _intent(), request) == gr.skip()
    finally:
        drop_latest_run(request.session_hash)


def test_private_gradio_action_reuses_selector_language_and_sidebar_settings():
    app = dashboard.insight_app()
    before = dict(app.fns)
    ui.mount_prompt_diff_summary(app)
    ui.mount_prompt_diff_summary(app)
    action, = [entry for index, entry in app.fns.items() if index not in before]
    selector = next(entry for entry in before.values()
                    if getattr(entry.fn, "__name__", None) == "on_prompt_select"
                    and entry.inputs[1].elem_id == "prompt-request-selector")
    ask = next(entry for entry in before.values() if getattr(entry.fn, "__name__", None) == "on_analysis_ask")
    assert action.api_visibility == "private"
    assert action.inputs[:4] == [*selector.inputs, ask.inputs[3]]
    assert action.outputs[0].elem_id == "obs-prompt-diff-summary-delivery"
