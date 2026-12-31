"""Language selection is per-browser and limited to authored presentation."""

import os
import shutil
import subprocess

import gradio as gr
import pytest
from agent_trajviz import dashboard

from trajviz_obs.dashboard_cmd import build_preloaded_insight
from trajviz_obs.dashboard_language import localize_kpis, localize_report
from trajviz_obs.dashboard_ui import decorate_dashboard


@pytest.mark.parametrize("kind", ["insight", "converge"])
def test_default_restore_and_switch(kind, fixture_session, tmp_path):
    if kind == "insight":
        page = build_preloaded_insight(str(fixture_session))
        labels = {"Overview": "概览", "Attribution workspace": "归因工作区", "Captured components": "已捕获的组件",
                  "Session source and labels": "会话来源与步骤标签", "Capture lane": "捕获通道",
                  "View": "视图", "Token and duration charts": "Token 用量与耗时图表"}
        reply = next(block for block in page.blocks.values() if getattr(block, "label", "") == "Reply language")
        assert reply.value == "Simplified Chinese"
    else:
        page = decorate_dashboard(dashboard.converge_app(data_root=tmp_path), kind)
        labels = {"Pairwise": "两条轨迹对比", "Batch": "批量对比", "Before/After": "前后对比"}
    callbacks = {event.fn.__name__: event for event in page.fns.values()
                 if getattr(event.fn, "__module__", "") == "agent_trajviz.i18n.ui"}
    restore, change = callbacks["restore"], callbacks["change"]
    preference, = restore.inputs
    selector, locale = restore.outputs[:2]
    assert preference.default_value == selector.value == locale.value == "zh-CN"
    assert preference in page.children  # A hidden comparison tab mounts too late to persist preferences.
    assert selector.elem_id == "tv-language-selector"
    assert selector.choices == [("EN", "en"), ("中", "zh-CN")]
    assert change.inputs == [selector] and change.outputs[:2] == [locale, preference]
    assert change.targets == [(selector._id, "input")]  # Keep clicks independent of preload and restore.
    assert any(header.elem_id in ("tv-app-header", "tv-converge-header") for header in page.children[0].children)
    assert "tvSetLanguage" in restore.js and "tvSetLanguage" in change.js
    for event, value, language in ((restore, None, "zh-CN"), (restore, "en", "en"),
                                   (change, "zh-CN", "zh-CN"), (change, "en", "en")):
        values = event.fn(value)
        assert values[1] == language
        assert (values[0] if event is change else values[0]["value"]) == language
        assert len(set(event.outputs)) == len(event.outputs)
        assert not any(isinstance(block, gr.Textbox) and block.type == "password" for block in event.outputs)
        updates = {block.label: update["label"] for block, update in zip(event.outputs, values, strict=True)
                   if isinstance(update, dict) and "label" in update}
        for en, zh in labels.items():
            assert updates[en] == (en if language == "en" else zh)
        if kind == "insight":
            mode = next(block for block in page.blocks.values() if getattr(block, "label", "") == "View")
            update = values[event.outputs.index(mode)]
            assert [item[1] for item in update["choices"]] == ["Cards", "Expanded"]
            assert update["info"] and "value" not in update


def test_localize_only_authored_kpi_verdicts():
    detail = "75.0% success — high failure rate across 4 calls"
    markup = f"<div title='{detail}' data-status='bad'><div>{detail}</div></div>"
    translated = localize_kpis(markup)
    assert translated.count("共调用 4 次，成功率 75.0%，失败率较高") == 2
    assert detail in translated
    unknown = markup.replace(detail, "Another source's custom detail")
    assert localize_kpis(unknown) == unknown


@pytest.mark.parametrize("detail, expected", [
    ("Recorded outcomes 502/503 · 5 failed", "已记录 502/503 次调用结果，其中 5 次失败"),
    ("100.0% success across 1 call", "共调用 1 次，成功率 100.0%"),
    ("0.0% success — high failure rate across 1 call", "共调用 1 次，成功率 0.0%，失败率较高"),
    ("83.3% success — 1 failure out of 6 calls", "共调用 6 次，失败 1 次，成功率 83.3%"),
    ("80% success — 2 failures out of 10 calls", "共调用 10 次，失败 2 次，成功率 80%"),
    ("Recorded outcomes 0/1", "已记录 0/1 次调用结果"),
    ("Token totals recorded for 2/3 steps; Cache reads recorded for 1/3 steps",
     "2/3 个步骤记录了 Token 总数，1/3 个步骤记录了缓存读取量"),
    (("12.5 gen tok/s — moderate throughput; tool wait excluded from denominator. "
      "Based on 9/23 assistant steps with measured output and generation time."),
     "每秒生成 12.5 个 Token，吞吐量中等，已扣除工具等待时间，23 个助手步骤中有 9 个记录了输出量和生成时间"),
    ("Throughput unavailable. 0/23 assistant steps with measured output and generation time.",
     "吞吐量不可用，23 个助手步骤中有 0 个记录了输出量和生成时间"),
])
def test_localize_kpi_coverage(detail, expected):
    translated = localize_kpis(f"<div title='{detail}' data-status='good'><p>{detail}</p></div>")
    assert f"data-tv-i18n-en='{detail}'" in translated
    assert translated.count(expected) == 2


def test_standalone_language_switch_without_storage(tmp_path):
    browser = os.getenv("TRAJVIZ_OBS_TEST_CHROME") or shutil.which("google-chrome") or shutil.which("chromium")
    if not browser:
        pytest.skip("Set TRAJVIZ_OBS_TEST_CHROME to test report controls in Chrome or Chromium")
    markup = localize_report("""<!doctype html><html lang='en'><head><meta charset="utf-8">
<title>pending</title><script>Object.defineProperty(window, 'localStorage', {get(){throw Error()}});</script>
</head><body><article class="tv-report"><header><h1>Summary</h1></header>
<section class="tv-section"><h2>Summary</h2><table><tr><td>Summary</td></tr></table>
<code>Summary</code></section></article></body></html>""")
    checks = """
<script>
function check(locale, summary) {
  if (document.documentElement.lang !== locale || document.querySelector('h2').textContent !== summary ||
      document.querySelector('#tv-language-selector [aria-pressed=true]').lang !== locale ||
      [...document.querySelectorAll('h1, td, code')].some(node => node.textContent !== 'Summary')) {
    throw Error(locale);
  }
}
check('zh-CN', '摘要');
document.querySelector('button[lang=en]').click();
check('en', 'Summary');
document.querySelector('button[lang=zh-CN]').click();
check('zh-CN', '摘要');
// Real reports include long session filenames and tables wider than a phone.
document.querySelector('h1').textContent = 'a'.repeat(128) + '.jsonl';
document.querySelector('section').insertAdjacentHTML('beforeend',
  '<div class="tv-md"><table style="width:1200px"><tr><td>data</td></tr></table></div>');
const table = document.querySelector('.tv-md');
if (document.documentElement.scrollWidth > innerWidth || table.scrollWidth < 1200) throw Error('overflow');
document.title = 'passed';
</script>"""
    page = tmp_path / "report.html"
    page.write_text(markup.replace("</body>", checks + "</body>"), encoding="utf-8")
    result = subprocess.run(
        [browser, "--headless", "--disable-background-networking", "--no-first-run", "--window-size=500,800",
         f"--user-data-dir={tmp_path / 'profile'}", "--dump-dom", page.as_uri()],
        capture_output=True, text=True, encoding="utf-8", timeout=30, check=True,
    )
    assert "<title>passed</title>" in result.stdout


def test_localize_report_injects_sticky_bilingual_toc_for_multi_section_reports():
    single = localize_report(
        "<!doctype html><html lang='en'><body><article class='tv-report'>"
        "<header><h1>Run</h1></header>"
        "<section class='tv-section' id='summary'><h2>Summary</h2></section>"
        "</article></body></html>"
    )
    assert "obs-report-toc" not in single.split("</style>", 1)[1]
    multi = localize_report(
        "<!doctype html><html lang='en'><body><article class='tv-report'>"
        "<header><h1>Run</h1></header>"
        "<section class='tv-section' id='summary'><h2>Summary</h2></section>"
        "<section class='tv-section' id='patterns'><h2>Patterns</h2></section>"
        "</article></body></html>"
    )
    body = multi.split("</style>", 1)[1]
    assert "<nav class='obs-report-toc'" in body
    assert "<a href='#summary' data-tv-i18n='Summary'>Summary</a>" in body
    assert "<a href='#patterns' data-tv-i18n='Patterns'>Patterns</a>" in body
    assert "@media print {.obs-report-toc {display:none !important;}}" in multi
    assert ".tv-report {font-family:system-ui,-apple-system," in multi
    assert ".tv-report .ov-kpi-breakdown {max-height:3.8em;padding-right:12px;" in multi
    assert ".tv-report .agent-kpi-val {white-space:nowrap;overflow-wrap:normal;" in multi
    assert "polishDarkCharts" in multi
    assert "legend.maxheight" in multi
    assert 'id="tv-report-theme-toggle"' in multi
    assert "applyReportTheme" in multi


def test_localized_warnings_does_not_double_escape_html_entities():
    from types import SimpleNamespace

    from trajviz_obs.dashboard_language import localized_warnings

    session = SimpleNamespace(
        truncated=False,
        metrics={},
        raw={"_load_warnings": ["Sub-agent a&b<x> was referenced but its transcript is unavailable."]},
    )
    rendered = localized_warnings(session)
    assert "&amp;amp;" not in rendered
    assert "&amp;lt;" not in rendered
    assert "a&amp;b&lt;x&gt;" in rendered
