"""Render one native Workflow detail panel when a browser selects its step."""

from __future__ import annotations

import inspect
import json
import logging
import re
from functools import wraps
from html import escape
from uuid import uuid4

import gradio as gr
from agent_trajviz import Trajectory
from agent_trajviz.i18n import paired_text
from agent_trajviz.insight.ui.shared import is_latest_run

from .errors import BridgeError

logger = logging.getLogger(__name__)


def detail_store(_steps: list[dict]) -> str:
    """Keep native selection working without pre-rendering every Content/Metrics/Raw panel."""
    return f'<div data-b64="e30=" data-obs-workflow-details="{uuid4().hex}" style="display:none"></div>'


def render_detail(run, steps, revision, intent, request: gr.Request | None = None):
    """Use only this browser's loaded steps; a client-supplied index never opens a source file."""
    client = getattr(request, "session_hash", None)
    if not isinstance(run, Trajectory) or not is_latest_run(client, run) or not isinstance(steps, list):
        return gr.skip()
    if not isinstance(intent, str) or len(intent) > 512:
        return gr.skip()
    try:
        selected = json.loads(intent)
    except (ValueError, TypeError):
        return gr.skip()
    if (not isinstance(selected, dict) or type(selected.get("index")) is not int
            or type(selected.get("token")) is not int or not 0 <= selected["token"] < 2 ** 53
            or not isinstance(revision, str) or len(revision) != 32 or selected.get("revision") != revision):
        return gr.skip()
    step = next((step for step in steps if isinstance(step, dict) and step.get("index") == selected["index"]), None)
    if step is None:
        return gr.skip()
    from agent_trajviz.insight.rendering import format_step_detail

    try:
        body = format_step_detail(step)
    except Exception as exc:  # noqa: BLE001 - match the native per-step rendering fallback without exposing content
        logger.warning("Workflow detail could not render (%s)", type(exc).__name__)
        body = '<div class="dp-tool-meta">' + paired_text(
            "This step could not be rendered. Try another step.", "无法显示此步骤的详情，请选择其他步骤。") + '</div>'
    if not is_latest_run(client, run):
        return gr.skip()
    payload = escape(json.dumps({"revision": selected["revision"], "token": selected["token"],
                                 "index": selected["index"], "html": body},
                                ensure_ascii=True, separators=(",", ":")), quote=True)
    return f'<span data-obs-workflow-detail-response="{payload}"></span>'


DETAIL_JS = r"""() => {
  if (window.__obsWorkflowDetailsBound) return [];
  window.__obsWorkflowDetailsBound = true;
  const root = document.querySelector('.gradio-container');
  if (!root) return [];
  let token = 0;
  let pending = null;
  let revision = null;
  let delivered = null;
  const marker = () => root.querySelector('#wf-detail-store [data-obs-workflow-details]');
  const current = () => {
    const value = marker()?.dataset.obsWorkflowDetails || null;
    if (value !== revision) { revision = value; pending = null; token++; }
    return value;
  };
  document.addEventListener('trajviz:workflow-step', event => {
    const version = current();
    const index = event.detail;
    const field = root.querySelector('#obs-workflow-detail-action textarea, #obs-workflow-detail-action input');
    const button = root.querySelector('#obs-workflow-detail-apply button, button#obs-workflow-detail-apply');
    const target = root.querySelector('#wf-detail-content');
    if (!version || !Number.isSafeInteger(index) || !field || !button || !target) return;
    pending = {revision: version, index, token: ++token, focus: event.workflowAction === 'inspect'};
    target.innerHTML = '<div class="dp-tool-meta" role="status"><span data-tv-i18n="" '
      + 'data-tv-i18n-en="Loading step details…" data-tv-i18n-zh="正在加载步骤详情…">Loading step details…</span></div>';
    const prototype = field instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(prototype, 'value').set.call(field, JSON.stringify(pending));
    field.dispatchEvent(new Event('input', {bubbles: true}));
    queueMicrotask(() => button.click());
  });
  const apply = () => {
    current();
    const value = root.querySelector('#obs-workflow-detail-delivery [data-obs-workflow-detail-response]')
      ?.dataset.obsWorkflowDetailResponse;
    if (!value || value === delivered) return;
    delivered = value;
    let result;
    try { result = JSON.parse(value); } catch { return; }
    if (!pending || result.revision !== revision || result.token !== pending.token || result.index !== pending.index
        || String(result.index) !== String(window.__wfSelectedStep)
        || !document.getElementById('wf-card-' + result.index) || typeof result.html !== 'string') return;
    const target = root.querySelector('#wf-detail-content');
    if (!target) return;
    target.innerHTML = result.html;
    const panel = target.closest('.detail-panel');
    if (panel) panel.scrollTop = 0;
    if (pending.focus) {
      const header = target.querySelector('.dp-header');
      if (header) {
        header.setAttribute('tabindex', '-1');
        header.focus({preventScroll: true});
        header.scrollIntoView({block: 'start'});
      }
    }
    pending = null;
  };
  let queued = false;
  const observer = new MutationObserver(() => {
    if (queued) return;
    queued = true;
    requestAnimationFrame(() => { queued = false; apply(); });
  });
  const delivery = root.querySelector('#obs-workflow-detail-delivery');
  observer.observe(delivery || root, {childList: true, subtree: true, attributes: true,
    attributeFilter: ['data-obs-workflow-detail-response']});
  apply();
  return [];
}"""


def mount_workflow_details(app: gr.Blocks) -> None:
    if getattr(app, "_obs_workflow_details", False):
        return
    loader = next((entry for entry in app.fns.values() if getattr(entry.fn, "__name__", "") == "_do_load"), None)
    slots = inspect.getclosurevars(inspect.unwrap(loader.fn)).nonlocals.get("slots") if loader else None
    state_run, state_steps = (slots.get("state_run"), slots.get("state_steps")) if isinstance(slots, dict) else (None, None)
    if not isinstance(state_run, gr.State) or not isinstance(state_steps, gr.State):
        raise BridgeError("dashboard_incompatible", "TrajViz's Workflow state changed.")
    if not getattr(app, "_obs_workflow_navigation", False):
        raise BridgeError("dashboard_incompatible", "TrajViz's Workflow selection changed.")
    store = slots.get("detail_store")
    if not isinstance(store, gr.HTML) or store not in loader.outputs:
        raise BridgeError("dashboard_incompatible", "TrajViz's Workflow detail store changed.")
    with app:
        revision = gr.State("")
        action = gr.Textbox(elem_id="obs-workflow-detail-action", elem_classes=["pc-bridge"])
        button = gr.Button("Load step details", elem_id="obs-workflow-detail-apply", elem_classes=["pc-bridge"])
        delivery = gr.HTML(elem_id="obs-workflow-detail-delivery", elem_classes=["pc-bridge"])
        button.click(fn=render_detail, inputs=[state_run, state_steps, revision, action], outputs=[delivery],
                     api_name="obs_workflow_step_detail", api_visibility="private", show_progress="hidden",
                     concurrency_id="obs-workflow-detail", trigger_mode="always_last")
        app.load(fn=None, js=DETAIL_JS)
    original_load = loader.fn

    @wraps(original_load)
    def load_with_revision(*args, **kwargs):
        outputs = original_load(*args, **kwargs)
        marker = outputs.get(store, "")
        match = re.search(r'data-obs-workflow-details="([a-f0-9]{32})"', marker) if isinstance(marker, str) else None
        outputs[revision] = match[1] if match else ""
        outputs[delivery] = ""
        return outputs

    loader.fn = load_with_revision
    loader.outputs = [*loader.outputs, revision, delivery]
    app._obs_workflow_details = True
