"""Mount the trace navigator beside the native Workflow controls."""
from __future__ import annotations

import inspect
import json
import logging
from functools import wraps
from html import escape
from uuid import uuid4

import gradio as gr
from agent_trajviz.insight.ui.workflow_tab import WORKFLOW_JS

from .deveco_request_scope import workflow_request_links
from .deveco_requests import RequestCaptureError
from .workflow_experience import prepare_reviews
from .workflow_navigation_model import workflow_navigation_data
from .workflow_review import REVIEW_JS, mount_review

logger = logging.getLogger(__name__)

_DETAIL_STORE = "var storeEl = document.querySelector('#wf-detail-store [data-b64]');"
_STEP_EVENT = """if (idx != null) {
                                    document.dispatchEvent(Object.assign(new CustomEvent('trajviz:workflow-step', {
                                        detail: Number(idx)
                                    }), {workflowAction: opts.navigatorAction}));
                                }
                                """


def _render_navigation(run, history=(), state=None):
    if run is None:
        return gr.update(value="", visible=False)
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
    # Gradio reconciles template attributes, while inert template children keep
    # their original content. Give every load a new value, including unchanged
    # snapshots whose native detail panel is reset by Load Trajectory.
    payload["revision"] = uuid4().hex
    if state is not None or history:
        briefs = prepare_reviews(run, payload, history)
        if state is not None:
            state.update(revision=payload["revision"], briefs=briefs)
            payload["review"] = True
    data = escape(json.dumps(payload, ensure_ascii=True, separators=(",", ":")), quote=True)
    return gr.update(value=f'<template class="obs-trace-data" data-obs-trace="{data}"></template>', visible=True)


def mount_workflow_navigation(app: gr.Blocks, history=()) -> bool:
    if getattr(app, "_obs_workflow_navigation", False):
        return True
    loaders = [entry for entry in app.fns.values() if getattr(entry.fn, "__name__", "") == "_do_load"]
    tabs = next((block for block in app.children if isinstance(block, gr.Tabs)), None)
    workflow = next((tab for tab in getattr(tabs, "children", ()) if getattr(tab, "label", "") == "Workflow"), None)
    if workflow is None or len(loaders) != 1:
        return False
    loader = loaders[0]
    original_load = loader.fn
    slots = inspect.getclosurevars(inspect.unwrap(original_load)).nonlocals.get("slots")
    state_run = slots.get("state_run") if isinstance(slots, dict) else None
    native = next((block for block in app.blocks.values() if isinstance(block, gr.HTML)
                   and block.js_on_load == WORKFLOW_JS), None)
    if (not isinstance(state_run, gr.State) or state_run not in loader.outputs
            or native is None or WORKFLOW_JS.count(_DETAIL_STORE) != 1):
        return False

    native.js_on_load = WORKFLOW_JS.replace(_DETAIL_STORE, _STEP_EVENT + _DETAIL_STORE, 1)
    with app:
        with workflow:
            navigator = gr.HTML("", elem_classes=["obs-workflow-navigation"], visible=False)
        workflow.children.remove(navigator)
        workflow.children.insert(0, navigator)

    review = mount_review(app, workflow, state_run)

    @wraps(original_load)
    def load_with_navigation(*args, **kwargs):
        outputs = original_load(*args, **kwargs)
        # Gradio may coalesce State.change events for repeated loads of the
        # same file. Publish the cards and their navigator in one response.
        state = {} if review is not None else None
        try:
            outputs[navigator] = _render_navigation(outputs[state_run], history, state)
        except Exception:
            logger.exception("Workflow navigation could not render")
            outputs[navigator] = gr.update(value="", visible=False)
        if review is not None:
            outputs[review] = state
        return outputs

    loader.fn = load_with_navigation
    loader.outputs = [*loader.outputs, navigator]
    if review is not None:
        loader.outputs.append(review)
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
        """ + REVIEW_JS + """
        (""" + NAVIGATION_JS + """)(root);
        return [];
    }"""
    page.load(fn=None, js=script)
