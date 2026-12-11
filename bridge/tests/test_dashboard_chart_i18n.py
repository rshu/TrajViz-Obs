"""Large figures translate with bounded redraws and preserve recorded data."""

from __future__ import annotations

import json
import shutil
import subprocess

import pytest
from agent_trajviz.i18n.ui import presentation

from trajviz_obs.dashboard_chart_i18n import _END, _PLOT, _START, adapt_chart_translation
from trajviz_obs.errors import BridgeError


def test_native_translation_patch_keeps_dom_translation_and_is_idempotent():
    original = presentation({})["head"]
    patched = adapt_chart_translation(original)
    assert patched.startswith(original[:original.index(_START)])
    assert patched.endswith(original[original.index(_END):])
    assert "function mark(node)" in patched
    assert "window.tvSetLanguage = value =>" in patched
    assert adapt_chart_translation(patched) == patched
    assert adapt_chart_translation("<script>window.__tvTranslations={}</script>") == "<script>window.__tvTranslations={}</script>"
    with pytest.raises(BridgeError, match="chart translation"):
        adapt_chart_translation(original.replace(_START, "function changedPlot(node) {", 1))


def test_large_chart_translation_batches_and_settles_after_coercion():
    node = shutil.which("node")
    if not node:
        pytest.skip("Node is needed to exercise the browser translator")
    script = r"""
const assert = require('node:assert/strict');
const vm = require('node:vm');
const frames = [], writes = [], plots = [];
let hold = null, holdAfterTrace = null, fail = false, coerce = false;
const translations = {'Tools':'工具', 'No errors':'无错误', 'Cache read':'缓存读取'};
const set = (object, path, value) => {
  const parts = path.replace(/\[(\d+)\]/g, '.$1').split('.');
  const key = parts.pop();
  let target = object;
  for (const part of parts) target = target[part] ||= {};
  target[key] = value;
};
const window = {selectedLanguage:'en', tvTranslate: value => window.selectedLanguage === 'zh-CN' ? translations[value] || value : value, Plotly: {
  async relayout(node, update) {
    writes.push({kind:'layout', update});
    if (hold) { const waiting = hold; hold = null; await waiting.promise; }
    if (fail) throw new Error('Graph removed');
    for (const [key, value] of Object.entries(update)) set(node.layout, key, value);
    node.after?.();
  },
  async restyle(node, update, indices) {
    writes.push({kind:'trace', update, indices});
    if (fail) throw new Error('Graph removed');
    for (const [offset, index] of indices.entries()) for (const [field, values] of Object.entries(update)) {
      if (coerce && field === 'hovertemplate') node.data[index][field] = [values[offset]];
      else node.data[index][field] = values[offset];
    }
    node.after?.();
    if (holdAfterTrace) {
      const waiting = holdAfterTrace;
      holdAfterTrace = null;
      await waiting;
    }
  },
}};
vm.runInNewContext('const figures=new WeakMap(); let language="en"; ' + JSON.parse(process.argv[1])
  + '; window.plot=plot; window.language=value=>{language=value;window.selectedLanguage=value};',
  {window, requestAnimationFrame: callback => frames.push(callback)});
const tick = () => new Promise(resolve => setImmediate(resolve));
async function settle() {
  for (let attempt=0; attempt<20; attempt++) {
    await tick();
    if (!frames.length) return;
    for (const callback of frames.splice(0)) callback();
  }
  throw new Error('Translation did not settle');
}
function graph(count=1) {
  const metadata={layout:{'title.text':'Tools'}, traces:{}, trace_labels:{}};
  const data=Array.from({length:count}, (_,index) => {
    metadata.traces[index]='Tools';
    return {name:'Tools', x:[index, index+1], y:[10,20], customdata:[`recorded-${index}`]};
  });
  const node={layout:{meta:{tv_i18n:metadata}, title:{text:'Tools'}}, data,
    on(name, callback) { assert.equal(name,'plotly_afterplot'); this.after=callback; }};
  plots.push(node); return node;
}
async function run() {
  const big=graph(2500), metadata=big.layout.meta.tv_i18n;
  big.data[0].text=['No errors','Cache read'];
  metadata.trace_labels[0]={text:['No errors','Cache read'], customdata:{literal:['must never overwrite evidence']}};
  metadata.traces[2499]={literal:'Tools'};
  const evidence=JSON.stringify(big.data.map(trace=>({x:trace.x,y:trace.y,customdata:trace.customdata})));
  window.plot(big); await settle();
  assert.equal(writes.length,0,'initial English labels must not redraw an already-English figure');
  window.language('zh-CN'); window.plot(big); await settle();
  assert.equal(writes.filter(write=>write.kind==='layout').length,1);
  const batches=writes.filter(write=>write.kind==='trace');
  assert.equal(batches.length,2,'batch thousands of traces by their changed field set');
  const textBatch=batches.find(batch=>'text' in batch.update);
  assert.deepEqual(Array.from(textBatch.indices),[0]);
  assert.deepEqual(JSON.parse(JSON.stringify(textBatch.update.text)),[['无错误','缓存读取']]);
  assert.equal(big.data[2499].name,'Tools','recorded literal labels remain unchanged');
  assert.equal(JSON.stringify(big.data.map(trace=>({x:trace.x,y:trace.y,customdata:trace.customdata}))),evidence);
  const completed=writes.length;
  for(let i=0;i<100;i++) { window.plot(big); big.after(); }
  await settle(); assert.equal(writes.length,completed,'Plotly mutations must not start more redraws');

  // Gradio can reuse a graph element with fresh data/layout for a mode or source change.
  big.data=big.data.map(trace=>({...trace,name:'Tools'}));
  big.layout={meta:{tv_i18n:metadata},title:{text:'Tools'}};
  window.plot(big); await settle();
  assert.equal(big.layout.title.text,'工具'); assert.equal(big.data[5].name,'工具');
  window.language('en'); window.plot(big); await settle();
  assert.equal(big.layout.title.text,'Tools'); assert.equal(big.data[5].name,'Tools');

  const normalized=graph();
  normalized.data[0].hovertemplate=['Tools'];
  normalized.layout.meta.tv_i18n.trace_labels[0]={hovertemplate:'Tools'};
  coerce=true; const beforeCoercion=writes.length;
  window.plot(normalized); await settle();
  assert.equal(writes.length,beforeCoercion+1);
  for(let i=0;i<100;i++) window.plot(normalized);
  await settle(); assert.equal(writes.length,beforeCoercion+1,'Plotly coercion must not cause recursive retries');
  coerce=false;

  const missing=graph(); window.language('zh-CN'); fail=true;
  const beforeFailure=writes.length; window.plot(missing); await settle();
  for(let i=0;i<100;i++) missing.after();
  await settle(); assert.equal(writes.length,beforeFailure+1,'a rejected graph write remains bounded'); fail=false;

  const rapid=graph();
  let release; hold={promise:new Promise(resolve=>release=resolve)};
  window.plot(rapid); await tick();
  window.language('en'); window.plot(rapid); release(); await settle();
  assert.equal(rapid.layout.title.text,'Tools','a language switch during a write is reconciled once');
  assert.equal(rapid.data[0].name,'Tools');

  const refreshed=graph();
  let finishTrace;
  holdAfterTrace=new Promise(resolve=>finishTrace=resolve);
  window.language('zh-CN'); window.plot(refreshed); await tick();
  assert.equal(refreshed.data[0].name,'工具');
  const replacement=graph();
  replacement.data[0].y=[7,45];
  refreshed.layout=replacement.layout;
  refreshed.data=replacement.data;
  refreshed.after();
  finishTrace(); await settle();
  assert.equal(refreshed.layout.title.text,'工具','same metadata on a replacement still needs to be translated');
  assert.equal(refreshed.data[0].name,'工具');
  assert.deepEqual(refreshed.data[0].y,[7,45]);
  console.log('chart-i18n-ok');
}
run().catch(error=>{console.error(error);process.exitCode=1});
"""
    result = subprocess.run([node, "-e", script, json.dumps(_PLOT)], check=False,
                            capture_output=True, text=True, timeout=10)
    assert result.returncode == 0, result.stderr
    assert result.stdout.strip() == "chart-i18n-ok"
