"""Plugin presentation preserves the native dashboard's full feature surface."""

from __future__ import annotations

import inspect
import json
import shutil
import subprocess

import gradio as gr
import plotly.graph_objects as go
import pytest
from agent_trajviz import dashboard

from trajviz_obs.dashboard_ui import (
    _JS,
    _guard_workflow_shortcuts,
    _repair_workflow_jump,
    decorate_dashboard,
    presentation,
)


@pytest.mark.parametrize("kind", ["insight", "converge"])
def test_decoration_preserves_every_native_component_and_callback(kind, tmp_path):
    native = dashboard.insight_app() if kind == "insight" else dashboard.converge_app(data_root=tmp_path)
    blocks = dict(native.blocks)
    callbacks = [fn.fn for fn in native.fns.values() if fn.fn is not None]
    app = decorate_dashboard(native, kind)
    assert all(app.blocks[key] is block for key, block in blocks.items())
    assert all(any(inspect.unwrap(fn.fn) is inspect.unwrap(callback) for fn in app.fns.values()
                   if fn.fn is not None) for callback in callbacks)
    plots = [block for block in app.blocks.values() if isinstance(block, gr.Plot)]
    assert plots and all("obs-chart" in block.elem_classes for block in plots)
    assert any(isinstance(block, gr.HTML) and 'aria-label="' in str(block.value) and "obs-guide" in str(block.value)
               for block in app.blocks.values())


@pytest.mark.parametrize("kind", ["insight", "converge"])
def test_every_visible_component_is_reachable_in_the_served_layout(kind, tmp_path):
    """Gradio resolves frontend readiness only after every visible configured component registers."""
    native = dashboard.insight_app() if kind == "insight" else dashboard.converge_app(data_root=tmp_path)
    config = decorate_dashboard(native, kind).get_config_file()

    def descendants(layout):
        yield layout["id"]
        for child in layout.get("children", []):
            yield from descendants(child)

    reachable = set(descendants(config["layout"]))
    orphaned = [(block["id"], block["type"]) for block in config["components"]
                if block["props"].get("visible") is not False and block["id"] not in reachable]
    assert orphaned == [], f"Visible components outside the layout prevent Gradio initialization: {orphaned}"


def test_source_disclosure_contains_native_uploads_without_hiding_main_tabs():
    native = dashboard.insight_app()
    files = [block for block in native.blocks.values() if isinstance(block, gr.File)]
    app = decorate_dashboard(native, "insight")
    controls = next(block for block in app.blocks.values() if "obs-source-controls" in (block.elem_classes or []))
    # Gradio lazily mounts closed disclosures; initial preload needs the native Load button mounted.
    # The app's browser hook collapses controls after the main tabs appear.
    assert isinstance(controls, gr.Accordion) and controls.open is True
    source = next(child for child in controls.children if "upload-row" in (child.elem_classes or []))
    assert "upload-row" in source.elem_classes
    assert all(app.blocks[block._id] is block for block in files)
    assert any(isinstance(child, gr.Tabs) and "obs-main-tabs" in child.elem_classes for child in app.children)
    assert controls in app.children and source not in app.children


def test_single_chart_rows_do_not_reserve_space_for_empty_columns():
    native = dashboard.insight_app()
    labels = {"Skill Calls by Agent", "Token Breakdown by Agent"}
    rows = [block for block in native.blocks.values() if isinstance(block, gr.Row)
            and any(isinstance(child, gr.Plot) and child.label in labels for child in block.children)]
    assert len(rows) == 2
    spacers = [child for row in rows for child in row.children
               if isinstance(child, gr.Column) and not child.children]
    assert len(spacers) == 2 and all(child.visible for child in spacers)
    app = decorate_dashboard(native, "insight")
    assert all(app.blocks[child._id] is child and child.visible is False for child in spacers)
    assert all(child.visible for row in rows for child in row.children if isinstance(child, gr.Plot))


def test_chart_row_preserves_a_column_containing_controls():
    with gr.Blocks() as native, gr.Row():
        gr.Plot()
        with gr.Column() as controls:
            button = gr.Button("Keep this action")
    app = decorate_dashboard(native, "insight")
    assert app.blocks[controls._id] is controls and controls.visible
    assert app.blocks[button._id] is button and button.visible


def test_native_attribution_load_clear_and_diagnosis_order_is_preserved():
    native = dashboard.insight_app()
    load = next(fn for fn in native.fns.values() if fn.api_name == "_do_load")
    clear = next(fn for fn in native.fns.values() if fn.api_name == "_clear_attribution")
    automatic = next(fn for fn in native.fns.values() if fn.api_name == "on_diagnose_autoload")
    clicks = list(load.targets)
    assert load.trigger_after is None
    assert clear.targets == [(None, "then")] and clear.trigger_after == load._id
    assert automatic.trigger_after == clear._id
    app = decorate_dashboard(native, "insight")
    assert app.fns[load._id] is load and app.fns[clear._id] is clear
    assert load.targets == clicks and load.trigger_after is None
    assert clear.targets == [(None, "then")] and clear.trigger_after == load._id
    assert automatic.trigger_after == clear._id


@pytest.mark.parametrize("label", ["Token Usage", "Tool Call Frequency", "Token Breakdown by Agent", "Skill Calls by Agent"])
def test_native_plot_outputs_fit_container_without_mutating_source_figures(label):
    native = dashboard.insight_app()
    plot = next(block for block in native.blocks.values() if isinstance(block, gr.Plot) and block.label == label)
    figure = go.Figure() if label == "Skill Calls by Agent" else go.Figure(go.Bar(x=["main"], y=[3]))
    figure.update_layout(width=900, height=320, autosize=False, title=label)
    before = figure.to_json()
    decorate_dashboard(native, "insight")
    result = plot.postprocess(figure)
    layout = json.loads(result.plot)["layout"]
    assert "width" not in layout and layout["autosize"] is True
    assert layout["height"] == 320 and layout["title"]["text"] == label
    assert figure.to_json() == before


def test_initial_plot_value_is_responsive_and_non_plotly_outputs_are_unchanged():
    from gradio.components.plot import PlotData

    figure = go.Figure().update_layout(width=900, autosize=False)
    with gr.Blocks() as native:
        plot = gr.Plot(value=figure)
    original = plot.value
    decorate_dashboard(native, "insight")
    assert "width" not in json.loads(plot.value["plot"])["layout"]
    assert json.loads(plot.value["plot"])["layout"]["autosize"] is True
    assert json.loads(original["plot"])["layout"]["width"] == 900
    assert plot.postprocess(None) is None
    other = PlotData(type="altair", plot='{"width": 900}')
    assert plot.postprocess(other) is other
    serialized = PlotData(type="plotly", plot=figure.to_json())
    responsive = plot.postprocess(serialized)
    assert responsive is not serialized and json.loads(serialized.plot)["layout"]["width"] == 900


def test_plot_legend_and_file_timeline_layout_are_set_before_rendering():
    paths = [f"file-{i}.py" for i in range(22)]
    trace = go.Scatter(x=list(range(len(paths))), y=paths)
    figure = go.Figure(trace).update_yaxes(categoryarray=paths, autorange="reversed")
    with gr.Blocks() as native:
        files = gr.Plot(elem_id="diag-file-chart")
        other = gr.Plot()
    decorate_dashboard(native, "insight")
    layout = json.loads(files.postprocess(figure).plot)["layout"]
    assert layout["legend"]["maxheight"] == 96
    assert layout["yaxis"]["range"] == [21.5, -0.5]
    assert layout["yaxis"]["autorange"] is False
    original = json.loads(other.postprocess(figure).plot)["layout"]
    assert "legend" not in original and original["yaxis"]["autorange"] == "reversed"
    assert figure.layout.yaxis.range is None

    many = go.Figure([trace] * 9)
    assert json.loads(other.postprocess(many).plot)["layout"]["legend"]["maxheight"] == 96
    many.data[0].showlegend = False
    assert "legend" not in json.loads(other.postprocess(many).plot)["layout"]


def test_mobile_plot_text_wraps_plain_empty_messages_and_axis_titles_only():
    plain = "No Skill-tool invocations recorded in this trajectory."
    rich = "<b>Keep this deliberately long rich annotation intact.</b>"
    figure = go.Figure().update_layout(
        width=900, margin={"b": 20},
        xaxis_title="Summed call time (s) — parallel calls each count",
        yaxis_title="<b>Keep this deliberately long rich axis title intact.</b>",
        annotations=[{"text": plain}, {"text": rich}],
    )
    before = figure.to_json()
    with gr.Blocks() as native:
        plot = gr.Plot()
    decorate_dashboard(native, "insight")
    layout = json.loads(plot.postprocess(figure).plot)["layout"]
    assert all(len(line) <= 28 for line in layout["annotations"][0]["text"].split("<br>"))
    assert layout["annotations"][1]["text"] == rich
    assert "<br>" in layout["xaxis"]["title"]["text"] and layout["margin"]["b"] == 70
    assert layout["yaxis"]["title"]["text"] == figure.layout.yaxis.title.text
    assert figure.to_json() == before
    figure.add_bar(x=["main"], y=[1])
    assert json.loads(plot.postprocess(figure).plot)["layout"]["annotations"][0]["text"] == plain


@pytest.mark.parametrize("chart, axis, note", [
    ("token-chart", "y", "No step token usage"),
    ("duration-chart", "y", "No step durations"),
    ("gantt-chart", "x", "No drawable execution"),
])
def test_missing_chart_evidence_gets_explanation_but_keeps_measured_zero(chart, axis, note):
    with gr.Blocks() as native:
        plot = gr.Plot(elem_id=chart)
    decorate_dashboard(native, "insight")
    missing = json.loads(plot.postprocess(go.Figure(go.Bar(**{axis: [None]}))).plot)
    assert missing["data"] == [] and note in missing["layout"]["annotations"][0]["text"]
    assert missing["layout"]["xaxis"]["visible"] is False
    measured = json.loads(plot.postprocess(go.Figure(go.Bar(**{axis: [0]}))).plot)
    assert measured["data"][0][axis] == [0]


def test_presentation_keeps_upstream_assets_without_mutating_original():
    original = {"css": "native-css", "js": "native-js", "head": "native-head", "theme": object()}
    result = presentation("insight", original)
    assert result is not original and original["css"] == "native-css"
    assert result["css"].startswith("native-css\n")
    assert ".obs-dashboard-heading" in result["css"] and ".gradio-container-heading" not in result["css"]
    assert all(result[key] is original[key] for key in ("js", "head", "theme"))


def test_health_and_findings_live_in_summary_without_burying_other_tabs():
    native = dashboard.insight_app()
    cards = next(block for block in native.blocks.values()
                 if "overview-kpi-strip" in (block.elem_classes or []))
    status = next(block for block in native.blocks.values() if isinstance(block, gr.Column) and any(
        "label-status-badge" in (child.elem_classes or []) for child in block.children))
    status_children = list(status.children)
    app = decorate_dashboard(native, "insight")
    tabs = next(child for child in app.children if isinstance(child, gr.Tabs))
    overview = next(child for child in tabs.children if child.label == "Overview")
    layout = next(child for child in overview.children if "overview-content-layout" in child.elem_classes)
    content = next(child for child in layout.children if "overview-section-content" in child.elem_classes)
    summary = content.children[0]
    assert cards not in app.children and cards in summary.children
    assert overview.children == [layout]
    actions = next(child for child in summary.children if isinstance(child, gr.Row) and any(
        isinstance(button, gr.Button) and "Suggest fixes" in button.value for button in child.children))
    assert any(isinstance(button, gr.DownloadButton) and button.label == "Export issues into JSON"
               for button in actions.children)
    assert status in summary.children and status not in app.children
    badge = next(child for child in status_children if "label-status-badge" in (child.elem_classes or []))
    assert status.children == [child for child in status_children if child is not badge]
    assert badge in summary.children
    assert "obs-summary-status" in status.elem_classes
    assert (summary.children.index(status) < summary.children.index(cards)
            < summary.children.index(actions) < summary.children.index(badge))
    # The secondary button theme must override both hover colors together.
    assert "obs-findings" in actions.elem_classes
    css = presentation("insight", dashboard.insight_presentation())["css"]
    assert "\n{" not in css
    colors = css.split(".obs-findings button.secondary {", 1)[1].split("}", 1)[0]
    assert "--button-secondary-background-fill-hover: var(--ov-link-hover-bg)" in colors
    assert "--button-secondary-text-color-hover: var(--ov-accent)" in colors
    assert ".gradio-container:has(#analysis-sidebar.right:not(.open)) { --obs-sidebar-closed: 1; }" in css
    assert 'html[lang="zh-CN"] .gradio-container .contain #analysis-sidebar.right:not(.open) .toggle-button::after { content: "AI 轨迹分析"; }' in css
    assert "padding-right: calc(var(--obs-sidebar-closed, 0) * 60px) !important;" in css
    assert ".obs-summary-status:not(:has(.summary-banner)) { display: none; }" in css
    assert ".obs-main-tabs.obs-content-narrow .obs-metric-toggle:focus-visible {" in css
    assert ".obs-guide :is(summary, a):focus-visible {" in css
    assert ".obs-workflow-body:has(.toc-hidden) {" in css
    assert ".obs-workflow-body:has(.toc-hidden) > .column:first-child { display: none; }" in css
    assert ".pe-content-pair h4" not in _JS
    token_row = next(child for child in summary.children if isinstance(child, gr.Row)
                     and any(plot.elem_id == "token-chart" for plot in child.children))
    guide = next(child for child in summary.children if child.elem_id == "obs-summary-chart-guide")
    assert summary.children.index(guide) < summary.children.index(token_row)
    assert "<button type='button' class='section-guide-trigger' aria-describedby='obs-summary-chart-help'>" in guide.value
    assert "</button><div class='section-guide-pop' role='tooltip' id='obs-summary-chart-help'>" in guide.value
    assert "obs-summary-charts" in token_row.elem_classes
    assert [chart.elem_id for chart in token_row.children] == ["token-chart", "duration-chart"]
    assert "token-step-explain" in summary.children[summary.children.index(token_row) + 1].elem_classes
    gantt_row = next(child for child in summary.children if isinstance(child, gr.Row)
                     and any(plot.elem_id == "gantt-chart" for plot in child.children))
    axis_form = summary.children[summary.children.index(gantt_row) + 1]
    assert any(isinstance(control, gr.Radio) and control.label == "Timeline axis" for control in axis_form.children)


def test_language_selector_stays_visible_with_the_plugin_heading():
    app = decorate_dashboard(dashboard.insight_app(), "insight")
    heading = app.children[0]
    header = next(child for child in heading.children if child.elem_id == "tv-app-header")
    selector = next(child for child in app.blocks.values() if child.elem_id == "tv-language-selector")
    assert selector.visible and all(not child.visible for child in header.children if isinstance(child, gr.HTML))
    assert header not in app.children


@pytest.mark.parametrize("locale, caption", [("en", "Attribution API base URL"), ("zh-CN", "归因 API 基础 URL")])
def test_dashboard_language_updates_keep_public_attribution_terminology(locale, caption):
    app = decorate_dashboard(dashboard.insight_app(), "insight")
    updates = next(entry.fn for entry in app.fns.values()
                   if getattr(entry.fn, "__module__", "") == "agent_trajviz.i18n.ui"
                   and getattr(entry.fn, "__name__", "") == "restore")(locale)
    displayed = json.dumps(updates, ensure_ascii=False)
    assert caption in displayed and "AWE API base URL" not in displayed and "AWE API 基础 URL" not in displayed
    head = presentation("insight", dashboard.insight_presentation())["head"]
    translations, _ = json.JSONDecoder().raw_decode(head.split("window.__tvTranslations=", 1)[1])
    assert translations["attribution connection preferences restored. Enter a key and apply settings before running an operation."].startswith("已恢复 归因")


@pytest.mark.parametrize("kind", ["insight", "converge"])
def test_native_dark_media_rules_do_not_conflict_with_light_dashboard_charts(kind):
    native = dashboard.insight_presentation() if kind == "insight" else dashboard.converge_presentation()
    original = native["css"]
    assert "@media (prefers-color-scheme: dark)" in original
    result = presentation(kind, native)
    assert "@media (prefers-color-scheme: dark)" not in result["css"]
    assert "@media not all" in result["css"]
    assert native["css"] == original


def test_converge_sections_keep_all_native_controls_in_separate_tabs(tmp_path):
    app = decorate_dashboard(dashboard.converge_app(data_root=tmp_path), "converge")
    tabs = next(child for child in app.children if isinstance(child, gr.Tabs))
    assert [tab.label for tab in tabs.children] == ["Pairwise", "Batch", "Before/After"]
    for panel, action in zip(tabs.children, ("Compare", "Run Batch", "Compare Before/After"), strict=True):
        assert any(isinstance(child, gr.Button) and child.value == action for child in panel.children)


def test_converge_upload_rows_stack_on_mobile_without_stacking_chart_rows(tmp_path):
    app = decorate_dashboard(dashboard.converge_app(data_root=tmp_path), "converge")

    def descendants(block):
        for child in getattr(block, "children", []):
            yield child
            yield from descendants(child)

    rows = [block for block in app.blocks.values() if "obs-file-row" in (block.elem_classes or [])]
    files = [block for block in app.blocks.values() if isinstance(block, gr.File)]
    covered_files = [child for row in rows for child in descendants(row) if isinstance(child, gr.File)]
    assert len(rows) == 4 and len(covered_files) == len(files) == 6
    assert set(covered_files) == set(files)
    assert not any(isinstance(child, gr.Plot) for row in rows for child in descendants(row))
    css = presentation("converge", dashboard.converge_presentation())["css"]
    desktop, mobile = css.split("@media (max-width: 768px) {", 1)
    assert "obs-file-row" not in desktop
    mobile = mobile.split("\n}\n", 1)[0]
    assert ".obs-file-row { flex-direction: column; }" in mobile


def test_step_navigation_reaches_tabs_moved_into_gradio_overflow():
    node = shutil.which("node")
    if not node:
        pytest.skip("Node is required to execute the dashboard browser script")
    script = r"""
const assert = require('node:assert/strict');
const vm = require('node:vm');
const calls = [];
let controls = [{textContent: 'Workflow', click: () => calls.push('overflow')}];
const tabs = {};
const root = {
  dataset: {}, style: {}, addEventListener() {},
  querySelector: selector => selector === '.obs-main-tabs' ? tabs : null,
  querySelectorAll: selector => selector.includes('overflow-dropdown') ? controls : [],
};
const historyCalls = [];
let nativeReturnPoints = 0;
const history = {
  state: null,
  replaceState: state => historyCalls.push(['source', state.tvTab]),
  pushState: state => historyCalls.push(['target', state.tvTab]),
};
const window = {
  tvClickMainTab: label => calls.push('native:' + label),
  tvActiveMainTab: () => 'Overview', location: {href: 'http://localhost/'},
  tvPushTabReturnPoint: () => nativeReturnPoints++,
  tvGotoWorkflowStep: (index, options) => {
    if (!options?.restore) history.pushState({tvTab: 'Workflow'});
    window.tvPushTabReturnPoint('Overview');
  },
};
const document = {
  documentElement: {style: {}, classList: {remove() {}}},
  body: {classList: {remove() {}}}, querySelector: () => root, addEventListener() {},
};
class Observer { observe() {} disconnect() {} }
vm.runInNewContext('(' + JSON.parse(process.argv[1]) + ')()', {
  document, window, history, ResizeObserver: Observer, MutationObserver: Observer,
  requestAnimationFrame: callback => callback(),
});
window.tvClickMainTab('Workflow');
window.tvTranslate = label => label === 'Workflow' ? '工作流' : label;
controls = [{textContent: '工作流', click: () => calls.push('translated-overflow')}];
window.tvClickMainTab('Workflow');
delete window.tvTranslate;
controls = [{textContent: 'Workflow', click: () => calls.push('visible-tab')}];
window.tvClickMainTab('Workflow');
controls = [];
window.tvClickMainTab('Comparison');
assert.deepEqual(calls, ['overflow', 'translated-overflow', 'visible-tab', 'native:Comparison']);
window.tvGotoWorkflowStep(3);
assert.deepEqual(historyCalls, [['source', 'Overview'], ['target', 'Workflow']]);
assert.equal(nativeReturnPoints, 0);
window.tvGotoWorkflowStep(3, {restore: true});
assert.equal(historyCalls.length, 2);
window.tvPushTabReturnPoint('Overview');
assert.equal(nativeReturnPoints, 1);
"""
    subprocess.run([node, "-e", script, json.dumps(_JS)], check=True, capture_output=True, text=True, timeout=10)


def test_chart_guide_can_be_dismissed_and_reopened_without_intercepting_modified_links():
    node = shutil.which("node")
    if not node:
        pytest.skip("Node is required to execute the dashboard browser script")
    script = r"""
const assert = require('node:assert/strict');
const vm = require('node:vm');
const clicks = [];
const callbacks = {};
let dismissed = false;
const pop = {getClientRects: () => dismissed ? [] : [{}]};
const tip = {
  addEventListener() {},
  classList: {add: () => { dismissed = true; }, remove: () => { dismissed = false; }},
  querySelector: selector => selector === 'button' ? trigger : pop,
};
const trigger = {parentElement: tip, getClientRects: () => [{}], focus: () => clicks.push('focus')};
const guide = {querySelector: () => tip, scrollIntoView: () => clicks.push('scroll')};
const root = {
  dataset: {}, style: {}, addEventListener: (type, callback) => { callbacks[type] = callback; },
  querySelector: selector => selector.endsWith(' .section-guide-tip') ? tip
    : selector === '#obs-summary-chart-guide' ? guide : null,
  querySelectorAll: () => [],
};
const document = {
  documentElement: {style: {}, classList: {remove() {}}}, body: {classList: {remove() {}}},
  querySelector: () => root, addEventListener: (type, callback) => { callbacks['document:' + type] = callback; },
};
class Observer { observe() {} disconnect() {} }
vm.runInNewContext('(' + JSON.parse(process.argv[1]) + ')()', {
  document, window: {tvClickMainTab: label => clicks.push(label)}, performance: {now: () => 0},
  ResizeObserver: Observer, MutationObserver: Observer, requestAnimationFrame: callback => callback(),
});
function activate(target, options = {}) {
  callbacks.click({button: 0, target, preventDefault: () => clicks.push('prevented'), ...options});
}
const anchor = {closest: selector => selector === '.obs-guide-charts' ? {} : null};
for (const options of [{ctrlKey: true}, {metaKey: true}, {shiftKey: true}, {altKey: true}, {button: 1}]) {
  activate(anchor, options);
}
assert.deepEqual(clicks, []);
activate(anchor);
assert.deepEqual(clicks, ['prevented', 'Overview', 'scroll', 'focus']);
callbacks['document:keydown']({key: 'Escape'});
assert.equal(dismissed, true);
assert.equal(clicks.at(-1), 'focus');
activate({closest: selector => selector.endsWith(' button') ? trigger : null});
assert.equal(dismissed, false);
"""
    subprocess.run([node, "-e", script, json.dumps(_JS)], check=True, capture_output=True, text=True, timeout=10)


def test_metrics_toggle_and_issue_link_keyboard_activation():
    node = shutil.which("node")
    if not node:
        pytest.skip("Node is required to execute the dashboard browser script")
    script = r"""
const assert = require('node:assert/strict');
const vm = require('node:vm');
const callbacks = {};
const calls = [];
const summary = {focus: opts => calls.push(['focus', opts.preventScroll])};
const chip = {
  matches: () => false, hasAttribute: () => false, closest: () => null,
  getAttribute: attr => attr === 'onclick' ? 'window.tvGotoWorkflowStep(0);' : null,
  setAttribute(attr, value) { this[attr] = value; },
};
const root = {
  dataset: {}, style: {}, addEventListener: (type, callback) => { callbacks[type] = callback; },
  querySelector: selector => selector === '#overview-issues > summary' ? summary : null,
  querySelectorAll: selector => selector === '.insight-step-link' ? [chip] : [],
};
const document = {
  documentElement: {style: {}, classList: {remove() {}}}, body: {classList: {remove() {}}},
  querySelector: () => root, addEventListener() {},
};
class Observer { observe() {} disconnect() {} }
vm.runInNewContext('(' + JSON.parse(process.argv[1]) + ')()', {
  document, window: {}, ResizeObserver: Observer, MutationObserver: Observer,
});
assert.equal(chip['aria-label'], 'Open Workflow step 0');
assert.equal(chip['data-tv-i18n'], 'Open Workflow step {n}');
const issue = {
  closest: selector => selector.includes('.ov-kpi-card--issues') ? issue : null,
  click() { calls.push('open'); callbacks.click({target: issue}); },
};
for (const key of ['Tab', 'Enter', ' ']) {
  callbacks.keydown({key, target: issue, preventDefault: () => calls.push('prevented')});
}
assert.deepEqual(calls, ['prevented', 'open', ['focus', true], 'prevented', 'open', ['focus', true]]);
const metrics = {
  closest: selector => selector === '.obs-metric-toggle' ? metrics : null,
  getAttribute(attr) { return this[attr]; },
  setAttribute(attr, value) { this[attr] = value; },
};
for (const expanded of ['true', 'false']) {
  callbacks.click({target: metrics});
  assert.equal(metrics['aria-expanded'], expanded);
}
"""
    subprocess.run([node, "-e", script, json.dumps(_JS)], check=True, text=True, timeout=10)


def test_workflow_jump_clears_a_search_with_no_matching_cards():
    node = shutil.which("node")
    if not node:
        pytest.skip("Node is required to execute the dashboard browser script")
    app = dashboard.insight_app()
    _repair_workflow_jump(app)
    script = next(entry.js for entry in app.fns.values() if "window.tvGotoWorkflowStep = function" in (entry.js or ""))
    jump = script[script.index("window.tvGotoWorkflowStep = function"):script.index("if (!window.__tvHistoryBound)")]
    harness = r"""
const assert = require('node:assert/strict');
const vm = require('node:vm');
const scheduled = [];
const search = {value: 'impossible query'};
const target = {};
const calls = [];
let filtered = true;
let now = 0;
const reset = {click: () => { calls.push('reset'); filtered = false; }};
const window = {
  tvActiveMainTab: () => 'Overview', tvPushTabReturnPoint() {}, tvClickMainTab() {},
  tvWorkflowStepUrl: idx => '#step-' + idx, location: {hash: ''},
  tvFocusWorkflowCard: card => calls.push(card),
  tvSetGradioText: (selector, value) => {
    assert.equal(selector, '.wf-toolbar-search');
    search.value = value;
  },
};
const document = {
  getElementById: id => id === 'wf-filter-bar' ? {} : id === 'wf-card-7' && !filtered && !search.value ? target : null,
  querySelector: selector => selector.includes('reset-filters') ? reset : selector.includes('wf-toolbar-search') ? search : null,
};
vm.runInNewContext(JSON.parse(process.argv[1]), {
  window, document, history: {pushState() {}}, Date: {now: () => now},
  setTimeout: callback => scheduled.push(callback),
});
window.tvGotoWorkflowStep(7);
scheduled.shift()();
assert.deepEqual(calls, []);
now = 401;
scheduled.shift()();
scheduled.shift()();
assert.equal(search.value, '');
assert.deepEqual(calls, ['reset', target]);
"""
    subprocess.run([node, "-e", harness, json.dumps(jump)], check=True, capture_output=True, text=True, timeout=10)


def test_workflow_jk_shortcuts_ignore_modifiers_and_inactive_tabs():
    node = shutil.which("node")
    if not node:
        pytest.skip("Node is required to execute the dashboard browser script")
    app = dashboard.insight_app()
    _guard_workflow_shortcuts(app)
    block = next(b for b in app.blocks.values()
                 if isinstance(b, gr.HTML) and "addEventListener('keydown'" in (b.js_on_load or ""))
    js = block.js_on_load
    start = js.index("document.addEventListener('keydown'")
    end = js.index("});", js.index("selectCard(cards[nextIdx]);", start)) + 3
    snippet = js[start:end]
    harness = r"""
const assert = require('node:assert/strict');
const vm = require('node:vm');
let handler;
let activeTab = 'Overview';
const selected = [];
const card0 = {classList: {contains: () => false}, offsetParent: {}, scrollIntoView() {}};
const card1 = {classList: {contains: () => false}, offsetParent: {}, scrollIntoView() {}};
const window = {tvActiveMainTab: () => activeTab};
const document = {
  addEventListener(type, cb) { if (type === 'keydown') handler = cb; },
  querySelectorAll: () => [card0, card1],
};
vm.runInNewContext(JSON.parse(process.argv[1]), {
  window, document, selectCard: card => selected.push(card),
});
// Inactive tab must ignore j/k.
handler({key: 'j', target: {tagName: 'DIV'}});
assert.equal(selected.length, 0);
// Modified chords (e.g. Cmd+K / Ctrl+K) must be ignored even on Workflow.
activeTab = 'Workflow';
handler({key: 'k', metaKey: true, target: {tagName: 'DIV'}});
handler({key: 'k', ctrlKey: true, target: {tagName: 'DIV'}});
assert.equal(selected.length, 0);
// Hidden cards must be ignored.
card0.offsetParent = null;
handler({key: 'j', target: {tagName: 'DIV'}});
assert.equal(selected.length, 0);
// Plain j on visible Workflow tab navigates.
card0.offsetParent = {};
handler({key: 'j', target: {tagName: 'DIV'}});
assert.deepEqual(selected, [card0]);
"""
    subprocess.run([node, "-e", harness, json.dumps(snippet)], check=True, capture_output=True, text=True, timeout=10)


def test_dark_mode_css_covers_prompt_evolution_run_group_and_controls_and_converge_gets_i18n():
    from trajviz_obs.dashboard_ui import dark_mode_css

    css = dark_mode_css()
    for selector in (
        "html.tv-theme-dark",
        "#tv-theme-toggle",
        "#tv-language-selector",
        "--button-secondary-background-fill",
        ".settings-connection-result.is-error",
        ".overview-issue-analyze",
        ".obs-deveco-agent-coverage",
        ".pc-summary",
        ".pc-text-card",
        ".rg-badge-r",
        ".rg-atype-other",
    ):
        assert selector in css
    assert "@media (prefers-color-scheme: dark)" not in css

    for kind, native in (("insight", dashboard.insight_presentation()), ("converge", dashboard.converge_presentation())):
        adapted = presentation(kind, native)
        assert "html.tv-theme-dark" in adapted["css"]
        assert "@media (prefers-color-scheme: dark)" not in adapted["css"]
        assert "No step token usage was recorded." in adapted["head"]
        assert "Cost unknown: token or tool timing evidence is incomplete" in adapted["head"]


def test_theme_toggle_script_persists_switches_classes_and_restyles_plotly():
    node = shutil.which("node")
    if not node:
        pytest.skip("Node is required to execute the dashboard browser script")
    from trajviz_obs.dashboard_ui import _theme_js

    harness = r"""
const assert = require('node:assert/strict');
const vm = require('node:vm');
const storage = new Map();
const docClasses = new Set();
const bodyClasses = new Set();
const headerChildren = [];
const listeners = {};
const relayouts = [];
let button;
const makeClassList = set => ({
  add: (...names) => names.forEach(n => set.add(n)),
  remove: (...names) => names.forEach(n => set.delete(n)),
  toggle: (name, force) => force ? set.add(name) : set.delete(name),
  contains: name => set.has(name),
});
const plot = {
  _fullLayout: {paper_bgcolor: '#ffffff', plot_bgcolor: '#ffffff', xaxis: {}, yaxis: {}},
  dataset: {},
};
const header = {
  firstChild: null,
  insertBefore(el) { headerChildren.unshift(el); this.firstChild = el; },
};
const document = {
  documentElement: {lang: 'zh-CN', style: {}, classList: makeClassList(docClasses)},
  body: {classList: makeClassList(bodyClasses)},
  getElementById: id => id === 'tv-theme-toggle' ? button : null,
  querySelector: sel => sel.includes('#tv-app-header') ? header : null,
  querySelectorAll: sel => sel === '.js-plotly-plot' ? [plot] : [],
  createElement: tag => {
    button = {
      tagName: tag.toUpperCase(), id: '', type: '', textContent: '', title: '', dataset: {}, attrs: {},
      setAttribute(k, v) { this.attrs[k] = v; },
      addEventListener(type, fn) { listeners[type] = fn; },
    };
    return button;
  },
  addEventListener() {},
};
const window = {
  Plotly: {relayout: (gd, patch) => { relayouts.push({gd, patch}); return Promise.resolve(); }},
};
class Observer { observe() {} disconnect() {} }
vm.runInNewContext('(' + JSON.parse(process.argv[1]) + ')()', {
  document, window,
  localStorage: {getItem: k => storage.get(k) ?? null, setItem: (k, v) => storage.set(k, v)},
  MutationObserver: Observer,
  requestAnimationFrame: fn => fn(),
});
assert.equal(headerChildren[0], button);
assert.equal(docClasses.has('tv-theme-dark'), false);
assert.equal(button.attrs['aria-pressed'], 'false');
assert.equal(button.textContent, '☾ 深色');
assert.equal(relayouts.length, 1);
assert.equal(plot.dataset.obsTheme, 'light');
// Toggle to dark: sets classes, persists preference, updates label, restyles plot.
listeners.click();
assert.equal(storage.get('trajviz-obs-theme-v1'), 'dark');
assert.equal(docClasses.has('tv-theme-dark'), true);
assert.equal(docClasses.has('dark'), true);
assert.equal(bodyClasses.has('dark'), true);
assert.equal(button.attrs['aria-pressed'], 'true');
assert.equal(button.textContent, '☀ 浅色');
assert.equal(relayouts.length, 2);
assert.equal(relayouts[1].patch.paper_bgcolor, '#1e293b');
assert.equal(plot.dataset.obsTheme, 'dark');
// Toggle back to light in English mode.
document.documentElement.lang = 'en';
listeners.click();
assert.equal(storage.get('trajviz-obs-theme-v1'), 'light');
assert.equal(docClasses.has('tv-theme-dark'), false);
assert.equal(button.textContent, '☾ Dark');
"""
    subprocess.run([node, "-e", harness, json.dumps(_theme_js(False))], check=True, capture_output=True, text=True, timeout=10)


def test_empty_chart_annotations_carry_tv_i18n_metadata():
    from trajviz_obs.dashboard_ui import _EMPTY_CHART, _responsive_plot_data

    payload = {"type": "plotly", "plot": json.dumps({"data": [{"y": []}], "layout": {}})}
    out = _responsive_plot_data(payload, _EMPTY_CHART["token-chart"])
    figure = json.loads(out["plot"])
    assert figure["layout"]["meta"]["tv_i18n"] == {
        "layout": {"annotations[0].text": "No step token usage was recorded."}
    }


def test_analyze_issue_button_requires_inline_confirmation_before_firing_native_click():
    node = shutil.which("node")
    if not node:
        pytest.skip("Node is required to execute the dashboard browser script")
    from trajviz_obs.dashboard_ui import _ANALYZE_CONFIRM_JS

    harness = r"""
const assert = require('node:assert/strict');
const vm = require('node:vm');
const docListeners = [];
let nativeClicks = 0;
let focused = null;
const makeEl = (tag, cls = '') => ({
  tagName: tag.toUpperCase(), className: cls, type: '', textContent: '', dataset: {}, attrs: {}, children: [], listeners: {},
  parentElement: null,
  setAttribute(k, v) { this.attrs[k] = v; },
  addEventListener(type, fn) { (this.listeners[type] ||= []).push(fn); },
  append(...items) { items.forEach(i => { i.parentElement = this; this.children.push(i); }); },
  remove() { if (this.parentElement) this.parentElement.children = this.parentElement.children.filter(c => c !== this); },
  querySelector(sel) { return this.children.find(c => '.' + c.className === sel) || null; },
  closest(sel) { return '.' + this.className === sel ? this : this.parentElement?.closest(sel) || null; },
  focus() { focused = this; },
  click() {
    const event = {
      target: this, prevented: false, stopped: false,
      preventDefault() { this.prevented = true; },
      stopImmediatePropagation() { this.stopped = true; },
    };
    for (const fn of docListeners) fn(event);
    if (!event.prevented) nativeClicks++;
  },
});
const container = makeEl('div', 'obs-issue-actions');
const btn = makeEl('button', 'overview-issue-analyze');
container.append(btn);
class Element {}
Object.setPrototypeOf(btn, Element.prototype);
const document = {
  documentElement: {lang: 'zh-CN'},
  addEventListener(type, fn) { if (type === 'click') docListeners.push(fn); },
  querySelectorAll: () => container.children.filter(c => c.className === 'obs-analyze-confirm'),
  createElement: tag => makeEl(tag),
};
vm.runInNewContext('(' + JSON.parse(process.argv[1]) + ')()', {document, window: {}, Element});
// First click is intercepted; shows Cancel-first confirmation without firing native click.
btn.click();
assert.equal(nativeClicks, 0);
const bar = container.querySelector('.obs-analyze-confirm');
assert.ok(bar);
assert.equal(bar.children[1].className, 'obs-analyze-confirm-cancel');
assert.equal(bar.children[1].textContent, '取消');
assert.equal(bar.children[2].className, 'obs-analyze-confirm-send');
assert.equal(bar.children[2].textContent, '发送分析');
assert.equal(focused, bar.children[1]);
// Cancel closes bar cleanly and never fires native click.
bar.children[1].listeners.click[0]();
assert.equal(container.querySelector('.obs-analyze-confirm'), null);
assert.equal(nativeClicks, 0);
// Reopen and click Send to AI -> fires native click once and removes bar.
btn.click();
const bar2 = container.querySelector('.obs-analyze-confirm');
bar2.children[2].listeners.click[0]();
assert.equal(nativeClicks, 1);
assert.equal(container.querySelector('.obs-analyze-confirm'), null);
assert.equal(btn.dataset.obsAnalyzeConfirmed, undefined);
"""
    subprocess.run([node, "-e", harness, json.dumps(_ANALYZE_CONFIRM_JS)], check=True, capture_output=True, text=True, timeout=10)


def test_all_seven_overview_chart_guides_are_keyboard_accessible_buttons():
    app = decorate_dashboard(dashboard.insight_app(), "insight")
    tabs = next(child for child in app.children if isinstance(child, gr.Tabs))
    overview = next(child for child in tabs.children if child.label == "Overview")
    layout = next(child for child in overview.children if "overview-content-layout" in child.elem_classes)
    content = next(child for child in layout.children if "overview-section-content" in child.elem_classes)
    guides = [
        child
        for section in content.children
        for child in getattr(section, "children", [])
        if isinstance(child, gr.HTML) and "section-guide-tip" in str(child.value)
    ]
    assert len(guides) == 7
    for guide in guides:
        assert "<button type='button' class='section-guide-trigger' aria-describedby='" in guide.value
        assert "tabindex='0'><span class='section-guide-trigger'>" not in guide.value
        assert "obs-section-chart-guide" in (guide.elem_classes or [])


def test_persistent_session_chip_and_global_alert_rail_populate_on_load(fixture_session, tmp_path):
    from trajviz_obs.dashboard_cmd import build_preloaded_insight

    app = build_preloaded_insight(str(fixture_session))
    chip = next(block for block in app.blocks.values() if block.elem_id == "obs-session-chip")
    rail = next(block for block in app.blocks.values() if block.elem_id == "obs-alert-rail")
    tabs = next(child for child in app.children if isinstance(child, gr.Tabs))
    assert app.children.index(rail) < app.children.index(tabs)
    loader = next(fn for fn in app.fns.values() if getattr(fn.fn, "__name__", "") == "_do_load")
    assert chip in loader.outputs and rail in loader.outputs
    loaded = loader.fn(str(fixture_session), False, "")
    assert fixture_session.name in loaded[chip]
    assert "data-obs-session-title=" in loaded[chip]
    assert "Claude Code" in loaded[chip]
    assert loaded[rail] == ""
    # Clearing the load resets chip cleanly.
    cleared = loader.fn(None, False, "")
    assert cleared[chip] == ""
    # Invalid trajectory populates global alert rail with role="alert".
    broken = tmp_path / "broken.json"
    broken.write_text("{not valid json", encoding="utf-8")
    failed = loader.fn(str(broken), False, "")
    assert failed[chip] == ""
    assert "obs-alert-banner" in failed[rail] and "role='alert'" in failed[rail]
    # Zero-CLS source-controls CSS rule hides both Gradio 6 sibling body and data-testid fallback.
    css = presentation("insight", dashboard.insight_presentation())["css"]
    assert ':not([data-obs-source-settled]) .obs-source-controls :is([data-testid="accordion-content"], button.label-wrap ~ *)' in css
    assert ".obs-alert-rail:not(:has(.obs-alert-item:not([hidden]))) { display: none; }" in css
    # Multi-warning banners (>2 notices) collapse into a <details class='obs-alert-group'> summary.
    from trajviz_obs.dashboard_ui import _alert_rail_html
    many_warnings = "<div class='summary-banner'><p>⚠ A</p><p>⚠ B</p><p>⚠ C</p></div>"
    grouped = _alert_rail_html(many_warnings)
    assert "<details class='obs-alert-group'>" in grouped and "3 session notices" in grouped and "3 条会话提示" in grouped
    single_warning = "<div class='summary-banner'><p>⚠ A</p></div>"
    assert "<details class='obs-alert-group'>" not in _alert_rail_html(single_warning)
    # Steps KPI breakdown scrollbar clearance, Workflow TOC 160px + expanded width, and dark step chips.
    assert ".ov-kpi-breakdown { max-height: 3.8em; padding-right: 12px; scrollbar-gutter: stable;" in css
    assert "grid-template-columns: 160px minmax(0, 1fr);" in css
    assert '[data-wf-expanded="true"] .wf-container { max-width: 980px; margin: 0; }' in css
    assert "html.tv-theme-dark #overview-issues .insight-step-link" in css
    # Header controls must never stretch via Gradio's default .row > * flex: 1 0 0%.
    assert ":is(#tv-app-header, #tv-converge-header) > *" in css
    assert "order: 0; flex: 1 1 100% !important; margin-left: 0 !important;" in css


def test_header_shell_script_wires_export_settings_title_and_label_alert():
    node = shutil.which("node")
    if not node:
        pytest.skip("Node is required to execute the dashboard browser script")
    from trajviz_obs.dashboard_ui import _HEADER_SHELL_JS

    harness = r"""
const assert = require('node:assert/strict');
const vm = require('node:vm');
let nativeExportClicks = 0;
let sidebarToggleClicks = 0;
let settingsTabClicks = 0;
let settingsFocused = false;
const makeClassList = (initial = []) => {
  const s = new Set(initial);
  return {
    add: (...a) => a.forEach(x => s.add(x)),
    remove: (...a) => a.forEach(x => s.delete(x)),
    contains: x => s.has(x),
  };
};
const headerChildren = [];
const byId = {};
const themeToggle = {id: 'tv-theme-toggle'};
const langSelector = {id: 'tv-language-selector'};
headerChildren.push(themeToggle, langSelector);
const header = {
  id: 'tv-app-header',
  get firstChild() { return headerChildren[0]; },
  insertBefore(el, before) {
    const idx = before ? headerChildren.indexOf(before) : -1;
    if (idx >= 0) headerChildren.splice(idx, 0, el);
    else headerChildren.push(el);
    if (el.id) byId[el.id] = el;
  },
};
byId['tv-app-header'] = header;
byId['tv-language-selector'] = langSelector;
const nativeExportBtn = {
  disabled: true,
  getAttribute: () => null,
  click() { nativeExportClicks++; },
};
const settingsTab = {
  id: 'analysis-settings-tab-button',
  textContent: 'Settings',
  click() { settingsTabClicks++; },
  focus() { settingsFocused = true; },
};
const sidebar = {
  id: 'analysis-sidebar',
  classList: makeClassList([]),
  style: {},
  querySelector: sel => sel === '.toggle-button' ? {click() { sidebarToggleClicks++; sidebar.classList.add('open'); }} : null,
  querySelectorAll: () => [settingsTab],
};
byId['analysis-sidebar'] = sidebar;
byId['analysis-settings-tab-button'] = settingsTab;
const railChildren = [];
const railContainer = {
  querySelector: sel => sel === '.obs-alert-label' ? railChildren.find(c => c.className.includes('obs-alert-label')) || null : null,
  append(el) { railChildren.push(el); },
};
const rail = {id: 'obs-alert-rail', querySelector: sel => sel === '.html-container' ? railContainer : null};
byId['obs-alert-rail'] = rail;
const sessionPill = {dataset: {obsSessionTitle: 'demo.jsonl · TrajViz Obs'}};
let labelAlertText = 'Invalid labels JSON';
const makeEl = tag => ({
  tagName: tag.toUpperCase(), id: '', type: '', className: '', textContent: '', title: '', disabled: false,
  dataset: {}, style: {}, attrs: {}, listeners: {},
  setAttribute(k, v) { this.attrs[k] = v; },
  addEventListener(t, fn) { (this.listeners[t] ||= []).push(fn); },
  remove() { const i = railChildren.indexOf(this); if (i >= 0) railChildren.splice(i, 1); },
});
const observers = [];
class Observer {
  constructor(cb) { this.cb = cb; observers.push(this); }
  observe() {}
}
const document = {
  title: 'TrajViz Obs',
  documentElement: {lang: 'zh-CN'},
  body: {},
  getElementById: id => byId[id] || null,
  querySelector: sel => {
    if (sel.includes('.obs-native-export-html')) return nativeExportBtn;
    if (sel.includes('#obs-session-chip')) return sessionPill;
    if (sel.includes('.label-status-badge')) return labelAlertText ? {textContent: labelAlertText} : null;
    if (sel === '.gradio-container') return {};
    return null;
  },
  createElement: tag => makeEl(tag),
};
vm.runInNewContext('(' + JSON.parse(process.argv[1]) + ')()', {
  document, window: {}, performance: {now: () => 0},
  MutationObserver: Observer, requestAnimationFrame: fn => fn(),
});
// Theme toggle remains firstChild; Export and Settings sit before language selector.
assert.equal(header.firstChild, themeToggle);
assert.equal(byId['obs-header-export'].disabled, true);
assert.equal(byId['obs-header-export'].textContent, '导出 HTML');
assert.equal(byId['obs-header-settings'].textContent, '⚙ 设置');
assert.equal(document.title, 'demo.jsonl · TrajViz Obs');
assert.equal(railChildren.length, 1);
assert.equal(railChildren[0].textContent, 'Invalid labels JSON');
// Clicking disabled export does nothing; enabling it forwards the click.
byId['obs-header-export'].listeners.click[0]();
assert.equal(nativeExportClicks, 0);
nativeExportBtn.disabled = false;
observers[0].cb();
assert.equal(byId['obs-header-export'].disabled, false);
byId['obs-header-export'].listeners.click[0]();
assert.equal(nativeExportClicks, 1);
// Clicking Settings opens closed sidebar and selects Settings tab.
byId['obs-header-settings'].listeners.click[0]();
assert.equal(sidebarToggleClicks, 1);
assert.equal(settingsTabClicks, 1);
assert.equal(settingsFocused, true);
// Clearing label alert removes mirrored item; switching lang updates buttons.
labelAlertText = '';
document.documentElement.lang = 'en';
observers[1].cb();
assert.equal(railChildren.length, 0);
assert.equal(byId['obs-header-export'].textContent, 'Export HTML');
assert.equal(byId['obs-header-settings'].textContent, '⚙ Settings');
"""
    subprocess.run([node, "-e", harness, json.dumps(_HEADER_SHELL_JS)], check=True, capture_output=True, text=True, timeout=10)


def test_item12_tab_consolidation_worker_note_token_picker_patterns_counts_and_css(fixture_session):
    from agent_trajviz.views import View

    from trajviz_obs.dashboard_cmd import build_preloaded_insight
    from trajviz_obs.dashboard_step_charts import _scope_choices, step_chart

    # Captured components tab is hidden when capture is off; Paired A/B is collapsed when no study is loaded.
    app = build_preloaded_insight(str(fixture_session))
    captured_tab = next(b for b in app.blocks.values() if getattr(b, "elem_id", None) == "obs-prompt-tab")
    assert captured_tab.visible is False
    paired = next(b for b in app.blocks.values() if getattr(b, "elem_id", None) == "obs-paired-experiments")
    assert isinstance(paired, gr.Accordion) and paired.open is False
    # Attribution worker note starts hidden and stays hidden for Claude Code traces, but shows for OpenCode traces.
    note = next(b for b in app.blocks.values() if "obs-attribution-worker-note" in (b.elem_classes or []))
    assert note.visible is False
    loader = next(fn for fn in app.fns.values() if getattr(fn.fn, "__name__", "") == "_do_load")
    loaded = loader.fn(str(fixture_session), False, "")
    assert loaded[note] == gr.update(visible=False)
    # Token step picker sits right after token-step-explain and populates revision-scoped choices.
    picker = next(b for b in app.blocks.values() if getattr(b, "elem_id", None) == "obs-token-step-picker")
    picker_cb = next(fn for fn in app.fns.values() if fn.api_name == "obs_token_step_picker")
    assert not picker_cb.preprocess
    picker_choices = loaded[picker]["choices"]
    assert picker_choices
    steps_state, run_state, rev_state, _ = picker_cb.inputs
    detail_html = picker_cb.fn(loaded[steps_state], loaded[run_state], loaded[rev_state], picker_choices[0][1])
    assert "tv-token-step-detail" in detail_html and f'data-obs-chart-revision="{loaded[rev_state]}"' in detail_html
    assert picker_cb.fn(loaded[steps_state], loaded[run_state], loaded[rev_state], "stale:0") == gr.skip()
    # Patterns accordions store counts and format localized labels with item counts, surviving language toggles.
    patterns_tab = next(b for b in app.blocks.values() if isinstance(b, gr.Tab) and b.label == "Patterns")
    accordions = [c for c in patterns_tab.children if isinstance(c, gr.Accordion)]
    assert all("obs-pattern-accordion" in (c.elem_classes or []) for c in accordions)
    summary_html = next(c for c in patterns_tab.children if isinstance(c, gr.HTML))
    assert "data-obs-pattern-counts='" in loaded[summary_html]
    updater = next(fn for fn in app.fns.values() if getattr(fn.fn, "__name__", "") == "update_accordion_labels")
    counts_state = updater.inputs[0]
    zh_updates = updater.fn(loaded[counts_state], "zh-CN")
    en_updates = updater.fn(loaded[counts_state], "en")
    assert all("(" in u["label"] and ")" in u["label"] for u in zh_updates)
    assert zh_updates[0]["label"].startswith("工具序列模式 (")
    assert en_updates[0]["label"].startswith("Tool Sequence Patterns (")
    assert len(accordions) == 3
    # Ensure static i18n captions do not overwrite dynamic Patterns accordion counts.
    from trajviz_obs.dashboard_language import _plugin_captions
    caption_blocks = {blk for blk, _, _ in _plugin_captions(app)}
    assert not (set(accordions) & caption_blocks)
    # Agent chart filter appears whenever agents > 1 and filters single agent even under MAX_AGENT_PANELS.
    two_agent_steps = [
        {"index": 0, "role": "assistant", "agent": "main", "is_sub_agent": False},
        {"index": 1, "role": "assistant", "agent": "worker-1", "is_sub_agent": True},
    ]
    assert len(_scope_choices(two_agent_steps)) == 3
    view = View("token_usage", "Chart", "chart", "", {
        "agents": [{"id": "main", "label": "Main"}, {"id": "worker-1", "label": "Worker"}],
        "steps": [
            {"agent": "main", "step": 0, "position": 0, "fresh_input": 10, "cache_read": 0, "cache_write": 0,
             "output": 5, "reasoning": 0, "total": 15, "usable_total": 15, "invalid": []},
            {"agent": "worker-1", "step": 1, "position": 1, "fresh_input": 20, "cache_read": 0, "cache_write": 0,
             "output": 5, "reasoning": 0, "total": 25, "usable_total": 25, "invalid": []},
        ],
        "has_breakdown": True,
    })
    filtered = step_chart(view, scope="agent:worker-1")
    assert list(filtered.data[0].x) == [1]
    # Workflow Expanded CSS & sticky column 1 CSS exist in presentation.
    css = presentation("insight", dashboard.insight_presentation())["css"]
    assert '.obs-workflow-body:has([data-wf-expanded="true"]) > .detail-panel { display: none; }' in css
    assert ".obs-markdown table :is(th, td):first-child { position: sticky; left: 0;" in css
    # Wave D: sticky tab bar z-index & opaque surface, unsplit agent-card KPIs, and persistent KPI height reserve.
    assert ".obs-main-tabs > .tab-wrapper { position: sticky; top: 0; z-index: 40 !important;" in css
    assert ".agent-kpi-val { white-space: nowrap; overflow-wrap: normal; font-variant-numeric: tabular-nums;" in css
    assert ".obs-summary-preloaded:not(:has(.ov-kpi-grid))::before" in css


def test_wave_d_token_picker_excludes_user_zero_steps_and_syncs_with_agent_scope(fixture_session):
    from trajviz_obs.dashboard_cmd import build_preloaded_insight
    from trajviz_obs.dashboard_tokens import _token_step_choices

    steps = [
        {"index": 0, "role": "user", "agent": "main", "is_sub_agent": False, "tokens": {"total": 0}},
        {"index": 1, "role": "assistant", "agent": "main", "is_sub_agent": False, "tokens": {"total": 1200}},
        {"index": 2, "role": "user", "agent": "worker-1", "is_sub_agent": True, "tokens": {"total": 0}},
        {"index": 3, "role": "assistant", "agent": "worker-1", "is_sub_agent": True, "tokens": {"total": 4500}},
    ]
    all_choices = _token_step_choices(steps, "rev1")
    assert [label for label, _ in all_choices] == [
        "Step 1 · assistant · 1,200 tok",
        "Step 3 · assistant · 4,500 tok",
    ]
    worker_choices = _token_step_choices(steps, "rev1", scope="agent:worker-1")
    assert worker_choices == [("Step 3 · assistant · 4,500 tok", "rev1:3")]

    app = build_preloaded_insight(str(fixture_session))
    scope_cb = next(fn for fn in app.fns.values() if fn.api_name == "obs_token_picker_scope")
    assert not scope_cb.preprocess
    loader = next(fn for fn in app.fns.values() if getattr(fn.fn, "__name__", "") == "_do_load")
    loaded = loader.fn(str(fixture_session), False, "")
    steps_state, run_state, rev_state, _ = scope_cb.inputs
    # Stale revision is ignored cleanly.
    assert scope_cb.fn(loaded[steps_state], loaded[run_state], loaded[rev_state], "stale:all") == (gr.skip(), gr.skip())


def test_wave_d_dark_mode_restyles_plotly_annotations_and_reset_filters_clears_search():
    node = shutil.which("node")
    if not node:
        pytest.skip("Node is required to execute the dashboard browser script")
    from trajviz_obs.dashboard_ui import _theme_js

    theme_harness = r"""
const assert = require('node:assert/strict');
const vm = require('node:vm');
const docClasses = new Set();
const bodyClasses = new Set();
const relayouts = [];
const listeners = {};
const makeClassList = set => ({
  add: (...n) => n.forEach(x => set.add(x)),
  remove: (...n) => n.forEach(x => set.delete(x)),
  toggle: (x, f) => f ? set.add(x) : set.delete(x),
  contains: x => set.has(x),
});
const plot = {
  _fullLayout: {
    paper_bgcolor: 'white', plot_bgcolor: 'white', xaxis: {}, yaxis: {},
    annotations: [
      {text: 'Subtitle', font: {color: '#475569'}},
      {text: 'Footnote', font: {color: '#64748b'}},
    ],
  },
  dataset: {},
};
let button;
const header = {firstChild: null, insertBefore(el) { this.firstChild = el; }};
const document = {
  documentElement: {lang: 'en', style: {}, classList: makeClassList(docClasses)},
  body: {classList: makeClassList(bodyClasses)},
  getElementById: id => id === 'tv-theme-toggle' ? button : null,
  querySelector: sel => sel.includes('#tv-app-header') ? header : null,
  querySelectorAll: sel => sel === '.js-plotly-plot' ? [plot] : [],
  createElement: () => {
    button = {
      id: '', type: '', textContent: '', title: '', dataset: {}, attrs: {},
      setAttribute(k, v) { this.attrs[k] = v; },
      addEventListener(t, fn) { listeners[t] = fn; },
    };
    return button;
  },
  addEventListener() {},
};
const window = {
  Plotly: {
    relayout: (gd, patch) => {
      relayouts.push(patch);
      if (patch.paper_bgcolor) gd._fullLayout.paper_bgcolor = patch.paper_bgcolor;
      return Promise.resolve();
    },
  },
};
class Observer { observe() {} disconnect() {} }
vm.runInNewContext('(' + JSON.parse(process.argv[1]) + ')()', {
  document, window, localStorage: {getItem: () => null, setItem() {}},
  MutationObserver: Observer, requestAnimationFrame: fn => fn(),
});
// Switch to dark -> annotations become high-contrast light slate.
listeners.click();
const darkPatch = relayouts.at(-1);
assert.equal(darkPatch['annotations[0].font.color'], '#e2e8f0');
assert.equal(darkPatch['annotations[1].font.color'], '#cbd5e1');
assert.equal(darkPatch['legend.font.color'], '#e2e8f0');
// Simulate Plotly.react resetting paper_bgcolor back to white while dark mode is active.
plot._fullLayout.paper_bgcolor = 'white';
window.tvSetTheme('dark');
assert.equal(relayouts.at(-1).paper_bgcolor, '#1e293b');
assert.equal(relayouts.at(-1)['annotations[0].font.color'], '#e2e8f0');
// Switch back to light -> restores original light colors.
listeners.click();
const lightPatch = relayouts.at(-1);
assert.equal(lightPatch['annotations[0].font.color'], '#475569');
assert.equal(lightPatch['annotations[1].font.color'], '#64748b');
"""
    subprocess.run([node, "-e", theme_harness, json.dumps(_theme_js(False))], check=True, capture_output=True, text=True, timeout=10)

    reset_harness = r"""
const assert = require('node:assert/strict');
const vm = require('node:vm');
const callbacks = {};
const cleared = [];
const search = {value: 'gh pr diff'};
const root = {
  dataset: {}, style: {},
  addEventListener: (type, cb) => { callbacks[type] = cb; },
  querySelector: sel => sel.includes('.wf-toolbar-search') ? search : null,
  querySelectorAll: () => [],
};
const document = {
  documentElement: {style: {}, classList: {remove() {}}},
  body: {classList: {remove() {}}},
  querySelector: () => root,
  addEventListener() {},
};
class Observer { observe() {} disconnect() {} }
vm.runInNewContext('(' + JSON.parse(process.argv[1]) + ')()', {
  document,
  window: {tvSetGradioText: (sel, val) => { cleared.push([sel, val]); search.value = val; }},
  ResizeObserver: Observer, MutationObserver: Observer,
});
    callbacks.click({target: {closest: sel => sel === '[data-wf-action="reset-filters"]' ? {} : null}});
    assert.deepEqual(cleared, [['.wf-toolbar-search', '']]);
"""
    subprocess.run([node, "-e", reset_harness, json.dumps(_JS)], check=True, capture_output=True, text=True, timeout=10)


def test_wave_e_wcag_dark_contrast_preloaded_kpi_visibility_and_behavioral_i18n(fixture_session):
    from trajviz_obs.dashboard_cmd import build_preloaded_insight
    from trajviz_obs.dashboard_metrics import format_behavioral_metrics

    css = presentation("insight", dashboard.insight_presentation())["css"]
    assert "html.tv-theme-dark .filter-chip.chip-active" in css
    assert "background: #2563eb !important;" in css
    assert "html.tv-theme-dark .obs-main-tabs [role=\"tab\"][aria-selected=\"true\"]" in css
    assert "#tv-language-selector label.selected" in css
    assert '[data-wf-action="reset-filters"] { white-space: nowrap; flex-shrink: 0; }' in css
    assert "#analysis-sidebar .analysis-chatbot .placeholder-content" in css

    # Preloaded Insight marks the Summary column so CSS reserves KPI height from t=0ms.
    preloaded_app = build_preloaded_insight(str(fixture_session))
    assert any("obs-summary-preloaded" in (b.elem_classes or []) for b in preloaded_app.blocks.values())
    head = presentation("insight", dashboard.insight_presentation())["head"]
    assert "html.tv-theme-dark body #tv-language-selector label:has(input:checked)" in head
    # Empty Labels placeholder carries data-tv-i18n for ZH/EN localization.
    assert any(
        isinstance(b, gr.HTML)
        and "data-tv-i18n='Upload a *_labeled.json file to view label distributions and timeline.'" in str(b.value)
        for b in preloaded_app.blocks.values()
    )

    # Behavioral Diagnostics chips preserve obs-metric-text markers after Gradio Markdown sanitization.
    md = format_behavioral_metrics({
        "assistant_steps": 5, "multi_tool_steps": 1, "no_tool_assistant_steps": 1,
        "median_step_tokens": 1000, "p95_step_tokens": 2000,
        "avg_cache_ratio": 90.0, "cache_dominant_steps": 4, "cache_read_tokens": 900,
        "tool_time_total": 12.0, "tool_wait_share": 15.0,
        "avg_tool_duration": 1.2, "p95_tool_duration": 3.0, "max_tool_duration": 4.0,
        "delegation_time_total": 5.0, "delegated_call_count": 2,
        "sub_agent_count": 1, "sub_agent_steps": 3, "tool_errors": 0,
    })
    assert 'class="obs-metric-text"' in md
    assert "Asst steps" in md and "wall-clock in 2 sub-agent call(s)" in md
    assert ".obs-dashboard:not(:has(#obs-alert-rail .obs-alert-error)) .obs-summary-preloaded:not(:has(.ov-kpi-grid))::before" in (
        presentation("insight", dashboard.insight_presentation())["css"].replace(".gradio-container", ".obs-dashboard")
    )


def test_review_fixes_observer_idempotency_and_dark_to_light_repaint():
    node = shutil.which("node")
    if not node:
        pytest.skip("Node is required to execute the dashboard browser script")
    from trajviz_obs.dashboard_ui import _HEADER_SHELL_JS, _theme_js

    header_steady_harness = r"""
const assert = require('node:assert/strict');
const vm = require('node:vm');
let writes = 0;
const trackEl = (tag) => {
  const attrs = {};
  const style = new Proxy({}, {
    set(t, k, v) { writes++; t[k] = v; return true; },
  });
  const dataset = new Proxy({}, {
    set(t, k, v) { writes++; t[k] = v; return true; },
  });
  let text = '', title = '', disabled = false;
  return {
    tagName: tag.toUpperCase(), id: '', type: '', className: '', style, dataset,
    get textContent() { return text; },
    set textContent(v) { writes++; text = v; },
    get title() { return title; },
    set title(v) { writes++; title = v; },
    get disabled() { return disabled; },
    set disabled(v) { writes++; disabled = v; },
    getAttribute(k) { return k in attrs ? attrs[k] : null; },
    setAttribute(k, v) { writes++; attrs[k] = v; },
    addEventListener() {},
  };
};
const byId = {};
const header = {
  id: 'tv-app-header',
  insertBefore(el) { if (el.id) byId[el.id] = el; },
};
byId['tv-app-header'] = header;
byId['tv-language-selector'] = {id: 'tv-language-selector'};
byId['analysis-sidebar'] = {
  id: 'analysis-sidebar',
  classList: {contains: () => false},
  style: {},
  querySelector: () => null,
};
const nativeExportBtn = {disabled: false, getAttribute: () => null, click() {}};
const observers = [];
class Observer { constructor(cb) { this.cb = cb; observers.push(this); } observe() {} }
const document = {
  title: 'TrajViz Obs',
  documentElement: {lang: 'zh-CN'},
  body: {},
  getElementById: id => byId[id] || null,
  querySelector: sel => sel.includes('.obs-native-export-html') ? nativeExportBtn : (sel === '.gradio-container' ? {} : null),
  querySelectorAll: () => [],
  createElement: tag => trackEl(tag),
};
vm.runInNewContext('(' + JSON.parse(process.argv[1]) + ')()', {
  document, window: {}, performance: {now: () => 0},
  MutationObserver: Observer, requestAnimationFrame: fn => fn(),
});
// Steady-state observer notification must produce zero DOM writes (no observer feedback loop).
writes = 0;
observers[0].cb();
assert.equal(writes, 0);
"""
    subprocess.run([node, "-e", header_steady_harness, json.dumps(_HEADER_SHELL_JS)], check=True, capture_output=True, text=True, timeout=10)

    theme_steady_harness = r"""
const assert = require('node:assert/strict');
const vm = require('node:vm');
let writes = 0;
const relayouts = [];
const docClasses = new Set();
const bodyClasses = new Set();
const makeClassList = s => ({
  add: (...a) => a.forEach(x => s.add(x)),
  remove: (...a) => a.forEach(x => s.delete(x)),
  toggle: (x, f) => f ? s.add(x) : s.delete(x),
  contains: x => s.has(x),
});
const plot = {_fullLayout: {paper_bgcolor: '#1e293b', plot_bgcolor: '#1e293b', xaxis: {}, yaxis: {}}, dataset: {}};
let button;
const observers = [];
class Observer { constructor(cb) { this.cb = cb; observers.push(this); } observe() {} disconnect() {} }
const header = {firstChild: null, insertBefore(el) { this.firstChild = el; }};
const document = {
  documentElement: {lang: 'en', style: {}, classList: makeClassList(docClasses)},
  body: {classList: makeClassList(bodyClasses)},
  getElementById: id => id === 'tv-theme-toggle' ? button : null,
  querySelector: sel => sel.includes('#tv-app-header') ? header : (sel === '.gradio-container' ? {} : null),
  querySelectorAll: sel => sel === '.js-plotly-plot' ? [plot] : [],
  createElement: () => {
    const attrs = {};
    let text = '', title = '';
    const dataset = new Proxy({}, {set(t, k, v) { writes++; t[k] = v; return true; }});
    button = {
      id: '', type: '', dataset,
      get textContent() { return text; },
      set textContent(v) { writes++; text = v; },
      get title() { return title; },
      set title(v) { writes++; title = v; },
      getAttribute(k) { return k in attrs ? attrs[k] : null; },
      setAttribute(k, v) { writes++; attrs[k] = v; },
      addEventListener() {},
    };
    return button;
  },
  addEventListener() {},
};
const window = {
  Plotly: {
    relayout: (gd, patch) => {
      relayouts.push(patch);
      if (patch.paper_bgcolor) gd._fullLayout.paper_bgcolor = patch.paper_bgcolor;
      return Promise.resolve();
    },
  },
};
vm.runInNewContext('(' + JSON.parse(process.argv[1]) + ')()', {
  document, window,
  localStorage: {getItem: () => null, setItem() {}},
  MutationObserver: Observer, requestAnimationFrame: fn => fn(),
});
// Steady-state observer notification produces zero button DOM writes.
writes = 0;
observers[0].cb();
assert.equal(writes, 0);
// Launching with --dark (default_dark=true) then switching to light repaints server-dark Plotly charts.
window.tvSetTheme('light');
assert.equal(plot._fullLayout.paper_bgcolor, '#ffffff');
// Re-rendering a dark server chart while user chose light still repaints back to white.
plot._fullLayout.paper_bgcolor = '#1e293b';
observers[0].cb();
assert.equal(plot._fullLayout.paper_bgcolor, '#ffffff');
"""
    subprocess.run([node, "-e", theme_steady_harness, json.dumps(_theme_js(True))], check=True, capture_output=True, text=True, timeout=10)
