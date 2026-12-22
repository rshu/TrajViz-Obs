"""Workflow's per-session replay lanes and read-only evidence inspector.

These functions share the navigator's closure. Navigation always goes through
openStep so history, call disambiguation, marks and request links stay in sync.
"""

SWIMLANE_CSS = """
.obs-trace-nav {
  --obs-failure: color-mix(in srgb, #dd4032 76%, var(--trace-ink));
  --obs-warning: color-mix(in srgb, #c88413 70%, var(--trace-ink));
}
.obs-swimlane { border-bottom: 1px solid var(--trace-border); min-width: 0; }
.obs-trace-nav .obs-lane-bar, .obs-trace-nav .obs-lane-key {
  display: flex; align-items: center; flex-wrap: wrap; gap: 6px; padding: 8px 12px;
}
.obs-trace-nav .obs-lane-bar button, .obs-trace-nav .obs-lane-bar select,
.obs-trace-nav .obs-evidence-buttons button {
  font-size: .78rem; min-height: 30px; padding: 4px 8px; width: auto;
}
.obs-trace-nav .obs-lane-bar button[data-control="lanes"] {
  margin-right: auto; color: var(--trace-ink); font-weight: 650; border-color: transparent;
}
.obs-lane-zoom { display: inline-flex; gap: 4px; }
.obs-lane-pair { display: inline-flex; max-width: 100%; }
.obs-trace-nav .obs-lane-bar .obs-lane-pair button { margin-block: 0; font-variant-numeric: tabular-nums; }
.obs-trace-nav .obs-lane-pair button:first-child {
  border-radius: 7px 0 0 7px; min-width: 30px; padding: 4px 6px; gap: 3px;
}
.obs-trace-nav .obs-lane-pair button:first-child:is(:focus-visible, :hover) { z-index: 1; }
.obs-trace-nav .obs-lane-pair button:last-child { border-radius: 0 7px 7px 0; margin-left: -1px; }
.obs-trace-nav .obs-lane-pair button:first-child .obs-trace-icon { width: 14px; height: 14px; }
.obs-trace-nav [data-control="replay-back"] { color: var(--trace-accent); }
.obs-trace-nav .obs-verification .obs-edit-context {
  padding-top: 6px; border-top: 1px solid var(--trace-border);
}
.obs-lane-scroll { overflow: auto; max-height: 229px; background: var(--trace-soft); position: relative; }
.obs-lane-track { display: grid; position: relative; width: max-content; min-width: 100%; }
.obs-lane-axis { position: sticky; top: 0; z-index: 2; background: var(--trace-soft); }
.obs-lane-axis, .obs-lane-line {
  display: grid; grid-template-columns: var(--rail) 1fr; border-bottom: 1px solid var(--trace-border);
}
.obs-lane-axis { height: 25px; box-sizing: border-box; font-size: .73rem; color: var(--trace-muted); }
.obs-lane-line { height: 40px; box-sizing: border-box; }
.obs-lane-axis > strong, .obs-trace-nav .obs-lane-line > button {
  position: sticky; left: 0; z-index: 1; display: flex; align-items: center; justify-content: flex-start;
  padding: 0 10px; background: var(--trace-surface); font-size: .77rem; font-weight: 580;
  border: none; border-right: 1px solid var(--trace-border); border-radius: 0;
}
.obs-trace-nav .obs-lane-line > button > span { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.obs-trace-nav .obs-lane-axis > strong { color: var(--trace-muted); font-size: .73rem; }
.obs-lane-cells { position: relative; display: flex; align-items: center; font-variant-numeric: tabular-nums; }
.obs-lane-cells > span { position: absolute; text-align: center; color: inherit; }
.obs-trace-nav .obs-lane-cells > button {
  position: absolute; padding: 0; border: 0; min-height: 0; height: 28px; font-size: .76rem;
  border-radius: 5px; font-weight: 630; color: var(--mark, var(--trace-accent));
  background: color-mix(in srgb, var(--mark, var(--trace-accent)) 14%, var(--trace-surface));
}
.obs-trace-nav .obs-swimlane .obs-lane-cells > button[aria-current] {
  color: var(--mark, var(--trace-accent)); background: color-mix(in srgb, currentColor 16%, var(--trace-surface));
  box-shadow: 0 0 0 2px var(--trace-surface), 0 0 0 4px var(--trace-accent);
}
.obs-trace-nav .obs-lane-cells > button:hover:not(:disabled) {
  background: color-mix(in srgb, var(--mark, var(--trace-accent)) 25%, var(--trace-surface));
}
.obs-lane-edges { position: absolute; pointer-events: none; top: 25px; left: var(--rail); }
.obs-lane-edges path { stroke: var(--trace-accent); stroke-width: 1.5; fill: none; opacity: .52; }

.obs-trace-nav .obs-lane-key { gap: 5px 15px; font-size: .76rem; }
.obs-trace-nav [data-signal="bad"] { --mark: var(--obs-failure); }
.obs-trace-nav [data-signal="good"] { --mark: var(--trace-good); }
.obs-trace-nav [data-signal="open"] { --mark: var(--obs-warning); }
.obs-trace-nav [data-signal="quiet"] { --mark: var(--trace-muted); }
.obs-trace-nav .obs-lane-key > span, .obs-trace-nav .obs-verification strong {
  color: var(--mark, var(--trace-accent)); font-weight: 600;
}
.obs-verification {
  margin: 8px 0 12px; padding: 10px 12px; display: grid; gap: 7px; background: var(--trace-soft);
  border: 1px solid var(--trace-border); border-radius: 8px; font-size: .8rem; line-height: 1.5;
}
.obs-trace-nav .obs-verification > div { color: var(--trace-ink); }
.obs-trace-nav .obs-verification .obs-evidence-note { color: var(--trace-muted); font-size: .78rem; }
.obs-evidence-buttons { display: flex; flex-wrap: wrap; gap: 5px; }
.obs-content-narrow .obs-trace-nav .obs-lane-bar [data-control="lanes"] { flex-basis: 100%; justify-content: start; }
"""

SWIMLANE_JS = r"""
  Object.assign(labels, {
    lanes: ["Agent swimlane", "智能体泳道图"],
    showLess: ["Zoom out", "缩小"],
    showMore: ["Zoom in", "放大"],
    globalOrder: ["Step order", "步骤顺序"],
    previousCheck: ["Previous check", "上一次检查"],
    previousFailure: ["Previous failure", "上一处失败"],
    previousStop: ["Previous match", "上一处匹配"],
    editAttempt: ["Edit attempt", "编辑操作"],
    previousEdit: ["Earlier edit attempt", "上一次编辑操作"],
    orderNote: ["Earlier in this turn. Its effect is unknown.", "本轮内较早的操作，影响尚未确定。"],
    backTo: ["Back to", "返回"],
    nextCheck: ["Next check", "下一次检查"],
    nextFailure: ["Next failure", "下一处失败"],
    nextStop: ["Next match", "下一处匹配"],
    stopOn: ["Replay breakpoint", "回放断点"],
    unresolved: ["Unsupported claim", "证据不足或不符的声明"],
    claims: ["Completion claim", "完成声明"],
    repeated: ["Repeated tool call", "重复调用工具"],
    testEdit: ["Test file edited", "修改测试文件"],
    recovered: ["Recovered", "已恢复"],
    jumpRecovery: ["See recovery", "查看恢复步骤"],
    originalFailure: ["Original failure", "查看失败步骤"],
    passed: ["Passed", "通过"],
    failed: ["Failed", "失败"],
    openResult: ["Inconclusive", "证据不足"],
    observed: ["Edit recorded", "已记录编辑"],
    rejected: ["Edit failed", "编辑失败"],
    verification: ["Recorded evidence", "已记录的证据"],
    proof: ["Evidence", "证据"],
    task: ["Task", "任务"],
    test: ["Tests", "测试"],
    build: ["Build", "构建"],
    edit: ["Edit", "编辑"],
    shellExit: ["Shell exit", "Shell 退出码"],
    testExit: ["Test process failed", "测试进程失败"],
    mismatch: ["The shell exited successfully, but the check failed.", "Shell 正常退出，但检查失败。"],
    verified: ["Verified", "已验证"],
    contradicted: ["Contradicted", "证据不符"],
    unverified: ["Unverified", "未验证"],
    partial: ["Partially verified", "部分验证"],
    stale: ["Stale evidence", "证据已过期"],
    scopeNote: ["Only the recorded checks in this turn are covered.", "仅覆盖本轮对话中已记录的检查。"],
    staleNote: ["A later edit requires a new check.", "后续发生了编辑，需要重新检查。"],
    runnerExit: ["Test exit code", "测试退出码"],
    planTitle: ["Required test suites", "必测套件"],
    planFinished: ["conclusive", "有明确结果"],
    planAgrees: ["Agent answer matches the checks", "智能体回答与检查结果一致"],
    planDisagrees: ["Agent answer conflicts with the checks", "智能体回答与检查结果不符"],
    repairFailed: ["Current source fails the visible test", "当前代码未通过公开测试"],
    repairPassed: ["Visible test passed · full repair unconfirmed", "公开测试通过 · 尚未确认完整修复"],
    repairUnknown: ["No check after the last edit", "最后一次修改后未执行检查"],
    repairScope: ["Only the latest revision counts. Repeating a test adds no new coverage.", "只看最后一次修改后的测试结果。重复执行同一项测试不会扩大覆盖范围。"],
    repairRuns: ["Visible test runs", "公开测试运行次数"],
    missingNote: ["No conclusive check for this claim.", "没有足以验证此声明的检查结果。"],
    partialNote: ["The evidence covers only part of the claim.", "现有证据仅能验证部分内容。"],
    repeatNote: ["At least three consecutive calls with the same tool and inputs.", "连续至少三次使用相同的工具和参数。"],
    changeNote: ["A test file changed. Review the assertions.", "测试文件已修改，请检查断言。"],
    attention: ["Needs review", "待审查"],
    checkFailed: ["Failure", "失败"],
    checkPassed: ["Supported", "有证据支持"],
    changedSuite: ["Rerun passed after tests changed", "测试修改后复测通过"],
  });
  let laneZoom = 1;
  let lanesOpen = true;
  let stopOn = "unresolved";
  const symbols = {bad: "×", good: "✓", open: "!", call: "↳", quiet: "·"};
  function stops(step) {
    const result = step.verification;
    const checks = result?.checks || [];
    return {
      check: checks.some(c => c.kind !== "edit"),
      failure: result?.validation?.status === "failed" || result?.validation?.agrees === false ||
        result?.repair?.status === "failed" || checks.some(c => c.status === "failed") || result?.claim?.verdict === "contradicted",
      claims: Boolean(result?.claim),
      unresolved: result?.validation?.agrees === false || result?.validation?.status === "incomplete" ||
        Boolean(result?.claim && result.claim.verdict !== "verified"),
      recovered: checks.some(c => Number.isInteger(c.recovers)),
      repeated: result?.repeated,
      editAttempt: checks.some(c => c.kind === "edit"),
      testEdit: result?.test_edit
    };
  }
  function signal(step) {
    const flags = stops(step);
    if (flags.failure) return "bad";
    if (step.verification?.repair || flags.unresolved || flags.repeated || flags.testEdit || step.verification?.checks?.some(c => c.changed_tests)
        || step.verification?.checks?.some(c => c.status === "unknown")) return "open";
    if (flags.check || step.verification?.validation?.status === "passed" || step.verification?.claim?.verdict === "verified") return "good";
    return step.children.length ? "call" : "quiet";
  }

  // A replay jump may cross an agent boundary or leave a shared session.
  // Keep exact call paths, independently of the user's own mark.
  const replayTrail = [];
  function replayBack() {
    const saved = replayTrail.pop();
    openStep(indexById.get(saved.step), saved.path, undefined, saved.returnedCall);
  }
  function replayTo(target) {
    const step = recordAt(index);
    const destination = trace.steps[target]?.id;
    if (!destination) return;
    if (destination === replayTrail.at(-1)?.step) {
      replayBack();
      return;
    }
    if (step) {
      replayTrail.push({step: step.id, path, returnedCall, destination});
      if (replayTrail.length > 32) replayTrail.shift();
    }
    openStep(target);
  }

  function showEvidence(preview, result, enabled) {
    if (!result) return;
    const card = element("div", "", "obs-verification");
    card.setAttribute("role", "group");
    card.setAttribute("aria-label", local("verification"));
    const note = text => card.append(element("div", text, "obs-evidence-note"));
    const badge = (text, tone) => {
      const row = element("strong", text);
      row.dataset.signal = tone;
      card.append(row);
    };
    const links = new Map();
    const plan = result.validation;
    if (plan) {
      const tone = {passed:"good", failed:"bad"}[plan.status] || "open";
      const status = local(plan.status === "incomplete" ? "openResult" : plan.status);
      badge(local("planTitle") + " · " + status, tone);
      note(plan.resolved + "/" + plan.required + " " + local("planFinished"));
      if (plan.answer) {
        badge(plan.answer + " · " + local(plan.agrees ? "planAgrees" : "planDisagrees"), plan.agrees ? "quiet" : "bad");
        links.set(plan.step, ["proof", "evidence"]);
      }
    }
    const repair = result.repair;
    if (repair) {
      const label = {failed:"repairFailed", passed:"repairPassed", unknown:"repairUnknown"}[repair.status];
      badge(local(label), repair.status === "failed" ? "bad" : "open");
      if (repair.count) {
        note(local("repairRuns") + " · " + repair.count + " — " + local("repairScope"));
        if (repair.step !== index) links.set(repair.step, ["proof", "evidence"]);
      }
    }
    const claim = result.claim;
    if (claim) {
      const tone = {verified:"good", contradicted:"bad"}[claim.verdict] || "open";
      badge(local(claim.kind) + " · " + local(claim.verdict), tone);
      card.append(element("div", "“" + claim.text + "”"));
      note(local(({stale:"staleNote", unverified:"missingNote", partial:"partialNote"})[claim.verdict] || "scopeNote"));
      for (const target of claim.evidence) links.set(target, ["proof", "evidence"]);
    }
    for (const check of result.checks || []) {
      const edit = check.kind === "edit";
      const key = edit ? (check.status === "passed" ? "observed" : "rejected")
        : check.status === "unknown" ? "openResult" : check.status;
      const tone = check.status === "failed" ? "bad" : edit ? "quiet" : check.status === "passed" ? "good" : "open";
      const counts = Number.isInteger(check.passed) ? " · " + check.passed + "/" + (check.total ?? "?") : "";
      const name = check.suite || local(check.kind);
      badge(name + " · " + local(key) + counts, tone);
      if (Number.isInteger(check.exit)) note(local(plan ? "runnerExit" : "shellExit") + " " + check.exit);
      if (check.exit === 0 && check.status === "failed") note(local("mismatch"));
      if (check.reason === "test_exit") note(local("testExit"));
      if (check.changed_tests) note(local("changedSuite"));
      if (Number.isInteger(check.rerun)) links.set(check.rerun, ["changedSuite", "rerun"]);
      if (Number.isInteger(check.recovery)) links.set(check.recovery, ["jumpRecovery", "recovery"]);
      if (Number.isInteger(check.recovers)) links.set(check.recovers, ["originalFailure", "failure"]);
    }
    if (result.repeated) note(local("repeatNote"));
    if (result.test_edit) note(local("changeNote"));
    if (links.size) {
      const actions = element("div", "", "obs-evidence-buttons");
      for (const [target, [key, name]] of links) {
        actions.append(button(local(key) + " #" + target, () => replayTo(target),
          enabled && Boolean(trace.steps[target]), name + "-" + target));
      }
      card.append(actions);
    }
    // Unlike a check linked to a claim, this nearby edit is context only.
    // Never infer causality or borrow an edit from another agent or user turn.
    const frame = trace.sessions[currentSession()];
    const start = frame.users.findLast(n => n < index) ?? -1;
    const edit = frame.steps.findLast(n => n < index && n > start && stops(trace.steps[n]).editAttempt);
    if (edit !== undefined && !links.has(edit) && (claim || repair || result.checks?.length)) {
      const context = element("div", "", "obs-evidence-buttons obs-edit-context");
      context.append(button(local("previousEdit") + " #" + edit, () => replayTo(edit),
        enabled, "prior-edit-" + edit), element("div", local("orderNote"), "obs-evidence-note"));
      card.append(context);
    }
    if (claim) browser.tvWorkflowClaimReview?.(card, trace, index,
      document.documentElement.lang.startsWith("zh") ? "zh-CN" : "en");
    preview.append(card);
  }

  // Keep the horizontal axis in Workflow order. A row belongs to a recorded
  // session, even when two sessions have the same title or overlap in time.
  function renderLanes(agents, sessionLabel, enabled) {
    const area = panel.querySelector(".obs-swimlane");
    const old = area.querySelector(".obs-lane-scroll");
    const order = Object.keys(trace.steps).map(Number);
    area.hidden = !order.length;
    area.setAttribute("aria-label", local("lanes"));
    const bar = element("div", "", "obs-lane-bar");
    const toggle = button((lanesOpen ? "▾ " : "▸ ") + local("lanes"), () => {
      lanesOpen = !lanesOpen;
      render();
    }, true, "lanes");
    toggle.setAttribute("aria-expanded", String(lanesOpen));
    bar.append(toggle);
    area.replaceChildren(bar);
    if (!lanesOpen || !order.length) return;
    const position = index ?? untrackedIndex ?? -1;
    const jumps = (kind, label) => {
      const previous = order.findLast(n => n < position && stops(trace.steps[n])[kind]);
      const next = order.find(n => n > position && stops(trace.steps[n])[kind]);
      const caption = (key, n) => local(key) + (n === undefined ? "" : " · #" + n);
      const pair = element("div", "", "obs-lane-pair");
      const back = button(previous === undefined ? "" : "#" + previous, () => replayTo(previous),
        enabled && previous !== undefined, "previous-" + kind);
      back.prepend(glyph("previous"));
      back.title = caption("previous" + label, previous);
      back.setAttribute("aria-label", back.title);
      pair.append(back, button(caption("next" + label, next),
        () => replayTo(next), enabled && next !== undefined, "next-" + kind));
      return pair;
    };
    const conditions = element("select");
    conditions.dataset.control = "breakpoint";
    conditions.setAttribute("aria-label", local("stopOn"));
    for (const key of ["unresolved", "claims", "recovered", "repeated", "editAttempt", "testEdit"]) {
      const choice = element("option", local(key));
      choice.value = key;
      conditions.append(choice);
    }
    conditions.value = stopOn;
    conditions.onchange = () => { stopOn = conditions.value; render(); };
    bar.append(jumps("check", "Check"), jumps("failure", "Failure"), conditions, jumps(stopOn, "Stop"));
    const zoomControls = element("div", "", "obs-lane-zoom");
    bar.append(zoomControls);
    for (const [delta, label] of [[-1, "showLess"], [1, "showMore"]]) {
      const zoom = button(delta < 0 ? "−" : "+", () => { laneZoom += delta; render(); },
        laneZoom + delta >= 0 && laneZoom + delta <= 2, label);
      zoom.setAttribute("aria-label", local(label));
      zoom.title = local(label);
      zoomControls.append(zoom);
    }
    const scroll = element("div", "", "obs-lane-scroll");
    const track = element("div", "", "obs-lane-track");
    const pitch = [18, 34, 66][laneZoom];
    const last = order.at(-1);
    const width = Math.max(60, (last + 1) * pitch);
    track.style.setProperty("--rail", "clamp(95px, 18vw, 175px)");
    const axis = element("div", "", "obs-lane-axis");
    const scale = element("div", "", "obs-lane-cells");
    scale.style.width = width + "px";
    const interval = [5, 2, 1][laneZoom];
    for (let i = 0; i <= last; i += interval) {
      const tick = element("span", "#" + i);
      tick.style.left = Math.max(0, Math.min(width - 55, (i + .5) * pitch - 27)) + "px";
      tick.style.width = Math.min(width, 55) + "px";
      scale.append(tick);
    }
    axis.append(element("strong", local("globalOrder")), scale);
    track.append(axis);
    const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    svg.setAttribute("class", "obs-lane-edges");
    svg.setAttribute("width", width);
    svg.setAttribute("height", agents.length * 40);
    svg.setAttribute("aria-hidden", "true");
    track.append(svg);
    const legend = {bad:"checkFailed", good:"checkPassed", open:"attention", call:"singleCall", quiet:"step"};
    const buttons = new Map();
    const rowOf = new Map(agents.map(([id], i) => [id, i]));
    agents.forEach(([id, frame], row) => {
      const line = element("div", "", "obs-lane-line");
      const name = button(sessionLabel(id), () => openAgent(id, pathForJump(id)),
        enabled || !Number.isInteger(firstVisibleStep(frame)), "lane-agent-" + row);
      if (id === currentSession()) name.setAttribute("aria-current", "true");
      name.title = sessionLabel(id);
      const cells = element("div", "", "obs-lane-cells");
      cells.style.width = width + "px";
      for (const n of frame.steps) {
        const step = trace.steps[n];
        const tone = signal(step);
        const caption = symbols[tone] + (laneZoom === 2 ? " " + n : "");
        const cell = button(caption, () => openStep(n), enabled, "lane-" + n);
        cell.dataset.signal = tone;
        cell.style.left = n * pitch + 2 + "px";
        cell.style.width = pitch - 4 + "px";
        cell.tabIndex = -1;
        cell.title = sessionLabel(id) + " · " + stepLabel(n) + " · " + local(legend[tone]);
        cell.setAttribute("aria-label", cell.title);
        if (n === index) cell.setAttribute("aria-current", "step");
        buttons.set(n, cell);
        cells.append(cell);
      }
      // A shared session has no unique entry step per invocation. Keep the
      // explicit caller picker instead of guessing one from chart positions.
      if (frame.steps.length && frame.callers.length === 1 && !frame.uncertain_caller) {
        const caller = frame.callers[0];
        const parent = trace.steps[caller.step];
        if (callerEdge(id, caller) && frame.steps[0] > caller.step) {
          const edge = document.createElementNS(svg.namespaceURI, "path");
          const x = pitch * (caller.step + .5), y = rowOf.get(parent.session) * 40 + 20;
          edge.setAttribute("d", "M " + x + " " + y + " V " + (row * 40 + 20)
            + " H " + pitch * (frame.steps[0] + .5));
          svg.append(edge);
        }
      }
      line.append(name, cells);
      track.append(line);
    });
    const key = element("div", "", "obs-lane-key");
    for (const [tone, label] of Object.entries(legend)) {
      const item = element("span", symbols[tone] + " " + local(label));
      item.dataset.signal = tone;
      key.append(item);
    }
    scroll.append(track);
    area.append(scroll, key);
    scroll.scrollLeft = old?.scrollLeft || 0;
    scroll.scrollTop = old?.scrollTop || 0;
    const selected = buttons.get(index) || buttons.get(order[0]);
    selected.tabIndex = 0;
    function reveal(cell) {
      if (!cell?.isConnected || !scroll.clientWidth) return;
      const bounds = scroll.getBoundingClientRect(), box = cell.getBoundingClientRect();
      const start = axis.firstElementChild.getBoundingClientRect().right;
      if (box.left < start + 4 || box.right > bounds.right - 12) {
        scroll.scrollLeft += (box.left + box.right - start - bounds.right) / 2;
      }
      if (box.top < bounds.top + 25 || box.bottom > bounds.bottom - 12) {
        scroll.scrollTop += (box.top + box.bottom - bounds.top - 25 - bounds.bottom) / 2;
      }
    }
    scroll.onkeydown = event => {
      if (!event.target.dataset.control?.match(/^lane-\d+$/)) return;
      const i = order.indexOf(Number(event.target.dataset.control.slice(5)));
      const to = {ArrowLeft: i - 1, ArrowRight: i + 1, Home: 0, End: order.length - 1}[event.key];
      if (to === undefined) return;
      event.preventDefault();
      const cell = buttons.get(order[to]);
      if (cell) {
        cell.focus({preventScroll: true});
        reveal(cell);
      }
    };
    browser.requestAnimationFrame(() => reveal(selected));
    // A load while Workflow is hidden has zero layout width.
    if (typeof browser.ResizeObserver === "function") {
      laneObserver = new browser.ResizeObserver(() => reveal(selected));
      laneObserver.observe(scroll);
    }
  }
  let laneObserver;
"""
