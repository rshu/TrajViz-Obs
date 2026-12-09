"""Integration of the DevEco navigator with the native dashboard and request links."""
from __future__ import annotations

import json
import os
from html.parser import HTMLParser

import gradio as gr
import pytest
from agent_trajviz import dashboard
from test_deveco_requests import captured, run_at

from trajviz_obs.dashboard_ui import configure_insight, decorate_dashboard
from trajviz_obs.deveco_request_scope import bind_request_scope
from trajviz_obs.workflow_navigation import _render_navigation


def test_native_workflow_host_receives_loaded_run_changes():
    app = dashboard.insight_app()
    configure_insight(app)
    page = decorate_dashboard(app, "insight")
    workflow = next(block for block in page.blocks.values() if isinstance(block, gr.Tab) and block.label == "Workflow")
    navigator = workflow.children[0]
    assert "obs-workflow-navigation" in navigator.elem_classes and navigator.visible is False
    updates = [fn for fn in page.fns.values() if fn.outputs == [navigator]]
    assert len(updates) == 1
    assert len(updates[0].inputs) == 1 and isinstance(updates[0].inputs[0], gr.State)
    assert updates[0].api_visibility == "private"
    assert any("trajviz:workflow-step" in (getattr(block, "js_on_load", None) or "") for block in page.blocks.values())
    assert any("tvOpenWorkflowPromptRequest" in (fn.js or "") for fn in page.fns.values())
    assert updates[0].fn(None)["visible"] is False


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

    class Template(HTMLParser):
        payload = None

        def handle_starttag(self, tag, attrs):
            if tag == "template":
                self.payload = dict(attrs).get("data-obs-trace")

    template = Template()
    template.feed(markup)
    data = json.loads(template.payload)
    assert data["steps"]["1"]["requests"] == [
        first["request_id"], second["request_id"],
    ]
    assert "PRIVATE_REQUEST_ONLY" not in markup and str(root) not in markup
