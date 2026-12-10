"""Browser controls for stepping through captured Workflow agent calls."""

NAVIGATION_CSS = """
.obs-workflow-navigation .obs-trace-nav {
  --trace-border: var(--ov-border, #dce3ef);
  --trace-ink: var(--ov-text, #0f172a);
  --trace-muted: var(--ov-muted, #475569);
  --trace-accent: var(--ov-accent, #1d4ed8);
  --trace-surface: var(--background-fill-primary, #fff);
  --trace-tint: color-mix(in srgb, var(--trace-accent) 9%, var(--trace-surface));
  display: grid; min-width: 0; scroll-margin-top: 64px; border: 1px solid var(--trace-border);
  border-radius: 12px; background: var(--trace-surface); color: var(--trace-ink);
}
.obs-trace-header {
  display: grid; gap: 7px; padding: 13px 15px;
  border-radius: 11px 11px 0 0; border-bottom: 1px solid var(--trace-border);
  background: var(--ov-nav-bg, #f8fafc);
}
.obs-trace-heading {
  display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between;
  gap: 6px 12px; min-width: 0;
}
.obs-trace-heading h3 {
  margin: 0; color: var(--trace-ink); font-size: 1.03rem; font-weight: 700; line-height: 1.4;
}
.obs-trace-status {
  max-width: 100%; overflow-wrap: anywhere; padding: 3px 8px;
  border: 1px solid var(--trace-border); border-radius: 6px;
  background: var(--trace-surface); color: var(--trace-muted);
  font-size: .82rem; font-variant-numeric: tabular-nums;
}
.obs-trace-content { display: grid; gap: 10px; min-width: 0; padding: 11px 15px 13px; }
.obs-trace-path,
.obs-trace-toolbar,
.obs-trace-actions,
.obs-trace-targets {
  display: flex; align-items: center; flex-wrap: wrap; gap: 6px; min-width: 0;
}
.obs-trace-path[hidden] { display: none; }
.obs-trace-current {
  padding: 4px 8px; border-radius: 6px; background: var(--trace-tint);
  color: var(--trace-ink); overflow-wrap: anywhere; font-size: .86rem; font-weight: 650;
}
.obs-trace-muted { color: var(--trace-muted); font-size: .84rem; }
.obs-trace-toolbar { justify-content: space-between; gap: 8px 12px; }
.obs-trace-bookmarks { margin-inline-start: auto; }
.obs-trace-nav button,
.obs-trace-nav select {
  min-height: 36px; min-width: 0; max-width: 100%; padding: 5px 10px;
  border: 1px solid var(--trace-border); border-radius: 7px; background: var(--trace-surface);
  color: var(--trace-ink); font: inherit; font-size: .86rem; line-height: 1.35;
}
.obs-trace-nav button {
  display: inline-flex; align-items: center; justify-content: center; gap: 5px;
  font-weight: 550; overflow-wrap: anywhere; text-align: left;
}
.obs-trace-nav .obs-trace-path button {
  min-height: 30px; padding: 3px 6px; border-color: transparent; background: transparent;
  color: var(--trace-accent); text-decoration: underline; text-underline-offset: 2px;
}
.obs-trace-icon { flex: none; font-size: 1rem; line-height: 1; }
.obs-trace-nav button[data-emphasis="primary"],
.obs-trace-nav button[aria-pressed="true"] {
  border-color: var(--trace-accent); background: var(--trace-tint); color: var(--trace-accent);
}
.obs-trace-nav button:not(:disabled) { cursor: pointer; }
.obs-trace-nav button:not(:disabled):hover {
  border-color: var(--trace-accent); background: var(--trace-tint);
}
.obs-trace-nav button:focus-visible,
.obs-trace-nav select:focus-visible {
  outline: 2px solid var(--trace-accent); outline-offset: 2px;
}
.obs-trace-nav button:disabled { color: var(--trace-muted); opacity: .58; }
.obs-trace-targets { align-items: start; gap: 8px 12px; }
.obs-trace-field {
  display: grid; flex: 1 1 205px; gap: 3px; min-width: 0;
  color: var(--trace-muted); font-size: .81rem; font-weight: 650;
}
.obs-trace-field[data-field="chooseStep"] { flex-basis: 285px; }
.obs-trace-nav select { width: 100%; appearance: auto; font-weight: 400; }
.obs-trace-notice { margin: 0; overflow-wrap: anywhere; }
.obs-trace-return { color: var(--trace-accent); font-weight: 600; }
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
  .obs-trace-header, .obs-trace-content { padding-inline: 11px; }
  .obs-trace-bookmarks { margin-inline-start: 0; }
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
    chooseAgent: ["Agent", "智能体"],
    chooseStep: ["Select a step", "选择步骤"],
    chooseChild: ["Child agent", "子智能体"],
    chooseCaller: ["Recorded caller", "已记录的调用方"],
    selectTarget: ["Select…", "请选择…"],
    stepping: ["Step controls", "单步操作"],
    inspection: ["Inspect evidence", "查看证据"],
    back: ["Back to trace navigation", "返回轨迹导航"],
    bookmarks: ["Step mark", "步骤标记"],
    callPath: ["Agent call path", "智能体调用路径"],
    shared: [
      "This session has several recorded callers. The step list covers the whole session.",
      "此会话有多个已记录的调用方。步骤列表覆盖整个会话。"
    ],
    unavailable: ["Child steps unavailable", "子智能体步骤不可用"],
    unconfirmed: ["Delegation unconfirmed", "委派关系未确认"],
    ambiguous: ["Delegation ambiguous", "委派关系有歧义"],
    missingCaller: ["Caller unavailable in this view", "此视图中无法查看调用方"],
    uncertainCaller: ["Some callers could not be confirmed", "部分调用方尚未确认"],
    chooseBeforeInto: ["Select a child agent to step into.", "先选择要进入的子智能体。"],
    chooseBeforeOut: ["Select a recorded caller to step out.", "先选择要返回的已记录调用方。"],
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
  const icons = {previous: "←", over: "→", into: "↳", out: "↰"};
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
  let childChoice = "";
  let callerChoice = "";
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
  const stepLabel = position => {
    const label = trace.steps[position]?.label;
    return stepNumber(position) + (label ? " · " + label : "");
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

  function select(position, savedPath) {
    const step = recordAt(position);
    if (!step) return false;
    path = restorePath(step.session, savedPath ?? (currentSession() === step.session ? path : []));
    if (recordAt(index)?.id !== step.id) {
      childChoice = callerChoice = "";
      returnedCall = null;
    }
    index = position;
    agentOnly = untrackedIndex = null;
    return true;
  }

  function selectAgentWithoutStep(session, savedPath) {
    path = restorePath(session, savedPath);
    index = untrackedIndex = returnedCall = null;
    childChoice = callerChoice = "";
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

  function openStep(position, targetPath, options, call) {
    if (typeof browser.tvGotoWorkflowStep !== "function" || !select(position, targetPath)) return;
    if (call !== undefined) returnedCall = call;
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
    if (context) returnedCall = current()?.children.some(link => link.call === saved.returnedCall)
      ? saved.returnedCall : null;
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

  function render() {
    if (!panel || !trace) return;
    const focused = panel.contains(document.activeElement) ? document.activeElement.dataset.control : undefined;
    const step = current();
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
      return name + " · " + qualifier;
    };
    const content = panel.querySelector(".obs-trace-content");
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
    const button = (text, action, enabled = true, id) => {
      const control = element("button");
      if (icons[id]) {
        const icon = element("span", icons[id], "obs-trace-icon");
        icon.setAttribute("aria-hidden", "true");
        control.append(icon);
      }
      control.append(element("span", text));
      control.type = "button";
      control.dataset.control = id;
      control.disabled = !enabled;
      control.addEventListener("click", action);
      return control;
    };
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
      browser.requestAnimationFrame(updateStepDetails);
      if (!focused) return;
      const nextFocus = panel.querySelector('[data-control="' + focused + '"]:not(:disabled)')
        ?? panel.querySelector('[data-control="chooseStep"]:not(:disabled)');
      nextFocus?.focus({preventScroll: true});
    };
    const targets = element("div", "", "obs-trace-targets");
    if (agents.length > 1) {
      const choices = agents.map(([id]) => ({value: id, label: sessionLabel(id)}));
      targets.append(picker("chooseAgent", choices, sessionId ?? "", value => {
        if (value) openAgent(value, []);
      }, !sessionId));
    }

    const separator = text => {
      const item = element("span", text, "obs-trace-muted");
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
        breadcrumbs.push(button(sessionLabel(trace.steps[caller].session),
          () => openStep(caller, path.slice(0, offset), undefined, edge.call), jumpAvailable, "path-" + offset),
        separator("›"));
      });
      const pathEnd = element("span", sessionLabel(sessionId), "obs-trace-current");
      pathEnd.setAttribute("aria-current", "location");
      breadcrumbs.push(pathEnd);
    }
    pathControl.replaceChildren(...breadcrumbs);

    const entered = path.at(-1);
    const caller = session.callers[Number(callerChoice) - 1];
    const selectedCaller = entered ? indexById.get(entered.step) : caller?.step;
    const out = button(local("out"), () => openStep(selectedCaller, entered ? path.slice(0, -1) : [],
      undefined, entered?.call ?? caller?.call), jumpAvailable && Number.isInteger(selectedCaller), "out");
    const inspect = button(local("inspect"), () => openStep(index, undefined, {navigatorAction: "inspect"}),
      jumpAvailable && Number.isInteger(index), "inspect");
    const callerPicker = !entered && session.callers.length && (session.shared || session.uncertain_caller)
      ? picker("chooseCaller", session.callers.map((entry, callerIndex) => {
        const parent = trace.steps[entry.step];
        const repeatedStep = session.callers.some(other => other !== entry && other.step === entry.step);
        const number = repeatedStep ? " · " + local("call") + " " +
          (parent.children.findIndex(child => child.call === entry.call) + 1) : "";
        return {value: callerIndex + 1, label: sessionLabel(parent.session) + " · " + stepLabel(entry.step) + number};
      }), callerChoice, value => { callerChoice = value; render(); }) : null;
    const notices = [];
    if (session.steps_beyond_limit === 1) {
      notices.push(local("oneStepBeyondLimit"));
    } else if (session.steps_beyond_limit > 1) {
      notices.push(local("outsideStepLimit").replace("{count}", String(session.steps_beyond_limit)));
    }
    if (session.shared) notices.push(local("shared"));
    if (!entered && session.uncertain_caller) notices.push(local("uncertainCaller"));
    if (callerPicker && !caller) notices.push(local("chooseBeforeOut"));
    if (sessionId && sessionId !== trace.root && !session.callers.length) notices.push(local("missingCaller"));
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
    const selectedChild = children.length === 1 ? children[0] : children[Number(childChoice) - 1];
    const hasMark = mark && indexById.has(mark.step);
    const markedHere = Boolean(hasMark && mark.step === step.id);

    const toolbar = element("div", "", "obs-trace-toolbar");
    const actionGroup = (key, className = "") => {
      const group = element("div", "", ("obs-trace-actions " + className).trim());
      group.setAttribute("role", "group");
      group.setAttribute("aria-label", local(key));
      return group;
    };
    const into = button(local("into"), () => openAgent(selectedChild.session,
      [...path, {step: step.id, child: selectedChild.session, call: selectedChild.call}]),
      jumpAvailable && Boolean(selectedChild?.session), "into");
    const primary = into.disabled ? inspect : into;
    primary.dataset.emphasis = "primary";
    const stepping = actionGroup("stepping");
    stepping.append(
      button(local("previous"), () => openStep(steps[position - 1]), jumpAvailable && position > 0, "previous"),
      button(local("over"), () => openStep(steps[position + 1]),
        jumpAvailable && position + 1 < steps.length, "over"), into, out
    );
    const inspection = actionGroup("inspection");
    inspection.append(inspect);
    if (step.requests?.length && typeof browser.tvOpenWorkflowPromptRequest === "function") {
      step.requests.forEach((requestId, offset) => inspection.append(button(
        local("request") + (step.requests.length > 1 ? " " + (offset + 1) : ""),
        () => openRequest(requestId), true, "request-" + offset)));
    }
    const bookmarks = actionGroup("bookmarks", "obs-trace-bookmarks");
    const marker = button(local(markedHere ? "clear" : "mark"), () => {
      mark = markedHere ? null : {step: step.id, path: [...path]};
      render();
    }, true, "mark");
    marker.setAttribute("aria-pressed", String(markedHere));
    bookmarks.append(marker, button(local("marked") + (hasMark ? " #" + indexById.get(mark.step) : ""),
      () => openStep(indexById.get(mark.step), mark.path),
      jumpAvailable && hasMark, "marked"));
    toolbar.append(stepping, inspection, bookmarks);

    targets.append(picker("chooseStep", steps.map(value => ({value, label: stepLabel(value)})),
      String(index), value => openStep(Number(value)), false));
    if (children.length > 1) {
      const choices = children.map((child, childIndex) => {
        const repeatedTitle = children.some(other => other !== child && other.label === child.label);
        const call = repeatedTitle ? " · " + local("call") + " " + (childIndex + 1) : "";
        const status = child.session ? "" : " · " + local(labels[child.status] ? child.status : "unavailable");
        return {value: childIndex + 1, label: child.label + call + status, disabled: !child.session};
      });
      targets.append(picker("chooseChild", choices, childChoice, value => { childChoice = value; render(); }));
    }
    if (callerPicker) targets.append(callerPicker);
    if (children.length > 1 && !selectedChild && children.some(child => child.session)) {
      notices.push(local("chooseBeforeInto"));
    }
    if (children.length > 1 && children.every(child => !child.session)) notices.push(local("unavailable"));
    if (children.length === 1 && !selectedChild.session) {
      notices.push(local(labels[selectedChild.status] ? selectedChild.status : "unavailable"));
    }
    content.replaceChildren(toolbar, targets);
    showNotices();
    const returned = step.children.find(child => child.call === returnedCall);
    if (returned) {
      content.append(element("p", local("returned") + " · " + returned.label,
        "obs-trace-notice obs-trace-return"));
    }
    commitRender();
  }

  function refresh() {
    queued = false;
    const source = root.querySelector(".obs-workflow-navigation .obs-trace-data");
    const value = source?.getAttribute("data-obs-trace");
    if (source === template && value === payload && panel?.isConnected) return;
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
      childChoice = callerChoice = "";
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
    returnedCall = current()?.children.some(link => link.call === call) ? call : null;
    panel?.remove();
    panel = element("div", "", "obs-trace-nav");
    panel.setAttribute("role", "group");
    const header = element("div", "", "obs-trace-header");
    const heading = element("div", "", "obs-trace-heading");
    const status = element("span", "", "obs-trace-status");
    status.setAttribute("role", "status");
    heading.append(element("h3"), status);
    header.append(heading, element("nav", "", "obs-trace-path"));
    panel.append(header, element("div", "", "obs-trace-content"));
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
  document.addEventListener("trajviz:workflow-step", event => {
    if (!template?.isConnected || template.getAttribute("data-obs-trace") !== payload) return;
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
