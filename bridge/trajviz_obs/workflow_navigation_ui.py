"""Browser controls for stepping through captured Workflow agent calls."""

NAVIGATION_CSS = """
.obs-dashboard .obs-workflow-navigation .obs-trace-nav {
  display: grid; gap: 8px; min-width: 0; padding: 12px 14px;
  border: 1px solid var(--border-color-primary, #cbd5e1);
  border-radius: 9px; background: var(--background-fill-secondary, #f8fafc);
  color: var(--body-text-color, #0f172a);
}
.obs-dashboard .obs-trace-toolbar,
.obs-dashboard .obs-trace-path,
.obs-dashboard .obs-trace-targets {
  display: flex; align-items: center; flex-wrap: wrap; gap: 6px; min-width: 0;
}
.obs-dashboard .obs-trace-current { overflow-wrap: anywhere; font-weight: 600; }
.obs-dashboard .obs-trace-muted { color: var(--body-text-color-subdued, #475569); font-size: .86rem; }
.obs-dashboard .obs-trace-nav button,
.obs-dashboard .obs-trace-nav select {
  color: inherit; font: inherit; font-size: .86rem; min-height: 32px; max-width: 100%;
  padding: 4px 9px; border: 1px solid var(--border-color-primary, #cbd5e1);
  border-radius: 6px; background: var(--background-fill-primary, #fff);
}
.obs-dashboard .obs-trace-nav button:not(:disabled) { cursor: pointer; }
.obs-dashboard .obs-trace-nav button:not(:disabled):hover,
.obs-dashboard .obs-trace-nav button[aria-pressed="true"] {
  border-color: var(--color-accent, #0f766e);
}
.obs-dashboard .obs-trace-nav button:focus-visible,
.obs-dashboard .obs-trace-nav select:focus-visible {
  outline: 2px solid var(--color-accent, #0f766e); outline-offset: 2px;
}
.obs-dashboard .obs-trace-nav button:disabled { opacity: .48; }
.obs-dashboard .obs-trace-nav select { width: min(100%, 23rem); }
.obs-dashboard .obs-trace-call-returned {
  outline: 2px solid var(--color-accent, #0f766e); outline-offset: 2px;
}
.obs-dashboard .obs-trace-muted code { overflow-wrap: anywhere; }
"""

NAVIGATION_JS = r"""(root) => {
  const document = root.ownerDocument;
  const browser = document.defaultView;
  const labels = {
    title: ["Trace navigation", "轨迹导航"],
    main: ["Main agent", "主智能体"],
    previous: ["Previous", "上一步"],
    over: ["Step over", "单步跳过"],
    into: ["Step into", "单步进入"],
    out: ["Step out", "单步退出"],
    inspect: ["Inspect step", "查看步骤"],
    mark: ["Mark step", "标记步骤"],
    clear: ["Clear mark", "清除标记"],
    marked: ["Go to mark", "跳转到标记"],
    chooseStep: ["Select a step", "选择步骤"],
    chooseChild: ["Choose a child agent", "选择子智能体"],
    chooseCaller: ["Choose the recorded caller", "选择已记录的调用方"],
    callPath: ["Agent call path", "智能体调用路径"],
    shared: [
      "This session has several recorded callers. The step list covers the whole session.",
      "此会话有多个已记录的调用方。步骤列表覆盖整个会话。"
    ],
    unavailable: ["Child steps unavailable", "子智能体步骤不可用"],
    unconfirmed: ["Delegation unconfirmed", "委派关系未确认"],
    ambiguous: ["Delegation ambiguous", "委派关系有歧义"],
    missingCaller: ["Caller unavailable in this capture", "此轨迹未记录调用方"],
    request: ["Captured request", "已捕获的请求"],
    delegation: ["Delegation call", "委派调用"],
    step: ["Step", "步骤"]
  };
  const local = key => labels[key][document.documentElement.lang.startsWith("zh") ? 1 : 0];
  const element = (tag, text, className) => {
    const node = document.createElement(tag);
    if (text) node.textContent = text;
    if (className) node.className = className;
    return node;
  };

  let template = null;
  let panel = null;
  let trace = null;
  let indexById = new Map();
  let index = null;
  let path = [];
  let mark = null;
  let returnedCall = null;
  let childChoice = "";
  let callerChoice = "";
  let queued = false;

  const current = () => trace?.steps[index];
  const sessionLabel = session => session === trace.root ? local("main") : trace.sessions[session].label;
  const stepLabel = position => {
    const step = trace.steps[position];
    return local("step") + " #" + position + (step.label ? " · " + step.label : "");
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
      const callers = trace.sessions[session]?.callers;
      if (callers?.length !== 1) break;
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
    const step = trace?.steps[position];
    if (!step) return false;
    const previous = current();
    path = restorePath(step.session, savedPath ?? (previous?.session === step.session ? path : []));
    if (previous?.id !== step.id) {
      childChoice = callerChoice = "";
      returnedCall = null;
    }
    index = position;
    return true;
  }

  function remember() {
    const step = current();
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
    browser.tvGotoWorkflowStep(position, options);
    remember();
    render();
  }

  function synchronize(position, saved) {
    const native = Number.isInteger(position) ? position : hashIndex();
    if (native === null || !trace?.steps[native]) return;
    const context = saved?.root === trace.root && saved.step === trace.steps[native].id ? saved.path : undefined;
    select(native, context);
    if (context) returnedCall = current().children.some(link => link.call === saved.returnedCall)
      ? saved.returnedCall : null;
    remember();
    render();
  }

  function highlightReturnedCall() {
    root.querySelector(".obs-trace-call-returned")?.classList.remove("obs-trace-call-returned");
    if (!returnedCall) return;
    const candidates = [...root.querySelectorAll("#wf-detail-content .dp-section-tool, "
      + "#wf-detail-content .dp-section-tool-error")].filter(section =>
      section.querySelector(".dp-tool-meta > code")?.textContent === returnedCall);
    if (candidates.length === 1) candidates[0].classList.add("obs-trace-call-returned");
  }

  function render() {
    if (!panel || !current()) return;
    const focused = panel.contains(document.activeElement) ? document.activeElement.dataset.control : undefined;
    const step = current();
    const session = trace.sessions[step.session];
    const steps = session.steps;
    const position = steps.indexOf(index);
    const jumpAvailable = typeof browser.tvGotoWorkflowStep === "function";
    const button = (text, action, enabled = true, id) => {
      const control = element("button", text);
      control.type = "button";
      control.dataset.control = id;
      control.disabled = !enabled;
      control.addEventListener("click", action);
      return control;
    };
    const picker = (key, choices, value, change, empty = true) => {
      const control = element("select");
      control.dataset.control = key;
      control.setAttribute("aria-label", local(key));
      if (empty) {
        const placeholder = element("option", local(key));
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
      return control;
    };

    const breadcrumbs = element("nav", "", "obs-trace-path");
    breadcrumbs.setAttribute("aria-label", local("callPath"));
    const top = path.length ? trace.steps[indexById.get(path[0].step)].session : step.session;
    if (top !== trace.root) {
      breadcrumbs.append(button(local("main"), () => openStep(trace.sessions[trace.root].steps[0], []),
        jumpAvailable, "path-root"), element("span", "…", "obs-trace-muted"));
    }
    path.forEach((edge, offset) => {
      const caller = indexById.get(edge.step);
      breadcrumbs.append(button(sessionLabel(trace.steps[caller].session),
        () => openStep(caller, path.slice(0, offset), undefined, edge.call), jumpAvailable, "path-" + offset),
      element("span", "›", "obs-trace-muted"));
    });
    const pathEnd = element("span", sessionLabel(step.session), "obs-trace-current");
    pathEnd.setAttribute("aria-current", "location");
    breadcrumbs.append(pathEnd);

    const children = step.children;
    const selectedChild = children.length === 1 ? children[0] : children[Number(childChoice) - 1];
    const entered = path.at(-1);
    const caller = session.callers[Number(callerChoice) - 1];
    const selectedCaller = entered ? indexById.get(entered.step) : caller?.step;
    const hasMark = mark && indexById.has(mark.step);
    const markedHere = Boolean(hasMark && mark.step === step.id);

    const toolbar = element("div", "", "obs-trace-toolbar");
    toolbar.append(
      button(local("previous"), () => openStep(steps[position - 1]), jumpAvailable && position > 0, "previous"),
      button(local("over"), () => openStep(steps[position + 1]),
        jumpAvailable && position + 1 < steps.length, "over"),
      button(local("into"), () => openStep(trace.sessions[selectedChild.session].steps[0],
        [...path, {step: step.id, child: selectedChild.session, call: selectedChild.call}]),
      jumpAvailable && Boolean(selectedChild?.session), "into"),
      button(local("out"), () => openStep(selectedCaller, entered ? path.slice(0, -1) : [],
        undefined, entered?.call ?? caller?.call), jumpAvailable && Number.isInteger(selectedCaller), "out"),
      button(local("inspect"), () => openStep(index), jumpAvailable, "inspect")
    );
    const marker = button(local(markedHere ? "clear" : "mark"), () => {
      mark = markedHere ? null : {step: step.id, path: [...path]};
      render();
    }, true, "mark");
    marker.setAttribute("aria-pressed", String(markedHere));
    toolbar.append(marker, button(local("marked"), () => openStep(indexById.get(mark.step), mark.path),
      jumpAvailable && hasMark, "marked"));

    const targets = element("div", "", "obs-trace-targets");
    targets.append(picker("chooseStep", steps.map(value => ({value, label: stepLabel(value)})),
      String(index), value => openStep(Number(value)), false));
    if (children.length > 1) {
      targets.append(picker("chooseChild", children.map((child, childIndex) => ({
        value: childIndex + 1, label: child.label + (child.session ? "" : " · " + local(
          labels[child.status] ? child.status : "unavailable")),
        disabled: !child.session
      })), childChoice, value => { childChoice = value; render(); }));
    }
    if (!entered && session.callers.length > 1) {
      targets.append(picker("chooseCaller", session.callers.map((caller, callerIndex) => ({
        value: callerIndex + 1, label: sessionLabel(trace.steps[caller.step].session) + " · " + stepLabel(caller.step)
          + " · " + caller.call
      })), callerChoice, value => { callerChoice = value; render(); }));
    }
    if (step.requests?.length && typeof browser.tvOpenWorkflowPromptRequest === "function") {
      step.requests.forEach((requestId, offset) => targets.append(button(
        local("request") + (step.requests.length > 1 ? " " + (offset + 1) : ""),
        () => browser.tvOpenWorkflowPromptRequest(requestId), true, "request-" + offset)));
    }
    const status = element("div", stepLabel(index), "obs-trace-muted");
    status.setAttribute("role", "status");
    const notices = [];
    if (session.shared) notices.push(local("shared"));
    if (step.session !== trace.root && !session.callers.length) notices.push(local("missingCaller"));
    if (children.length === 1 && !selectedChild.session) {
      notices.push(local(labels[selectedChild.status] ? selectedChild.status : "unavailable"));
    }
    if (notices.length) status.append(element("p", notices.join(" · ")));
    if (returnedCall) {
      const call = element("p", local("delegation") + " ");
      call.append(element("code", returnedCall));
      status.append(call);
    }
    browser.requestAnimationFrame(highlightReturnedCall);
    panel.setAttribute("aria-label", local("title"));
    panel.replaceChildren(breadcrumbs, toolbar, targets, status);
    if (focused) panel.querySelector('[data-control="' + focused + '"]:not(:disabled)')?.focus({preventScroll: true});
  }

  function refresh() {
    queued = false;
    const source = root.querySelector(".obs-workflow-navigation .obs-trace-data");
    if (source === template) return;
    template = source;
    if (!template) {
      panel = null;
      return;
    }
    const oldRoot = trace?.root;
    const oldId = current()?.id;
    const oldIndex = index;
    const oldReturnedCall = returnedCall;
    try {
      trace = JSON.parse(template.content?.textContent ?? template.textContent);
    } catch {
      trace = null;
    }
    if (!trace?.sessions[trace.root]?.steps.length) {
      panel?.remove();
      panel = null;
      return;
    }
    indexById = new Map(Object.entries(trace.steps).map(([key, step]) => [step.id, Number(key)]));
    const sameRun = oldRoot === trace.root;
    const retained = sameRun ? indexById.get(oldId) : undefined;
    const saved = browser.history.state?.obsTraceLocation;
    if (!sameRun) {
      path = [];
      mark = null;
      childChoice = callerChoice = "";
    }
    const initial = !oldRoot || sameRun ? hashIndex() : null;
    const savedPath = saved?.root === trace.root && saved.step === trace.steps[initial]?.id ? saved.path : undefined;
    if (!select(retained ?? initial, Number.isInteger(retained) ? path : savedPath)) {
      select(trace.sessions[trace.root].steps[0], []);
    }
    const call = Number.isInteger(retained) ? oldReturnedCall : savedPath ? saved.returnedCall : null;
    returnedCall = current().children.some(link => link.call === call) ? call : null;
    panel?.remove();
    panel = element("div", "", "obs-trace-nav");
    panel.setAttribute("role", "group");
    template.after(panel);
    render();
    if (Number.isInteger(retained) && retained !== oldIndex && browser.tvActiveMainTab?.() === "Workflow") {
      openStep(retained, path, {restore: true});
    }
  }

  const scheduleRefresh = () => {
    if (queued) return;
    queued = true;
    browser.requestAnimationFrame(refresh);
  };
  new browser.MutationObserver(records => {
    if (records.some(record => !panel?.contains(record.target))) scheduleRefresh();
  }).observe(root, {childList: true, subtree: true});
  document.addEventListener("trajviz:language", render);
  document.addEventListener("trajviz:workflow-step", event => {
    synchronize(Number(event.detail), browser.history.state?.obsTraceLocation);
  });
  browser.addEventListener("popstate", event => {
    const saved = event.state?.obsTraceLocation;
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
}"""
