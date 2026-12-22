"""Advisory check planning. The model has no write path to the verifier."""
from __future__ import annotations

import json
import logging
import re
from html import escape

import gradio as gr
from agent_trajviz.insight.ui.shared import is_latest_run

logger = logging.getLogger(__name__)


def _instructions(brief, locale):
    zh = locale == "zh-CN"
    events = brief["observations"]
    has_exit = any("exit" in item for item in events)
    kinds = {(item["kind"], item["status"]) for item in events}
    if ("edit", "failed") in kinds:
        focus = ("A rejected edit has no proven cause. Check for the intended change in the file, then rerun tests.",
                 "编辑失败。先检查文件内容与预期修改是否一致，再复测失败项。")
    elif brief["verdict"] == "stale":
        focus = ("An edit invalidated the old result. Request a fresh check on the current source.",
                 "代码发生过修改。请说明如何针对当前源码重新检查。")
    elif "interaction" in brief["scope"]:
        focus = ("The device interaction needs a separate observation. Identify the missing behavior check.",
                 "设备交互需要单独验证。指出应补充的行为检查。")
    elif brief.get("scenarios"):
        focus = ("Test and build totals cannot establish whether each scenario ran. Ask for per-scenario results.",
                 "测试和构建结果无法证明所有场景都执行过。请建议如何逐一核对各场景的实际结果。")
    elif brief["verdict"] == "partial" and "task" in brief["scope"]:
        focus = (("The visible checks cover only part of the task. Run independent behavior tests on the final "
                 "application and compare actual behavior against each requirement."),
                 "可见测试通过，只能说明部分要求已满足。请建议独立的行为测试，将最终应用的实际行为与各项要求逐一比对。")
    elif brief["verdict"] == "verified":
        focus = (("The specific claim is supported. For reproducibility, compare the recorded checks on the same "
                 "source with the same tests or build settings. Verify the reported outcomes."),
                 "现有记录支持这项具体声明。请说明如何对相同源码用相同测试或构建配置复测，核对实际结果。")
    else:
        focus = ("Identify the most important failed or missing check and explain how to reproduce it.",
                 "指出最重要的失败项或缺失证据，建议具体的复测方法。")
    references = json.dumps(list(dict.fromkeys(row["step"] for row in events))[:3])
    exit_note = " A successful shell exit alone cannot prove a test passed." if has_exit else ""
    if zh:
        exit_note = "退出码为零不能证明测试通过。" if has_exit else ""
        prior = "历史记录仅供参考，不能证明本次执行成功。" if brief["history"] else ""
        return (
            "请用简体中文（Simplified Chinese）帮助开发者核验完成声明。保留既有核验结论，不重新判定。"
            "仅依据当前检查记录，不能推断未记录的行为。"
            + exit_note + focus[1] + prior + "只返回 JSON 对象。steps 必须为 " + references
            + "。risk 用一句中文说明证据范围，next_check 用一句中文说明核验步骤和预期结果。正文不要引用步骤编号。"
        )
    prior = " Historical matches are different runs. Explain only the current observations." if brief["history"] else ""
    return (
        "Help a developer check a completion claim. Keep the supplied verdict fixed. Use only recorded observations. "
        + focus[0] + exit_note + prior
        + " Return only a JSON object. Set steps to " + references
        + ". Write risk (one sentence on the scope of evidence) and next_check "
        "(one concrete check with an expected outcome) in English. Omit step numbers in prose."
    )


def advise(brief: dict, locale: str, settings) -> dict:
    from agent_trajviz.insight.assistant import complete_chat
    from agent_trajviz.insight.llm_config import resolve_session_settings

    config = resolve_session_settings(settings).config
    if not config.ready:
        return {"status": "configure"}
    prompt = _instructions(brief, locale)
    reply = complete_chat(config, prompt, [{"role": "user", "content": json.dumps(brief)}])
    if not isinstance(reply, str) or len(reply) > 4096:
        raise ValueError("Invalid analysis")
    parsed = json.loads(reply)
    if not isinstance(parsed, dict) or set(parsed) != {"risk", "next_check", "steps"}:
        raise ValueError("Invalid analysis fields")
    steps = parsed["steps"]
    available = {item["step"] for item in brief["observations"]}
    if (not isinstance(steps, list) or bool(steps) != bool(available) or len(steps) > 12
            or not all(type(i) is int and i in available for i in steps)):
        raise ValueError("Invalid evidence references")
    parsed["steps"] = list(dict.fromkeys(steps))
    if len(parsed["steps"]) > 3:
        raise ValueError("Too many evidence references")
    has_exit = any("exit" in item for item in brief["observations"])
    for key in ("risk", "next_check"):
        value = parsed[key]
        if (not isinstance(value, str) or not value.strip() or len(value) > 450 or
                (locale == "zh-CN" and not re.search(r"[\u3400-\u9fff]", value)) or
                re.search(r"(?:#|\bstep\s*|步骤\s*)\d+|第\s*\d+\s*步", value, re.IGNORECASE)):
            raise ValueError("Invalid analysis text")
        if not has_exit and re.search(r"\b(?:exit(?:ed)?|return code)\b|退出码|返回码", value, re.IGNORECASE):
            raise ValueError("Missing exit status")
    return {"status": "ready", **parsed}


def _review(run, state, settings, intent, request: gr.Request | None = None):
    """Accept only a selection in the browser's current, server-generated snapshot."""
    client = getattr(request, "session_hash", None)
    if not state or run is None or not is_latest_run(client, run) or not isinstance(intent, str) or len(intent) > 512:
        return gr.skip()
    try:
        action = json.loads(intent)
    except (ValueError, RecursionError):
        return gr.skip()
    if (not isinstance(action, dict) or action.get("revision") != state["revision"]
            or action.get("locale") not in ("en", "zh-CN") or type(action.get("token")) is not int
            or type(action.get("index")) is not int or action["index"] not in state["briefs"]):
        return gr.skip()
    try:
        result = advise(state["briefs"][action["index"]], action["locale"], settings)
    except Exception as exc:  # noqa: BLE001 - A malformed reply or provider error must not expose provider details.
        logger.warning("Workflow advice unavailable (%s)", type(exc).__name__)
        result = {"status": "failed"}
    if not is_latest_run(client, run):
        return gr.skip()
    payload = dict(result, revision=action["revision"], token=action["token"])
    return '<template data-obs-review="' + escape(json.dumps(payload), quote=True) + '"></template>'


def mount_review(app, workflow, run):
    ask = next((e for e in app.fns.values() if getattr(e.fn, "__name__", "") == "on_analysis_ask"
                and len(e.inputs) == 6 and isinstance(e.inputs[3], gr.State)), None)
    if ask is None:
        return None
    with app, workflow:
        state = gr.State(None)
        intent = gr.Textbox(elem_id="obs-review-action", elem_classes=["pc-bridge"])
        submit = gr.Button("Review evidence", elem_id="obs-review-submit", elem_classes=["pc-bridge"])
        response = gr.HTML(elem_id="obs-review-delivery", elem_classes=["pc-bridge"])
        submit.click(fn=_review, inputs=[run, state, ask.inputs[3], intent], outputs=[response],
                     show_progress="hidden", api_visibility="private", trigger_mode="multiple")
    return state


REVIEW_JS = """
  let ticket = 0, pendingReview;
  window.tvWorkflowClaimReview = (card, trace, index, locale) => {
    const zh = locale === 'zh-CN';
    const t = (en, cn) => zh ? cn : en;
    const line = (target, text, strong = false) => {
      const row = document.createElement(strong ? 'strong' : 'div');
      row.style.overflowWrap = 'anywhere';
      row.textContent = text;
      target.append(row);
    };
    const history = trace.steps[index].verification.history;
    if (history) {
      const title = t('Earlier runs · context only', '历史运行 · 仅供参考');
      line(card, title, true);
      if (!history.length) line(card, t('No matching earlier check.', '没有匹配的历史检查。'));
      for (const h of history) {
        const match = h.match === 'file' ? t('same file name', '同名文件') : t('same suite name', '同名测试套件');
        const kind = h.kind === 'build' ? t('Build', '构建') : t('Tests', '测试');
        const outcome = h.status === 'passed' ? t('passed', '通过') : t('failed', '失败');
        const counts = Number.isInteger(h.passed) ? ' ' + h.passed + '/' + (h.total ?? '?') : '';
        line(card, t('Run ', '历史记录 ') + h.run + ' · #' + h.step + ' · ' + match + ' (' + h.name + ') · ' + kind + ' ' + outcome + counts);
      }
    }
    if (!trace.review) return;
    const button = document.createElement('button');
    button.type = 'button';
    button.textContent = t('Suggest a check with AI', '让 AI 建议核验方法');
    const actions = document.createElement('div');
    actions.className = 'obs-evidence-buttons';
    actions.append(button);
    card.append(actions);
    const note = document.createElement('div');
    note.className = 'obs-evidence-note';
    note.textContent = t('Sends claim type, verdict, step numbers and check summaries, including matches, to the analysis model in Settings.',
      '将声明类型、核验结论、步骤编号和检查摘要（含匹配的历史检查）发送给设置中的分析模型。');
    card.append(note);
    const output = document.createElement('div');
    output.setAttribute('role', 'status');
    card.append(output);
    const show = result => {
      button.disabled = false;
      output.replaceChildren();
      if (result.status === 'ready') {
        line(output, t('AI suggestion', 'AI 建议') + result.steps.map(n => ' · #' + n).join(''), true);
        line(output, result.risk);
        line(output, result.next_check);
      } else if (result.status === 'configure') {
        line(output, t('Choose an analysis model in Settings.', '请先在设置中配置分析模型。'));
      } else {
        line(output, t('Advice unavailable. Try again.', '暂时无法生成建议，请重试。'));
      }
    };
    button.onclick = () => {
      const submit = root.querySelector('#obs-review-submit button, button#obs-review-submit');
      const intent = {revision:trace.revision, index, locale, token:++ticket};
      if (!submit || !window.tvSetGradioText?.('#obs-review-action', JSON.stringify(intent))) {
        show({status:'failed'});
        return;
      }
      pendingReview = {intent, card, show};
      button.disabled = true;
      output.textContent = t('Reviewing the checks…', '正在分析检查结果…');
      queueMicrotask(() => submit.click());
    };
  };
  new MutationObserver(() => {
    if (!pendingReview) return;
    const {intent, card, show} = pendingReview;
    if (!card.isConnected) { pendingReview = null; return; }
    const node = root.querySelector('#obs-review-delivery [data-obs-review]');
    if (!node) return;
    const result = JSON.parse(node.dataset.obsReview);
    if (result.revision !== intent.revision || result.token !== intent.token) return;
    pendingReview = null;
    show(result);
  }).observe(root, {childList:true, subtree:true, attributeFilter:['data-obs-review']});
"""
