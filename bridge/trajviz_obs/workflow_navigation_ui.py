"""Browser controls for stepping through captured Workflow agent calls."""

from .workflow_swimlane import SWIMLANE_CSS, SWIMLANE_JS

NAVIGATION_CSS = SWIMLANE_CSS + """
.obs-workflow-navigation .obs-trace-nav {
  --trace-border: var(--ov-border, #dce3ef);
  --trace-ink: var(--ov-text, #0f172a);
  --trace-muted: var(--ov-muted, #475569);
  --trace-accent: var(--ov-accent, #2551c3);
  --trace-surface: var(--background-fill-primary, #fff);
  --trace-tint: color-mix(in srgb, var(--trace-accent) 9%, var(--trace-surface));
  --trace-soft: color-mix(in srgb, var(--trace-accent) 3%, var(--trace-surface));
  min-width: 0; scroll-margin-top: 64px; border: 1px solid var(--trace-border);
  border-radius: 12px; background: var(--trace-surface); color: var(--trace-ink);
  box-shadow: 0 2px 5px #15264209, 0 6px 20px #19325305;
  --trace-line: color-mix(in srgb, var(--trace-ink) 21%, var(--trace-surface));
  --trace-good: color-mix(in srgb, #009568 75%, var(--trace-ink));
}
.obs-trace-nav [hidden] { display: none; }
.obs-trace-nav .obs-trace-icon, .obs-trace-return .obs-trace-icon {
  flex: none; width: 16px; height: 16px; stroke: currentColor; fill: none;
  stroke-width: 1.8; stroke-linejoin: round; stroke-linecap: round;
}
.obs-trace-nav .obs-trace-icon path { stroke: inherit; fill: none; color: inherit; }
.obs-trace-nav button[data-emphasis="primary"] .obs-trace-icon path { stroke: white; }
.obs-trace-nav button, .obs-trace-nav select {
  min-width: 0; min-height: 34px; max-width: 100%; padding: 6px 10px;
  border: 1px solid var(--trace-border); border-radius: 7px; background: var(--trace-surface);
  color: var(--trace-ink); font: inherit; font-size: .85rem; line-height: 1.4;
}
.obs-trace-nav button {
  display: inline-flex; align-items: center; justify-content: center; gap: 6px;
  font-weight: 550; text-align: left; overflow-wrap: anywhere;
}
.obs-trace-nav button:not(:disabled) { cursor: pointer; }
.obs-trace-nav button > span:not(.obs-step-count, .obs-agent-count, .obs-step-index),
.obs-trace-nav button > .obs-trace-icon, .obs-trace-path > .obs-trace-current {
  color: inherit;
}
.obs-trace-nav button[data-emphasis="primary"] > * { color: white; }
.obs-trace-nav .obs-trace-heading > .obs-trace-icon { color: var(--trace-accent); }
.obs-trace-nav button:disabled { opacity: .55; color: var(--trace-muted); }
.obs-trace-nav button:focus-visible, .obs-trace-nav select:focus-visible {
  outline: 2px solid var(--trace-accent); outline-offset: -2px; z-index: 1;
}
.obs-trace-nav button:not(:disabled):hover, .obs-trace-nav button[aria-pressed="true"] {
  background: var(--trace-tint); border-color: var(--trace-accent); color: var(--trace-accent);
}
.obs-trace-nav button[data-emphasis="primary"] {
  color: white; background: #2454cb; border-color: #2454cb; padding-inline: 14px;
}
.obs-trace-nav button[data-emphasis="primary"]:hover:not(:disabled) {
  background: #193f9f; color: white; border-color: #193f9f;
}
.obs-trace-nav button[data-emphasis="primary"]:focus-visible { outline-color: white; outline-offset: -4px; }
.obs-trace-header, .obs-trace-heading, .obs-trace-path, .obs-trace-toolbar, .obs-trace-actions, .obs-trace-targets {
  display: flex; align-items: center; flex-wrap: wrap; gap: 7px; min-width: 0;
}
.obs-trace-header {
  min-height: 56px; padding: 11px 16px; gap: 8px 17px; border-bottom: 1px solid var(--trace-border);
}
.obs-trace-heading h3 { margin: 0; color: var(--trace-ink); font-size: 1rem; font-weight: 680; line-height: 1.5; }
.obs-trace-heading .obs-trace-icon { width: 20px; height: 20px; }
.obs-trace-path {
  flex: 1 1 auto; font-size: .84rem; padding-left: 16px; border-left: 1px solid var(--trace-border);
}
.obs-trace-nav .obs-trace-path button {
  min-height: 28px; border: 0; padding: 2px 3px; color: var(--trace-accent); font-weight: 500;
}
.obs-trace-current { font-weight: 640; overflow-wrap: anywhere; }
.obs-trace-muted, .obs-trace-status { color: var(--trace-muted); font-size: .8rem; }
.obs-trace-status { font-variant-numeric: tabular-nums; margin-left: auto; overflow-wrap: anywhere; }
.obs-trace-body { display: flex; min-width: 0; }
.obs-trace-agents, .obs-trace-steps, .obs-trace-preview {
  overflow-y: auto; min-width: 0; max-height: 288px; scrollbar-width: thin; padding: 0 10px 12px;
}
.obs-trace-agents {
  flex: 0 0 clamp(226px, 26%, 310px); background: var(--trace-soft); border-right: 1px solid var(--trace-border);
}
.obs-trace-body:has([data-field="chooseStep"]) .obs-trace-agents { max-height: 345px; }
.obs-trace-content {
  display: grid; flex: 1; min-width: 0; grid-template-columns: minmax(0,1.08fr) minmax(0,1fr);
  align-content: stretch;
}
.obs-trace-nav .obs-trace-section {
  display: flex; align-items: center; justify-content: space-between; padding: 0 9px;
  position: sticky; top: 0; z-index: 2; color: var(--trace-muted); background: var(--trace-surface);
  font-size: .8rem; font-weight: 600; min-height: 42px;
}
.obs-trace-nav .obs-trace-agents .obs-trace-section { background: var(--trace-soft); }
.obs-trace-nav .obs-trace-section > span { color: inherit; font-weight: 500; }
.obs-trace-agents ul, .obs-trace-agents li { list-style: none; padding: 0; margin: 0; }
.obs-trace-agents ul ul { padding-left: 21px; }
.obs-trace-agents ul ul li { position: relative; }
.obs-trace-agents ul ul li::before, .obs-trace-agents ul ul li::after {
  content: ""; position: absolute; left: 0; border-left: 1px solid var(--trace-line);
}
.obs-trace-agents ul ul li::before {
  top: 0; height: 22px; width: 11px; border-bottom: 1px solid var(--trace-line); border-bottom-left-radius: 6px;
}
.obs-trace-agents ul ul li:not(:last-child)::after { top: 0; bottom: 0; }
.obs-trace-nav button.obs-agent-row, .obs-trace-nav button.obs-step-row {
  justify-content: flex-start; gap: 9px; border-color: transparent; width: 100%; background: transparent;
  min-height: 45px; padding: 7px 8px; font-weight: 500;
}
.obs-trace-agents ul ul .obs-agent-row { margin-left: 11px; width: calc(100% - 11px); }
.obs-agent-name, .obs-step-name { flex: 1; min-width: 0; }
.obs-agent-name, .obs-step-summary { display: block; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.obs-agent-count, .obs-step-count {
  margin-left: auto; flex: none; font-variant-numeric: tabular-nums;
  font-size: .77rem; color: var(--trace-muted); font-weight: 500;
}
.obs-trace-nav .obs-agent-count { min-width: 1.6em; text-align: center; }
.obs-trace-agents ul ul ul ul ul { padding-left: 0; }
.obs-trace-agents ul ul ul ul ul li::before, .obs-trace-agents ul ul ul ul ul li::after { display: none; }
.obs-trace-agents ul ul ul ul ul .obs-agent-row { margin-left: 0; width: 100%; }
.obs-trace-nav button[aria-current] {
  background: var(--trace-tint); color: var(--trace-accent); font-weight: 620;
}
.obs-trace-nav button[aria-current] .obs-agent-count { color: inherit; }
.obs-trace-nav .obs-agent-avatar[data-color="main"] { --identity: var(--trace-accent); }
.obs-trace-nav .obs-agent-avatar[data-color="0"] { --identity: color-mix(in srgb, #0a9e95 72%, var(--trace-ink)); }
.obs-trace-nav .obs-agent-avatar[data-color="1"] { --identity: color-mix(in srgb, #8651e2 82%, var(--trace-ink)); }
.obs-trace-nav .obs-agent-avatar[data-color="2"] { --identity: color-mix(in srgb, #db790a 81%, var(--trace-ink)); }
.obs-trace-nav .obs-agent-avatar[data-color="3"] { --identity: color-mix(in srgb, #d44483 79%, var(--trace-ink)); }
.obs-trace-nav .obs-agent-avatar {
  display: inline-grid; place-items: center; flex: none; width: 26px; height: 26px; border-radius: 8px;
  background: color-mix(in srgb, var(--identity) 12%, var(--trace-surface));
}
.obs-trace-nav .obs-agent-avatar > .obs-trace-icon { color: var(--identity); width: 17px; height: 17px; }
.obs-trace-nav .obs-trace-steps { padding-inline: 11px; }
.obs-trace-nav .obs-agent-name {
  white-space: normal; display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical;
}
.obs-trace-nav button.obs-step-row { position: relative; min-height: 58px; gap: 12px; }
.obs-trace-nav .obs-step-row .obs-step-summary { color: inherit; }
.obs-trace-nav .obs-step-meta {
  display: block; margin-top: 2px; font-size: .76rem; color: var(--trace-muted); font-weight: 450;
}
.obs-trace-nav .obs-step-index {
  display: inline-grid; place-items: center; position: relative; flex: none; min-width: 37px; height: 24px;
  padding: 0 5px; font: 600 .77rem/1.5 ui-monospace, SFMono-Regular, monospace;
  border: 1px solid var(--trace-border); border-radius: 7px; color: var(--trace-muted);
  background: var(--trace-surface);
}
.obs-step-row:not(:last-child) .obs-step-index::after, .obs-step-row:not(:first-of-type) .obs-step-index::before {
  content: ""; position: absolute; left: 50%; height: 18px; width: 1px; background: var(--trace-line);
}
.obs-step-index::after { top: 100%; }
.obs-step-index::before { bottom: 100%; }
.obs-trace-nav .obs-step-row[aria-current] .obs-step-index {
  color: #fff; background: #2855ce; border-color: #2855ce;
}
.obs-trace-nav .obs-trace-preview {
  border-left: 1px solid var(--trace-border); padding-inline: 17px; min-height: 251px; overflow-wrap: anywhere;
  scroll-padding-block-start: 42px;
}
.obs-trace-nav .obs-trace-preview .obs-trace-section { color: var(--trace-accent); padding: 0; font-size: .85rem; }
.obs-trace-nav .obs-trace-preview [data-control="mark"] {
  font-size: .79rem; padding: 3px 6px; min-height: 30px; border-color: transparent; color: var(--trace-muted);
}
.obs-trace-nav .obs-trace-preview [aria-pressed="true"] { color: var(--trace-accent); }
.obs-trace-nav .obs-trace-summary {
  font-size: .98rem; line-height: 1.4; font-weight: 610; color: var(--trace-ink); margin: 0 0 9px;
}
.obs-trace-nav .obs-tool-list, .obs-trace-nav .obs-trace-links { display: grid; gap: 6px; }
.obs-trace-nav .obs-tool-preview, .obs-trace-nav .obs-trace-note, .obs-trace-links > span {
  display: flex; align-items: center; gap: 6px; font-size: .8rem; color: var(--trace-muted);
}
.obs-trace-nav .obs-tool-preview > span { color: inherit; }
.obs-trace-nav .obs-tool-preview .obs-tool-state, .obs-trace-nav .obs-trace-return > span:last-child {
  display: inline-flex; gap: 3px; align-items: center; font-size: .76rem; font-weight: 550;
  padding: 2px 7px; border-radius: 6px; background: var(--trace-soft);
}
.obs-trace-nav .obs-tool-state .obs-trace-icon, .obs-trace-nav .obs-trace-return .obs-trace-icon { width: 14px; }
.obs-trace-nav .obs-tool-state[data-status="completed"], .obs-trace-nav .obs-trace-return > span:last-child {
  color: var(--trace-good); background: color-mix(in srgb, #14ac7b 10%, var(--trace-surface));
}
.obs-trace-nav .obs-tool-state[data-status="error"] { color: color-mix(in srgb, #e03838 72%, var(--trace-ink)); }
.obs-trace-nav .obs-trace-note { margin: 11px 0 0; line-height: 1.45; }
.obs-trace-nav .obs-trace-links { margin-top: 13px; }
.obs-trace-nav .obs-trace-links > span { font-weight: 560; }
.obs-trace-nav .obs-trace-links button {
  justify-content: flex-start; padding: 5px 9px; gap: 9px; min-height: 38px;
}
.obs-trace-nav .obs-trace-links button > :last-child:not(:first-child) { margin-left: auto; }
.obs-trace-nav .obs-trace-links .obs-agent-avatar { height: 24px; width: 24px; }
.obs-trace-nav .obs-trace-links .obs-trace-return { border-color: var(--trace-good); }
.obs-trace-toolbar { gap: 8px 10px; border-top: 1px solid var(--trace-border); padding: 11px 16px; }
.obs-trace-actions:last-child { margin-left: auto; }
.obs-trace-bookmarks:empty, .obs-trace-targets:empty { display: none; }
.obs-trace-nav .obs-trace-actions [data-control="out"]:enabled { color: var(--trace-accent); }
.obs-trace-nav .obs-trace-actions [data-control="marked"] { border-color: transparent; color: var(--trace-accent); }
.obs-trace-targets, .obs-trace-notice { grid-column: 1 / -1; }
.obs-trace-targets { gap: 8px 12px; padding: 9px 14px; border-bottom: 1px solid var(--trace-border); }
.obs-trace-targets:has([data-field="chooseAgent"]:only-child) { display: none; }
.obs-trace-field {
  display: flex; align-items: center; flex: 1 1 240px; gap: 9px; min-width: 0;
  color: var(--trace-muted); font-size: .81rem; font-weight: 600;
}
.obs-trace-preview .obs-trace-field { flex-wrap: wrap; margin-top: 12px; gap: 4px; }
.obs-trace-nav .obs-trace-field > span { flex: none; color: inherit; }
.obs-trace-field[data-field="chooseAgent"] { display: none; }
.obs-trace-nav select { width: 100%; appearance: auto; font-weight: 400; }
.obs-trace-nav .obs-trace-notice { margin: 0; padding: 10px 14px; overflow-wrap: anywhere; font-size: .81rem; }
.obs-trace-nav .obs-trace-empty { display: flex; flex-direction: column; }
.obs-trace-empty .obs-trace-actions { padding: 10px 14px; }
.obs-content-medium .obs-trace-agents { flex-basis: 29%; }
.obs-content-medium .obs-trace-agents ul ul { padding-left: 11px; }
.obs-content-medium .obs-trace-nav .obs-trace-content { grid-template-columns: minmax(0,.92fr) minmax(0,1fr); }
.obs-content-medium .obs-trace-nav .obs-trace-preview { padding-inline: 10px; }
.obs-content-medium .obs-trace-nav .obs-trace-path { order: 3; flex-basis: 100%; border: 0; padding: 0; }
.obs-content-medium .obs-trace-nav .obs-trace-header { gap: 4px 10px; padding: 10px; }
.obs-content-medium .obs-trace-nav .obs-trace-field { flex-wrap: wrap; gap: 3px; }
.obs-content-narrow .obs-trace-agents { display: none; }
.obs-content-narrow .obs-trace-targets:has([data-field="chooseAgent"]:only-child),
.obs-content-narrow .obs-trace-field[data-field="chooseAgent"] { display: flex; }
.obs-content-narrow .obs-trace-nav .obs-trace-content { grid-template-columns: minmax(0,1fr); }
.obs-content-narrow .obs-trace-nav .obs-trace-steps { max-height: 235px; padding-bottom: 5px; }
.obs-content-narrow .obs-trace-nav .obs-trace-preview { border: 0; border-top: 1px solid var(--trace-border); min-height: 0; }
.obs-content-narrow .obs-trace-nav .obs-trace-toolbar { padding: 10px; }
.obs-content-narrow .obs-trace-actions:first-child { width: 100%; }
.obs-content-narrow .obs-trace-actions:first-child button { flex: 1 0 auto; }
.obs-content-narrow .obs-trace-nav .obs-trace-actions:last-child { width: 100%; }
.obs-content-narrow .obs-trace-nav .obs-trace-actions:last-child button { flex: 1; }

.obs-trace-nav .obs-trace-links .obs-step-meta { display: block; margin-top: 2px; color: var(--trace-muted); font-size: .79rem; font-weight: 400; }
.obs-trace-nav .obs-trace-links .obs-trace-return > span:last-child { color: var(--trace-good); }
.obs-trace-nav .obs-step-row .obs-step-meta { white-space: nowrap; text-overflow: ellipsis; overflow: hidden; }
.obs-trace-nav .obs-trace-path .obs-trace-icon { width: 14px; height: 14px; }
.obs-content-medium .obs-trace-nav .obs-trace-return { flex-wrap: wrap; }
.obs-content-medium .obs-trace-nav .obs-agent-row { padding-inline: 4px; gap: 6px; }
.obs-content-medium:not(.obs-content-narrow) .obs-trace-nav .obs-step-summary {
  white-space: normal; display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical;
}
.obs-content-narrow .obs-trace-nav .obs-trace-path:has(.obs-trace-current:only-child) { display: none; }
.obs-content-medium .obs-trace-nav .obs-trace-agents { padding-inline: 5px; }
.obs-trace-nav .obs-trace-links button > span:not(.obs-agent-avatar) { min-width: 0; }
.gradio-container:has(.obs-trace-nav[data-agent-only]) #wf-detail-content { display: none; }
#wf-detail-content .dp-header[tabindex="-1"] { scroll-margin-top: 64px; }
#wf-detail-content .dp-header:focus-visible {
  outline: 2px solid var(--ov-accent, #1d4ed8); outline-offset: 3px;
}
#wf-detail-content .obs-trace-back {
  min-height: 32px; margin-inline-start: auto; padding: 3px 7px;
  border: 1px solid currentColor; border-radius: 6px;
  color: inherit; background: transparent; font: inherit; cursor: pointer;
}
#wf-detail-content .obs-trace-back:focus-visible { outline: 2px solid currentColor; outline-offset: 2px; }
.obs-trace-call-returned {
  outline: 2px solid var(--ov-accent, #1d4ed8); outline-offset: 2px;
}
@media (max-width: 768px) {
  .obs-trace-nav button, .obs-trace-nav select { min-height: 40px; }
}
"""

NAVIGATION_JS = r"""(root) => {
  const document = root.ownerDocument;
  const browser = document.defaultView;
  const labels = {
    title: ["Trace navigation", "轨迹导航"],
    main: ["Main agent", "主智能体"],
    subagent: ["Sub-agent", "子智能体"],
    previous: ["Previous", "上一步"],
    over: ["Step over", "单步跳过"],
    into: ["Step into", "单步进入"],
    out: ["Step out", "单步退出"],
    inspect: ["Inspect step", "查看步骤"],
    mark: ["Mark step", "标记步骤"],
    clear: ["Clear mark", "清除标记"],
    marked: ["Go to mark", "跳转到标记"],
    agents: ["Agents", "智能体"],
    steps: ["Steps", "步骤"],
    calledFrom: ["Called from", "上级委派"],
    timeline: ["Step timeline", "步骤时间线"],
    singleCall: ["Delegation", "委派"],
    completed: ["Tool finished", "工具执行结束"],
    error: ["Error", "出错"],
    running: ["Running", "运行中"],
    pending: ["Pending", "等待中"],
    unknown: ["Status unknown", "状态未知"],
    moreTools: ["{count} more in step details", "另有 {count} 次调用，可查看步骤详情"],
    shared: ["This list includes steps from all calls to this agent.", "列表包含此智能体历次调用的步骤。"],
    stepsInView: ["Visible assistant steps", "可见助手步骤"],
    tool: ["Tool call", "工具调用"],
    tools: ["Tool calls", "工具调用"],
    parallel: ["Delegations", "委派调用"],
    response: ["Assistant response", "助手回复"],
    chooseAgent: ["Agent", "智能体"],
    chooseStep: ["Select a step", "选择步骤"],
    chooseCaller: ["Return to call", "返回委派调用"],
    selectTarget: ["Select…", "请选择…"],
    stepping: ["Step controls", "单步操作"],
    inspection: ["Inspect evidence", "查看证据"],
    back: ["Back to trace navigation", "返回轨迹导航"],
    bookmarks: ["Step mark", "步骤标记"],
    callPath: ["Agent call path", "智能体调用路径"],
    unavailable: ["Child steps unavailable", "子智能体步骤不可用"],
    unconfirmed: ["Delegation unconfirmed", "委派关系未确认"],
    ambiguous: ["Delegation ambiguous", "委派关系有歧义"],
    missingCaller: ["Caller unavailable in this view", "此视图中无法查看调用方"],
    uncertainCaller: ["Some callers could not be confirmed", "部分调用方尚未确认"],
    request: ["Captured request", "已捕获的请求"],
    call: ["Call", "调用"],
    returned: ["Returned to delegation", "已返回委派调用"],
    chooseAssistantStep: [
      "Choose an assistant step to use trace navigation",
      "请选择一个智能体步骤以使用轨迹导航"
    ],
    noAssistantSteps: ["This agent has no recorded assistant steps.", "此智能体没有已记录的助手步骤。"],
    noVisibleSteps: ["No steps in this view", "当前视图中无步骤"],
    noRecordedSteps: ["This agent has no recorded steps.", "此智能体没有已记录的步骤。"],
    oneStepBeyondLimit: [
      "One recorded step for this agent is outside the Workflow step limit.",
      "此智能体有一条已记录的步骤超出工作流显示上限。"
    ],
    outsideStepLimit: [
      "{count} recorded steps for this agent are outside the Workflow step limit.",
      "此智能体有 {count} 条已记录的步骤超出工作流显示上限。"
    ],
    step: ["Step", "步骤"],
    position: ["{current} of {total} in this agent", "本智能体第 {current} / {total} 步"]
  };
  const icons = {
    graph: "M6 8v8m3-11h4a5 5 0 0 1 5 5v6M3 5a3 3 0 1 0 6 0 3 3 0 1 0-6 0M3 19a3 3 0 1 0 6 0 3 3 0 1 0-6 0M15 19a3 3 0 1 0 6 0 3 3 0 1 0-6 0",
    main: "M3 7l9-5 9 5-9 5-9-5Zm0 5 9 5 9-5M3 17l9 5 9-5",
    agent: "M12 3v3M4 8q0-2 2-2h12q2 0 2 2v10q0 2-2 2H6q-2 0-2-2ZM2 11v4m20-4v4M9 11v3m6-3v3",
    previous: "M20 12H4m7-7-7 7 7 7",
    over: "M4 12h16m-7-7 7 7-7 7",
    into: "M5 4v8a4 4 0 0 0 4 4h11m-5-5 5 5-5 5",
    out: "M19 20v-8a4 4 0 0 0-4-4H4m5-5-5 5 5 5",
    inspect: "M17 10a7 7 0 1 1-14 0 7 7 0 1 1 14 0Zm-2 5 6 6",
    mark: "M6 3h12v18l-6-4-6 4z",
    request: "M8 5h-5v15h15v-5M11 13 21 3m-8 0h8v8",
    check: "m5 12 4 4L19 6",
    terminal: "M4 5l7 7-7 7m9 0h7",
    response: "M5 5h14a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H9l-5 3V7a2 2 0 0 1 1-2Zm4 5h7m-7 4h4",
    arrow: "m9 6 6 6-6 6",
    info: "M12 11v5m0-9v.1M22 12a10 10 0 1 1-20 0 10 10 0 0 1 20 0",
  };
  function glyph(name) {
    const namespace = "http://www.w3.org/2000/svg";
    const icon = document.createElementNS(namespace, "svg");
    const line = document.createElementNS(namespace, "path");
    icon.setAttribute("class", "obs-trace-icon");
    icon.setAttribute("aria-hidden", "true");
    icon.setAttribute("viewBox", "0 0 24 24");
    line.setAttribute("d", icons[name]);
    icon.append(line);
    return icon;
  }
  const local = key => labels[key][document.documentElement.lang.startsWith("zh") ? 1 : 0];
  const element = (tag, text, className) => {
    const node = document.createElement(tag);
    if (text) node.textContent = text;
    if (className) node.className = className;
    return node;
  };

  let template = null;
  let payload = null;
  let panel = null;
  let trace = null;
  let indexById = new Map();
  let index = null;
  let agentOnly = null;
  let untrackedIndex = null;
  let path = [];
  let mark = null;
  let returnedCall = null;
  let queued = false;

  const recordAt = position => trace?.steps[position] ?? trace?.user_steps?.[position];
  const current = () => trace?.steps[index];
  const currentSession = () => recordAt(index)?.session ?? agentOnly;
  const firstVisibleStep = frame => frame.steps[0] ?? frame.users[0];
  const baseSessionLabel = session => {
    if (session === trace.root) return local("main");
    const label = trace.sessions[session].label;
    return label && label !== session ? label : local("subagent");
  };
  const stepNumber = position => local("step") + " #" + position;
  function stepSummary(step) {
    const count = step.children.length;
    const kind = count ? local(count === 1 ? "singleCall" : "parallel")
      : step.tool_count ? local(step.tool_count === 1 ? "tool" : "tools") : local("response");
    const detail = count ? kind + " · " + count
      : (step.tools?.[0]?.name || kind) + (step.tool_count > 1 ? " +" + (step.tool_count - 1) : "");
    const preview = step.label || (count === 1 && step.children[0].label) || detail;
    return {preview, detail};
  }

  const stepLabel = position => {
    const step = trace.steps[position];
    return stepNumber(position) + (step ? " · " + stepSummary(step).preview : "");
  };
  const hashIndex = () => {
    const match = browser.location.hash.match(/^#step-(\d+)$/);
    return match ? Number(match[1]) : null;
  };

  function callerEdge(child, caller) {
    const parent = trace.steps[caller.step];
    if (!parent?.children.some(link => link.session === child && link.call === caller.call)) return null;
    return {step: parent.id, child, call: caller.call};
  }

  // Use the same call number in the parent, the picker, the path and the return control.
  function callSuffix(parent, link) {
    if (!link?.session || !parent.children.some(other =>
      other !== link && other.session === link.session)) return "";
    return " · " + local("call") + " " + (parent.children.indexOf(link) + 1);
  }

  function edgeSuffix(edge) {
    const parent = trace.steps[indexById.get(edge.step)];
    return callSuffix(parent, parent.children.find(link =>
      link.session === edge.child && link.call === edge.call));
  }

  function samePath(left, right) {
    return left.length === right.length && left.every((edge, i) =>
      edge.step === right[i].step && edge.child === right[i].child && edge.call === right[i].call);
  }

  function knownPath(session) {
    const edges = [];
    const seen = new Set();
    while (session !== trace.root && !seen.has(session)) {
      seen.add(session);
      const frame = trace.sessions[session];
      const callers = frame?.callers;
      if (frame?.uncertain_caller || callers?.length !== 1) break;
      const edge = callerEdge(session, callers[0]);
      if (!edge) break;
      const parent = trace.steps[callers[0].step].session;
      if (seen.has(parent)) break;
      edges.unshift(edge);
      session = parent;
    }
    return edges;
  }

  function restorePath(session, saved) {
    const edges = [];
    const seen = new Set([session]);
    for (const edge of Array.isArray(saved) ? [...saved].reverse() : []) {
      const parent = trace.steps[indexById.get(edge?.step)];
      if (edge?.child !== session || !parent || seen.has(parent.session)
          || !parent.children.some(link => link.session === session && link.call === edge.call)) break;
      edges.unshift(edge);
      session = parent.session;
      seen.add(session);
    }
    return knownPath(session).concat(edges);
  }

  // Direct lane and breakpoint jumps can skip several nested steps. Keep
  // an explicit caller only when the target is on that confirmed branch.
  function pathForJump(session) {
    if (session === currentSession()) return path;
    if (!path.length) return [];
    const tail = knownPath(session);
    const ancestor = tail.length ? trace.steps[indexById.get(tail[0].step)].session : session;
    const prefix = path.findIndex(edge => edge.child === ancestor);
    return prefix < 0 ? tail : path.slice(0, prefix + 1).concat(tail);
  }

  function select(position, savedPath) {
    const step = recordAt(position);
    if (!step) return false;
    const next = restorePath(step.session, savedPath ?? pathForJump(step.session));
    if (recordAt(index)?.id !== step.id || !samePath(path, next)) returnedCall = null;
    path = next;
    index = position;
    agentOnly = untrackedIndex = null;
    return true;
  }

  function selectAgentWithoutStep(session, savedPath) {
    path = restorePath(session, savedPath);
    index = untrackedIndex = returnedCall = null;
    agentOnly = session;
  }

  function remember() {
    const step = recordAt(index);
    if (!step || hashIndex() !== index || browser.history.state?.tvTab !== "Workflow") return;
    const state = browser.history.state;
    const location = {root: trace.root, step: step.id, path, returnedCall};
    if (JSON.stringify(state.obsTraceLocation) !== JSON.stringify(location)) {
      browser.history.replaceState({...state, obsTraceLocation: location}, "");
    }
  }

  function validReturn(step, call) {
    return call && step?.children.some(link => link.session && link.call === call) ? call : null;
  }

  function chooseCaller(sessionId, caller) {
    // Only the form uses an ordinal. Nested navigation, marks and history need the exact call.
    const edge = caller && callerEdge(sessionId, caller);
    path = restorePath(sessionId, edge ? [{...edge, chosen: true}] : []);
    remember();
    render();
  }

  function openStep(position, targetPath, options, call) {
    if (typeof browser.tvGotoWorkflowStep !== "function" || !select(position, targetPath)) return;
    if (call !== undefined) returnedCall = validReturn(current(), call);
    browser.tvGotoWorkflowStep(position, options ?? {navigatorAction: "step"});
    remember();
    render();
  }

  function openAgent(session, targetPath) {
    const target = firstVisibleStep(trace.sessions[session]);
    if (Number.isInteger(target)) {
      openStep(target, targetPath);
    } else {
      selectAgentWithoutStep(session, targetPath);
      render();
    }
  }

  function openRequest(id) {
    if ((hashIndex() !== index || browser.history.state?.tvTab !== "Workflow")
        && typeof browser.tvWorkflowStepUrl === "function") {
      browser.history.pushState({tvTab: "Workflow"}, "", browser.tvWorkflowStepUrl(index));
    }
    remember();
    browser.tvOpenWorkflowPromptRequest(id);
  }

  function synchronize(position, saved) {
    const native = Number.isInteger(position) ? position : hashIndex();
    if (native === null || !trace) return;
    const step = recordAt(native);
    if (!step) {
      if (untrackedIndex !== native && root.querySelector("#wf-card-" + native + ".wf-active")) {
        index = agentOnly = returnedCall = null;
        untrackedIndex = native;
        path = [];
        render();
      }
      return;
    }
    const context = saved?.root === trace.root && saved.step === step.id ? saved.path : undefined;
    select(native, context);
    if (context) returnedCall = validReturn(current(), saved.returnedCall);
    remember();
    render();
  }

  function updateStepDetails() {
    root.querySelector(".obs-trace-call-returned")?.classList.remove("obs-trace-call-returned");
    const step = current();
    const activeCard = root.querySelector(".wf-card.wf-active");
    if (!recordAt(index) || Number(activeCard?.dataset.stepIdx) !== index) return;

    const detail = root.querySelector("#wf-detail-content .dp-header");
    if (detail) {
      let back = detail.querySelector(".obs-trace-back");
      if (!back) {
        back = element("button", "", "obs-trace-back");
        back.type = "button";
        back.onclick = () => {
          panel?.scrollIntoView({block: "start"});
          panel?.querySelector('[data-control="inspect"]')?.focus({preventScroll: true});
        };
        detail.append(back);
      }
      back.textContent = local("back");
    }
    if (!step || !returnedCall) return;

    const toolPanels = [...root.querySelectorAll("#wf-detail-content .dp-section-tool, "
      + "#wf-detail-content .dp-section-tool-error")];
    const toolId = section => {
      // The native renderer leaves the tool ID unlabeled and puts it first in the metadata.
      const first = section.querySelector(".dp-tool-meta")?.firstChild;
      return first?.nodeName === "CODE" ? first.textContent : null;
    };
    const matches = toolPanels.filter(section => toolId(section) === returnedCall);
    if (matches.length === 1) matches[0].classList.add("obs-trace-call-returned");

    const ordinal = step.children.find(link => link.call === returnedCall)?.tool_ordinal;
    if (!matches.length && Number.isInteger(ordinal) && ordinal >= 0 && ordinal < toolPanels.length
        && toolPanels.length === step.tool_count && !toolId(toolPanels[ordinal])) {
      toolPanels[ordinal].classList.add("obs-trace-call-returned");
    }
  }

  function avatar(id, agentNumbers) {
    const badge = element("span", "", "obs-agent-avatar");
    badge.dataset.color = id === trace.root ? "main" : String((agentNumbers.get(id) - 2) % 4);
    badge.append(glyph(id === trace.root ? "main" : "agent"));
    return badge;
  }

  // Native ownership determines grouping. Only callerEdge can identify a particular call.
  function renderAgents(agents, sessionLabel, agentNumbers, jumpAvailable) {
    const rail = panel.querySelector(".obs-trace-agents");
    rail.hidden = agents.length < 2;
    if (rail.hidden) return;
    const scroll = rail.scrollTop;
    const lists = new Map();
    const group = element("ul");
    rail.setAttribute("aria-label", local("agents"));
    const heading = element("div", local("agents"), "obs-trace-section");
    const count = element("span", local("steps"));
    count.title = local("stepsInView");
    heading.append(count);
    agents.forEach(([id, frame], offset) => {
      const item = element("li");
      const row = element("button", "", "obs-agent-row");
      row.type = "button";
      row.dataset.control = "agent-" + offset;
      row.disabled = !jumpAvailable && Number.isInteger(firstVisibleStep(frame));
      const title = sessionLabel(id);
      row.title = title;
      if (id === currentSession()) row.setAttribute("aria-current", "true");
      const tally = element("span", String(frame.steps.length), "obs-agent-count");
      tally.setAttribute("aria-hidden", "true");
      row.setAttribute("aria-label", title + " · " + local("stepsInView") + " " + frame.steps.length);
      row.append(avatar(id, agentNumbers), element("span", title, "obs-agent-name"), tally);
      row.onclick = () => {
        if (id !== currentSession()) openAgent(id, []);
      };
      item.append(row);
      lists.set(id, item);
    });
    for (const [id, frame] of agents) {
      const parent = lists.get(frame.parent);
      if (!parent) {
        group.append(lists.get(id));
        continue;
      }
      if (parent.lastElementChild.tagName !== "UL") parent.append(element("ul"));
      parent.lastElementChild.append(lists.get(id));
    }
    rail.replaceChildren(heading, group);
    rail.scrollTop = scroll;
    // The rail survives rerenders. Bind listeners to the new tree so old rows can be collected.
    bindRowKeys(group, rail);
  }

  function bindRowKeys(list, scroller = list) {
    const controls = [...list.querySelectorAll("button:not(:disabled)")];
    const selected = controls.find(row => row.hasAttribute("aria-current")) ?? controls[0];
    for (const row of controls) row.tabIndex = row === selected ? 0 : -1;
    let tabStop = selected;
    const setTabStop = row => {
      if (!row || row === tabStop) return;
      if (tabStop) tabStop.tabIndex = -1;
      row.tabIndex = 0;
      tabStop = row;
    };
    list.addEventListener("focusin", event => setTabStop(event.target.closest("button")));
    list.onkeydown = event => {
      const row = event.target.closest("button");
      const index = controls.indexOf(row);
      if (index < 0) return;
      const target = {ArrowDown: index + 1, ArrowUp: index - 1, Home: 0, End: controls.length - 1}[event.key];
      if (target === undefined) return;
      event.preventDefault();
      const next = controls[Math.max(0, Math.min(target, controls.length - 1))];
      setTabStop(next);
      next.focus({preventScroll: true});
      revealRow(scroller, next);
    };
    if (selected) browser.requestAnimationFrame(() => {
      if (tabStop?.isConnected) revealRow(scroller, tabStop);
    });
  }

  function revealRow(list, row) {
    const bounds = list.getBoundingClientRect();
    const start = list.querySelector(".obs-trace-section")?.getBoundingClientRect().bottom ?? bounds.top;
    const box = row.getBoundingClientRect();
    list.scrollTop += box.top < start ? box.top - start : Math.max(0, box.bottom - bounds.bottom);
  }

  function stepList(steps, jumpAvailable, markedHere) {
    const list = element("div", "", "obs-trace-steps");
    list.setAttribute("role", "group");
    list.setAttribute("aria-label", local("chooseStep"));
    const heading = element("div", local("timeline"), "obs-trace-section");
    heading.append(element("span", String(steps.length), "obs-step-count"));
    list.append(heading);
    for (const value of steps) {
      const step = trace.steps[value];
      const row = element("button", "", "obs-step-row");
      row.type = "button";
      row.dataset.control = "step-" + value;
      row.disabled = !jumpAvailable;
      row.onclick = () => openStep(value);
      if (value === index) row.setAttribute("aria-current", "step");
      const {preview, detail} = stepSummary(step);
      const label = element("span", "", "obs-step-name");
      label.append(element("span", preview, "obs-step-summary"));
      if (preview !== detail) label.append(element("span", detail, "obs-step-meta"));
      row.title = stepNumber(value) + " · " + preview;
      row.append(element("span", "#" + value, "obs-step-index"), label);
      if (mark?.step === step.id && (value === index ? markedHere : samePath(mark.path, path))) {
        row.append(glyph("mark"));
      }
      list.append(row);
    }
    bindRowKeys(list);
    return list;
  }

  function button(text, action, enabled = true, id) {
    const control = element("button");
    if (icons[id]) control.append(glyph(id));
    if (id.startsWith("request-")) control.append(glyph("request"));
    control.append(element("span", text));
    control.type = "button";
    control.dataset.control = id;
    control.disabled = !enabled;
    control.addEventListener("click", action);
    return control;
  }

""" + SWIMLANE_JS + r"""
  function showToolPreviews(preview, step) {
    const tools = step.tools ?? [];
    if (!tools.length) return;
    const calls = element("div", "", "obs-tool-list");
    const groups = new Map();
    for (const tool of tools) {
      const key = JSON.stringify([tool.name, tool.status]);
      const group = groups.get(key) ?? {tool, count: 0};
      group.count++;
      groups.set(key, group);
    }
    for (const {tool, count} of groups.values()) {
      const name = tool.name || local("tool");
      const row = element("div", "", "obs-tool-preview");
      row.append(glyph("terminal"), element("span", name + (count > 1 ? " × " + count : "")));
      const state = element("span", local(tool.status), "obs-tool-state");
      state.dataset.status = tool.status;
      if (tool.status === "completed") state.prepend(glyph("check"));
      row.append(state);
      calls.append(row);
    }
    if (step.tool_count > tools.length) {
      calls.append(element("span", local("moreTools").replace("{count}", step.tool_count - tools.length),
        "obs-trace-muted"));
    }
    preview.append(calls);
  }

  // Keep each call identity with its action, including repeated calls to one session.
  function showDelegations(preview, step, sessionLabel, agentNumbers, jumpAvailable) {
    const links = element("div", "", "obs-trace-links");
    const heading = element("span", local("into"), "obs-trace-muted");
    heading.prepend(glyph("into"));
    links.append(heading);
    const children = step.children;
    children.forEach((child, offset) => {
      const name = child.session ? sessionLabel(child.session) : child.label || local("subagent");
      const suffix = child.session ? callSuffix(step, child)
        : children.some(other => other !== child && other.label === name)
          ? " · " + local("call") + " " + (offset + 1) : "";
      const reason = child.session ? "" : " · " + local(labels[child.status] ? child.status : "unavailable");
      const label = name + suffix + reason;
      const link = button(label, () => openAgent(child.session,
        [...path, {step: step.id, child: child.session, call: child.call}]),
        jumpAvailable && Boolean(child.session), "into-" + offset);
      link.setAttribute("aria-label", local("into") + " · " + label);
      if (children.length === 1) link.dataset.control = "into";
      if (child.session) link.prepend(avatar(child.session, agentNumbers));
      if (returnedCall && child.call === returnedCall) {
        link.classList.add("obs-trace-return");
        const note = element("span", local("returned"));
        note.setAttribute("role", "status");
        note.prepend(glyph("check"));
        link.append(note);
      } else if (child.session) link.append(glyph("arrow"));
      links.append(link);
    });
    preview.append(links);
  }

  function render() {
    if (!panel || !trace) return;
    const focused = panel.contains(document.activeElement) ? document.activeElement.dataset.control : undefined;
    const step = current();
    if (replayTrail.at(-1)?.destination !== recordAt(index)?.id) replayTrail.length = 0;
    const sessionId = currentSession();
    const session = trace.sessions[sessionId ?? trace.root];
    const steps = session.steps;
    const position = steps.indexOf(index);
    const agents = Object.entries(trace.sessions)
      .filter(([id]) => id !== trace.root)
      .sort((left, right) => (firstVisibleStep(left[1]) ?? Number.MAX_SAFE_INTEGER)
        - (firstVisibleStep(right[1]) ?? Number.MAX_SAFE_INTEGER));
    agents.unshift([trace.root, trace.sessions[trace.root]]);
    const agentNames = new Map(agents.map(([id]) => [id, baseSessionLabel(id)]));
    const nameCounts = new Map();
    for (const name of agentNames.values()) nameCounts.set(name, (nameCounts.get(name) ?? 0) + 1);
    const agentNumbers = new Map(agents.map(([id], offset) => [id, offset + 1]));
    const sessionLabel = id => {
      const name = agentNames.get(id);
      if (id === trace.root || nameCounts.get(name) < 2) return name;
      const first = firstVisibleStep(trace.sessions[id]);
      const qualifier = Number.isInteger(first) ? stepNumber(first) : local("chooseAgent") + " #" + agentNumbers.get(id);
      return qualifier + " · " + name;
    };
    const content = panel.querySelector(".obs-trace-content");
    panel.querySelector(".obs-trace-toolbar")?.remove();
    content.classList.toggle("obs-trace-empty", !step);
    const pathControl = panel.querySelector(".obs-trace-path");
    const status = panel.querySelector(".obs-trace-status");
    const heading = panel.querySelector("h3");
    heading.textContent = local("title");
    panel.setAttribute("aria-label", local("title"));
    panel.toggleAttribute("data-agent-only", agentOnly !== null);
    pathControl.setAttribute("aria-label", local("callPath"));
    pathControl.hidden = !sessionId;
    const visibleIndex = index ?? untrackedIndex;
    let location = Number.isInteger(visibleIndex) ? stepNumber(visibleIndex) : local("noVisibleSteps");
    if (step) {
      location += " · " + local("position")
        .replace("{current}", String(position + 1)).replace("{total}", String(steps.length));
    }
    if (location !== status.textContent) status.textContent = location;
    const jumpAvailable = typeof browser.tvGotoWorkflowStep === "function";
    const picker = (key, choices, value, change, empty = true) => {
      const control = element("select");
      control.dataset.control = key;
      control.disabled = choices.every(choice => choice.disabled);
      if (empty) {
        const placeholder = element("option", local("selectTarget"));
        placeholder.value = "";
        control.append(placeholder);
      }
      choices.forEach(choice => {
        const option = element("option", choice.label);
        option.value = choice.value;
        option.disabled = Boolean(choice.disabled);
        control.append(option);
      });
      control.value = value;
      control.addEventListener("change", () => change(control.value));
      const field = element("label", "", "obs-trace-field");
      field.dataset.field = key;
      field.append(element("span", local(key)), control);
      return field;
    };
    const commitRender = () => {
      browser.requestAnimationFrame(() => {
        updateStepDetails();
        const returned = content.querySelector(".obs-trace-return");
        const preview = returned?.closest(".obs-trace-preview");
        if (preview && !preview.contains(document.activeElement)) revealRow(preview, returned);
      });
      if (!focused) return;
      const nextFocus = panel.querySelector('[data-control="' + focused + '"]:not(:disabled)')
        ?? panel.querySelector('.obs-step-row[aria-current]:not(:disabled)')
        ?? panel.querySelector('[data-control="chooseStep"]:not(:disabled)');
      nextFocus?.focus({preventScroll: true});
    };
    renderAgents(agents, sessionLabel, agentNumbers, jumpAvailable);
    laneObserver?.disconnect();
    renderLanes(agents, sessionLabel, jumpAvailable);
    const targets = element("div", "", "obs-trace-targets");
    if (agents.length > 1) {
      const choices = agents.map(([id]) => ({value: id, label: sessionLabel(id)}));
      targets.append(picker("chooseAgent", choices, sessionId ?? "", value => {
        if (value) openAgent(value, []);
      }, !sessionId));
    }

    const separator = text => {
      const item = text === "›" ? glyph("arrow") : element("span", text, "obs-trace-muted");
      item.setAttribute("aria-hidden", "true");
      return item;
    };
    const breadcrumbs = [];
    if (sessionId) {
      const top = path.length ? trace.steps[indexById.get(path[0].step)].session : sessionId;
      if (top !== trace.root) {
        breadcrumbs.push(button(local("main"), () => openAgent(trace.root, []),
          jumpAvailable, "path-root"), separator("…"));
      }
      path.forEach((edge, offset) => {
        const caller = indexById.get(edge.step);
        breadcrumbs.push(button(sessionLabel(trace.steps[caller].session) + " #" + caller + edgeSuffix(edge),
          () => openStep(caller, path.slice(0, offset), undefined, edge.call), jumpAvailable, "path-" + offset),
        separator("›"));
      });
      const pathEnd = element("span", sessionLabel(sessionId), "obs-trace-current");
      pathEnd.setAttribute("aria-current", "location");
      breadcrumbs.push(pathEnd);
    }
    pathControl.replaceChildren(...breadcrumbs);

    const entered = path.at(-1);
    const selectedCaller = entered && indexById.get(entered.step);
    const destination = entered ? " · #" + selectedCaller + edgeSuffix(entered) : "";
    const out = button(local("out") + destination, () => openStep(selectedCaller, path.slice(0, -1),
      undefined, entered.call), jumpAvailable && Number.isInteger(selectedCaller), "out");
    const inspect = button(local("inspect"), () => openStep(index, undefined, {navigatorAction: "inspect"}),
      jumpAvailable && Number.isInteger(index), "inspect");
    const canChoose = !entered || entered.chosen;
    const chosen = entered?.chosen ? session.callers.findIndex(entry =>
      entry.step === selectedCaller && entry.call === entered.call) : -1;
    const callerPicker = canChoose && session.callers.length && (session.shared || session.uncertain_caller)
      ? picker("chooseCaller", session.callers.map((entry, offset) => {
        const parent = trace.steps[entry.step];
        const link = parent.children.find(child => child.session === sessionId && child.call === entry.call);
        const label = sessionLabel(parent.session) + " · " + stepNumber(entry.step) + callSuffix(parent, link);
        return {value: offset + 1, label: label + (parent.label ? " · " + parent.label : "")};
      }), chosen < 0 ? "" : String(chosen + 1), value => chooseCaller(sessionId, session.callers[Number(value) - 1]))
      : null;
    const notices = [];
    if (session.steps_beyond_limit === 1) {
      notices.push(local("oneStepBeyondLimit"));
    } else if (session.steps_beyond_limit > 1) {
      notices.push(local("outsideStepLimit").replace("{count}", String(session.steps_beyond_limit)));
    }
    if (session.shared && !step) notices.push(local("shared"));
    if (canChoose && session.uncertain_caller) notices.push(local("uncertainCaller"));
    if (sessionId && sessionId !== trace.root && !session.callers.length && !session.uncertain_caller) {
      notices.push(local("missingCaller"));
    }
    const showNotices = () => {
      if (notices.length) content.append(element("p", notices.join(" · "), "obs-trace-muted obs-trace-notice"));
    };

    if (!step) {
      if (steps.length) {
        targets.append(picker("chooseStep", steps.map(value => ({value, label: stepLabel(value)})), "", value => {
          if (value) openStep(Number(value));
        }));
        notices.unshift(local("chooseAssistantStep"));
      } else if (session.users.length) {
        if (session.users.length > 1) {
          targets.append(picker("chooseStep", session.users.map(value => ({value, label: stepLabel(value)})),
            String(index), value => openStep(Number(value)), false));
        }
        if (!session.steps_beyond_limit) notices.unshift(local("noAssistantSteps"));
      } else if (!session.steps_beyond_limit) {
        notices.unshift(local("noRecordedSteps"));
      }
      if (callerPicker) targets.append(callerPicker);

      const controls = element("div", "", "obs-trace-actions");
      if (sessionId && sessionId !== trace.root) controls.append(out);
      if (recordAt(index)) controls.append(inspect);
      content.replaceChildren(controls, targets);
      showNotices();
      commitRender();
      return;
    }

    const children = step.children;
    const hasMark = mark && indexById.has(mark.step);
    const markedHere = Boolean(hasMark && mark.step === step.id && samePath(mark.path, path)
      && (!mark.returnedCall || mark.returnedCall === returnedCall));

    const toolbar = element("div", "", "obs-trace-toolbar");
    const actionGroup = (key, className = "") => {
      const group = element("div", "", ("obs-trace-actions " + className).trim());
      group.setAttribute("role", "group");
      group.setAttribute("aria-label", local(key));
      return group;
    };
    inspect.dataset.emphasis = "primary";
    const stepping = actionGroup("stepping");
    stepping.append(
      button(local("previous"), () => openStep(steps[position - 1]), jumpAvailable && position > 0, "previous"),
      button(local("over"), () => openStep(steps[position + 1]),
        jumpAvailable && position + 1 < steps.length, "over")
    );
    if (sessionId !== trace.root) stepping.append(out);
    const inspection = actionGroup("inspection");
    inspection.append(inspect);
    if (step.requests?.length && typeof browser.tvOpenWorkflowPromptRequest === "function") {
      step.requests.forEach((requestId, offset) => inspection.append(button(
        local("request") + (step.requests.length > 1 ? " " + (offset + 1) : ""),
        () => openRequest(requestId), true, "request-" + offset)));
    }
    const bookmarks = actionGroup("bookmarks", "obs-trace-bookmarks");
    const prior = replayTrail.at(-1);
    if (prior) bookmarks.append(button(local("backTo") + " #" + indexById.get(prior.step),
      replayBack, jumpAvailable, "replay-back"));
    const marker = button(local(markedHere ? "clear" : "mark"), () => {
      mark = markedHere ? null : {step: step.id, path: [...path], returnedCall};
      render();
    }, true, "mark");
    marker.setAttribute("aria-pressed", String(markedHere));
    if (hasMark && !markedHere) bookmarks.append(button(local("marked") + " #" + indexById.get(mark.step),
      () => openStep(indexById.get(mark.step), mark.path, undefined, mark.returnedCall),
      jumpAvailable && hasMark, "marked"));
    toolbar.append(stepping, bookmarks, inspection);

    if (steps.length > 5) {
      targets.append(picker("chooseStep", steps.map(value => ({value, label: stepLabel(value)})),
        String(index), value => openStep(Number(value)), false));
    }
    const preview = element("div", "", "obs-trace-preview");
    const title = element("div", stepNumber(index), "obs-trace-section");
    title.append(marker);
    preview.append(title);
    if (step.label) preview.append(element("p", step.label, "obs-trace-summary"));
    if (!step.tool_count) {
      const response = element("span", local("response"), "obs-tool-preview");
      response.prepend(glyph("response"));
      preview.append(response);
    }

    showEvidence(preview, step.verification, jumpAvailable);
    showToolPreviews(preview, step);
    if (callerPicker) preview.append(callerPicker);
    if (children.length) showDelegations(preview, step, sessionLabel, agentNumbers, jumpAvailable);
    if (!children.length && entered && !callerPicker) {
      const source = trace.steps[selectedCaller];
      const origin = element("div", "", "obs-trace-links");
      const label = element("span", local("calledFrom"));
      label.prepend(glyph("out"));
      const jump = button(sessionLabel(source.session) + destination, () => out.click(),
        jumpAvailable, "origin");
      const context = jump.firstElementChild;
      if (source.label) context.append(element("span", source.label, "obs-step-meta"));
      jump.prepend(avatar(source.session, agentNumbers));
      jump.append(glyph("arrow"));
      origin.append(label, jump);
      preview.append(origin);
    }
    if (session.shared) {
      const note = element("p", local("shared"), "obs-trace-muted obs-trace-note");
      note.prepend(glyph("info"));
      preview.append(note);
    }
    const oldList = content.querySelector(".obs-trace-steps");
    const scroll = oldList?.dataset.session === sessionId ? oldList.scrollTop : 0;
    const list = stepList(steps, jumpAvailable, markedHere);
    list.dataset.session = sessionId;
    content.replaceChildren(targets, list, preview);
    list.scrollTop = scroll;
    panel.append(toolbar);
    showNotices();
    commitRender();
  }

  function refresh() {
    queued = false;
    const source = root.querySelector(".obs-workflow-navigation .obs-trace-data");
    const value = source?.getAttribute("data-obs-trace");
    if (source === template && value === payload && panel?.isConnected) return;
    laneObserver?.disconnect();
    template = source;
    payload = value;
    if (!template) {
      panel?.remove();
      panel = null;
      return;
    }
    const oldRoot = trace?.root;
    const oldId = recordAt(index)?.id;
    const oldAgentOnly = agentOnly;
    const oldIndex = index;
    const oldHash = hashIndex();
    const oldReturnedCall = returnedCall;
    try {
      trace = JSON.parse(payload);
    } catch {
      trace = null;
    }
    if (!trace?.sessions[trace.root]) {
      panel?.remove();
      panel = null;
      return;
    }
    const records = [...Object.entries(trace.steps), ...Object.entries(trace.user_steps)];
    indexById = new Map(records.map(([key, step]) => [step.id, Number(key)]));
    const sameRun = oldRoot === trace.root;
    const retained = sameRun ? indexById.get(oldId) : undefined;
    const saved = browser.history.state?.obsTraceLocation;
    if (!sameRun) {
      path = [];
      mark = null;
    }
    const initial = !oldRoot && (!saved || saved.root === trace.root)
      ? (saved ? indexById.get(saved.step) : oldHash) : null;
    const savedPath = saved?.root === trace.root && saved.step === recordAt(initial)?.id ? saved.path : undefined;
    const retainedAgent = sameRun && oldAgentOnly && trace.sessions[oldAgentOnly] ? oldAgentOnly : null;
    if (!select(retained ?? initial, Number.isInteger(retained) ? path : savedPath)) {
      const selectedAgent = retainedAgent ?? trace.root;
      const selectedPath = retainedAgent ? path : [];
      if (!select(firstVisibleStep(trace.sessions[selectedAgent]), selectedPath)) {
        selectAgentWithoutStep(selectedAgent, selectedPath);
      }
    }
    const call = Number.isInteger(retained) ? oldReturnedCall : savedPath ? saved.returnedCall : null;
    returnedCall = validReturn(current(), call);
    const canRestore = saved => {
      const target = recordAt(indexById.get(saved.step));
      return target && samePath(saved.path, restorePath(target.session, saved.path))
        && saved.returnedCall === validReturn(target, saved.returnedCall);
    };
    if (mark && !canRestore(mark)) mark = null;
    if (!sameRun || !replayTrail.every(canRestore)) replayTrail.length = 0;
    panel?.remove();
    panel = element("div", "", "obs-trace-nav");
    panel.setAttribute("role", "group");
    const header = element("div", "", "obs-trace-header");
    const heading = element("div", "", "obs-trace-heading");
    const status = element("span", "", "obs-trace-status");
    status.setAttribute("role", "status");
    heading.append(glyph("graph"), element("h3"));
    header.append(heading, element("nav", "", "obs-trace-path"), status);
    const body = element("div", "", "obs-trace-body");
    body.append(element("nav", "", "obs-trace-agents"), element("div", "", "obs-trace-content"));
    const swimlane = element("section", "", "obs-swimlane");
    panel.append(header, swimlane, body);
    template.after(panel);
    render();
    const priorSelection = oldHash !== null && (oldHash === oldIndex || saved?.step === oldId);
    const staleLocation = saved?.root && saved.root !== trace.root;
    const newTrace = Boolean(staleLocation || (oldRoot && (!sameRun || (!retainedAgent && retained === undefined))));
    const workflowActive = browser.tvActiveMainTab?.() === "Workflow";
    if (workflowActive && Number.isInteger(index)
        && (priorSelection || (retainedAgent && !agentOnly) || (newTrace && oldHash !== null) || Number.isInteger(initial))) {
      const active = root.querySelector("#wf-card-" + index + ".wf-active");
      const clearedDetail = root.querySelector("#wf-detail-content [data-wf-detail-placeholder]");
      if (newTrace || oldHash !== index || !active || clearedDetail) {
        openStep(index, path, {restore: true});
      }
    } else if (newTrace && oldHash !== null) {
      const state = browser.history.state || {};
      delete state.obsTraceLocation;
      browser.history.replaceState(state, "", browser.location.pathname + browser.location.search);
    }
  }

  const scheduleRefresh = () => {
    if (queued) return;
    queued = true;
    browser.requestAnimationFrame(refresh);
  };
  new browser.MutationObserver(records => {
    if (!template?.isConnected || !panel?.isConnected || records.some(record => record.type === "attributes")) {
      scheduleRefresh();
    }
  }).observe(root, {childList: true, subtree: true, attributeFilter: ["data-obs-trace"]});
  document.addEventListener("trajviz:language", render);
  document.addEventListener("trajviz:workflow-detail", updateStepDetails);
  document.addEventListener("trajviz:workflow-step", event => {
    if (!template?.isConnected || template.getAttribute("data-obs-trace") !== payload) return;
    // openStep already selected this row. The native jump still updates history and the detail panel.
    if (event.workflowAction && Number(event.detail) === index) {
      remember();
      updateStepDetails();
      return;
    }
    synchronize(Number(event.detail), browser.history.state?.obsTraceLocation);
  });
  browser.addEventListener("popstate", event => {
    const saved = event.state?.obsTraceLocation;
    if (event.state?.tvTab === "Workflow" && saved?.root && template?.isConnected
        && recordAt(index) && saved.root !== trace.root) {
      // This history entry points to a different trace with its own step indices.
      browser.queueMicrotask(() => openStep(index, path, {restore: true}, returnedCall));
      return;
    }
    const restored = saved?.root === trace?.root ? indexById.get(saved?.step) : undefined;
    if (Number.isInteger(restored) && restored !== hashIndex()) {
      // The native jump handler also receives this event. Restore the current
      // index after that handler has queued its jump to the old index.
      browser.queueMicrotask(() => openStep(restored, saved.path, {restore: true}, saved.returnedCall));
      return;
    }
    synchronize(hashIndex(), saved);
  });
  refresh();

  // A direct link may arrive before the lazy Workflow tab has mounted.
  const initialLink = hashIndex();
  if (initialLink !== null) {
    const deadline = browser.performance.now() + 8000;
    const openInitialLink = () => {
      if (hashIndex() !== initialLink) return;
      if (typeof browser.tvGotoWorkflowStep === "function") {
        if (browser.tvActiveMainTab?.() !== "Workflow") {
          browser.tvGotoWorkflowStep(initialLink, {restore: true});
        }
      } else if (browser.performance.now() < deadline) {
        browser.requestAnimationFrame(openInitialLink);
      }
    };
    browser.requestAnimationFrame(openInitialLink);
  }
}"""
