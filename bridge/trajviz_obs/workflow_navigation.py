"""Mount the trace navigator beside the native Workflow controls."""
from __future__ import annotations

import inspect
import json
import logging
from html import escape
from uuid import uuid4

import gradio as gr
from agent_trajviz.insight.ui.shared import is_latest_run, safe_callback
from agent_trajviz.insight.ui.workflow_tab import WORKFLOW_JS

from .deveco_request_scope import workflow_request_links
from .deveco_requests import RequestCaptureError
from .workflow_navigation_model import workflow_navigation_data

logger = logging.getLogger(__name__)

_DETAIL_STORE = "var storeEl = document.querySelector('#wf-detail-store [data-b64]');"
_STEP_EVENT = """if (idx != null) {
                                    document.dispatchEvent(new CustomEvent('trajviz:workflow-step', {
                                        detail: Number(idx)
                                    }));
                                }
                                """


@safe_callback("Workflow trace navigation")
def _render_navigation(run, request: gr.Request | None = None):
    client = getattr(request, "session_hash", None)
    if run is None:
        return gr.update(value="", visible=False)
    if not is_latest_run(client, run):
        return gr.skip()
    payload = workflow_navigation_data(run)
    if not payload:
        return gr.update(value="", visible=False)
    try:
        for index, links in workflow_request_links(run).items():
            if index in payload["steps"]:
                payload["steps"][index]["requests"] = links
    except RequestCaptureError as exc:
        # The trajectory still works if its separately captured request bodies are unavailable.
        logger.debug("Workflow request links unavailable (%s)", type(exc).__name__)
    if not is_latest_run(client, run):
        return gr.skip()
    # Gradio reconciles template attributes, while inert template children keep
    # their original content. Give every load a new value, including unchanged
    # snapshots whose native detail panel is reset by Load Trajectory.
    payload["revision"] = uuid4().hex
    data = escape(json.dumps(payload, ensure_ascii=True, separators=(",", ":")), quote=True)
    return gr.update(value=f'<template class="obs-trace-data" data-obs-trace="{data}"></template>', visible=True)


def mount_workflow_navigation(app: gr.Blocks) -> bool:
    if getattr(app, "_obs_workflow_navigation", False):
        return True
    loaders = [entry.fn for entry in app.fns.values() if getattr(entry.fn, "__name__", "") == "_do_load"]
    tabs = next((block for block in app.children if isinstance(block, gr.Tabs)), None)
    workflow = next((tab for tab in getattr(tabs, "children", ()) if getattr(tab, "label", "") == "Workflow"), None)
    if workflow is None or len(loaders) != 1:
        return False
    slots = inspect.getclosurevars(inspect.unwrap(loaders[0])).nonlocals.get("slots")
    state_run = slots.get("state_run") if isinstance(slots, dict) else None
    native = next((block for block in app.blocks.values() if isinstance(block, gr.HTML)
                   and block.js_on_load == WORKFLOW_JS), None)
    if not isinstance(state_run, gr.State) or native is None or WORKFLOW_JS.count(_DETAIL_STORE) != 1:
        return False

    native.js_on_load = WORKFLOW_JS.replace(_DETAIL_STORE, _STEP_EVENT + _DETAIL_STORE, 1)
    with app:
        with workflow:
            navigator = gr.HTML("", elem_classes=["obs-workflow-navigation"], visible=False)
        workflow.children.remove(navigator)
        workflow.children.insert(0, navigator)
        state_run.change(_render_navigation, inputs=[state_run], outputs=[navigator],
                         api_visibility="private", trigger_mode="always_last")
    app._obs_workflow_navigation = True
    return True


def mount_navigation_script(page: gr.Blocks) -> None:
    from .workflow_navigation_ui import NAVIGATION_JS

    script = """() => {
        const root = document.querySelector('.gradio-container');
        if (!root) return [];
        let requestJump = 0;
        window.tvOpenWorkflowPromptRequest = id => {
            if (typeof window.tvClickMainTab !== 'function') return;
            const jump = ++requestJump;
            const finish = performance.now() + 2000;
            if (window.tvActiveMainTab?.() === 'Workflow') {
                window.tvPushTabReturnPoint?.('Prompt Evolution');
            }
            window.tvClickMainTab('Prompt Evolution');
            const select = () => {
                if (jump !== requestJump) return;
                const button = root.querySelector('#pc-select-request button, button#pc-select-request');
                if (window.tvActiveMainTab?.() === 'Prompt Evolution' && button
                    && window.tvSetGradioText?.('#pc-request-bridge', id)) {
                    queueMicrotask(() => button.click());
                } else if (performance.now() < finish) {
                    requestAnimationFrame(select);
                }
            };
            requestAnimationFrame(select);
        };
        (""" + NAVIGATION_JS + """)(root);
        return [];
    }"""
    page.load(fn=None, js=script)
