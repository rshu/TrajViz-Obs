"""On-demand summaries in the dashboard's captured prompt comparison."""

from __future__ import annotations

import json
import logging
from html import escape
from uuid import uuid4

import gradio as gr
from agent_trajviz.i18n import paired_text
from agent_trajviz.insight.ui.shared import is_latest_run

from .errors import BridgeError
from .prompt_diff_summary import prompt_diff_pair, summarize_prompt_diff

logger = logging.getLogger(__name__)


def _locale(language) -> str:
    return "zh-CN" if language in ("zh", "zh-CN") else "en"


def _attribute(value: dict) -> str:
    return escape(json.dumps(value, ensure_ascii=False, separators=(",", ":")), quote=True)


def render_summary_control(detail: dict, run, language: str) -> str:
    delta = detail.get("component_delta") or {}
    counts = delta.get("counts") or {}
    if not any(type(counts.get(kind)) is int and counts[kind] > 0 for kind in ("added", "removed", "updated", "moved")):
        return ""
    if prompt_diff_pair(detail, run) is None:
        return ""
    baseline = delta.get("baseline_request_id")
    if not isinstance(baseline, str) or not baseline:
        return ""
    marker = _attribute({"revision": uuid4().hex, "request": detail["id"],
                         "baseline": baseline, "locale": _locale(language)})
    return (
        '<div class="dpi-ai-summary" data-obs-prompt-diff="' + marker + '">'
        '<button id="obs-prompt-diff-summarize" type="button" aria-controls="obs-prompt-diff-summary-result">'
        + paired_text("Summarize changes", "总结提示词变化") + '</button>'
        '<p class="dpi-note">' + paired_text(
            "Sends changed prompt excerpts and the later step’s tool titles and statuses to the analysis model in Settings.",
            "将变化的 prompt 模块节选和后一助手步骤的工具标题与状态发送给设置中的分析模型。") + '</p>'
        '<div id="obs-prompt-diff-summary-result" role="status" aria-live="polite"></div></div>'
    )


def _response(clicked: dict, status: str, text: str = "") -> str:
    payload = _attribute({"revision": clicked["revision"], "token": clicked["token"], "status": status, "text": text})
    return '<template data-obs-summary-response="' + payload + '"></template>'


def _summarize(run, selection, language, settings, intent, request: gr.Request | None = None):
    client = getattr(request, "session_hash", None)
    if run is None or not is_latest_run(client, run) or not isinstance(intent, str) or len(intent) > 4096:
        return gr.skip()
    try:
        clicked = json.loads(intent)
    except (ValueError, TypeError):
        return gr.skip()
    locale = _locale(language)
    if (not isinstance(clicked, dict) or type(clicked.get("token")) is not int
            or not isinstance(clicked.get("revision"), str)):
        return gr.skip()
    baseline = clicked.get("baseline")
    if (not isinstance(selection, str) or not selection or clicked.get("request") != selection
            or clicked.get("locale") != locale or not isinstance(baseline, str) or not baseline):
        return _response(clicked, "unavailable")
    text = ""
    try:
        text = summarize_prompt_diff(run, selection, locale, settings=settings, expected_baseline=baseline)
        status = "ready"
    except BridgeError as exc:
        status = {"prompt_diff_unavailable": "unavailable", "llm_not_configured": "configure"}.get(exc.code, "failed")
    except Exception as exc:  # noqa: BLE001 - unexpected provider failures must release the button without leaking details
        logger.warning("Prompt diff summary failed (%s)", type(exc).__name__)
        status = "failed"
    if not is_latest_run(client, run):
        return gr.skip()
    return _response(clicked, status, text)


def mount_prompt_diff_summary(app) -> None:
    if getattr(app, "_obs_prompt_diff_summary", False):
        return
    selection = next((entry for entry in app.fns.values()
                      if getattr(entry.fn, "__name__", "") == "on_prompt_select" and len(entry.inputs) == 3
                      and getattr(entry.inputs[1], "elem_id", None) == "prompt-request-selector"), None)
    ask = next((entry for entry in app.fns.values()
                if getattr(entry.fn, "__name__", "") == "on_analysis_ask" and len(entry.inputs) == 6), None)
    changes = next((tab for tab in app.blocks.values() if isinstance(tab, gr.Tab)
                    and any(getattr(child, "elem_id", None) == "prompt-changes" for child in tab.children)), None)
    if selection is None or ask is None or changes is None or not isinstance(ask.inputs[3], gr.State):
        raise BridgeError("dashboard_incompatible", "TrajViz's prompt summary controls changed.")
    with app, changes:
        event = gr.Textbox(elem_id="obs-prompt-diff-summary-action", elem_classes=["pc-bridge"])
        submit = gr.Button("Generate prompt summary", elem_id="obs-prompt-diff-summary-apply", elem_classes=["pc-bridge"])
        response = gr.HTML(elem_id="obs-prompt-diff-summary-delivery", elem_classes=["pc-bridge"])
        submit.click(fn=_summarize, inputs=[*selection.inputs, ask.inputs[3], event], outputs=[response],
                     show_progress="hidden", api_visibility="private", trigger_mode="multiple")
    app._obs_prompt_diff_summary = True


SUMMARY_JS = """() => {
  if (window.__obsPromptDiffSummaryBound) return;
  window.__obsPromptDiffSummaryBound = true;
  const selector = '#prompt-changes [data-obs-prompt-diff]';
  const captions = {
    busy: ['Summarizing changes…', '正在总结提示词变化…'],
    ready: ['AI analysis of the changes', 'AI 生成的变化分析'],
    unavailable: ['This comparison is no longer available.', '当前对比已不可用。'],
    configure: ['Configure an analysis model in Settings to summarize changes.', '请在设置中配置分析模型后再总结提示词变化。'],
    failed: ['Summary unavailable. Try again.', '暂时无法生成摘要，请重试。'],
  };
  let rendered = null;
  let pending = null;
  let token = 0;

  function status(panel, locale, kind, text) {
    const result = panel.querySelector('#obs-prompt-diff-summary-result');
    const label = captions[kind][locale === 'zh-CN' ? 1 : 0];
    const heading = document.createElement(kind === 'ready' ? 'strong' : 'span');
    heading.textContent = label;
    result.replaceChildren(heading);
    if (kind === 'ready') {
      const body = document.createElement('p');
      body.className = 'dpi-ai-summary-text';
      body.textContent = text;
      result.append(body);
    }
  }

  function currentPanel() {
    const panel = document.querySelector(selector);
    const marker = panel?.dataset.obsPromptDiff || null;
    if (marker !== rendered) {
      rendered = marker;
      pending = null;
      if (panel) {
        panel.querySelector('#obs-prompt-diff-summarize').disabled = false;
        panel.querySelector('#obs-prompt-diff-summary-result').replaceChildren();
      }
    }
    return panel;
  }

  document.addEventListener('click', event => {
    const button = event.target.closest?.('#obs-prompt-diff-summarize');
    const panel = button && currentPanel();
    if (!panel || button.disabled) return;
    const submit = document.querySelector('#obs-prompt-diff-summary-apply button, button#obs-prompt-diff-summary-apply');
    const {revision, request, baseline, locale} = JSON.parse(panel.dataset.obsPromptDiff);
    const intent = {revision, request, baseline, locale, token: ++token};
    if (!submit || !window.tvSetGradioText?.('#obs-prompt-diff-summary-action', JSON.stringify(intent))) {
      status(panel, locale, 'failed');
      return;
    }
    pending = {revision, token, locale};
    button.disabled = true;
    status(panel, locale, 'busy');
    queueMicrotask(() => submit.click());
  });

  new MutationObserver(() => {
    const panel = currentPanel();
    if (!panel || !pending) return;
    const node = document.querySelector('#obs-prompt-diff-summary-delivery [data-obs-summary-response]');
    if (!node) return;
    const response = JSON.parse(node.dataset.obsSummaryResponse);
    if (response.token !== pending.token || response.revision !== pending.revision) return;
    const {locale} = pending;
    pending = null;
    panel.querySelector('#obs-prompt-diff-summarize').disabled = false;
    status(panel, locale, response.status, response.text);
  }).observe(document.body, {childList: true, subtree: true,
    attributeFilter: ['data-obs-prompt-diff', 'data-obs-summary-response']});
  return [];
}"""
