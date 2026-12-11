"""Native Plotly sizing must settle even while hidden or constrained by CSS."""

from __future__ import annotations

import json
import shutil
import subprocess
from types import SimpleNamespace

import pytest
from agent_trajviz import dashboard

from trajviz_obs.dashboard_chart_runtime import (
    _END,
    _EXPAND_FILE_TIMELINE,
    _START,
    adapt_chart_runtime,
)
from trajviz_obs.errors import BridgeError


def test_native_patch_preserves_chart_bindings_and_is_idempotent():
    app = dashboard.insight_app()
    callbacks = dict(app.fns)
    callback = next(entry for entry in app.fns.values() if _START in (entry.js or ""))
    original = callback.js
    adapt_chart_runtime(app)
    assert callback.js[:original.index(_START)] == original[:original.index(_START)]
    assert callback.js.endswith(original[original.index(_END):])
    assert "window.tvBindChartWorkflowJumps = function" in callback.js
    assert "window.tvBindTokenStepExplain = function" in callback.js
    assert app.fns == callbacks
    patched = callback.js
    adapt_chart_runtime(app)
    assert callback.js == patched


@pytest.mark.parametrize("scripts", [[], [_START], [_END + _START], [_START + _END] * 2])
def test_changed_native_runtime_reports_incompatibility(scripts):
    app = SimpleNamespace(fns={index: SimpleNamespace(js=script) for index, script in enumerate(scripts)})
    with pytest.raises(BridgeError, match="chart sizing|timeline sizing"):
        adapt_chart_runtime(app)


def test_native_sizing_does_not_repeat_hidden_or_constrained_resizes():
    node = shutil.which("node")
    if not node:
        pytest.skip("Node is needed to exercise the browser runtime")
    script = r"""
const assert = require('node:assert/strict');
const vm = require('node:vm');
let roots = [], writes = 0, calls = 0;
const style = () => new Proxy({}, {set(target, key, value) { writes++; target[key] = value; return true; }});
const graph = ({visible = true, width = 640, height = 680, requested = 1200} = {}) => {
  const plot = {layout: {meta: {tv_chart_height: requested}}, style: style(),
    clientWidth: width, clientHeight: height, visible,
    getClientRects() { return this.visible ? [{}] : []; },
    classList: {contains: () => true}};
  return {plot, root: {style: style(), querySelector: () => plot}};
};
const window = {Plotly: {Plots: {resize: () => { calls++; return Promise.resolve(); }}}};
const document = {querySelectorAll: selector => { assert.equal(selector, '.resizable-chart'); return roots; }};
vm.runInNewContext('const ROW = 24, CHROME = 90, MIN = 200; ' + JSON.parse(process.argv[1]), {window, document});
const expand = () => window.tvExpandFileTimeline();

async function run() {
  const hidden = graph({visible: false, height: 0}), zeroWidth = graph({width: 0});
  roots = [hidden.root, zeroWidth.root];
  for (let i = 0; i < 30; i++) expand();
  assert.equal(writes, 0, 'hidden graphs must not mutate the observer subtree');
  assert.equal(calls, 0, 'Plotly rejects resize requests for hidden graphs');

  const shown = graph();
  roots = [shown.root];
  expand();
  assert.equal(shown.plot.style.height, '1200px');
  assert.equal(calls, 1);
  const initialWrites = writes;
  for (let i = 0; i < 30; i++) expand();
  await new Promise(resolve => setImmediate(resolve));
  expand();
  assert.equal(calls, 1, 'CSS-clamped height must not restart a resize loop');
  assert.equal(writes, initialWrites, 'settled styles must not create fresh mutations');

  shown.plot.clientWidth = 900; expand();
  assert.equal(calls, 2, 'a real container resize still resizes the chart');
  shown.plot.layout = {meta: {tv_chart_height: 1200}}; expand();
  assert.equal(calls, 3, 'a new native figure still receives its expansion');
  shown.plot.layout.meta.tv_chart_height = 1400; expand();
  assert.equal(calls, 4);
  assert.equal(shown.plot.style.height, '1400px');
  shown.plot.visible = false; expand();
  assert.equal(calls, 4);
  shown.plot.visible = true; expand();
  assert.equal(calls, 5, 'revealing a previously hidden graph resets its sizing attempt');
  shown.plot.clientHeight = 1400; expand();
  assert.equal(calls, 5, 'a correctly sized chart needs no further resize');

  const fallback = graph();
  fallback.plot.layout = {yaxis: {categoryarray: ['a', 'b', 'c']}};
  roots = [fallback.root]; expand();
  assert.equal(fallback.plot.style.height, '200px', 'retain the native minimum/row-height formula');

  const rejected = graph();
  roots = [rejected.root];
  window.Plotly.Plots.resize = () => { calls++; return Promise.reject(new Error('graph disappeared')); };
  const errors = [];
  process.on('unhandledRejection', error => errors.push(error));
  expand();
  await new Promise(resolve => setImmediate(resolve));
  const rejectedCalls = calls;
  expand();
  assert.equal(calls, rejectedCalls, 'a rejected resize must not create an observer retry loop');
  assert.deepEqual(errors, []);
  const throwing = graph(); roots = [throwing.root];
  window.Plotly.Plots.resize = () => { throw new Error('graph removed during resize'); };
  assert.doesNotThrow(expand);
  console.log('chart-runtime-ok');
}
run().catch(error => { console.error(error); process.exitCode = 1; });
"""
    result = subprocess.run([node, "-e", script, json.dumps(_EXPAND_FILE_TIMELINE)],
                            check=True, capture_output=True, text=True, timeout=10)
    assert result.stdout.strip() == "chart-runtime-ok"
