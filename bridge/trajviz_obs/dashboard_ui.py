"""Plugin presentation around the full native TrajViz dashboards.

Reuse every upstream component and callback. Keep navigation before the body,
put session health in Overview's Summary, and bound dense charts and filters.
"""

from __future__ import annotations

import functools
import inspect
import json
import re
import textwrap
from html import escape
from pathlib import Path
from typing import TYPE_CHECKING, Any, get_type_hints

from .compat import attribution_message, input_path, write_dashboard_report
from .dashboard_language import configure_language, dashboard_guide, translation_head
from .dashboard_timeline import timeline_builder
from .errors import BridgeError
from .native_quality import _clone_native_function

if TYPE_CHECKING:
    import gradio as gr

_MAX_EXPANDED_TOOL_CHARS = 200_000
_MAX_EXPANDED_TOTAL_CHARS = 2_000_000
_EXPANDED_OVERFLOW_PREVIEW_CHARS = 500
_EMPTY_CHART = {
    "token-chart": ("y", "No step token usage was recorded."),
    "duration-chart": ("y", "No step durations were recorded."),
    "gantt-chart": ("x", "No drawable execution intervals. A recorded start and positive duration are required."),
}
_GANTT_STEP = re.compile(r"^<b>Step (\d+)</b> ")
_GANTT_TOKEN_COUNT = re.compile(r"(?<=<br>)-?[\d,]+ tokens$")

_CSS = """
.obs-dashboard .main { width: 100% !important; min-width: 0 !important; max-width: 1440px !important;
  margin: auto; padding: clamp(12px, 2vw, 24px) !important; }
.obs-dashboard, .obs-dashboard * { box-sizing: border-box; }
.obs-dashboard .main, .obs-dashboard .wrap, .obs-dashboard .contain,
.obs-dashboard .tabs, .obs-dashboard .tabitem, .obs-dashboard .row, .obs-dashboard .column {
  min-width: 0 !important; max-width: 100%;
}
.obs-dashboard:has(#analysis-sidebar.right:not(.open)) { --obs-sidebar-closed: 1; }
.obs-dashboard .obs-guide { padding: 12px 16px; border: 1px solid var(--ov-border, #dce3ef);
  border-radius: 10px; background: var(--ov-nav-bg, #f8fafc); color: var(--ov-text, #0f172a); }
.obs-dashboard .obs-dashboard-heading {
  align-items: center; gap: 6px 12px; flex-wrap: wrap; min-height: 36px; }
.obs-dashboard .obs-dashboard-heading > .obs-guide-block {
  flex: 1 1 320px !important; min-width: 0 !important; }
.obs-dashboard .obs-dashboard-heading > .obs-guide-block:has(.obs-session-guide) {
  flex: 0 1 auto !important; width: auto !important; }
.obs-dashboard .obs-dashboard-heading > .obs-guide-block:has(.obs-session-guide details[open]) {
  flex: 1 1 100% !important; }
.obs-dashboard .obs-dashboard-heading > :is(#tv-app-header, #tv-converge-header) {
  padding: 0; margin: 0 0 0 auto; flex: 0 0 auto !important; width: auto !important;
  min-width: 0 !important; display: flex; align-items: center; gap: 6px; flex-wrap: nowrap; }
.obs-dashboard .obs-dashboard-heading > :is(#tv-app-header, #tv-converge-header) > * {
  flex: 0 0 auto !important; min-width: 0 !important; width: auto !important; }
.obs-dashboard .obs-dashboard-heading > #tv-app-header {
  padding-right: calc(var(--obs-sidebar-closed, 0) * 184px) !important; }
.obs-dashboard .obs-dashboard-heading > :is(#tv-app-header, #tv-converge-header) .form {
  flex: 0 0 auto !important; min-width: 0 !important; width: auto !important; }
.obs-dashboard .obs-session-chip { flex: 0 1 auto !important; width: auto !important; min-width: 0 !important; align-self: center; }
.obs-dashboard .obs-session-chip .html-container { padding: 0 !important; }
.obs-dashboard .obs-session-chip:not(:has(.obs-session-pill)) { display: none; }
.obs-dashboard .obs-session-pill { display: inline-flex; align-items: center; gap: 6px; max-width: 100%;
  padding: 4px 10px; border: 1px solid var(--ov-border, #dce3ef); border-radius: 999px;
  background: var(--ov-card, #ffffff); color: var(--ov-text, #0f172a); font-size: 12px; line-height: 1.3; }
.obs-dashboard .obs-session-name { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; max-width: 28ch; }
.obs-dashboard .obs-session-meta { color: var(--ov-muted, #475569); white-space: nowrap; font-variant-numeric: tabular-nums; }
.obs-dashboard .obs-session-sep { color: var(--ov-border, #cbd5e1); }
.obs-dashboard .obs-header-btn { display: inline-flex; align-items: center; gap: 5px; min-height: 30px;
  padding: 4px 10px; border: 1px solid var(--ov-border, var(--cvg-border, #dce3ef)); border-radius: 6px;
  background: var(--ov-card, var(--cvg-card, #ffffff)); color: var(--ov-text, var(--cvg-text, #0f172a));
  font: inherit; font-size: 12px; font-weight: 550; cursor: pointer; white-space: nowrap; flex-shrink: 0; }
.obs-dashboard .obs-header-btn:hover:not(:disabled) {
  border-color: var(--ov-accent, var(--cvg-accent, #1d4ed8)); color: var(--ov-accent, var(--cvg-accent, #1d4ed8)); }
.obs-dashboard .obs-header-btn:disabled { opacity: 0.48; cursor: not-allowed; }
.obs-dashboard .obs-header-btn:focus-visible { outline: 2px solid var(--ov-accent, #2563eb); outline-offset: 2px; }
.obs-dashboard #tv-app-header #obs-header-export { order: -2; }
.obs-dashboard #tv-app-header #obs-header-settings { order: -1; }
.obs-dashboard .obs-alert-rail { border: 0 !important; background: transparent !important; box-shadow: none !important; margin: 0 !important; }
.obs-dashboard .obs-alert-rail, .obs-dashboard .obs-alert-rail .html-container { padding: 0 !important; }
.obs-dashboard .obs-alert-rail:not(:has(.obs-alert-item:not([hidden]))) { display: none; }
.obs-dashboard .obs-alert-item { position: relative; padding: 8px 32px 8px 12px; margin: 2px 0 6px; border-radius: 8px;
  border: 1px solid var(--ov-banner-border, #f59e0b); background: var(--ov-banner-bg, #fffbeb);
  color: var(--ov-text, #0f172a); font-size: 13px; line-height: 1.45; overflow-wrap: anywhere; }
.obs-dashboard .obs-alert-item.obs-alert-error,
.obs-dashboard .obs-alert-item.obs-alert-label {
  padding-right: 12px; border-color: var(--ov-error-border, #fca5a5); background: var(--ov-error-bg, #fef2f2); }
.obs-dashboard .obs-alert-item .summary-banner { margin: 0; padding: 0; border: 0; background: transparent; }
.obs-dashboard .obs-alert-item p { margin: 0 0 4px; }
.obs-dashboard .obs-alert-item p:last-child { margin-bottom: 0; }
.obs-dashboard .obs-alert-group > summary { cursor: pointer; font-weight: 550; color: var(--ov-warn, #b45309); }
.obs-dashboard .obs-alert-group-body { margin-top: 6px; max-height: 180px; overflow-y: auto; padding-right: 6px; }
.obs-dashboard .obs-alert-dismiss { position: absolute; top: 6px; right: 8px; border: 0; background: transparent;
  color: var(--ov-muted, #475569); cursor: pointer; font-size: 15px; line-height: 1; padding: 2px 6px; border-radius: 4px; }
.obs-dashboard .obs-alert-dismiss:hover { background: var(--ov-link-hover-bg, rgba(15, 23, 42, 0.08)); color: var(--ov-text, #0f172a); }
.obs-dashboard:has(#obs-alert-rail .obs-alert-banner) .obs-summary-status { display: none; }
.obs-dashboard:has(#obs-alert-rail .obs-alert-label) .label-status-badge:has([role="alert"]) { display: none; }
.obs-dashboard .obs-guide-header { display: flex; flex-wrap: wrap; align-items: baseline; gap: 4px 16px; }
.obs-dashboard .obs-guide h1 { font-size: 19px; margin: 0; line-height: 1.4; }
.obs-dashboard .obs-guide details { margin-top: 6px; }
.obs-dashboard .obs-guide summary { color: var(--ov-accent, #1d4ed8); font-size: 12px; cursor: pointer; }
.obs-dashboard .obs-guide :is(summary, a):focus-visible { outline: 2px solid var(--ov-accent, #2563eb);
  outline-offset: 3px; border-radius: 4px; }
.obs-dashboard .obs-guide-block .html-container { padding: 0 !important; }
.obs-dashboard .obs-guide-grid { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 16px; margin-top: 12px; }
.obs-dashboard .obs-guide p { font-size: 13px; line-height: 1.5; margin: 0; overflow-wrap: anywhere; }
.obs-dashboard .obs-guide-charts { font-size: 12px; color: var(--ov-accent, #1d4ed8); text-decoration: underline; }
.obs-dashboard .obs-guide.obs-session-guide { display: flex; align-items: center; flex-wrap: wrap;
  gap: 6px 18px; padding: 0; background: transparent; border: 0; }
.obs-dashboard .obs-session-guide h1 { display: flex; align-items: center; gap: 9px; letter-spacing: -.03em; }
.obs-dashboard .obs-session-guide details { margin: 0; }
.obs-dashboard .obs-session-guide details[open] { flex-basis: 100%; padding: 12px;
  background: var(--ov-nav-bg); border-radius: 8px; }
.obs-dashboard .obs-session-guide :is(a, summary) { padding: 6px 0; font-weight: 550; font-size: 13px; }
.obs-dashboard #obs-summary-chart-guide, .obs-dashboard .obs-section-chart-guide { scroll-margin-top: 76px; }
.obs-dashboard .section-guide-tip button.section-guide-trigger {
  padding: 0; border: 0; border-bottom: 1px dotted currentColor; background: transparent; font-family: inherit;
}
.obs-dashboard .section-guide-tip button.section-guide-trigger:focus-visible {
  outline: 2px solid var(--ov-accent, #1d4ed8); outline-offset: 2px;
}
.obs-dashboard .section-guide-tip.obs-guide-dismissed .section-guide-pop {
  display: none;
}
.obs-dashboard .obs-guide strong { display: block; margin-bottom: 3px; }
.obs-dashboard .obs-model-note { font-size: 12px !important; margin-top: 12px !important;
  color: var(--ov-muted, #475569); }
.obs-dashboard .obs-model-note strong { display: inline; }
.obs-dashboard .obs-source-controls { margin-bottom: 0; }
.obs-dashboard:not([data-obs-source-settled]) .obs-source-controls :is([data-testid="accordion-content"], button.label-wrap ~ *) {
  display: none !important;
}
.obs-dashboard:not(:has(#obs-alert-rail .obs-alert-error)) .obs-summary-preloaded:not(:has(.ov-kpi-grid))::before {
  content: ""; display: block; height: min(720px, 78vh); flex-shrink: 0;
}
.obs-dashboard:not([data-obs-source-settled]) .obs-source-controls > button.open { margin-bottom: 0 !important; }
.obs-dashboard:not([data-obs-source-settled]) .obs-source-controls > button.open .icon {
  transform: rotate(90deg) !important;
}
.obs-dashboard .upload-row { padding-top: 8px; }
.obs-dashboard .overview-kpi-strip { margin: 0; padding: 0 !important; }
.obs-dashboard .overview-kpi-strip .html-container { padding: 0 !important; }
.obs-dashboard .ov-kpi-grid { grid-template-columns: repeat(5, minmax(0, 1fr)); gap: 10px; }
.obs-dashboard .ov-kpi-card { min-width: 0; overflow-wrap: anywhere; padding: 12px 14px;
  box-shadow: none; border-radius: 9px; }
.obs-dashboard .ov-kpi-card:not([role=link]):hover { box-shadow: none; transform: none; }
.obs-dashboard .ov-kpi-label { text-transform: none; font-size: 12px; letter-spacing: 0; }
.obs-dashboard .ov-kpi-card--issues .ov-kpi-value::after { content: " ↓"; font-size: 16px; color: var(--ov-accent); }
.obs-dashboard .ov-kpi-value { font-size: 22px; font-variant-numeric: tabular-nums; }
.obs-dashboard .ov-kpi-breakdown { max-height: 3.8em; padding-right: 12px; scrollbar-gutter: stable; scrollbar-width: thin; }
.obs-dashboard .ov-kpi-breakdown::-webkit-scrollbar { width: 5px; }
.obs-dashboard .ov-kpi-breakdown-count { flex-shrink: 0; font-variant-numeric: tabular-nums; }
.obs-dashboard .ov-kpi-card[data-status=bad] .ov-kpi-sub + div[style] { color: var(--ov-bad) !important; }
.obs-dashboard .ov-kpi-card[data-status=warn] .ov-kpi-sub + div[style] { color: var(--ov-warn) !important; }
.obs-dashboard .ov-kpi-card[data-status=good] .ov-kpi-sub + div[style] { color: var(--ov-success) !important; }
.obs-dashboard .obs-metric-toggle { display: none; }
.obs-dashboard .obs-summary-status, .obs-dashboard .obs-summary-status > .block,
.obs-dashboard .obs-summary-status .html-container,
.obs-dashboard .label-status-badge .html-container { padding: 0 !important; }
.obs-dashboard .obs-summary-status:not(:has(.summary-banner)) { display: none; }
/* Keep data-loss warnings and label errors first without reordering interactive label links. */
.obs-dashboard .obs-summary-status,
.obs-dashboard .label-status-badge:has([role="alert"]) { order: -1; }
.obs-dashboard [data-help]::after { left: 0; transform: none; max-width: 100%; }
/* Let issue cards and their actions scroll with the page. */
.obs-dashboard #overview-issues { scroll-margin-top: 68px; margin: 0; }
.obs-dashboard .overview-issues-body { max-height: none; overflow: visible; scrollbar-gutter: auto; padding: 0 14px 6px; }
.obs-dashboard .overview-issues-summary { padding: 12px 14px; font-size: 15px; }
.obs-dashboard .overview-issues-summary-meta { font-variant-numeric: tabular-nums; }
.obs-dashboard .overview-issues-hint { line-height: 1.5; margin: 10px 0; }
.obs-dashboard details.overview-issue-card { margin: 0 0 8px; border-radius: 6px;
  background: var(--ov-nav-bg); padding: 0 14px; overflow-wrap: anywhere; }
.obs-dashboard details.overview-issue-card[open] { padding-bottom: 12px; }
.obs-dashboard summary.overview-issue-head { cursor: pointer; list-style: none; gap: 6px 10px;
  align-items: baseline; padding: 12px 0; }
.obs-dashboard summary.overview-issue-head::-webkit-details-marker { display: none; }
.obs-dashboard summary.overview-issue-head::after { content: ""; flex: none; width: 7px; height: 7px;
  border: solid var(--ov-muted); border-width: 0 1.5px 1.5px 0; transform: rotate(-45deg); }
.obs-dashboard [open] > summary.overview-issue-head::after { transform: translateY(-2px) rotate(45deg); }
.obs-dashboard summary.overview-issue-head .overview-issue-index { min-width: 0; }
.obs-dashboard [open] > summary.overview-issue-head .overview-issue-label-ai { display: none; }
.obs-dashboard summary.overview-issue-head .overview-issue-title { flex: 1; min-width: 0; line-height: 1.5; }
.obs-dashboard .overview-issue-card :is(.overview-issue-why, .overview-issue-action) {
  font-size: 13px; margin: 0 0 8px; color: var(--ov-text); line-height: 1.55; }
.obs-dashboard .overview-issue-card .overview-issue-label { font-size: 11px; }
.obs-dashboard .overview-issue-card .overview-issue-action .overview-issue-label { color: var(--ov-accent); }
.obs-dashboard .overview-issue-card .insight-step-link { display: inline-block; padding: 4px 8px !important;
  font-size: 12px !important; margin-bottom: 4px; }
.obs-dashboard .obs-issue-actions { display: flex; flex-wrap: wrap; align-items: center; gap: 4px 18px;
  margin-top: 6px; border-top: 1px solid var(--ov-border); padding-top: 8px; }
.obs-dashboard .obs-issue-actions > :is(button, details) { margin: 0; min-width: 0; }
.obs-dashboard .obs-issue-actions details[open] { flex-basis: 100%; }
.obs-dashboard .obs-issue-actions button.overview-issue-analyze { margin-left: auto !important; min-height: 30px;
  background: var(--ov-card); color: var(--ov-accent); border-color: var(--ov-border); }
.obs-dashboard .obs-issue-actions button.overview-issue-analyze:hover { border-color: var(--ov-accent); }
.obs-dashboard .obs-analyze-confirm { flex-basis: 100%; display: flex; flex-wrap: wrap; align-items: center;
  gap: 8px; padding: 8px 10px; margin-top: 6px; border: 1px solid var(--ov-border); border-radius: 6px;
  background: var(--ov-card); color: var(--ov-text); font-size: 12px; }
.obs-dashboard .obs-analyze-confirm-note { flex: 1 1 200px; color: var(--ov-muted); }
.obs-dashboard .obs-analyze-confirm button { min-height: 28px; padding: 4px 10px; border-radius: 5px;
  font: inherit; font-weight: 550; cursor: pointer; border: 1px solid var(--ov-border);
  background: var(--ov-nav-bg); color: var(--ov-text); }
.obs-dashboard .obs-analyze-confirm button.obs-analyze-confirm-send { background: var(--ov-accent);
  color: #ffffff; border-color: var(--ov-accent); }
.obs-dashboard .overview-issue-tech summary, .obs-dashboard .obs-recap summary {
  cursor: pointer; font-size: 13px; color: var(--ov-muted); padding: 4px 0; }
.obs-dashboard .obs-issue-guidance summary { color: var(--ov-accent); font-weight: 600; }
.obs-dashboard .obs-issue-guidance[open] { margin: 8px 0; background: var(--ov-card);
  border: 1px solid var(--ov-border); padding: 8px 12px; border-radius: 6px; }
.obs-dashboard .obs-issue-guidance .overview-issue-detail { color: var(--ov-text); font-size: 13px; padding: 3px 0; }
.obs-dashboard .obs-recap { margin-top: 6px; }
.obs-dashboard #overview-issues :is(summary, button):focus-visible, .obs-dashboard .obs-recap summary:focus-visible {
  outline: 2px solid var(--ov-accent); outline-offset: 2px; border-radius: 4px; }
.obs-dashboard .obs-findings .html-container { padding: 0 !important; }
/* Gradio's dark hover text otherwise lands on the native light button fill. */
.obs-dashboard .obs-findings button.secondary {
  --button-secondary-background-fill: var(--ov-card);
  --button-secondary-background-fill-hover: var(--ov-link-hover-bg);
  --button-secondary-text-color: var(--ov-text);
  --button-secondary-text-color-hover: var(--ov-accent);
}
.obs-dashboard .obs-findings button.secondary:focus-visible {
  outline: 2px solid var(--ov-accent); outline-offset: 2px; }
.obs-dashboard .agent-cards-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 300px), 1fr)); }
.obs-dashboard .agent-card { min-width: 0; max-width: none; overflow-wrap: anywhere; }
.obs-dashboard .agent-card-header { flex-wrap: wrap; }
.obs-dashboard .agent-card-grid { grid-template-columns: minmax(max-content, 1.35fr) repeat(2, minmax(0, 1fr)); gap: 8px 10px; }
.obs-dashboard .agent-kpi-val { white-space: nowrap; overflow-wrap: normal; font-variant-numeric: tabular-nums; font-size: 14px; }
.obs-dashboard .overview-section-content { min-width: 0 !important; }
.obs-dashboard .overview-section-nav { top: 56px; gap: 6px; }
.obs-dashboard .overview-section-nav .overview-section-radio label { border: 0; box-shadow: none; }
.obs-dashboard .overview-section-nav .overview-section-radio label:not(:has(input:checked)) { background: transparent; }
.obs-dashboard .overview-section-nav .overview-section-radio label:hover { background: var(--ov-table-header-bg); }
.obs-dashboard .obs-main-tabs > .tab-wrapper { position: sticky; top: 0; z-index: 40 !important;
  background: var(--ov-bg, var(--cvg-bg, var(--body-background-fill, #ffffff))) !important;
  border-bottom: 1px solid var(--ov-border, var(--cvg-border, #e2e8f0));
  padding-right: calc(var(--obs-sidebar-closed, 0) * 190px); }
.obs-dashboard #analysis-sidebar.right:not(.open) .toggle-button {
  top: 0; z-index: 50 !important; min-height: 30px; gap: 6px; padding: 5px 10px; box-shadow: none;
  background: var(--ov-card); border-color: var(--ov-border); }
.obs-dashboard #analysis-sidebar.right.open { z-index: 60 !important; }
.obs-dashboard #analysis-sidebar .analysis-chatbot .placeholder-content { padding: 14px 16px; line-height: 1.55; }
.obs-dashboard #analysis-sidebar.right:not(.open) .toggle-button :is(.chevron, svg),
.obs-dashboard #analysis-sidebar.right:not(.open) .toggle-button::after { color: var(--ov-accent); font-size: 13px; }
html[lang="zh-CN"] .gradio-container .contain #analysis-sidebar.right:not(.open) .toggle-button::after { content: "AI 轨迹分析"; }
.obs-dashboard .obs-main-tabs [role="tab"] { flex-shrink: 0; white-space: nowrap; }
.obs-dashboard .obs-chart, .obs-dashboard .resizable-chart {
  min-width: 0 !important; max-height: 720px !important; overflow: auto !important;
  border: 1px solid var(--ov-border, #dce3ef); border-radius: 8px; scrollbar-width: thin;
}
.obs-dashboard .obs-chart > .js-plotly-plot { min-width: 0; width: 100%; }
.obs-dashboard .obs-chart:has(> .empty) { display: none !important; }
.obs-dashboard .obs-chart-row { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 640px), 1fr)); }
.obs-dashboard .obs-summary-charts { grid-template-columns: repeat(auto-fit, minmax(min(100%, 420px), 1fr)); }
.obs-dashboard .token-step-explain { min-width: 0; overflow-wrap: anywhere; }
.obs-dashboard .tv-token-step-detail { scroll-margin-top: 64px; }
.obs-dashboard .obs-token-control { display: none !important; }
.obs-dashboard .obs-token-picker-row { margin-top: 6px; max-width: 460px; }
.obs-dashboard .obs-cli-cmd { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  font-size: 0.92em; padding: 1px 5px; border-radius: 4px;
  background: var(--ov-nav-bg, #f1f5f9); border: 1px solid var(--ov-border, #dce3ef); }
.obs-dashboard .obs-cli-copy { display: inline-flex; align-items: center; margin-inline-start: 4px;
  padding: 1px 6px; font: inherit; font-size: 11px; font-weight: 550; border-radius: 4px; cursor: pointer;
  border: 1px solid var(--ov-border, #dce3ef); background: var(--ov-card, #ffffff); color: var(--ov-accent, #1d4ed8); }
.obs-dashboard .obs-cli-copy:hover { border-color: var(--ov-accent, #1d4ed8); }
.obs-dashboard .obs-cli-copy:focus-visible { outline: 2px solid var(--ov-accent, #2563eb); outline-offset: 2px; }
.obs-dashboard .obs-markdown { min-width: 0 !important; max-width: 100%; overflow-x: auto; }
.obs-dashboard .obs-markdown table { width: max-content; min-width: 100%; border-collapse: separate; border-spacing: 0; }
.obs-dashboard .obs-markdown th, .obs-dashboard .obs-markdown td { max-width: 360px; overflow-wrap: break-word; }
.obs-dashboard .obs-markdown table :is(th, td):first-child { position: sticky; left: 0; z-index: 1;
  background: var(--ov-card, #ffffff); box-shadow: inset -1px 0 0 var(--ov-border, #dce3ef); }
.obs-dashboard .obs-markdown table th:first-child { z-index: 2; background: var(--ov-table-header-bg, #f8fafc); }
.obs-dashboard .obs-markdown > div > div > div { max-width: 100%; overflow-wrap: anywhere; }
.obs-dashboard .obs-metric-text { font-size: max(1em, 11px); }
.obs-dashboard .cvg-report { min-width: 0; max-width: 100%; overflow-x: auto; }
.obs-dashboard .obs-chart:focus-visible { outline: 2px solid var(--ov-accent, #2563eb); outline-offset: 2px; }
.obs-dashboard .insight-step-link:focus-visible { outline: 2px solid var(--ov-accent, #2563eb); outline-offset: 2px; }
.obs-dashboard .obs-workflow-filters { display: grid; align-items: start; gap: 12px;
  grid-template-areas: "toc view filters search";
  grid-template-columns: max-content minmax(210px, 250px) minmax(0, 1fr) minmax(160px, .4fr); }
.obs-dashboard .obs-workflow-filters > button { grid-area: toc;
  align-self: start !important; justify-self: start; height: auto !important; }
.obs-dashboard .obs-workflow-filters > .form:has(> .obs-workflow-view) { grid-area: view;
  min-width: 0 !important; background: transparent !important; border: 0; box-shadow: none; }
.obs-dashboard .obs-workflow-view { flex: 1 1 auto !important; width: 100%; min-width: 0 !important; }
.obs-dashboard .obs-workflow-filters > #wf-filter-chips { grid-area: filters; min-width: 0; }
.obs-dashboard .obs-workflow-filters > .form:has(> .wf-toolbar-search) { grid-area: search; min-width: 0 !important; }
.obs-dashboard .filter-group { align-items: start; }
.obs-dashboard .filter-options { min-width: 0; max-height: 128px; overflow-y: auto; padding: 2px; }
.obs-dashboard .filter-chip { flex-shrink: 0; }
.obs-dashboard [data-wf-action="reset-filters"] { white-space: nowrap; flex-shrink: 0; }
.obs-dashboard .obs-workflow-body { display: grid; align-items: start; gap: 16px;
  grid-template-columns: 160px minmax(0, 1fr) minmax(280px, .9fr); }
.obs-dashboard .obs-workflow-body:has(.toc-hidden) {
  grid-template-columns: minmax(0, 1fr) minmax(280px, .9fr); }
.obs-dashboard .obs-workflow-body:has(.toc-hidden) > .column:first-child { display: none; }
.obs-dashboard .obs-workflow-body:has([data-wf-expanded="true"]) {
  grid-template-columns: 160px minmax(0, 1fr); }
.obs-dashboard .obs-workflow-body:has([data-wf-expanded="true"]):has(.toc-hidden) {
  grid-template-columns: minmax(0, 1fr); }
.obs-dashboard .obs-workflow-body:has([data-wf-expanded="true"]) > .detail-panel { display: none; }
.obs-dashboard .obs-workflow-body [data-wf-expanded="true"] .wf-container { max-width: 980px; margin: 0; }
.obs-dashboard .wf-toc-sidebar { width: 100%; top: 56px; }
.obs-dashboard .wf-toc-sidebar .toc-entry { gap: 3px; padding: 3px 4px; }
.obs-dashboard .wf-toc-sidebar .toc-role { padding: 1px 4px; font-size: 9.5px; }
.obs-dashboard .wf-toc-sidebar .toc-num { min-width: 22px; }
.obs-dashboard .detail-panel { top: 56px; }
@media (max-width: 1220px) {
  .obs-dashboard .obs-dashboard-heading > #tv-app-header {
    padding-right: calc(var(--obs-sidebar-closed, 0) * 64px) !important; }
  .obs-dashboard #analysis-sidebar.right:not(.open) .toggle-button::after { content: "AI" !important; }
  .obs-dashboard .obs-main-tabs > .tab-wrapper {
    padding-right: calc(var(--obs-sidebar-closed, 0) * 60px) !important; }
}
@media (max-width: 1100px) {
  .obs-dashboard .obs-workflow-body { grid-template-columns: 148px minmax(0, 1fr); }
  .obs-dashboard .obs-workflow-body > .column:first-child { grid-row: 1 / span 2; }
  .obs-dashboard .obs-workflow-body > .detail-panel { grid-column: 2; position: relative; top: auto; }
  .obs-dashboard .obs-workflow-body:has(.toc-hidden) { grid-template-columns: minmax(0, 1fr); }
  .obs-dashboard .obs-workflow-body:has(.toc-hidden) > .detail-panel { grid-column: 1; }
  .obs-dashboard .obs-workflow-body .wf-scroll { max-height: 50vh; }
}
@media (max-width: 768px) {
  .obs-dashboard #analysis-sidebar.right { width: calc(100vw - 32px) !important;
    max-width: calc(100vw - 32px) !important; right: calc(32px - 100vw) !important; }
  .obs-dashboard .obs-file-row { flex-direction: column; }
  .obs-dashboard .obs-file-row > .column,
  .obs-dashboard .obs-file-row > .block,
  .obs-dashboard .obs-file-row > .form { width: 100%; flex-basis: auto !important; }
  .obs-dashboard .obs-guide { padding: 10px 12px; }
  .obs-dashboard .obs-guide-grid { grid-template-columns: 1fr; gap: 10px; }
  .obs-dashboard .ov-kpi-grid { grid-template-columns: repeat(2, minmax(0, 1fr)) !important; }
  .obs-dashboard .overview-section-nav { padding: 4px; margin-bottom: 8px; }
  .obs-dashboard .overview-section-nav > :has(.overview-nav-title) { display: none; }
  .obs-dashboard .overview-section-radio > .wrap { scrollbar-width: thin; }
  .obs-dashboard .obs-workflow-body { grid-template-columns: minmax(0, 1fr); }
  .obs-dashboard .obs-workflow-body > .column { grid-column: 1; grid-row: auto !important; }
  .obs-dashboard .wf-toc-sidebar { max-height: 140px; position: static; }
  .obs-dashboard .filter-group { flex-direction: column; gap: 6px; }
  .obs-dashboard .filter-group-label { flex-basis: auto; }
  .obs-dashboard .filter-options { width: 100%; max-height: 100px; }
}
@media (max-width: 640px) {
  .obs-dashboard .obs-dashboard-heading { gap: 6px 8px; }
  .obs-dashboard .obs-dashboard-heading > .obs-guide-block:has(.obs-session-guide) {
    flex: 1 1 100% !important; padding-right: calc(var(--obs-sidebar-closed, 0) * 64px) !important; }
  .obs-dashboard .obs-dashboard-heading > .obs-session-chip { flex: 1 1 100% !important; }
  .obs-dashboard .obs-dashboard-heading > :is(#tv-app-header, #tv-converge-header) {
    order: 0; flex: 1 1 100% !important; margin-left: 0 !important;
    flex-wrap: wrap; justify-content: flex-start; min-height: 36px; padding: 0 !important; }
  .obs-dashboard #tv-app-header #tv-language-selector { margin-left: 0 !important; }
}
/* Gradio 6 drops @container rules when scoping CSS. ResizeObserver sets these
   classes from the actual tab width, including space taken by the AI sidebar. */
.obs-main-tabs.obs-content-medium:not(.obs-content-narrow) .ov-kpi-grid {
  grid-template-columns: repeat(6, minmax(0, 1fr)) !important; }
.obs-main-tabs.obs-content-medium:not(.obs-content-narrow) .ov-kpi-card { grid-column: span 2; }
.obs-main-tabs.obs-content-medium:not(.obs-content-narrow) .ov-kpi-card:nth-child(n+4) { grid-column: span 3; }
.obs-main-tabs.obs-content-medium .obs-workflow-body { grid-template-columns: 128px minmax(0, 1fr); }
.obs-main-tabs.obs-content-medium .obs-workflow-body > .column:first-child { grid-row: 1 / span 2; }
.obs-main-tabs.obs-content-medium .obs-workflow-body > .detail-panel { grid-column: 2; position: relative; top: auto; }
.obs-main-tabs.obs-content-medium .obs-workflow-body:has(.toc-hidden) { grid-template-columns: minmax(0, 1fr); }
.obs-main-tabs.obs-content-medium .obs-workflow-body:has(.toc-hidden) > .detail-panel { grid-column: 1; }
.obs-main-tabs.obs-content-medium .obs-workflow-body .wf-scroll { max-height: 50vh; }
.obs-main-tabs.obs-content-medium .obs-workflow-filters {
  grid-template-areas: "toc view filters" ". search filters";
  grid-template-columns: max-content minmax(240px, .7fr) minmax(0, 1fr); }
.obs-main-tabs.obs-content-narrow .ov-kpi-grid { grid-template-columns: repeat(2, minmax(0, 1fr)) !important; }
.obs-main-tabs.obs-content-narrow .obs-metric-toggle { display: flex; align-items: center; gap: 6px;
  min-height: 32px; padding: 0; border: 0; background: transparent; font: inherit; font-size: 13px;
  color: var(--ov-accent); cursor: pointer; }
.obs-main-tabs.obs-content-narrow .obs-metric-toggle:focus-visible {
  outline: 2px solid var(--ov-accent); outline-offset: 2px; border-radius: 4px; }
.obs-main-tabs.obs-content-narrow .obs-metric-toggle::before { content: "+"; font-size: 16px; }
.obs-main-tabs.obs-content-narrow .obs-metric-toggle[aria-expanded=true]::before { content: "−"; }
.obs-main-tabs.obs-content-narrow #obs-metrics:has(+ [aria-expanded=false]) .ov-kpi-card >
  :not(.ov-kpi-label, .ov-kpi-value) { display: none; }
.obs-main-tabs.obs-content-narrow .ov-kpi-card:last-child:nth-child(odd) { grid-column: 1 / -1;
  display: flex; flex-wrap: wrap; align-items: center; gap: 4px 12px; }
.obs-main-tabs.obs-content-narrow .ov-kpi-card:last-child:nth-child(odd) > div { margin: 0; }
.obs-main-tabs.obs-content-narrow .overview-issues-body { padding: 0 8px 2px; }
.obs-main-tabs.obs-content-narrow .obs-issue-actions button.overview-issue-analyze { margin-left: 0 !important; }
.obs-main-tabs.obs-content-narrow details.overview-issue-card { padding-inline: 10px; }
.obs-main-tabs.obs-content-narrow summary.overview-issue-head .overview-issue-title { order: 1; flex-basis: 100%; }
.obs-main-tabs.obs-content-narrow summary.overview-issue-head::after { margin-left: auto; }
.obs-main-tabs.obs-content-narrow .obs-workflow-filters {
  grid-template-areas: "toc view" "filters filters" "search search";
  grid-template-columns: max-content minmax(0, 1fr); }
.obs-main-tabs.obs-content-narrow .obs-workflow-body { grid-template-columns: minmax(0, 1fr); }
.obs-main-tabs.obs-content-narrow .obs-workflow-body > .column { grid-column: 1; grid-row: auto !important; }
.obs-main-tabs.obs-content-narrow .wf-toc-sidebar { max-height: 140px; position: static; }
.obs-main-tabs.obs-content-narrow .filter-group { flex-direction: column; gap: 6px; }
.obs-main-tabs.obs-content-narrow .filter-group-label { flex-basis: auto; }
.obs-main-tabs.obs-content-narrow .filter-options { width: 100%; max-height: 100px; }
"""

_LIGHT = """document.documentElement.style.colorScheme = 'light';
  document.documentElement.classList.remove('dark', 'tv-theme-dark');
  document.body?.classList.remove('dark');"""
_DARK = """document.documentElement.style.colorScheme = 'dark';
  document.documentElement.classList.add('dark', 'tv-theme-dark');
  document.body?.classList.add('dark');"""

_DARK_CSS = """
#tv-theme-toggle {
  display: inline-flex; align-items: center; gap: 5px; min-height: 30px; padding: 4px 10px;
  border: 1px solid var(--ov-border, var(--cvg-border, #dce3ef)); border-radius: 6px;
  background: var(--ov-card, var(--cvg-card, #ffffff));
  color: var(--ov-text, var(--cvg-text, #0f172a));
  font: inherit; font-size: 12px; font-weight: 550; cursor: pointer; white-space: nowrap; flex-shrink: 0;
}
#tv-theme-toggle:hover {
  border-color: var(--ov-accent, var(--cvg-accent, #1d4ed8));
  color: var(--ov-accent, var(--cvg-accent, #1d4ed8));
}
#tv-theme-toggle:focus-visible {
  outline: 2px solid var(--ov-accent, var(--cvg-accent, #2563eb)); outline-offset: 2px;
}
html.tv-theme-dark, html.tv-theme-dark .gradio-container {
  --ov-bg: #0f172a; --ov-card: #1e293b; --ov-border: #334155; --ov-text: #e2e8f0;
  --ov-muted: #94a3b8; --ov-accent: #60a5fa; --ov-success: #34d399; --ov-warn: #fbbf24;
  --ov-bad: #f87171; --ov-nav-bg: #1e293b; --ov-link-hover-bg: #1e3a5f;
  --ov-table-header-bg: #1e293b; --ov-banner-bg: #422006; --ov-banner-border: #b45309;
  --ov-error-bg: rgba(220,38,38,0.18); --ov-error-border: rgba(248,113,113,0.45);
  --cvg-bg: #0f172a; --cvg-card: #1e293b; --cvg-border: #334155; --cvg-text: #e2e8f0;
  --cvg-muted: #94a3b8; --cvg-accent: #60a5fa; --cvg-success: #34d399; --cvg-warn: #fbbf24;
  --cvg-bad: #f87171; --cvg-warning-bg: #422006; --cvg-warning-border: #b45309;
  --cvg-warning-text: #fde68a; --cvg-badge-bg: #1e3a5f; --cvg-badge-text: #93c5fd;
  --cvg-table-header-bg: #1e293b; --cvg-table-alt-bg: #0f172a;
  --color-accent-soft: #1e3a5f;
  --button-secondary-background-fill: #1e293b;
  --button-secondary-background-fill-hover: #334155;
  --button-secondary-border-color: #334155;
  --button-secondary-text-color: #e2e8f0;
  --button-secondary-text-color-hover: #93c5fd;
}
html.tv-theme-dark .gradio-container #tv-language-selector label.selected,
html.tv-theme-dark .gradio-container #tv-language-selector label:has(input:checked),
html.tv-theme-dark #tv-language-selector label.selected,
html.tv-theme-dark #tv-language-selector label:has(input:checked),
html.tv-theme-dark #tv-language-selector [aria-pressed=true] {
  color: #93c5fd !important; background: #1e3a5f !important; border-color: #334155 !important;
}
html.tv-theme-dark .filter-chip.chip-active,
html.tv-theme-dark .obs-analyze-confirm button.obs-analyze-confirm-send {
  background: #2563eb !important; border-color: #3b82f6 !important; color: #ffffff !important;
}
html.tv-theme-dark .obs-main-tabs [role="tab"][aria-selected="true"] {
  color: #93c5fd !important; border-color: #60a5fa !important;
}
html.tv-theme-dark .settings-connection-result.is-success {
  background: rgba(5,150,105,0.2); color: #6ee7b7; border-color: rgba(52,211,153,0.4);
}
html.tv-theme-dark .settings-connection-result.is-error {
  background: rgba(220,38,38,0.2); color: #fca5a5; border-color: rgba(248,113,113,0.4);
}
html.tv-theme-dark .settings-connection-result.is-testing {
  background: rgba(59,130,246,0.2); color: #93c5fd; border-color: rgba(96,165,250,0.4);
}
html.tv-theme-dark .overview-issue-analyze {
  background: #1e293b; color: #93c5fd; border-color: #334155;
}
html.tv-theme-dark #overview-issues .insight-step-link {
  background: rgba(59, 130, 246, 0.14) !important;
  border: 1px solid rgba(96, 165, 250, 0.34) !important;
  border-radius: 5px; padding: 2px 7px !important; text-decoration: none;
}
html.tv-theme-dark #overview-issues .insight-step-link:hover {
  background: rgba(59, 130, 246, 0.24) !important;
}
html.tv-theme-dark .obs-alert-item p[style*="#d97706"] { color: #fde68a !important; }
html.tv-theme-dark .obs-alert-item p[style*="#dc2626"],
html.tv-theme-dark .obs-alert-item.obs-alert-label { color: #fca5a5 !important; }
html.tv-theme-dark .obs-deveco-agent-coverage a,
html.tv-theme-dark .obs-prompt-inspector a { color: #60a5fa; }
html.tv-theme-dark .obs-deveco-agent-coverage button {
  background: #1e293b; color: #e2e8f0; border: 1px solid #334155; border-radius: 6px; padding: 2px 8px;
}
html.tv-theme-dark .pc-summary, html.tv-theme-dark .pc-note {
  background: #1e293b !important; color: #e2e8f0 !important; border-color: #334155 !important;
}
html.tv-theme-dark .pc-badge { background: #1e3a5f !important; color: #93c5fd !important; }
html.tv-theme-dark .pc-badge.pc-estimated, html.tv-theme-dark .pc-badge.pc-partial {
  background: #422006 !important; color: #fde68a !important;
}
html.tv-theme-dark .pc-stats small, html.tv-theme-dark .pc-meta, html.tv-theme-dark .pc-parts summary small,
html.tv-theme-dark .pc-parts .pc-source, html.tv-theme-dark .pc-component-meta dt,
html.tv-theme-dark .pc-component-origin, html.tv-theme-dark .pc-text-source,
html.tv-theme-dark .pc-text-note, html.tv-theme-dark .pc-text-repeat-note { color: #94a3b8 !important; }
html.tv-theme-dark .pc-parts details, html.tv-theme-dark .pc-change-grid section,
html.tv-theme-dark .pc-composition-key > span, html.tv-theme-dark .pc-category,
html.tv-theme-dark .pc-source-list, html.tv-theme-dark .pc-text-card {
  background: #1e293b !important; color: #e2e8f0 !important; border-color: #334155 !important;
}
html.tv-theme-dark .pc-parts summary { color: #e2e8f0 !important; }
html.tv-theme-dark .pc-parts pre, html.tv-theme-dark .pc-component-snippet,
html.tv-theme-dark pre.pc-text-content {
  background: #0f172a !important; color: #e2e8f0 !important; border-color: #334155 !important;
}
html.tv-theme-dark .pc-text-status, html.tv-theme-dark .pc-text-repeat-badge {
  background: #1e3a5f !important; color: #93c5fd !important;
}
html.tv-theme-dark .pc-text-added > pre.pc-text-content, html.tv-theme-dark ins.pc-text-added {
  background: rgba(5,150,105,0.2) !important; color: #6ee7b7 !important;
}
html.tv-theme-dark .pc-text-removed > pre.pc-text-content, html.tv-theme-dark del.pc-text-removed {
  background: rgba(220,38,38,0.2) !important; color: #fca5a5 !important;
}
html.tv-theme-dark .pc-text-repeated > pre.pc-text-content {
  background: rgba(245,158,11,0.18) !important; color: #fde68a !important;
}
html.tv-theme-dark span.pc-text-retained, html.tv-theme-dark span.pc-text-uncompared { color: #cbd5e1 !important; }
html.tv-theme-dark .rg-badge-r, html.tv-theme-dark .rg-atype-read { background: rgba(59,130,246,0.25); color: #93c5fd; }
html.tv-theme-dark .rg-badge-w, html.tv-theme-dark .rg-atype-write { background: rgba(234,88,12,0.25); color: #fdba74; }
html.tv-theme-dark .rg-badge-shared, html.tv-theme-dark .rg-kind-shared,
html.tv-theme-dark .rg-both-read { background: rgba(5,150,105,0.25); color: #6ee7b7; }
html.tv-theme-dark .rg-kind-partial { background: rgba(99,102,241,0.25); color: #a5b4fc; }
html.tv-theme-dark .rg-kind-unique { background: rgba(245,158,11,0.25); color: #fcd34d; }
html.tv-theme-dark .rg-mix-shared { background: #34d399; }
html.tv-theme-dark .rg-mix-partial { background: #818cf8; }
html.tv-theme-dark .rg-tree-both { background: rgba(5,150,105,0.18); box-shadow: inset 3px 0 0 #34d399; }
html.tv-theme-dark .rg-run-0 { --rg-run: #60a5fa; --rg-run-bg: rgba(37,99,235,0.28); --rg-run-fg: #bfdbfe; }
html.tv-theme-dark .rg-run-1 { --rg-run: #c4b5fd; --rg-run-bg: rgba(124,58,237,0.28); --rg-run-fg: #ddd6fe; }
html.tv-theme-dark .rg-run-2 { --rg-run: #f9a8d4; --rg-run-bg: rgba(219,39,119,0.28); --rg-run-fg: #fbcfe8; }
html.tv-theme-dark .rg-run-3 { --rg-run: #67e8f9; --rg-run-bg: rgba(14,116,144,0.28); --rg-run-fg: #a5f3fc; }
html.tv-theme-dark .rg-run-4 { --rg-run: #fdba74; --rg-run-bg: rgba(194,65,12,0.28); --rg-run-fg: #fed7aa; }
html.tv-theme-dark .rg-run-5 { --rg-run: #a5b4fc; --rg-run-bg: rgba(67,56,202,0.28); --rg-run-fg: #c7d2fe; }
html.tv-theme-dark .rg-atype-search { background: rgba(139,92,246,0.25); color: #c4b5fd; }
html.tv-theme-dark .rg-atype-cmd { background: rgba(148,163,184,0.25); color: #cbd5e1; }
html.tv-theme-dark .rg-atype-spawn { background: rgba(236,72,153,0.25); color: #f9a8d4; }
html.tv-theme-dark .rg-atype-other { background: rgba(148,163,184,0.2); color: #cbd5e1; }
"""


def dark_mode_css() -> str:
    """Shared html.tv-theme-dark overrides for live dashboards and offline reports."""
    return _DARK_CSS


_ANALYZE_CONFIRM_JS = r"""() => {
  if (window.__obsAnalyzeConfirmBound) return [];
  window.__obsAnalyzeConfirmBound = true;
  const dismissAll = () => {
    for (const el of document.querySelectorAll('.obs-analyze-confirm')) el.remove();
  };
  document.addEventListener('click', event => {
    const target = event.target;
    if (!(target instanceof Element)) return;
    const btn = target.closest('.overview-issue-analyze');
    if (!btn || btn.dataset.obsAnalyzeConfirmed === '1') return;
    event.preventDefault();
    event.stopImmediatePropagation();
    const container = btn.closest('.obs-issue-actions') || btn.parentElement;
    if (!container) return;
    const existing = container.querySelector('.obs-analyze-confirm');
    if (existing) { existing.remove(); return; }
    dismissAll();
    const isEn = document.documentElement.lang === 'en';
    const bar = document.createElement('div');
    bar.className = 'obs-analyze-confirm';
    bar.setAttribute('role', 'region');
    bar.setAttribute('aria-label', isEn ? 'Confirm AI analysis' : '确认 AI 分析');
    const note = document.createElement('span');
    note.className = 'obs-analyze-confirm-note';
    note.textContent = isEn
      ? 'Sends session excerpts to the configured AI provider.'
      : '将向已配置的 AI 提供商发送会话摘录。';
    const cancel = document.createElement('button');
    cancel.type = 'button';
    cancel.className = 'obs-analyze-confirm-cancel';
    cancel.textContent = isEn ? 'Cancel' : '取消';
    const send = document.createElement('button');
    send.type = 'button';
    send.className = 'obs-analyze-confirm-send';
    send.textContent = isEn ? 'Send to AI' : '发送分析';
    const close = () => { bar.remove(); btn.focus?.(); };
    cancel.addEventListener('click', close);
    send.addEventListener('click', () => {
      bar.remove();
      btn.dataset.obsAnalyzeConfirmed = '1';
      try { btn.click(); } finally { delete btn.dataset.obsAnalyzeConfirmed; }
    });
    bar.addEventListener('keydown', e => { if (e.key === 'Escape') { e.preventDefault(); close(); } });
    bar.append(note, cancel, send);
    container.append(bar);
    cancel.focus?.();
  }, true);
  return [];
}"""

_HEADER_SHELL_JS = r"""() => {
  if (window.__obsHeaderShellBound) return [];
  window.__obsHeaderShellBound = true;
  const isEn = () => document.documentElement.lang === 'en';
  const label = (en, zh) => (isEn() ? en : zh);
  const nativeExport = () => document.querySelector('.obs-native-export-html button, button.obs-native-export-html');
  const setAttr = (el, name, value) => {
    if (el && el.getAttribute?.(name) !== value) el.setAttribute(name, value);
  };
  const setData = (el, key, value) => {
    if (el?.dataset && el.dataset[key] !== value) el.dataset[key] = value;
  };
  const setLabel = (btn, en, zh) => {
    if (!btn) return;
    setData(btn, 'tvI18n', en);
    setData(btn, 'tvI18nEn', en);
    setData(btn, 'tvI18nZh', zh);
    const next = label(en, zh);
    if (btn.textContent !== next) btn.textContent = next;
  };
  const openSettings = () => {
    const sidebar = document.getElementById('analysis-sidebar');
    if (!sidebar) return;
    if (!sidebar.classList.contains('open')) {
      sidebar.querySelector('.toggle-button')?.click();
    }
    const start = performance.now();
    const focusSettingsTab = () => {
      const tab = document.getElementById('analysis-settings-tab-button')
        || Array.from(sidebar.querySelectorAll('[role="tab"]')).find(
          el => /settings|设置/i.test(el.textContent || '')
        );
      if (tab) {
        tab.click();
        tab.focus?.({preventScroll: true});
      } else if (performance.now() - start < 1500) {
        requestAnimationFrame(focusSettingsTab);
      }
    };
    requestAnimationFrame(focusSettingsTab);
  };
  const syncExport = () => {
    const btn = document.getElementById('obs-header-export');
    if (!btn) return;
    setLabel(btn, 'Export HTML', '导出 HTML');
    const target = nativeExport();
    const ready = Boolean(target && !target.disabled && target.getAttribute('aria-disabled') !== 'true');
    if (btn.disabled !== !ready) btn.disabled = !ready;
    setAttr(btn, 'aria-disabled', String(!ready));
    const nextTitle = ready
      ? label('Export standalone HTML report', '导出独立 HTML 报告')
      : label('Load a session to export HTML', '加载会话后可导出 HTML');
    if (btn.title !== nextTitle) btn.title = nextTitle;
  };
  const syncSettings = () => {
    const btn = document.getElementById('obs-header-settings');
    if (!btn) return;
    setLabel(btn, '⚙ Settings', '⚙ 设置');
    const sidebar = document.getElementById('analysis-sidebar');
    const hidden = !sidebar || sidebar.classList.contains('hidden') || sidebar.style?.display === 'none';
    const nextDisplay = hidden ? 'none' : '';
    if (btn.style && btn.style.display !== nextDisplay) btn.style.display = nextDisplay;
    const nextTitle = label('Open model connection settings', '打开模型连接设置');
    if (btn.title !== nextTitle) btn.title = nextTitle;
  };
  const syncTitle = () => {
    const pill = document.querySelector('#obs-session-chip [data-obs-session-title]');
    const next = pill?.dataset?.obsSessionTitle || 'TrajViz Obs';
    if (document.title !== next) document.title = next;
  };
  const syncLabelAlert = () => {
    const rail = document.getElementById('obs-alert-rail');
    if (!rail) return;
    const container = rail.querySelector('.html-container') || rail;
    const source = document.querySelector('.label-status-badge [role="alert"]');
    const text = source?.textContent?.trim() || '';
    const existing = container.querySelector('.obs-alert-label');
    if (!text) {
      if (existing) existing.remove();
      return;
    }
    const item = existing || document.createElement('div');
    if (!existing) {
      item.className = 'obs-alert-item obs-alert-label';
      item.setAttribute('role', 'alert');
      container.append(item);
    }
    if (item.textContent !== text) item.textContent = text;
  };
  const mount = () => {
    const header = document.getElementById('tv-app-header');
    if (!header) return;
    const anchor = document.getElementById('tv-language-selector') || null;
    if (!document.getElementById('obs-header-export')) {
      const btn = document.createElement('button');
      btn.id = 'obs-header-export';
      btn.type = 'button';
      btn.className = 'obs-header-btn obs-track-export';
      btn.addEventListener('click', () => {
        const target = nativeExport();
        if (target && !target.disabled && target.getAttribute('aria-disabled') !== 'true') target.click();
      });
      header.insertBefore(btn, anchor);
    }
    if (!document.getElementById('obs-header-settings')) {
      const btn = document.createElement('button');
      btn.id = 'obs-header-settings';
      btn.type = 'button';
      btn.className = 'obs-header-btn';
      btn.addEventListener('click', openSettings);
      header.insertBefore(btn, anchor);
    }
  };
  const copyCommand = async text => {
    try {
      if (navigator.clipboard?.writeText) { await navigator.clipboard.writeText(text); return true; }
    } catch {}
    try {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      const ok = document.execCommand('copy');
      ta.remove();
      return ok;
    } catch { return false; }
  };
  const syncCopyButtons = () => {
    const nodes = document.querySelectorAll?.('code.obs-cli-cmd, .obs-attribution-worker-note code') || [];
    for (const code of nodes) {
      const cmd = (code.textContent || '').trim();
      if (!cmd.startsWith('/obs ')) continue;
      if (code.dataset?.obsCopyBound === '1') {
        const existing = code.nextElementSibling;
        if (existing?.classList?.contains('obs-cli-copy') && existing.dataset?.obsCopied !== '1') {
          const next = label('Copy', '复制');
          if (existing.textContent !== next) existing.textContent = next;
        }
        continue;
      }
      if (code.dataset) code.dataset.obsCopyBound = '1';
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'obs-cli-copy';
      btn.textContent = label('Copy', '复制');
      btn.setAttribute('aria-label', `${label('Copy command', '复制命令')}: ${cmd}`);
      btn.addEventListener('click', () => {
        copyCommand(cmd).then(ok => {
          if (!ok) return;
          if (btn.dataset) btn.dataset.obsCopied = '1';
          btn.textContent = label('Copied', '已复制');
          setTimeout(() => {
            if (btn.dataset) delete btn.dataset.obsCopied;
            btn.textContent = label('Copy', '复制');
          }, 1500);
        });
      });
      code.insertAdjacentElement?.('afterend', btn);
    }
  };
  const patternBaseLabels = [
    ['Tool Sequence Patterns', '工具序列模式'],
    ['Failure Patterns', '失败模式'],
    ['Anti-Pattern Summary', '反模式摘要'],
  ];
  const syncPatternCounts = () => {
    const host = document.querySelector('.obs-patterns[data-obs-pattern-counts]');
    if (!host) return;
    const raw = (host.dataset?.obsPatternCounts || '').split(',');
    if (raw.length !== 3) return;
    const accordions = document.querySelectorAll('.obs-pattern-accordion');
    if (accordions.length !== 3) return;
    const enMode = document.documentElement.lang === 'en';
    accordions.forEach((acc, idx) => {
      const span = acc.querySelector(':scope > button.label-wrap > span:first-child')
        || acc.querySelector('button.label-wrap span');
      if (!span) return;
      const base = enMode ? patternBaseLabels[idx][0] : patternBaseLabels[idx][1];
      const next = `${base} (${raw[idx]})`;
      if (span.textContent !== next) span.textContent = next;
    });
  };
  const syncAlertDismiss = () => {
    const items = document.querySelectorAll?.('#obs-alert-rail .obs-alert-warn') || [];
    for (const item of items) {
      const existing = item.querySelector('.obs-alert-dismiss');
      if (existing) {
        const next = label('Dismiss notice', '关闭提示');
        setAttr(existing, 'aria-label', next);
        if (existing.title !== next) existing.title = next;
        continue;
      }
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'obs-alert-dismiss';
      btn.textContent = '×';
      btn.setAttribute('aria-label', label('Dismiss notice', '关闭提示'));
      btn.title = label('Dismiss notice', '关闭提示');
      btn.addEventListener('click', () => { item.hidden = true; });
      item.append(btn);
    }
  };
  const syncA11y = () => {
    const sendBtn = document.querySelector('#analysis-input button[data-testid="submit-button"]');
    if (sendBtn?.getAttribute && sendBtn?.setAttribute) {
      const text = label('Send message', '发送消息');
      if (sendBtn.getAttribute('aria-label') !== text) {
        sendBtn.setAttribute('aria-label', text);
        sendBtn.title = text;
      }
    }
    const sb = document.getElementById('analysis-sidebar');
    const toggle = sb?.querySelector?.('.toggle-button');
    if (toggle?.getAttribute && toggle?.setAttribute) {
      const open = sb.classList?.contains('open');
      const text = open
        ? label('Close AI Trajectory Analysis', '关闭 AI 轨迹分析')
        : label('Open AI Trajectory Analysis', '打开 AI 轨迹分析');
      if (toggle.getAttribute('aria-label') !== text) toggle.setAttribute('aria-label', text);
    }
  };
  const sync = () => {
    mount();
    syncExport();
    syncSettings();
    syncTitle();
    syncLabelAlert();
    syncCopyButtons();
    syncPatternCounts();
    syncAlertDismiss();
    syncA11y();
  };
  let queued = false;
  const schedule = () => {
    if (queued) return;
    queued = true;
    requestAnimationFrame(() => { queued = false; sync(); });
  };
  const root = document.querySelector('.gradio-container') || document.body;
  if (root) {
    new MutationObserver(schedule).observe(root, {
      childList: true, subtree: true, attributes: true, attributeFilter: ['disabled', 'aria-disabled', 'class', 'style'],
    });
  }
  new MutationObserver(schedule).observe(document.documentElement, {attributes: true, attributeFilter: ['lang']});
  sync();
  return [];
}"""


def _theme_js(default_dark: bool) -> str:
    initial = "dark" if default_dark else "light"
    return (
        "() => {\n"
        f"  const defaultTheme = '{initial}';\n"
        r"""  const storageKey = 'trajviz-obs-theme-v1';
  const relayoutPlots = isDark => {
    const Plotly = window.Plotly;
    if (!Plotly?.relayout) return;
    const fg = isDark ? '#e2e8f0' : '#334155';
    const grid = isDark ? '#334155' : '#e5eaf2';
    const bg = isDark ? '#1e293b' : '#ffffff';
    const target = isDark ? 'dark' : 'light';
    for (const gd of document.querySelectorAll('.js-plotly-plot')) {
      if (!gd._fullLayout) continue;
      const pbg = String(gd._fullLayout.paper_bgcolor || '');
      const needsDarkRepaint = isDark && /^(white|#fff(?:fff)?|rgb\(\s*255\s*,\s*255\s*,\s*255\s*\))$/i.test(pbg);
      const needsLightRepaint = !isDark && /^(#1e293b|#0f172a|rgb\(\s*(?:30\s*,\s*41\s*,\s*59|15\s*,\s*23\s*,\s*42)\s*\))$/i.test(pbg);
      if (gd.dataset.obsTheme === target && !needsDarkRepaint && !needsLightRepaint) continue;
      gd.dataset.obsTheme = target;
      const update = {paper_bgcolor: bg, plot_bgcolor: bg, 'font.color': fg, 'legend.font.color': fg};
      for (const key of Object.keys(gd._fullLayout)) {
        if (/^[xy]axis\d*$/.test(key)) {
          update[key + '.gridcolor'] = grid;
          update[key + '.linecolor'] = grid;
          update[key + '.zerolinecolor'] = grid;
          update[key + '.tickfont.color'] = fg;
          update[key + '.title.font.color'] = fg;
        }
      }
      const anns = gd._fullLayout.annotations;
      if (Array.isArray(anns)) {
        if (!Array.isArray(gd._obsOrigAnnColors) || gd._obsOrigAnnColors.length !== anns.length) {
          gd._obsOrigAnnColors = anns.map(a => {
            const c = a?.font?.color || null;
            return (c === '#e2e8f0' || c === '#cbd5e1') ? null : c;
          });
        }
        anns.forEach((ann, idx) => {
          if (!ann) return;
          const orig = gd._obsOrigAnnColors[idx];
          if (isDark) {
            const low = (orig || '').toLowerCase();
            const muted = low === '#64748b' || low === '#94a3b8';
            update['annotations[' + idx + '].font.color'] = muted ? '#cbd5e1' : '#e2e8f0';
          } else {
            update['annotations[' + idx + '].font.color'] = orig || fg;
          }
        });
      }
      try { Plotly.relayout(gd, update); } catch {}
    }
  };
  const labelButton = (btn, isDark) => {
    if (!btn) return;
    const en = isDark ? '☀ Light' : '☾ Dark';
    const zh = isDark ? '☀ 浅色' : '☾ 深色';
    const ariaEn = isDark ? 'Switch to light theme' : 'Switch to dark theme';
    const ariaZh = isDark ? '切换为浅色主题' : '切换为深色主题';
    const pressed = String(isDark);
    if (btn.getAttribute?.('aria-pressed') !== pressed) btn.setAttribute('aria-pressed', pressed);
    if (btn.dataset.tvI18n !== en) btn.dataset.tvI18n = en;
    if (btn.dataset.tvI18nEn !== en) btn.dataset.tvI18nEn = en;
    if (btn.dataset.tvI18nZh !== zh) btn.dataset.tvI18nZh = zh;
    if (btn.dataset.tvThemeLabelEn !== ariaEn) btn.dataset.tvThemeLabelEn = ariaEn;
    if (btn.dataset.tvThemeLabelZh !== ariaZh) btn.dataset.tvThemeLabelZh = ariaZh;
    const lang = document.documentElement.lang === 'en' ? 'en' : 'zh';
    const nextText = lang === 'en' ? en : zh;
    const nextAria = lang === 'en' ? ariaEn : ariaZh;
    if (btn.textContent !== nextText) btn.textContent = nextText;
    if (btn.getAttribute?.('aria-label') !== nextAria) btn.setAttribute('aria-label', nextAria);
    if (btn.title !== nextAria) btn.title = nextAria;
  };
  const apply = (mode, persist) => {
    const isDark = mode === 'dark';
    document.documentElement.style.colorScheme = isDark ? 'dark' : 'light';
    document.documentElement.classList.toggle('dark', isDark);
    document.documentElement.classList.toggle('tv-theme-dark', isDark);
    document.documentElement.classList.toggle('tv-theme-light', !isDark);
    document.body?.classList.toggle('dark', isDark);
    if (persist) { try { localStorage.setItem(storageKey, isDark ? 'dark' : 'light'); } catch {} }
    labelButton(document.getElementById('tv-theme-toggle'), isDark);
    relayoutPlots(isDark);
  };
  window.tvSetTheme = mode => apply(mode === 'dark' ? 'dark' : 'light', true);
  let initial = defaultTheme;
  try {
    const saved = localStorage.getItem(storageKey);
    if (saved === 'dark' || saved === 'light') initial = saved;
  } catch {}
  const mount = () => {
    const header = document.querySelector('#tv-app-header, #tv-converge-header');
    if (!header || document.getElementById('tv-theme-toggle')) return;
    const btn = document.createElement('button');
    btn.id = 'tv-theme-toggle';
    btn.type = 'button';
    btn.addEventListener('click', () => {
      const next = document.documentElement.classList.contains('tv-theme-dark') ? 'light' : 'dark';
      apply(next, true);
    });
    header.insertBefore(btn, header.firstChild);
    labelButton(btn, document.documentElement.classList.contains('tv-theme-dark'));
  };
  apply(initial, false);
  mount();
  if (!window.__obsThemeObserver) {
    let queued = false;
    window.__obsThemeObserver = new MutationObserver(() => {
      if (queued) return;
      queued = true;
      requestAnimationFrame(() => {
        queued = false;
        mount();
        const isDark = document.documentElement.classList.contains('tv-theme-dark');
        labelButton(document.getElementById('tv-theme-toggle'), isDark);
        if (isDark || isDark !== (defaultTheme === 'dark')) relayoutPlots(isDark);
      });
    });
    const root = document.querySelector('.gradio-container');
    if (root) window.__obsThemeObserver.observe(root, {childList: true, subtree: true});
    new MutationObserver(() => {
      labelButton(document.getElementById('tv-theme-toggle'), document.documentElement.classList.contains('tv-theme-dark'));
    }).observe(document.documentElement, {attributes: true, attributeFilter: ['lang']});
    document.addEventListener('click', ev => {
      const target = ev.target;
      if (!(target instanceof Element) || !target.closest('[role="tab"], .overview-section-radio')) return;
      const repaint = () => {
        const isDark = document.documentElement.classList.contains('tv-theme-dark');
        if (isDark || isDark !== (defaultTheme === 'dark')) relayoutPlots(isDark);
      };
      requestAnimationFrame(repaint);
      setTimeout(repaint, 160);
      setTimeout(repaint, 450);
    }, true);
  }
  return [];
}"""
    )

_JS = "() => {\n  " + _LIGHT + r"""
  const root = document.querySelector('.gradio-container');
  if (!root || root.dataset.obsLayoutBound) return [];
  root.dataset.obsLayoutBound = 'true';
  // Hidden overflow can scroll this root when focusing the mobile tab strip.
  // Clip it without creating a second, invisible horizontal scroll container.
  root.style.overflow = 'clip';
  let queued = false;
  let sourceSettled = false;
  let measuredTabs = null;
  let tokenPanel = null;
  const boundGuides = new WeakSet();
  const guideSelector = '#obs-summary-chart-guide .section-guide-tip';
  const allGuides = () => {
    const list = Array.from(root.querySelectorAll('.section-guide-tip'));
    if (list.length) return list;
    const fallback = root.querySelector(guideSelector);
    return fallback ? [fallback] : [];
  };
  // Never mark component names, source paths, values or prompt content.
  const promptHeadings = '#obs-prompt-explorer :is(.pe-empty > h2, .pe-empty > p, .pe-heading > h2, '
    + '.pe-heading > h3, .pe-components-heading > h3, .pe-detail dt, .pe-detail summary)';
  const reopenGuide = tip => tip.classList.remove('obs-guide-dismissed');
  let shownToken = null;
  const tokenSelection = new MutationObserver(() => {
    const detail = tokenPanel?.querySelector('.tv-token-step-detail');
    if (detail === shownToken || !detail?.getClientRects().length) return;
    shownToken = detail;
    const {top, bottom} = detail.getBoundingClientRect();
    if (bottom <= 56 || top >= window.innerHeight - 64) detail.scrollIntoView({block: 'start'});
  });
  const resize = new ResizeObserver(entries => {
    for (const {target, contentRect} of entries) {
      target.classList.toggle('obs-content-medium', contentRect.width < 1000);
      target.classList.toggle('obs-content-narrow', contentRect.width < 600);
    }
  });
  root.addEventListener('click', event => {
    const metrics = event.target.closest?.('.obs-metric-toggle');
    if (metrics) {
      metrics.setAttribute('aria-expanded', String(metrics.getAttribute('aria-expanded') !== 'true'));
      return;
    }
    // The native KPI opens and scrolls the panel, but leaves focus behind.
    if (event.target.closest?.('.ov-kpi-card--issues[role="link"]')) {
      root.querySelector('#overview-issues > summary')?.focus({preventScroll: true});
      return;
    }
    const trigger = event.target.closest?.('.section-guide-tip button');
    if (trigger) {
      reopenGuide(trigger.parentElement);
      trigger.focus({preventScroll: true});
      return;
    }
    if (event.target.closest?.('.obs-source-controls > button.label-wrap')) {
      sourceSettled = true;
      if (root.dataset) root.dataset.obsSourceSettled = 'true';
      return;
    }
    if (event.target.closest?.('[data-wf-action="reset-filters"]')) {
      const search = root.querySelector('.wf-toolbar-search textarea, .wf-toolbar-search input');
      if (search?.value) window.tvSetGradioText?.('.wf-toolbar-search', '');
      return;
    }
    const link = event.target.closest?.('.obs-guide-charts');
    if (!link || !window.tvClickMainTab || event.defaultPrevented || event.button !== 0
        || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    event.preventDefault();
    if (window.tvActiveMainTab?.() === 'Overview') {
      const visibleTip = allGuides().find(tip => tip.querySelector('button')?.getClientRects().length);
      if (visibleTip) {
        const activeGuide = visibleTip.closest?.('.obs-section-chart-guide, #obs-summary-chart-guide') || visibleTip;
        activeGuide.scrollIntoView?.({block: 'start'});
        reopenGuide(visibleTip);
        visibleTip.querySelector('button')?.focus({preventScroll: true});
        return;
      }
    }
    window.tvClickMainTab('Overview');
    const start = performance.now();
    let selectedSummary = false;
    const showGuide = () => {
      const summary = root.querySelector('.overview-section-radio input[value="Summary"]');
      if (summary && !summary.checked && !selectedSummary) {
        selectedSummary = true;
        summary.click();
      }
      const guide = root.querySelector('#obs-summary-chart-guide');
      const tip = guide?.querySelector('.section-guide-tip');
      const trigger = tip?.querySelector('button');
      if (trigger?.getClientRects().length) {
        guide.scrollIntoView({block: 'start'});
        reopenGuide(tip);
        trigger.focus({preventScroll: true});
      } else if (performance.now() - start < 3000) {
        requestAnimationFrame(showGuide);
      }
    };
    requestAnimationFrame(showGuide);
  });
  document.addEventListener('keydown', event => {
    if (event.key !== 'Escape') return;
    for (const tip of allGuides()) {
      if (tip?.querySelector('.section-guide-pop')?.getClientRects().length) {
        tip.classList.add('obs-guide-dismissed');
      }
    }
  });
  root.addEventListener('keydown', event => {
    const action = event.target.closest?.('.insight-step-link:not(a[href]), .ov-kpi-card--issues[role="link"]');
    if (action && (event.key === 'Enter' || event.key === ' ')) {
      event.preventDefault();
      action.click();
    }
  });
  function polish() {
    queued = false;
    const tabs = root.querySelector('.obs-main-tabs');
    for (const tip of allGuides()) {
      if (tip && !boundGuides.has(tip)) {
        tip.addEventListener('pointerenter', () => reopenGuide(tip));
        tip.addEventListener('focusin', () => reopenGuide(tip));
        boundGuides.add(tip);
      }
    }
    const panel = root.querySelector('.token-step-explain');
    if (panel !== tokenPanel) {
      tokenSelection.disconnect();
      if (panel) tokenSelection.observe(panel, {subtree: true, childList: true});
      tokenPanel = panel;
    }
    // Gradio moves narrow-screen tabs into a dropdown without role="tab".
    // Keep upstream step links, chart clicks, and history navigation working.
    if (typeof window.tvClickMainTab === 'function' && !window.tvClickMainTab.obsOverflowAware) {
      const original = window.tvClickMainTab;
      const clickTab = label => {
        const button = Array.from(root.querySelectorAll(
          '.obs-main-tabs [role="tab"], .obs-main-tabs .overflow-dropdown button'
        )).find(el => el.textContent.trim() === (window.tvTranslate?.(label) ?? label));
        if (button) button.click();
        else original(label);
      };
      clickTab.obsOverflowAware = true;
      window.tvClickMainTab = clickTab;
    }
    if (typeof window.tvGotoWorkflowStep === 'function' && !window.tvGotoWorkflowStep.obsHistoryAware
        && typeof window.tvPushTabReturnPoint === 'function') {
      const originalJump = window.tvGotoWorkflowStep;
      const originalReturn = window.tvPushTabReturnPoint;
      let jumping = false;
      // Save the source before the native jump pushes its step URL. Dropdown
      // tabs miss the native capture handler; visible tabs would add it twice.
      const gotoStep = (index, options) => {
        const source = window.tvActiveMainTab?.();
        if (!options?.restore && source && source !== 'Workflow') {
          history.replaceState({...history.state, tvTab: source}, '', window.location.href);
        }
        jumping = true;
        try { return originalJump(index, options); }
        finally { jumping = false; }
      };
      window.tvPushTabReturnPoint = label => { if (!jumping) return originalReturn(label); };
      gotoStep.obsHistoryAware = true;
      window.tvGotoWorkflowStep = gotoStep;
    }
    if (tabs && tabs !== measuredTabs) {
      resize.disconnect();
      resize.observe(tabs);
      measuredTabs = tabs;
    }
    // Keep upload controls mounted for the initial preload, then tuck them away without CLS.
    if (!sourceSettled && root.querySelector('.obs-main-tabs [role="tab"]')) {
      sourceSettled = true;
      const button = root.querySelector('.obs-source-controls > button');
      if (button?.classList.contains('open')) button.click();
      if (root.dataset) root.dataset.obsSourceSettled = 'true';
    }
    root.querySelectorAll('.obs-timeline-axis label').forEach(label => {
      const choice = {skip_idle: 'Compress idle gaps (default)', wallclock: 'True wall-clock'};
      const key = choice[label.querySelector('input[type=radio]')?.value];
      const caption = label.querySelector('span');
      if (key && caption && caption.getAttribute('data-tv-i18n') !== key) caption.setAttribute('data-tv-i18n', key);
    });
    root.querySelectorAll('.diagnostics-data-table p > :is(strong, em), ' + promptHeadings).forEach(caption => {
      const key = caption.textContent.trim();
      if (!caption.hasAttribute('data-tv-i18n') && Object.hasOwn(window.__tvTranslations || {}, key)) {
        caption.setAttribute('data-tv-i18n', key);
      }
    });
    root.querySelectorAll('.obs-metric-text, .tv-owned-markdown p > strong').forEach(caption => {
      if (caption.hasAttribute('data-tv-i18n')) return;
      const value = caption.textContent.trim();
      const coverage = value.match(/^Partial coverage: ([0-9]+)\/([0-9]+) recorded$/);
      const delegated = value.match(/^wall-clock in ([0-9]+) sub-agent call\(s\)$/);
      if (coverage) {
        caption.setAttribute('data-tv-i18n-args', JSON.stringify({observed: coverage[1], total: coverage[2]}));
        caption.setAttribute('data-tv-i18n', 'Partial coverage: {observed}/{total} recorded');
      } else if (delegated) {
        caption.setAttribute('data-tv-i18n-args', JSON.stringify({count: delegated[1]}));
        caption.setAttribute('data-tv-i18n', 'wall-clock in {count} sub-agent call(s)');
      } else if (Object.hasOwn(window.__tvTranslations || {}, value)) {
        caption.setAttribute('data-tv-i18n', value);
      }
      if (value !== 'Tool calls') return;
      const suffix = caption.nextSibling;
      const match = suffix?.nodeType === 3 && suffix.textContent.trim().match(
        /^\(([0-9]+) total, (?:([0-9.]+)% success|success rate unavailable(?:, ([0-9]+)\/[0-9]+ outcomes recorded)?)\)$/
      );
      if (!match) return;
      const [, count, rate, observed] = match;
      const text = document.createElement('span');
      text.textContent = suffix.textContent.trim();
      text.dataset.tvI18nArgs = JSON.stringify({count, rate, observed});
      text.dataset.tvI18n = rate ? '({count} total, {rate}% success)' : observed
        ? '({count} total, success rate unavailable, {observed}/{count} outcomes recorded)'
        : '({count} total, success rate unavailable)';
      suffix.replaceWith(document.createTextNode(' '), text);
    });
    root.querySelectorAll('.insight-step-link').forEach(step => {
      const anchor = step.matches('a[href]');
      if (!anchor) {
        step.setAttribute('tabindex', '0');
        step.setAttribute('role', 'button');
      }
      if (step.hasAttribute('data-tv-i18n') || step.closest('.token-step-explain')) return;
      // Use the navigation target, never numbers in a localized label or in evidence.
      const number = anchor ? step.getAttribute('href').match(/^#tv-step-([0-9]+)$/)?.[1]
        : step.getAttribute('onclick')?.match(/tvGotoWorkflowStep\(([0-9]+)\)/)?.[1];
      if (!number) return;
      step.setAttribute('aria-label', `Open Workflow step ${number}`);
      step.setAttribute('data-tv-i18n-attr', 'aria-label');
      step.setAttribute('data-tv-i18n-args', JSON.stringify({n: number}));
      step.setAttribute('data-tv-i18n', 'Open Workflow step {n}');
    });
    root.querySelectorAll('.overview-section-content .html-container div').forEach(el => {
      if (el.hasAttribute('data-tv-i18n')) return;
      const t = el.textContent.trim();
      if (t === 'Upload a *_labeled.json file to view label distributions and timeline.') {
        el.setAttribute('data-tv-i18n', t);
        const tr = window.tvTranslate?.(t);
        if (tr && tr !== t) el.textContent = tr;
      }
    });
    root.querySelectorAll('.obs-chart').forEach(el => {
      el.setAttribute('tabindex', '0');
      el.setAttribute('role', 'region');
      el.setAttribute('aria-label', el.querySelector('label')?.textContent.trim() || 'Interactive chart');
    });
  }
  const decorated = ['.section-guide-tip', '#obs-prompt-explorer', '.token-step-explain', '.obs-main-tabs', '.obs-timeline-axis',
    '.diagnostics-data-table', '.obs-metric-text', '.tv-owned-markdown p > strong', '.overview-section-content',
    '.insight-step-link', '.obs-chart'].join(', ');
  const observer = new MutationObserver(records => {
    if (queued) return;
    const update = records.some(({target, addedNodes}) => {
      // Hover, pan, and relayout replace Plotly's SVG children constantly.
      // The surrounding chart label is all that needs accessibility markup.
      if (target.closest('.obs-chart')) return false;
      return target.matches(decorated) || Array.from(addedNodes).some(node => node.nodeType === 1
        && (node.matches(decorated) || node.querySelector(decorated)));
    });
    if (update) { queued = true; requestAnimationFrame(polish); }
  });
  observer.observe(root, {childList: true, subtree: true});
  polish();
  return [];
} """


def presentation(kind: str, upstream: dict[str, Any]) -> dict[str, Any]:
    """Append plugin styles without dropping upstream theme, head, or scripts."""
    from .prompt_explorer_render import EXPLORER_CSS

    # Layout JS is attached to the app below, so an upstream launch script is
    # retained exactly and runs independently.
    # Gradio scopes media rules under .gradio-container .contain. A repeated
    # root selector there never matches; let Gradio scope component selectors.
    # Match only the root class, leaving .obs-dashboard-heading intact.
    css = re.sub(r"\.obs-dashboard(?![\w-])", ".gradio-container", _CSS.replace(".obs-dashboard ", ""))
    # The plugin chooses an explicit palette. Ignore OS-dark media rules so
    # an explicit light page stays light and a dark page uses tv-theme-dark.
    native_css = (upstream.get("css") or "").replace("@media (prefers-color-scheme: dark)", "@media not all")
    native_css = native_css.replace(
        "#tv-language-selector label:has(input:checked) {color:#1d4ed8!important;background:#eef2ff!important;font-weight:700;}",
        "#tv-language-selector label:has(input:checked) {color:var(--ov-accent,#1d4ed8)!important;background:var(--ov-link-hover-bg,#eef2ff)!important;font-weight:700;}",
    )
    explorer_css = (EXPLORER_CSS + '\n.obs-prompt-internal {display:none!important;}\n.obs-prompt-toolbar {min-width:0!important;flex-wrap:wrap!important;}\n.obs-prompt-toolbar > * {min-width:0;}') if kind == "insight" else ""
    if kind == "insight":
        from .dashboard_patterns import PATTERNS_CSS
        from .workflow_navigation_ui import NAVIGATION_CSS

        explorer_css += "\n" + NAVIGATION_CSS + PATTERNS_CSS
    result = {**upstream, "css": f'{native_css}\n{css}\n{_DARK_CSS}\n{explorer_css}'}
    if kind in {"insight", "converge"} and isinstance(result.get("head"), str):
        head = translation_head(result["head"])
        # Inject dark language-pill override in <head> right after upstream i18n styles when present.
        if "window.__tvTranslations=" in head:
            head += (
                "<style>"
                "html.tv-theme-dark body #tv-language-selector label.selected,"
                "html.tv-theme-dark body #tv-language-selector label:has(input:checked),"
                "html.tv-theme-dark body #tv-language-selector [aria-pressed=true]"
                "{color:#93c5fd!important;background:#1e3a5f!important;border-color:#334155!important;}"
                "</style>"
            )
        result["head"] = head
    return result


def configure_insight(app: gr.Blocks, *, dark: bool = False, inline_plotly: bool = False,
                      ab_study: dict | None = None) -> None:
    """Use the native callbacks with options scoped to this Insight app."""
    from agent_trajviz.insight.session import LoadedSession
    from agent_trajviz.insight.ui import upload

    from .dashboard_chart_runtime import adapt_chart_runtime
    from .dashboard_patterns import mount_patterns
    from .dashboard_step_charts import mount_step_chart_scope
    from .dashboard_tokens import mount_token_detail
    from .native_quality import project_dashboard_session

    adapt_chart_runtime(app)
    chart_revision = mount_step_chart_scope(app)
    mount_patterns(app)
    mount_token_detail(app, chart_revision)
    if dark:
        _set_dark_theme(app)
    _repair_workflow_jump(app)
    _bound_expanded_workflow(app)
    _scope_overview_issues(app)
    _scope_gantt_hover(app)
    _normalize_pressure_chips(app)
    from .deveco_prompt_inspector import mount_deveco_component_loader
    from .deveco_request_ui import install as install_deveco_request_ui
    from .paired_experiment_ui import mount_paired_experiments
    from .prompt_diff_summary_ui import mount_prompt_diff_summary, render_summary_control
    from .workflow_details import mount_workflow_details
    from .workflow_navigation import mount_workflow_navigation

    install_deveco_request_ui(app, summary_control=render_summary_control)
    mount_prompt_diff_summary(app)
    mount_deveco_component_loader(app)
    mount_workflow_navigation(app)
    mount_workflow_details(app)
    _guard_workflow_shortcuts(app)
    mount_paired_experiments(app, ab_study)
    # Python 3.14's wraps can lose postponed annotations. Gradio needs the
    # native request hint on the final wrapper to register this browser's run.
    for entry in app.fns.values():
        if getattr(entry.fn, "__name__", "") == "_do_load":
            entry.fn.__annotations__ = get_type_hints(inspect.unwrap(entry.fn))

    original = upload.prepare_html_export
    exports = [entry for entry in app.fns.values() if entry.fn is original]
    if not exports:
        raise BridgeError("dashboard_incompatible", "TrajViz's browser HTML export changed.")

    def write_report(source, *, dest, dark):
        if isinstance(source, LoadedSession):
            source = project_dashboard_session(source)
        return write_dashboard_report(upload.write_report_file, source, dest=dest, dark=dark, inline_plotly=inline_plotly)

    callback = _replace_native_binding(original, "write_report_file", write_report)
    for entry in exports:
        entry.fn = callback


def _replace_native_binding(original, name, replacement):
    if name not in original.__globals__ or name not in original.__code__.co_names:
        raise BridgeError("dashboard_incompatible", f"TrajViz's {original.__name__} browser callback changed.")
    return functools.update_wrapper(_clone_native_function(original, {name: replacement}), original)


def _normalize_pressure_chips(app: gr.Blocks) -> None:
    """Replace literal 'n/a' in Context Utilization metric chips with '—'."""
    for entry in app.fns.values():
        if (getattr(entry.fn, "__module__", "") == "agent_trajviz.insight.ui.overview_tab"
                and getattr(entry.fn, "__name__", "") in {"_rebuild_utilization", "on_agent_change"}):
            original = entry.fn

            @functools.wraps(original)
            def wrapped(*args, _orig=original, **kwargs):
                out = _orig(*args, **kwargs)
                if isinstance(out, tuple) and len(out) >= 2 and isinstance(out[1], str):
                    return (out[0], out[1].replace(">n/a</span>", ">—</span>"), *out[2:])
                return out

            entry.fn = wrapped


def _scope_overview_issues(app: gr.Blocks) -> None:
    """Use the displayed findings when a native action rebuilds Overview issues."""
    from .compat import load_plugins

    load_plugins()
    from agent_trajviz.insight.session import session_from_run
    from agent_trajviz.insight.ui import overview_tab, settings

    from .dashboard_issues import guided_issues_download, guided_issues_renderer
    from .native_quality import project_dashboard_session

    def displayed_session(run, path=None):
        return project_dashboard_session(session_from_run(run, path))

    def render(callback):
        scoped = _replace_native_binding(callback, "session_from_run", displayed_session)
        return _replace_native_binding(scoped, "build_overview_issues_html", guided_issues_renderer())

    offline = render(settings._offline_issues)
    download = overview_tab.prepare_issues_agent_download
    # The native writer is referenced by a nested lambda in the staging callback.
    staged = _clone_native_function(download, {"write_issues_agent_export": guided_issues_download()})
    issue_callbacks = {
        download: _replace_native_binding(staged, "session_from_run", displayed_session),
        overview_tab.on_suggest_fixes: render(overview_tab.on_suggest_fixes),
    }
    settings_callbacks = {"on_apply_settings", "on_reset_settings"}
    found = set()
    for entry in app.fns.values():
        original = entry.fn
        if original in issue_callbacks:
            entry.fn = issue_callbacks[original]
            found.add(original.__name__)
        elif (getattr(original, "__module__", "") == settings.__name__
              and original.__name__ in settings_callbacks):
            entry.fn = _replace_native_binding(original, "_offline_issues", offline)
            found.add(original.__name__)
    if found != settings_callbacks | {function.__name__ for function in issue_callbacks}:
        raise BridgeError("dashboard_incompatible", "TrajViz's Overview issue callbacks changed.")


def _scope_gantt_hover(app: gr.Blocks) -> None:
    """Use prompt-aware timing and disclose missing tokens in Gantt hover text."""
    from agent_trajviz.insight.ui.shared import safe_callback

    from .native_quality import dashboard_token_total_observed

    loaders = [entry for entry in app.fns.values() if getattr(entry.fn, "__name__", "") == "_do_load"]
    axes = [entry for entry in app.fns.values() if getattr(entry.fn, "__name__", "") == "on_gantt_axis_change"]
    if len(loaders) != 1 or len(axes) != 1:
        raise BridgeError("dashboard_incompatible", "TrajViz's Execution Timeline callbacks changed.")
    loader, axis = loaders[0], axes[0]
    original_load, original_axis = loader.fn, axis.fn
    slots = inspect.getclosurevars(inspect.unwrap(original_load)).nonlocals.get("slots")
    if (not isinstance(slots, dict) or slots.get("gantt_chart") not in loader.outputs
            or slots.get("state_steps") not in loader.outputs or axis.outputs != [slots["gantt_chart"]]):
        raise BridgeError("dashboard_incompatible", "TrajViz's Execution Timeline outputs changed.")
    chart, steps_state = slots["gantt_chart"], slots["state_steps"]
    radio = slots["gantt_axis_mode"]
    radio.elem_classes = [*(radio.elem_classes or []), "obs-timeline-axis"]
    radio.choices = [("Compress idle gaps (default)" if value == "skip_idle" else label, value)
                     for label, value in radio.choices]
    build = safe_callback("Execution Timeline")(_replace_native_binding(
        inspect.unwrap(original_axis), "build_execution_gantt_chart", timeline_builder(),
    ))

    def mark_missing(fig, steps):
        missing = {step["index"] for step in (steps or []) if not dashboard_token_total_observed(step)}
        if not missing:
            return fig

        def hover_label(label):
            match = _GANTT_STEP.match(label)
            if match and int(match[1]) in missing:
                return _GANTT_TOKEN_COUNT.sub("Tokens unavailable", label)
            return label

        for trace in fig.data:
            if trace.type == "bar" and isinstance(trace.hovertext, (list, tuple)):
                trace.hovertext = tuple(hover_label(label) for label in trace.hovertext)
        return fig

    @functools.wraps(original_load)
    def load(*args, **kwargs):
        outputs = original_load(*args, **kwargs)
        mark_missing(outputs[chart], outputs[steps_state])
        return outputs

    @functools.wraps(original_axis)
    def change_axis(axis_mode, steps, dark):
        return mark_missing(build(axis_mode, steps, dark), steps)

    loader.fn = load
    axis.fn = change_axis


def _bound_expanded_workflow(app: gr.Blocks) -> None:
    """Cap tool I/O at the native detail pane's limit without touching search or source records."""
    from agent_trajviz.insight.presenters import transcript, workflow
    from agent_trajviz.insight.ui.shared import safe_callback

    from .native_quality import dashboard_field_observed

    entries = [entry for entry in app.fns.values()
               if getattr(entry.fn, "__module__", "") == "agent_trajviz.insight.ui.workflow_tab"
               and getattr(entry.fn, "__name__", "") == "do_filter_workflow"]
    if not entries or len({entry.fn for entry in entries}) != 1:
        raise BridgeError("dashboard_incompatible", "TrajViz's Expanded Workflow callback changed.")

    native_render = _replace_native_binding(workflow.render_workflow_html, "field_observed", dashboard_field_observed)

    def render(steps, *, expanded=False):
        if not expanded:
            return native_render(steps)
        shown = []
        budget_used = 0
        for step in steps:
            parts = []
            for part in step.get("parts", []):
                clipped = {}
                if part.get("type") == "tool_call":
                    for key in ("input", "output", "error"):
                        if key in part:
                            text = transcript._plain(part[key])
                            if budget_used >= _MAX_EXPANDED_TOTAL_CHARS and len(text) > _EXPANDED_OVERFLOW_PREVIEW_CHARS:
                                preview = text[:_EXPANDED_OVERFLOW_PREVIEW_CHARS]
                                clipped[key] = (
                                    preview
                                    + f"\n... (truncated: expanded workflow {_MAX_EXPANDED_TOTAL_CHARS:,}-char page budget reached)"
                                )
                                budget_used += len(preview)
                            elif len(text) > _MAX_EXPANDED_TOOL_CHARS:
                                clipped[key] = text[:_MAX_EXPANDED_TOOL_CHARS] + "\n... (truncated at 200,000 chars)"
                                budget_used += _MAX_EXPANDED_TOOL_CHARS
                            else:
                                budget_used += len(text)
                parts.append({**part, **clipped} if clipped else part)
            shown.append({**step, "parts": parts})
        return native_render(shown, expanded=True).replace(
            '<div class="wf-scroll">', '<div class="wf-scroll" data-wf-expanded="true">', 1,
        )

    presenter = _replace_native_binding(workflow.build_filtered_workflow_outputs, "render_workflow_html", render)
    original = inspect.unwrap(entries[0].fn)
    callback = safe_callback("Workflow filter")(_replace_native_binding(original, "build_filtered_workflow_outputs", presenter))
    for entry in entries:
        entry.fn = callback


def _set_dark_theme(app: gr.Blocks) -> None:
    import gradio as gr

    native = [entry for entry in app.fns.values()
              if getattr(entry.fn, "__module__", "") == "agent_trajviz.insight.insight"
              and "window.tvSetGradioText = " in (entry.js or "")]
    if len(native) != 1 or len(native[0].outputs) != 1 or not isinstance(native[0].outputs[0], gr.State):
        raise BridgeError("dashboard_incompatible", "TrajViz's browser theme initializer changed.")
    callback = native[0]
    replacements = {
        "document.documentElement.style.colorScheme = 'light';":
            "document.documentElement.style.colorScheme = 'dark';",
        "document.documentElement.classList.remove('dark');":
            "document.documentElement.classList.add('dark', 'tv-theme-dark');",
        "if (document.body) document.body.classList.remove('dark');":
            "document.body?.classList.add('dark');",
    }
    if any(callback.js.count(before) != 1 for before in replacements):
        raise BridgeError("dashboard_incompatible", "TrajViz's browser theme script changed.")
    for before, after in replacements.items():
        callback.js = callback.js.replace(before, after)
    callback.outputs[0].value = True
    callback.fn = lambda _dark=False: True


def _repair_workflow_jump(app: gr.Blocks) -> None:
    """Keep native selection and history while supporting navigator-specific scrolling."""
    callback = next((entry for entry in app.fns.values() if "window.tvGotoWorkflowStep = function" in (entry.js or "")), None)
    if callback is None:
        raise BridgeError("dashboard_incompatible", "TrajViz's Workflow navigation script changed.")
    before = """&& document.querySelector('.wf-card')
                                    && elapsed > 400)"""
    reset = "if (reset) reset.click();"
    scroll = "card.scrollIntoView({behavior: 'smooth', block: 'center'});"
    flash = "if (!flash) return;"
    jump = "flash: !restore,\n                                    pushHistory: false,"
    select = "pushHistory: opts.pushHistory !== false,"
    replacements = {
        before: """&& document.getElementById('wf-filter-bar')
                                    && elapsed > 400)""",
        reset: """if (reset) {
                                    const search = document.querySelector('.wf-toolbar-search textarea, .wf-toolbar-search input');
                                    if (search?.value) window.tvSetGradioText('.wf-toolbar-search', '');
                                    reset.click();
                                }""",
        jump: jump + "\n                                    navigatorAction: opts.navigatorAction,",
        select: select + "\n                                navigatorAction: opts.navigatorAction,",
        scroll: """if (opts.navigatorAction === 'step') {
                            const list = card.closest('.wf-scroll');
                            if (list && list.scrollHeight > list.clientHeight) {
                                const row = card.getBoundingClientRect();
                                const viewport = list.getBoundingClientRect();
                                const offset = row.top < viewport.top ? row.top - viewport.top
                                    : Math.max(0, row.bottom - viewport.bottom);
                                list.scrollTop += offset;
                            }
                        } else if (opts.navigatorAction !== 'inspect') {
                            card.scrollIntoView({behavior: 'smooth', block: 'center'});
                        }""",
        flash: """if (opts.navigatorAction === 'inspect') {
                            const detail = document.querySelector('#wf-detail-content .dp-header');
                            if (detail) {
                                detail.setAttribute('tabindex', '-1');
                                detail.focus({preventScroll: true});
                                detail.scrollIntoView({block: 'start'});
                            }
                        }
                        if (!flash) return;""",
    }
    if any(callback.js.count(previous) != 1 for previous in replacements):
        raise BridgeError("dashboard_incompatible", "TrajViz's Workflow jump controls changed.")
    for previous, updated in replacements.items():
        callback.js = callback.js.replace(previous, updated)


def _guard_workflow_shortcuts(app: gr.Blocks) -> None:
    """Only intercept plain j/k keys when the Workflow tab is active and visible."""
    import gradio as gr

    before = ("if (e.key !== 'j' && e.key !== 'k') return;\n"
              "                                var cards = Array.from(document.querySelectorAll('.wf-card'));\n"
              "                                if (!cards.length) return;")
    after = ("if (e.metaKey || e.ctrlKey || e.altKey) return;\n"
             "                                if (e.key !== 'j' && e.key !== 'k') return;\n"
             "                                if (window.tvActiveMainTab && window.tvActiveMainTab() !== 'Workflow') return;\n"
             "                                var cards = Array.from(document.querySelectorAll('.wf-card'));\n"
             "                                if (!cards.length || !cards[0].offsetParent) return;")
    matches = [block for block in app.blocks.values()
               if isinstance(block, gr.HTML) and isinstance(block.js_on_load, str) and before in block.js_on_load]
    if len(matches) != 1 or matches[0].js_on_load.count(before) != 1:
        raise BridgeError("dashboard_incompatible", "TrajViz's Workflow keyboard shortcut script changed.")
    matches[0].js_on_load = matches[0].js_on_load.replace(before, after, 1)


def decorate_dashboard(app: gr.Blocks, kind: str, *, dark: bool = False) -> gr.Blocks:
    """Wrap a native dashboard while preserving all its components and events."""
    import gradio as gr

    from .attribution_ui import adapt_attribution_workspace
    from .comparison_ui import adapt_comparisons

    adapt_comparisons(app, kind)
    if kind == "insight":
        adapt_attribution_workspace(app)

    for block in app.blocks.values():
        for attribute in ("value", "label", "info", "placeholder"):
            value = getattr(block, attribute, None)
            if isinstance(value, str):
                if isinstance(block, gr.HTML) and attribute == "value":
                    value = value.replace("DECAF capability failure attribution", "Capability failure attribution")
                    value = value.replace(
                        "Upload a <code>*_labeled.json</code> file to view label distributions and timeline.",
                        "<span data-tv-i18n='Upload a *_labeled.json file to view label distributions and timeline.'>"
                        "Upload a *_labeled.json file to view label distributions and timeline.</span>",
                    )
                setattr(block, attribute, attribution_message(value))
        if kind == "converge" and isinstance(block, gr.File):
            block.height = 140
        if kind == "converge" and isinstance(block, gr.Row) and any(
            isinstance(child, gr.File) or isinstance(child, gr.Column) and any(
                isinstance(part, gr.File) for part in child.children
            ) for child in block.children
        ):
            block.elem_classes = [*(block.elem_classes or []), "obs-file-row"]
        extra = "obs-chart" if isinstance(block, gr.Plot) else "obs-markdown" if isinstance(block, gr.Markdown) else None
        if extra:
            block.elem_classes = [*(block.elem_classes or []), extra]
        if isinstance(block, gr.Plot):
            _responsive_plot(block)
        if isinstance(block, gr.Row) and sum(isinstance(child, gr.Plot) for child in block.children) > 1:
            block.elem_classes = [*(block.elem_classes or []), "obs-chart-row"]
            if {child.elem_id for child in block.children} >= {"token-chart", "duration-chart"}:
                block.elem_classes.append("obs-summary-charts")
        if isinstance(block, gr.Row) and any(isinstance(child, gr.Plot) for child in block.children):
            for child in block.children:
                if isinstance(child, gr.Column) and not child.children:
                    child.visible = False
        if isinstance(block, gr.Row) and any(child.elem_id == "wf-filter-chips" for child in block.children):
            block.elem_classes = [*(block.elem_classes or []), "obs-workflow-filters"]
            # Gradio serializes the radio's classes but drops them from its generated Form.
            for child in block.children:
                for control in getattr(child, "children", (child,)):
                    if isinstance(control, gr.Radio) and control.label == "View":
                        control.elem_classes = [*(control.elem_classes or []), "obs-workflow-view"]
        if isinstance(block, gr.Row) and any(
            isinstance(child, gr.Column) and any(part.elem_id == "wf-toc-container" for part in child.children)
            for child in block.children
        ):
            block.elem_classes = [*(block.elem_classes or []), "obs-workflow-body"]
        if kind == "insight" and isinstance(block, gr.DownloadButton) and block.label == "Export HTML":
            block.elem_classes = [*(block.elem_classes or []), "obs-native-export-html"]
    for child in app.children:
        if isinstance(child, gr.Tabs):
            child.elem_classes = [*(child.elem_classes or []), "obs-main-tabs"]
    session_chip = None
    alert_rail = None
    with gr.Blocks(title="TrajViz Obs", analytics_enabled=False,
                   elem_classes=["trajectory-viz", "obs-dashboard"]) as page:
        with gr.Row(elem_classes=["obs-dashboard-heading"]) as heading:
            gr.HTML(dashboard_guide(kind), elem_classes=["obs-guide-block"], scale=1)
            if kind == "insight":
                session_chip = gr.HTML("", elem_id="obs-session-chip", elem_classes=["obs-session-chip"])
        if kind == "insight":
            alert_rail = gr.HTML("", elem_id="obs-alert-rail", elem_classes=["obs-alert-rail"])
        app.render()
        page.load(fn=None, js=_JS.replace(_LIGHT, _DARK) if dark else _JS)
        page.load(fn=None, js=_theme_js(dark))
        if kind == "insight":
            page.load(fn=None, js=_HEADER_SHELL_JS)
            page.load(fn=None, js=_ANALYZE_CONFIRM_JS)
        if getattr(app, "_obs_prompt_diff_summary", False):
            from .prompt_diff_summary_ui import SUMMARY_JS

            page.load(fn=None, js=SUMMARY_JS)
        if getattr(app, "_obs_deveco_component_loader", False):
            from .deveco_prompt_inspector import COMPONENT_LOAD_JS

            page.load(fn=None, js=COMPONENT_LOAD_JS)
        if getattr(app, "_obs_workflow_navigation", False):
            from .workflow_navigation import mount_navigation_script

            mount_navigation_script(page)
    # Keep the language switch reachable from every tab on either dashboard.
    header = next((child for child in page.children if child.elem_id in {"tv-app-header", "tv-converge-header"}), None)
    if header is not None:
        page.children.remove(header)
        heading.children.append(header)
        for child in header.children:
            if "app-title" in (child.elem_classes or []) or isinstance(child, gr.Markdown):
                child.visible = False
    if kind == "insight":
        _focus_overview(page)
        # Keep the original upload component and every callback referring to it.
        source = next((child for child in page.children if "upload-row" in (child.elem_classes or [])), None)
        if source is not None:
            position = page.children.index(source)
            with page:
                controls = gr.Accordion("Session source and labels", open=True,
                                        elem_classes=["obs-source-controls"])
            page.children.remove(controls)
            page.children[position] = controls
            controls.children.append(source)
        tabs = next((child for child in page.children if isinstance(child, gr.Tabs)), None)
        if alert_rail is not None and tabs is not None and alert_rail in page.children:
            page.children.remove(alert_rail)
            page.children.insert(page.children.index(tabs), alert_rail)
        if session_chip is not None and alert_rail is not None:
            _mount_header_shell(page, session_chip, alert_rail)
    elif kind == "converge":
        # The native comparison app is one long page. Put its unchanged sections
        # in tabs so empty pairwise plots do not bury batch and before/after.
        # Hidden tabs mount lazily. The browser preference store must be
        # mounted on page load, even if Before/After is never opened.
        state = [child for child in page.children[1:] if isinstance(child, (gr.BrowserState, gr.State))]
        body = [child for child in page.children[1:] if child not in state]
        batch = next((i for i, child in enumerate(body) if isinstance(child, gr.Markdown)
                      and str(child.value).startswith("## Batch Comparison")), None)
        before_after = next((i for i, child in enumerate(body) if isinstance(child, gr.Markdown)
                             and str(child.value).startswith("## Before/After Comparison")), None)
        if batch is not None and before_after is not None and 0 < batch < before_after:
            sections = [body[:batch], body[batch:before_after], body[before_after:]]
            with page, gr.Tabs(elem_classes=["obs-main-tabs"]) as tabs:
                panels = [gr.Tab(label) for label in ("Pairwise", "Batch", "Before/After")]
            page.children = [page.children[0], tabs, *state]
            for panel, children in zip(panels, sections, strict=True):
                panel.children.extend(children)
    configure_language(page)
    return page



def _responsive_plot_data(value: Any, empty: tuple[str, str] | None = None, *,
                          file_timeline: bool = False) -> Any:
    """Size serialized Plotly figures to their container without changing cached figures."""
    data = value if isinstance(value, dict) else {"type": getattr(value, "type", None), "plot": getattr(value, "plot", None)}
    if data.get("type") != "plotly" or not isinstance(data.get("plot"), str):
        return value
    figure = json.loads(data["plot"])
    layout = figure.get("layout")
    if layout is None:
        layout = figure["layout"] = {}
    layout.pop("width", None)
    layout["autosize"] = True
    axis = layout.get("yaxis", {})
    file_count = len(axis.get("categoryarray") or ()) if file_timeline else 0
    if (file_count > 20 or sum(trace.get("showlegend") is not False for trace in figure.get("data", [])) > 8):
        layout.setdefault("legend", {})["maxheight"] = 96
    if file_count > 20 and axis.get("autorange") is not False:
        bounds = [-0.5, file_count - 0.5]
        axis["range"] = bounds[::-1] if axis.get("autorange") == "reversed" else bounds
        axis["autorange"] = False
    if empty is not None:
        axis, note = empty
        values = [trace.get(axis) for trace in figure.get("data", [])]
        if not any(any(cell is not None for cell in series) if isinstance(series, list) else bool(series)
                   for series in values):
            figure["data"] = []
            meta = dict(layout.get("meta") or {})
            meta["tv_i18n"] = {"layout": {"annotations[0].text": note}}
            layout.update(height=160, showlegend=False, meta=meta, xaxis={"visible": False}, yaxis={"visible": False}, annotations=[{
                "text": note, "showarrow": False, "xref": "paper", "yref": "paper", "x": 0.5, "y": 0.5,
                "font": {"color": "#64748b"},
            }])
            for name in tuple(layout):
                if name.startswith(("xaxis", "yaxis")):
                    layout[name] = {"visible": False}
    if not figure.get("data"):
        for annotation in layout.get("annotations", []):
            annotation["text"] = _wrap_plot_text(annotation.get("text", ""))
    for name, axis in list(layout.items()):
        if not name.startswith(("xaxis", "yaxis")) or not isinstance(axis, dict):
            continue
        title = axis.get("title")
        text = title.get("text") if isinstance(title, dict) else title
        wrapped = _wrap_plot_text(text)
        if wrapped != text:
            if isinstance(title, dict):
                title["text"] = wrapped
            else:
                axis["title"] = wrapped
            if name.startswith("xaxis"):
                margin = layout.setdefault("margin", {})
                margin["b"] = max(70, margin.get("b") or 0)
    update = {"plot": json.dumps(figure)}
    return {**value, **update} if isinstance(value, dict) else value.model_copy(update=update)


def _wrap_plot_text(text: Any) -> Any:
    if not isinstance(text, str) or len(text) <= 28 or "<" in text or "\n" in text:
        return text
    return "<br>".join(textwrap.wrap(text, width=28, break_long_words=False, break_on_hyphens=False))


def _responsive_plot(block: gr.Plot) -> None:
    """Keep each native Plot's postprocessor, normalizing only its Plotly output."""
    if getattr(block, "_obs_responsive", False):
        return
    original = block.postprocess
    empty = _EMPTY_CHART.get(block.elem_id)
    file_timeline = block.elem_id == "diag-file-chart"

    def postprocess(value: Any) -> Any:
        return _responsive_plot_data(original(value), empty, file_timeline=file_timeline)

    block.postprocess = postprocess
    block.value = _responsive_plot_data(block.value, empty, file_timeline=file_timeline)
    block._obs_responsive = True


def _session_chip_html(run: Any, shown: Any) -> str:
    """Render the persistent header session identity chip for the loaded run."""
    if run is None:
        return ""
    from agent_trajviz.i18n import paired_text
    from agent_trajviz.insight.presenters.overview import format_label

    source = input_path(run)
    name = source.name if source is not None else (Path(run.source).name if getattr(run, "source", None) else "")
    if not name:
        raw = getattr(run, "raw", None) or {}
        meta = raw.get("metadata") or {}
        otel = raw.get("_otel") or {}
        name = str(otel.get("session_id") or meta.get("session_id") or "Session")
    fmt_key = str(getattr(run, "format", "") or "")
    fmt = format_label(fmt_key) if fmt_key else ""
    total = len(getattr(run, "steps", ()) or ())
    shown_count = len(shown) if isinstance(shown, list) and shown else total
    if 0 < shown_count < total:
        steps_label = paired_text(f"{shown_count:,}/{total:,} steps", f"{shown_count:,}/{total:,} 步")
    else:
        steps_label = paired_text(f"{total:,} steps", f"{total:,} 步")
    doc_title = f"{name} · TrajViz Obs" if name else "TrajViz Obs"
    parts = [f"<strong class='obs-session-name' title='{escape(str(source or name), quote=True)}'>{escape(name)}</strong>"]
    if fmt:
        parts.append(f"<span class='obs-session-meta'>{escape(fmt)}</span>")
    parts.append(f"<span class='obs-session-meta'>{steps_label}</span>")
    sep = "<span class='obs-session-sep' aria-hidden='true'>·</span>"
    return f"<div class='obs-session-pill' data-obs-session-title='{escape(doc_title, quote=True)}'>{sep.join(parts)}</div>"


def _alert_rail_html(banner_output: Any) -> str:
    """Render load errors and truncation/quality warnings in the global alert rail."""
    value = banner_output.get("value", "") if isinstance(banner_output, dict) else (banner_output or "")
    if not isinstance(value, str) or "summary-banner" not in value:
        return ""
    from agent_trajviz.i18n import paired_text

    is_error = "Error loading trajectory" in value or "#dc2626" in value
    role = "alert" if is_error else "status"
    kind = "obs-alert-error" if is_error else "obs-alert-warn"
    notice_count = len(re.findall(r"<p(?:\s|>)", value))
    body = value
    if not is_error and notice_count > 2:
        heading = paired_text(
            f"{notice_count} session notices — Show details",
            f"{notice_count} 条会话提示 — 查看详情",
        )
        body = (f"<details class='obs-alert-group'><summary>&#9888; {heading}</summary>"
                f"<div class='obs-alert-group-body'>{value}</div></details>")
    return f"<div class='obs-alert-item obs-alert-banner {kind}' role='{role}'>{body}</div>"


def _mount_header_shell(page: gr.Blocks, session_chip: gr.HTML, alert_rail: gr.HTML) -> None:
    """Wire the persistent session chip and global alert rail into the native loader."""
    loader = next((entry for entry in page.fns.values() if getattr(entry.fn, "__name__", "") == "_do_load"), None)
    if loader is None:
        return
    original = loader.fn
    slots = inspect.getclosurevars(inspect.unwrap(original)).nonlocals.get("slots")
    if not isinstance(slots, dict) or "state_run" not in slots or "summary_banner" not in slots:
        return

    @functools.wraps(original)
    def load_with_shell(*args, **kwargs):
        outputs = original(*args, **kwargs)
        if isinstance(outputs, dict):
            outputs[session_chip] = _session_chip_html(
                outputs.get(slots["state_run"]),
                outputs.get(slots.get("state_steps")),
            )
            outputs[alert_rail] = _alert_rail_html(outputs.get(slots["summary_banner"]))
        return outputs

    load_with_shell.__annotations__ = get_type_hints(inspect.unwrap(original))
    loader.fn = load_with_shell
    loader.outputs = [*loader.outputs, session_chip, alert_rail]


def _focus_overview(page: gr.Blocks) -> None:
    """Keep navigation above health cards; show session diagnostics in Summary.

    Move the original components rather than rebuilding HTML or changing any
    callback outputs. If the upstream structure changes, retain its layout.
    """
    import gradio as gr

    tabs = next((child for child in page.children if isinstance(child, gr.Tabs)), None)
    overview = next((child for child in tabs.children if child.label == "Overview"), None) if tabs else None
    layout = next((child for child in overview.children
                   if "overview-content-layout" in (child.elem_classes or [])), None) if overview else None
    content = next((child for child in layout.children
                    if "overview-section-content" in (child.elem_classes or [])), None) if layout else None
    summary = next((child for child in content.children if isinstance(child, gr.Column) and child.visible is True),
                   None) if content else None
    if summary is None:
        return
    for idx, section in enumerate(content.children):
        chart_guide = next((child for child in getattr(section, "children", []) if isinstance(child, gr.HTML)
                            and "section-guide-tip" in str(child.value)), None)
        if chart_guide is None:
            continue
        chart_guide.elem_classes = [*(chart_guide.elem_classes or []), "obs-section-chart-guide"]
        if section is summary:
            chart_guide.elem_id = "obs-summary-chart-guide"
            help_id = "obs-summary-chart-help"
        else:
            help_id = f"obs-section-chart-help-{idx}"
        chart_guide.value = chart_guide.value.replace(
            "<div class='section-guide-tip' tabindex='0'><span class='section-guide-trigger'>",
            "<div class='section-guide-tip'><button type='button' class='section-guide-trigger' "
            f"aria-describedby='{help_id}'>", 1,
        ).replace(
            "</span><div class='section-guide-pop' role='tooltip'>",
            f"</button><div class='section-guide-pop' role='tooltip' id='{help_id}'>", 1,
        )
    cards = [child for child in page.children if "overview-kpi-strip" in (child.elem_classes or [])]
    warnings = [child for child in page.children if isinstance(child, gr.Column) and any(
        "label-status-badge" in (part.elem_classes or []) for part in child.children)]
    badges = [part for column in warnings for part in list(column.children)
              if "label-status-badge" in (part.elem_classes or [])]
    for column in warnings:
        for part in badges:
            if part in column.children:
                column.children.remove(part)
    findings = [child for child in overview.children if child is not layout]
    for child in [*cards, *warnings]:
        page.children.remove(child)
    for child in findings:
        overview.children.remove(child)
    for column in warnings:
        column.elem_classes = [*(column.elem_classes or []), "obs-summary-status"]
    for child in findings:
        child.elem_classes = [*(child.elem_classes or []), "obs-findings"]
    summary.children[:0] = [*warnings, *cards, *findings, *badges]
