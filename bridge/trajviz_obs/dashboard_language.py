"""Apply the plugin's language defaults and captions to the native dashboard."""

from __future__ import annotations

import re
from functools import wraps

DEFAULT_LANGUAGE = "zh-CN"

PLUGIN_TRANSLATIONS = {
    "Session source and labels": "会话来源与步骤标签",
    "Attribution workspace": "归因工作区",
    "Captured components": "已捕获的组件",
    "Pairwise": "两条轨迹对比",
    "Batch": "批量对比",
    "Before/After": "前后对比",
    "View": "视图",
    "Cards": "卡片",
    "Expanded": "展开",
    "Token and duration charts": "Token 用量与耗时图表",
    "Experiment study JSON": "实验数据 JSON",
    "Recorded pair": "已记录的配对",
    "Inspect prompt and responses": "查看提示词和回复",
    "Capture lane": "捕获通道",
    "Composition view": "组成视图",
    "Request components": "请求组件",
    "Pi active system / tools": "Pi 当前系统提示词与工具",
    "Refresh captures": "刷新捕获记录",
    "Request / observation": "请求或观测记录",
    "Find component": "查找组件",
    "Follow newest on refresh": "刷新后跳到最新记录",
    "Changed components only": "仅显示有变化的组件",
    "Older captures": "更早的记录",
    "Newer captures": "更新的记录",
    "Latest captures": "最新记录",
    "Prompt capture is off": "尚未启用提示词捕获",
    "Prompt capture is unavailable": "提示词捕获暂不可用",
    "Capture limit reached": "已达到捕获上限",
    "No prompt snapshots yet": "暂无提示词快照",
    "Read-only · Local capture · Separate from usage telemetry": "只读 · 本地捕获 · 与使用情况遥测分开保存",
    "Prompt capture is off. Enable local capture in the host's launch environment and reopen /obs dashboard.":
        "在宿主的启动环境中启用本地捕获，然后重新运行 /obs dashboard。",
    "Capture a new model request to inspect its composition and changes. Existing uncaptured history cannot be reconstructed here.":
        "捕获新的模型请求后即可查看其组成和变化。未捕获的历史记录无法重建。",
    "Load the host-selected session to inspect its captured prompts.": "加载宿主选定的会话，查看捕获的提示词。",
    "Prompt captures are available only for the host-selected session. Imported trajectories do not grant capture access.":
        "只能查看宿主选定会话的提示词，导入轨迹不会授予访问权限。",
    "No supported native prompt capture is associated with this trajectory.": "此轨迹没有关联的原生提示词捕获记录。",
    "This trajectory does not match the host-selected capture session.": "此轨迹与宿主选定的捕获会话不匹配。",
    "Captured composition": "已捕获的提示词组成",
    "Composition": "组成",
    "Evolution in this lane": "当前通道中的变化",
    "Changed components": "有变化的组件",
    "Components": "组件",
    "Changes from baseline": "与基线的差异",
    "Before and after content": "变化前后的内容",
    "Identity": "标识",
    "Source": "来源",
    "Top context-growth steps": "上下文增长最多的步骤",
    "Context Growth": "上下文增长",
    "Own Completion": "本步生成",
    "New Content": "新增内容",
    "No cache-read shares could be ranked.": "没有可排序的缓存读取占比。",
    "No positive context growth could be measured between consecutive calls.": "未能测得相邻调用间的上下文增长。",
    "Open Workflow step {n}": "在工作流中查看第 {n} 步",
    "TrajViz HTML report": "TrajViz 轨迹报告",
    "Deep dive": "详细分析",
    "Hotspots": "重点步骤",
    "Per-message metrics": "逐条消息指标",
    "Context utilization": "上下文使用",
    "Context-window pressure": "上下文窗口压力",
    "Recurring tool sequences": "重复工具序列",
    "Failure patterns": "失败模式",
    "Token usage": "Token 使用情况",
    "Step duration": "步骤耗时",
    "Tool-call frequency": "工具调用频率",
    "Tool Call Frequency by Agent": "各智能体的工具调用频率",
    "Upload a *_labeled.json file to view label distributions and timeline.": "上传 *_labeled.json 文件以查看步骤标签分布与时间线。",
    "Tool-call duration": "工具调用耗时",
    "Skill calls by agent": "各智能体的技能调用",
    "Tool outcome timeline": "工具执行结果时间线",
    "Tokens by agent": "各智能体 Token 使用分布",
    "Agent swimlane": "智能体泳道图",
    "File interactions": "文件交互",
    "Plan timeline": "计划进度时间线",
    "No step token usage was recorded.": "未记录任何步骤的 Token 用量。",
    "No step durations were recorded.": "未记录任何步骤的耗时。",
    "No drawable execution intervals. A recorded start and positive duration are required.":
        "没有可绘制的执行区间（需要已记录的开始时间及正耗时）。",
    "Cost unknown: token or tool timing evidence is incomplete": "成本未知：Token 或工具耗时证据不完整",
    "Comparison failed": "对比失败",
    "The host-selected source changed identity. Reopen /obs dashboard for the current session.":
        "宿主选定的来源标识已变化，请为当前会话重新打开 /obs dashboard。",
    "The session or its local captures are temporarily unavailable. Retry Refresh captures after the current write finishes.":
        "会话或其本地捕获记录暂时不可用，请等待当前写入完成后点击“刷新捕获记录”。",
    "Added": "新增",
    "Removed": "已移除",
    "Changed": "已变更",
    "Moved": "已移动",
    "Content same": "内容未变",
    "Size unknown": "大小未知",
    "Partial size": "部分大小",
    "Capture incomplete": "捕获不完整",
    "Export HTML": "导出 HTML",
    "Settings": "设置",
    "⚙ Settings": "⚙ 设置",
    "Paired A/B experiments": "配对 A/B 实验",
    "Inspect step tokens": "选择步骤查看 Token 明细",
    "Tool Sequence Patterns": "工具序列模式",
    "Failure Patterns": "失败模式",
    "Anti-Pattern Summary": "反模式摘要",
}


_MISSING_SUBAGENT = re.compile(r"Sub-agent ([^\s<]+) was referenced but its transcript is unavailable\.")


def localized_warnings(session) -> str:
    from html import unescape

    from agent_trajviz.i18n import paired_text
    from agent_trajviz.insight.presenters.overview import load_warnings_html

    from .pi import FORK_NOTICE

    markup = load_warnings_html(session)
    if session.raw.get("_pi_inherited_timing"):
        markup = markup.replace(FORK_NOTICE, paired_text(
            FORK_NOTICE, "此 Pi 分支会话继承了原会话的历史记录。总耗时涵盖当前分支中的全部已记录步骤。"))
    return _MISSING_SUBAGENT.sub(
        lambda m: paired_text(
            unescape(m.group(0)),
            f"子智能体 {unescape(m.group(1))} 已被引用，但其轨迹记录不可用。",
        ),
        markup,
    )


def translation_head(head: str) -> str:
    from .attribution_ui import public_translation_head
    from .dashboard_metrics import METRIC_TRANSLATIONS
    from .dashboard_timeline import TIMELINE_TRANSLATIONS

    return public_translation_head(head, extra={**TIMELINE_TRANSLATIONS, **METRIC_TRANSLATIONS, **PLUGIN_TRANSLATIONS})


_KPI_DETAILS = {
    r"([\d.]+)% success across (\d+) calls?": r"共调用 \2 次，成功率 \1%",
    r"([\d.]+)% success — high failure rate across (\d+) calls?": r"共调用 \2 次，成功率 \1%，失败率较高",
    r"([\d.]+)% success — (\d+) failures? out of (\d+) calls?": r"共调用 \3 次，失败 \2 次，成功率 \1%",
    r"No tool calls": "没有工具调用",
    r"Tool outcomes were not recorded for every call": "部分工具调用缺少结果记录",
    r"Recorded outcomes (\d+)/(\d+) · (\d+) failed": r"已记录 \1/\2 次调用结果，其中 \3 次失败",
    r"Recorded outcomes (\d+)/(\d+)": r"已记录 \1/\2 次调用结果",
    r"Token totals recorded for (\d+)/(\d+) steps": r"\1/\2 个步骤记录了 Token 总数",
    r"Cache reads recorded for (\d+)/(\d+) steps": r"\1/\2 个步骤记录了缓存读取量",
    r"(\d+) issues? — review Overview Issues": r"共 \1 个问题，点击查看详情",
    r"No major workflow issues detected": "未发现主要工作流问题",
    r"No timing/output-token data": "缺少计时或输出 Token 数据",
    r"Throughput unavailable": "吞吐量不可用",
    r"(?:Based on )?(\d+)/(\d+) assistant steps with measured output and generation time\.":
        r"\2 个助手步骤中有 \1 个记录了输出量和生成时间",
    r"([\d.]+) gen tok/s — strong throughput": r"每秒生成 \1 个 Token，吞吐量较高",
    r"([\d.]+) gen tok/s — moderate throughput": r"每秒生成 \1 个 Token，吞吐量中等",
    r"([\d.]+) gen tok/s — low throughput": r"每秒生成 \1 个 Token，吞吐量较低",
    r"based on (\d+)/(\d+) assistant steps with timing": r"基于有计时记录的 \1/\2 个助手步骤",
    r"tool wait excluded from denominator": "已扣除工具等待时间",
    r"captured operations only": "仅限已捕获的操作",
}


def localize_kpis(markup: str) -> str:
    """The native KPI presenter leaves its generated verdict captions unmarked."""
    from agent_trajviz.i18n import paired_text

    def translate(part):
        for pattern, replacement in _KPI_DETAILS.items():
            if match := re.fullmatch(pattern, part):
                return match.expand(replacement)
        return None

    markup = markup.replace("<div class='ov-kpi-value'>n/a</div>", "<div class='ov-kpi-value'>—</div>")
    for detail in re.findall(r" title='([^']+)' data-status=", markup):
        parts = [translate(part) for part in re.split(r"; |\. ", detail)]
        if not all(parts):
            continue
        translated = "，".join(parts)
        markup = markup.replace(f" title='{detail}' data-status=",
                                f" title='{detail}' data-tv-i18n='' data-tv-i18n-attr='title' "
                                f"data-tv-i18n-en='{detail}' data-tv-i18n-zh='{translated}' data-status=")
        for tag in ("p", "div"):
            markup = markup.replace(f">{detail}</{tag}>", f">{paired_text(detail, translated)}</{tag}>")
    return markup


def _plugin_captions(page):
    """Describe only plugin-authored static properties added after native binding."""
    import gradio as gr

    for block in page.blocks.values():
        if "obs-pattern-accordion" in (block.elem_classes or []):
            continue
        workflow = "obs-workflow-view" in (block.elem_classes or [])
        if (isinstance(block, (gr.Tab, gr.Accordion)) or workflow
                or block.elem_id in {"obs-step-chart-scope", "obs-token-step-picker"}):
            key = "label"
        elif (block.elem_id or "").startswith(("obs-prompt-", "obs-ab-")):
            key = "value" if isinstance(block, (gr.Button, gr.Markdown)) else "label"
        else:
            continue
        en = getattr(block, key, None)
        zh = PLUGIN_TRANSLATIONS.get(en)
        if block.elem_id == "obs-prompt-guide":
            zh = ("宿主单独捕获的私有记录，与**提示词演变**中的轨迹证据和推算结果分开展示。"
                  "大小按序列化后的 UTF-8 字节计算。查看记录不会调用模型。")
        if not zh:
            continue
        original, translated = {key: en}, {key: zh}
        if block.elem_id == "obs-step-chart-scope":
            original["info"] = block.info
            translated["info"] = "显示所有步骤，或选择一个智能体。"
        if workflow or block.elem_id == "obs-prompt-mode":
            original["choices"] = block.choices
            translated["choices"] = [(PLUGIN_TRANSLATIONS.get(label, label), value) for label, value in block.choices]
        yield block, original, translated


def configure_language(page) -> None:
    """Keep the native per-browser preference, including a saved English choice."""
    import gradio as gr

    captions = list(_plugin_captions(page))

    def localized(callback, outputs):
        # The native Workflow radio already receives a translated hint. Update
        # its label and static choices in that same output, preserving values.
        targets = []
        for component, en, zh in captions:
            if component not in outputs:
                outputs.append(component)
            targets.append((outputs.index(component), en, zh))

        @wraps(callback)
        def update(language):
            language = "en" if language == "en" else DEFAULT_LANGUAGE
            updates = list(callback(language))
            for index, en, zh in targets:
                if index == len(updates):
                    updates.append(gr.update())
                updates[index].update(zh if language == "zh-CN" else en)
            return tuple(updates)

        return update

    for event in page.fns.values():
        if (getattr(event.fn, "__module__", "") == "agent_trajviz.insight.ui.settings"
                and event.fn.__name__ == "on_reply_language_change"):
            event.outputs[0].value = event.fn(DEFAULT_LANGUAGE)
        if getattr(event.fn, "__module__", "") != "agent_trajviz.i18n.ui":
            continue
        if event.fn.__name__ == "restore":
            preference, = event.inputs
            selector, locale = event.outputs[:2]
            preference.default_value = selector.value = locale.value = DEFAULT_LANGUAGE
            # A default selection need not emit a change event. Restore the
            # translator as well as Gradio labels on first paint and reload.
            event.js = """(language) => {
                const selected = language === 'en' ? 'en' : 'zh-CN';
                window.tvSetLanguage?.(selected);
                return selected;
            }"""
        elif event.fn.__name__ == "change":
            # A large preload can still be writing the radio's initial
            # value when the first click arrives. Listen for user input
            # directly, independently of programmatic restore updates.
            event.targets = [(component, "input") for component, _ in event.targets]
        else:
            continue
        event.outputs = list(event.outputs)
        event.fn = localized(event.fn, event.outputs)


def dashboard_guide(kind: str) -> str:
    """Mark only authored text. The translator never scans recorded evidence."""
    from agent_trajviz.i18n import paired_text as pair

    if kind == "insight":
        return f"""<section class="obs-guide obs-session-guide" aria-label="Dashboard guide" data-tv-i18n="" data-tv-i18n-attr="aria-label"
    data-tv-i18n-en="Dashboard guide" data-tv-i18n-zh="面板使用指南">
<h1><svg width="28" height="28" viewBox="0 0 28 28" aria-hidden="true">
<rect width="28" height="28" rx="8" fill="#254edb"/>
<path d="M5 16h4l3-8 4 12 3-8h4" fill="none" stroke="white" stroke-width="2.2" stroke-linejoin="round"/>
</svg>TrajViz Obs</h1>
<a class="obs-guide-charts" href="#obs-summary-chart-guide">{pair("Chart guide", "图表说明")}</a>
<details><summary>{pair("Quick start", "快速入门")}</summary><div class="obs-guide-grid">
<p><strong>{pair("1 · Overview", "1 · 概览")}</strong>{pair(
    "Review issues in Summary. Select Analyze issue with AI to discuss a finding in the sidebar. See Deep Dive for context growth.",
    "在“摘要”中查看问题，选择“AI 深入分析”在侧栏中讨论。在“详细分析”中查看上下文增长情况。")}</p>
<p><strong>{pair("2 · Workflow", "2 · 工作流")}</strong>{pair(
    "Click a step number to jump to its evidence. Switch to Expanded to see each step in full.",
    "点击问题中的步骤编号可跳转到对应证据。切换到展开视图可查看每一步的完整内容。")}</p>
<p><strong>{pair("3 · Comparison", "3 · 对比")}</strong>{pair(
    "Compare runs. Open Patterns for suggested next steps and links to the evidence.",
    "对比不同运行的结果。打开“模式”查看改进建议，点击步骤编号查看证据。")}</p>
</div><p class="obs-model-note">{pair("Use", "使用")} <code class="obs-cli-cmd">/obs analyze</code> {pair("or", "或")} <code class="obs-cli-cmd">/obs fixes</code> {pair(
    "for your host’s configured model. The browser uses the connection in Settings, which defaults to your environment configuration.",
    "调用宿主配置的模型。浏览器使用“设置”中的模型连接，默认读取环境配置。")}</p></details></section>"""
    return f"""<section class="obs-guide" aria-label="Comparison guide" data-tv-i18n="" data-tv-i18n-attr="aria-label"
    data-tv-i18n-en="Comparison guide" data-tv-i18n-zh="轨迹对比指南">
<div class="obs-guide-header"><h1>{pair("Compare trajectories", "轨迹对比")}</h1><p>{pair("Choose a comparison mode below.", "请选择对比方式。")}</p></div>
<details><summary>{pair("How to compare runs", "如何对比运行结果")}</summary><div class="obs-guide-grid">
<p><strong>{pair("1 · Pairwise", "1 · 两条轨迹对比")}</strong>{pair(
    "Load a reference and a compared run. Add a patch to check write recall.", "加载参考轨迹和待对比轨迹。上传补丁可检查写入召回率。")}</p>
<p><strong>{pair("2 · Batch", "2 · 批量对比")}</strong>{pair(
    "Compare multiple pairs with a manifest. Paths resolve within the selected data root.",
    "上传清单可对比多组轨迹。清单中的路径相对于所选的数据根目录。")}</p>
<p><strong>{pair("3 · Before/After", "3 · 前后对比")}</strong>{pair(
    "Load two manifests to see how an intervention changes results.", "加载两份清单，查看调整前后的差异。")}</p>
</div></details></section>"""


_REPORT_SELECTOR = """
<style>
.tv-report {font-family:system-ui,-apple-system,'Segoe UI','Noto Sans SC','PingFang SC',sans-serif;}
.tv-report h1 {overflow-wrap:anywhere;}
.tv-report .tv-md, .tv-report .tv-chart {overflow-x:auto;}
.tv-report .ov-kpi-label[data-help]::after {max-width:min(260px, 100% + 24px);}
.tv-report .ov-kpi-breakdown {max-height:3.8em;padding-right:12px;scrollbar-gutter:stable;scrollbar-width:thin;}
.tv-report .ov-kpi-breakdown::-webkit-scrollbar {width:5px;}
.tv-report .ov-kpi-breakdown-count {flex-shrink:0;font-variant-numeric:tabular-nums;}
.tv-report .agent-cards-grid {display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,300px),1fr));}
.tv-report .agent-card-grid {grid-template-columns:minmax(max-content,1.35fr) repeat(2,minmax(0,1fr));gap:8px 10px;}
.tv-report .agent-kpi-val {white-space:nowrap;overflow-wrap:normal;font-variant-numeric:tabular-nums;font-size:14px;}
#tv-language-selector {display:flex;float:right;align-items:center;gap:8px;}
#tv-language-selector button {color:inherit;background:transparent;border:1px solid transparent;
  border-radius:6px;cursor:pointer;font:inherit;padding:5px 10px;}
#tv-language-selector [aria-pressed=true] {color:var(--ov-accent,#1d4ed8);background:var(--ov-link-hover-bg,#eef2ff);font-weight:700;}
#tv-report-theme-toggle {border:1px solid var(--ov-border,#cbd5e1) !important;font-size:12px;font-weight:600;margin-right:4px;}
@media print {#tv-language-selector {display:none !important;}}
.obs-report-toc {position:sticky;top:0;z-index:20;display:flex;flex-wrap:nowrap;gap:6px;align-items:center;
  overflow-x:auto;max-width:100%;box-sizing:border-box;padding:8px 10px;margin:0 0 14px;
  background:var(--ov-bg,#ffffff);border-bottom:1px solid var(--ov-border,#dce3ef);scrollbar-width:thin;}
.obs-report-toc a {flex:0 0 auto;white-space:nowrap;font-size:12px;font-weight:550;text-decoration:none;
  color:var(--ov-text,#0f172a);padding:4px 9px;border-radius:999px;border:1px solid var(--ov-border,#dce3ef);
  background:var(--ov-card,#f8fafc);}
.obs-report-toc a:hover {border-color:var(--ov-accent,#1d4ed8);color:var(--ov-accent,#1d4ed8);}
.obs-report-toc a:focus-visible {outline:2px solid var(--ov-accent,#2563eb);outline-offset:2px;}
.tv-report .tv-section[id] {scroll-margin-top:64px;}
html.tv-theme-dark .tv-report .insight-step-index {
  background:rgba(59,130,246,0.14) !important; border:1px solid rgba(96,165,250,0.34) !important;
  border-radius:5px; padding:2px 7px !important; }
@media print {.obs-report-toc {display:none !important;}}
</style>
<div id="tv-language-selector" role="group" aria-label="Display &amp; Language / 显示与语言">
  <button type="button" id="tv-report-theme-toggle" aria-pressed="false">☾ 深色</button>
  <button type="button" lang="en" aria-label="English">EN</button> |
  <button type="button" lang="zh-CN" aria-label="简体中文">中</button>
</div>
"""

_REPORT_LANGUAGE = r"""
<script>
(() => {
  // These headers belong to the report. Leave filenames, cells and evidence untouched.
  const headings = '.tv-report-kicker, .tv-section > h2, .tv-section > h3, .tv-md > h2, .tv-md > h3, '
    + '.tv-md th, .tv-md > p > strong, .tv-md > p > em';
  for (const node of document.querySelectorAll(headings)) {
    const key = node.textContent.trim();
    if (!node.childElementCount && Object.hasOwn(window.__tvTranslations, key)) node.dataset.tvI18n = key;
    if (key !== 'Tool calls') continue;
    const suffix = node.nextSibling;
    const match = suffix?.nodeType === 3 && suffix.textContent.trim().match(
      /^\(([0-9]+) total, (?:([0-9.]+)% success|success rate unavailable(?:, ([0-9]+)\/[0-9]+ outcomes recorded)?)\)$/
    );
    if (!match) continue;
    const [, count, rate, observed] = match;
    const text = document.createElement('span');
    text.textContent = suffix.textContent.trim();
    text.dataset.tvI18nArgs = JSON.stringify({count, rate, observed});
    text.dataset.tvI18n = rate ? '({count} total, {rate}% success)' : observed
      ? '({count} total, success rate unavailable, {observed}/{count} outcomes recorded)'
      : '({count} total, success rate unavailable)';
    suffix.replaceWith(document.createTextNode(' '), text);
  }
  const key = 'trajviz-obs-report-language';
  const buttons = document.querySelectorAll('#tv-language-selector button[lang]');
  const themeBtn = document.getElementById('tv-report-theme-toggle');
  const labelThemeBtn = () => {
    if (!themeBtn) return;
    const isDark = document.documentElement.classList.contains('tv-theme-dark');
    const isEn = document.documentElement.lang === 'en';
    themeBtn.textContent = isDark ? (isEn ? '☀ Light' : '☀ 浅色') : (isEn ? '☾ Dark' : '☾ 深色');
    const aria = isDark
      ? (isEn ? 'Switch to light theme' : '切换为浅色主题')
      : (isEn ? 'Switch to dark theme' : '切换为深色主题');
    themeBtn.setAttribute('aria-label', aria);
    themeBtn.title = aria;
    themeBtn.setAttribute('aria-pressed', String(isDark));
  };
  function select(locale) {
    window.tvSetLanguage(locale);
    for (const button of buttons) button.setAttribute('aria-pressed', String(button.lang === locale));
    labelThemeBtn();
  }
  // file: storage can be unavailable. Both controls still work in memory.
  let language = 'zh-CN';
  try { if (localStorage.getItem(key) === 'en') language = 'en'; } catch {}
  select(language);
  for (const button of buttons) button.addEventListener('click', () => {
    select(button.lang);
    try { localStorage.setItem(key, button.lang); } catch {}
  });
  const relayoutReportCharts = (isDark, force = true) => {
    if (!window.Plotly?.relayout) return;
    const mode = isDark ? 'dark' : 'light';
    const bg = isDark ? '#1e293b' : '#ffffff';
    const plotBg = isDark ? '#0f172a' : '#f8fafc';
    const fg = isDark ? '#e2e8f0' : '#0f172a';
    const grid = isDark ? '#334155' : '#e2e8f0';
    for (const gd of document.querySelectorAll('.js-plotly-plot')) {
      if (!gd._fullLayout) continue;
      if (!force && gd.dataset?.obsReportTheme === mode) continue;
      const update = {
        paper_bgcolor: bg, plot_bgcolor: plotBg, 'font.color': fg,
        'legend.font.color': fg, 'hoverlabel.bgcolor': bg, 'hoverlabel.font.color': fg,
      };
      for (const k of Object.keys(gd._fullLayout)) {
        if (/^[xy]axis\d*$/.test(k)) {
          update[k + '.gridcolor'] = grid;
          update[k + '.zerolinecolor'] = grid;
          update[k + '.linecolor'] = grid;
          update[k + '.tickfont.color'] = fg;
          update[k + '.title.font.color'] = fg;
        } else if (/^coloraxis\d*$/.test(k)) {
          update[k + '.colorbar.tickfont.color'] = fg;
          update[k + '.colorbar.title.font.color'] = fg;
        }
      }
      const anns = gd._fullLayout.annotations;
      if (Array.isArray(anns)) {
        anns.forEach((ann, idx) => {
          const c = String(ann?.font?.color || '').toLowerCase();
          if (isDark && ['#64748b', '#475569', '#334155', '#0f172a', '#1e293b', '#000', '#000000', 'black'].includes(c)) {
            update['annotations[' + idx + '].font.color'] = c === '#64748b' ? '#cbd5e1' : '#e2e8f0';
          } else if (!isDark && ['#cbd5e1', '#e2e8f0', '#f8fafc', '#fff', '#ffffff', 'white'].includes(c)) {
            update['annotations[' + idx + '].font.color'] = c === '#cbd5e1' ? '#64748b' : '#0f172a';
          }
        });
      }
      const legendTraces = (gd.data || []).filter(t => t && t.showlegend !== false).length;
      if (legendTraces > 6 && gd._fullLayout.legend?.orientation === 'h' && (gd._fullLayout.legend?.y ?? 0) > 0.95) {
        update['legend.maxheight'] = 96;
        update['margin.t'] = Math.max(130, gd._fullLayout.margin?.t || 0);
      }
      try {
        window.Plotly.relayout(gd, update);
        if (gd.dataset) gd.dataset.obsReportTheme = mode;
      } catch {}
    }
  };
  const applyReportTheme = isDark => {
    document.documentElement.style.colorScheme = isDark ? 'dark' : 'light';
    document.documentElement.classList.toggle('dark', isDark);
    document.documentElement.classList.toggle('tv-theme-dark', isDark);
    document.documentElement.classList.toggle('tv-theme-light', !isDark);
    document.body?.classList.toggle('dark', isDark);
    labelThemeBtn();
    relayoutReportCharts(isDark, true);
  };
  if (themeBtn) {
    themeBtn.addEventListener('click', () => {
      applyReportTheme(!document.documentElement.classList.contains('tv-theme-dark'));
    });
  }
  const polishDarkCharts = () => {
    if (!document.documentElement.classList.contains('tv-theme-dark') || !window.Plotly?.relayout) return;
    relayoutReportCharts(true, false);
  };
  labelThemeBtn();
  polishDarkCharts();
  setTimeout(polishDarkCharts, 400);
})();
</script>
"""


def localize_report(markup: str) -> str:
    """Give the self-contained report the dashboard translator without Gradio or a server."""
    from html import escape

    from agent_trajviz.i18n import paired_text
    from agent_trajviz.i18n.ui import presentation

    translator = translation_head(presentation({})["head"])
    markup = markup.replace("<html lang='en'", "<html lang='zh-CN'", 1)
    markup = markup.replace("<header>", "<header>" + _REPORT_SELECTOR, 1)
    sections = re.findall(r"<section class='tv-section' id='([^']+)'><h2>([^<]+)</h2>", markup)
    if len(sections) >= 2:
        links = "".join(
            f"<a href='#{escape(section_id, quote=True)}' data-tv-i18n='{escape(title, quote=True)}'>{escape(title)}</a>"
            for section_id, title in sections
        )
        toc = (
            "<nav class='obs-report-toc' aria-label='Report sections' data-tv-i18n='' "
            "data-tv-i18n-attr='aria-label' data-tv-i18n-en='Report sections' data-tv-i18n-zh='报告目录'>"
            f"{links}</nav>"
        )
        markup = markup.replace("</header>", "</header>" + toc, 1)
    markup = markup.replace("&middot; generated ", "&middot; " + paired_text("generated", "生成时间") + " ", 1)
    note = "Overview, charts, and Patterns (not a live Gradio session)"
    markup = markup.replace("&middot; " + note, "&middot; " + paired_text(note, "静态报告，含概览、图表和模式"), 1)
    # Install after Plotly renders so the observer skips the initial SVG construction.
    body, close, tail = markup.rpartition("</body>")
    return body + translator + _REPORT_LANGUAGE + close + tail
