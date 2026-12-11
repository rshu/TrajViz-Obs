"""Integration of the DevEco navigator with the native dashboard and request links."""
from __future__ import annotations

import json
import os
from html.parser import HTMLParser

import gradio as gr
import pytest
from agent_trajviz import dashboard
from test_deveco import message, native, write
from test_deveco_requests import captured, run_at

from trajviz_obs.dashboard_cmd import build_preloaded_insight
from trajviz_obs.dashboard_ui import configure_insight, decorate_dashboard
from trajviz_obs.deveco_request_scope import bind_request_scope
from trajviz_obs.workflow_navigation import _render_navigation


def _navigation_payload(markup):
    class Template(HTMLParser):
        payload = None

        def handle_starttag(self, tag, attrs):
            if tag == "template":
                self.payload = dict(attrs).get("data-obs-trace")

    template = Template()
    template.feed(markup)
    return json.loads(template.payload)


def test_native_workflow_host_receives_loaded_run_changes():
    app = dashboard.insight_app()
    configure_insight(app)
    page = decorate_dashboard(app, "insight")
    workflow = next(block for block in page.blocks.values() if isinstance(block, gr.Tab) and block.label == "Workflow")
    navigator = workflow.children[0]
    assert "obs-workflow-navigation" in navigator.elem_classes and navigator.visible is False
    updates = [fn for fn in page.fns.values() if navigator in fn.outputs]
    assert len(updates) == 1 and updates[0].fn.__name__ == "_do_load"
    assert any(isinstance(output, gr.State) for output in updates[0].outputs)
    assert any("trajviz:workflow-step" in (getattr(block, "js_on_load", None) or "") for block in page.blocks.values())
    assert any("tvOpenWorkflowPromptRequest" in (fn.js or "") for fn in page.fns.values())
    jump = next(fn.js for fn in page.fns.values() if "window.tvGotoWorkflowStep = function" in (fn.js or ""))
    assert "navigatorAction: opts.navigatorAction" in jump
    assert ("pushHistory: opts.pushHistory !== false,\n"
            "                                navigatorAction: opts.navigatorAction,") in jump
    assert "list.scrollTop += offset" in jump
    assert "detail.focus({preventScroll: true})" in jump
    assert updates[0].fn(None)[navigator]["visible"] is False


@pytest.mark.skipif(os.name != "posix", reason="Private request evidence requires POSIX")
def test_workflow_links_only_verified_requests_to_steps(tmp_path):
    run = run_at(tmp_path)
    root, first, *_ = captured(tmp_path, observed_at="2026-11-26T10:00:01Z")
    _, second, *_ = captured(tmp_path, observed_at="2026-11-26T10:00:02Z")
    captured(tmp_path, aid="unknown")
    captured(tmp_path, purpose="title")
    original = _render_navigation(run)["value"]
    assert first["request_id"] not in original
    bind_request_scope(run, root, "root")
    update = _render_navigation(run)
    assert update["visible"] is True
    markup = update["value"]
    data = _navigation_payload(markup)
    assert data["steps"]["1"]["requests"] == [
        first["request_id"], second["request_id"],
    ]
    assert "PRIVATE_REQUEST_ONLY" not in markup and str(root) not in markup


@pytest.mark.skipif(os.name != "posix", reason="Private request evidence requires POSIX")
def test_each_native_load_updates_the_navigator_and_its_request_scope(tmp_path):
    run_at(tmp_path)
    root, request, *_ = captured(tmp_path)
    source = tmp_path / "deveco.json"
    other = write(tmp_path, native("other", messages=[
        message(mid="u", sid="other", role="user"), message(mid="a", sid="other"),
    ]), "other.json")
    app = build_preloaded_insight(str(source), request_capture_root=root, request_session_id="root")
    load = next(fn for fn in app.fns.values() if getattr(fn.fn, "__name__", "") == "_do_load")
    navigator = next(component for component in load.outputs
                     if "obs-workflow-navigation" in (component.elem_classes or []))
    first = _navigation_payload(load.fn(str(source))[navigator]["value"])
    repeated = _navigation_payload(load.fn(str(source))[navigator]["value"])
    foreign = _navigation_payload(load.fn(str(other))[navigator]["value"])
    assert first["steps"]["1"]["requests"] == repeated["steps"]["1"]["requests"] == [request["request_id"]]
    assert first["revision"] != repeated["revision"]
    assert foreign["root"] == "other" and "requests" not in foreign["steps"]["1"]
    assert load.fn(None)[navigator]["visible"] is False
