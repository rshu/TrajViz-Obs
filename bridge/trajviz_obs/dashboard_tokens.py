"""Use recorded token evidence in the browser's token explanations."""

from __future__ import annotations

import inspect
import json
from functools import cache, wraps
from html import escape
from uuid import uuid4

import gradio as gr

from .errors import BridgeError
from .native_quality import _clone_native_function, dashboard_field_observed

_COUNTS = {
    "total": ("Total", "总量"), "input": ("Input", "输入"), "output": ("Output", "输出"),
    "cache_read": ("Cache read", "缓存读取"), "cache_write": ("Cache write", "缓存写入"),
    "reasoning": ("Reasoning", "思考"),
}
_REQUIRED_COUNTS = _COUNTS.keys() - {"reasoning"}


def _estimation_method(token_explain, paired_text):
    """Describe the upstream estimates using the constants that drive them."""
    note = paired_text(
        "Values marked ≈ are estimates based on available content. Their sum can differ from the provider’s count.",
        "带 ≈ 的项根据可见内容估算，各项合计可能与提供商记录的用量不同。",
    )
    cjk, other = token_explain.CJK_CHARS_PER_TOKEN, token_explain.OTHER_CHARS_PER_TOKEN
    tool_result, tool_batch = token_explain.TOOL_RESULT_WRAPPER_TOKENS, token_explain.TOOL_BATCH_WRAPPER_TOKENS
    user_message = token_explain.USER_MSG_WRAPPER_TOKENS
    tool_call, assistant = token_explain.TOOL_CALL_SYNTAX_TOKENS, token_explain.ASSISTANT_MSG_WRAPPER_TOKENS
    page = token_explain.RADIX_PAGE_TOKENS
    explanations = (
        paired_text(
            f"Text: divide basic CJK characters (U+4E00–U+9FFF) by {cjk} and other characters by {other}. "
            "Round the sum to the nearest whole number, with a minimum of one token for nonempty text.",
            f"文本：基本中日韩统一表意文字（U+4E00–U+9FFF）数量 ÷ {cjk} + 其他字符数 ÷ {other}。"
            "合计取最接近的整数，非空文本至少计 1 个 Token。",
        ),
        paired_text(
            f"Input framing adds about {tool_result} tokens per tool result, {tool_batch} per group of results from "
            f"the previous step, and {user_message} per user message. Output framing adds about {tool_call} per tool "
            f"call and {assistant} once for an assistant message with tool calls.",
            f"输入框架按每条工具结果约 {tool_result} 个 Token、上一步的整组结果约 {tool_batch} 个、"
            f"每条用户消息约 {user_message} 个估算。输出框架按每次工具调用约 {tool_call} 个估算，"
            f"有工具调用的助手消息另计一次约 {assistant} 个。",
        ),
        paired_text(
            "A partial SGLang cache page is estimated only when the cache-hit count matches "
            f"the previous call’s full pages of {page} tokens each.",
            f"仅当 SGLang 缓存命中量与上一次调用的整页 Token 数一致时，才按 {page} Token/页估算尾页。",
        ),
    )
    title = paired_text("How the estimates are calculated", "估算方法（带 ≈ 的数值如何得出）")
    return (f"<details class='tv-token-method'><summary>{title}</summary><p>{note}</p><ol>"
            + "".join(f"<li>{explanation}</li>" for explanation in explanations) + "</ol></details>")


@cache
def _token_presenters():
    from agent_trajviz.i18n import paired_text
    from agent_trajviz.insight import token_explain
    from agent_trajviz.insight.rendering import _diag_jump_onclick
    from agent_trajviz.insight.telemetry_quality import is_otel_step

    clone = _clone_native_function

    def remainder_text(english, chinese):
        prefix = "- System prompt and tool definitions ≈ "
        if english.startswith(prefix):
            estimate = english[len(prefix):].partition(" tok")[0]
            return paired_text(
                f"- Other input ≈ {estimate} tok (remainder after estimated messages and framing). "
                "This may include system prompts and tool definitions.",
                f"- 其他输入 ≈ {estimate} tok（扣除消息及其框架的估算后所得，可能包含系统提示和工具定义）。",
            )
        return paired_text(english, chinese)

    first_call = clone(token_explain._first_call_lines, {"paired_text": remainder_text})
    fresh_input = clone(token_explain._fresh_input_lines, {"_first_call_lines": first_call})
    native_render = clone(token_explain._render_token_step, {
        "field_observed": dashboard_field_observed, "_fresh_input_lines": fresh_input,
    })

    def render(step, index, previous, users):
        if step.get("role") == "assistant" and not is_otel_step(step):
            observed = {key for key in _COUNTS if dashboard_field_observed(step, f"tokens.{key}")}
            if observed and not _REQUIRED_COUNTS <= observed:
                heading = paired_text(f"Step {index}", f"第 {index} 步") + " · assistant"
                if model := step.get("model_id"):
                    heading += f" · {escape(str(model))}"
                title = paired_text("Available token counts", "可用的 Token 数量")
                jump = paired_text("Open step in Workflow →", "在工作流中查看该步 →")
                unavailable = paired_text("Unavailable", "不可用")
                # The raw counters may overlap. Show only recorded values and do
                # not infer a fresh-input or completion sum from partial usage.
                rows = [
                    f"<tr><th scope='row'>{paired_text(en, zh)}</th><td>"
                    f"{format(step['tokens'][key], ',') if key in observed else unavailable}</td></tr>"
                    for key, (en, zh) in _COUNTS.items()
                ]
                missing = paired_text("Some token counts are unavailable.", "部分 Token 数量不可用。")
                return (
                    "<div style='margin-top:0.4em;'>"
                    f"<div style='font-weight:600;margin-bottom:4px;'>{heading} — {title}"
                    f"<span class='insight-step-link' onclick=\"{_diag_jump_onclick(index)}\" "
                    f"style='margin-left:10px;font-weight:400;'>{jump}</span></div>"
                    f"<table>{''.join(rows)}</table><p>{missing}</p></div>"
                )
        return native_render(step, index, previous, users)

    contexts = clone(token_explain._step_contexts, {"field_observed": dashboard_field_observed})
    hint = token_explain.build_token_step_panel_html([])
    method = _estimation_method(token_explain, paired_text)

    def panel(steps):
        return hint + method if steps else hint

    return panel, contexts, render, method


def token_presenters():
    """Use the same evidence coverage for the summary and the selected step."""
    from .dashboard_metrics import token_summary_html

    return {
        "build_token_summary_html": token_summary_html,
        "build_token_step_panel_html": _token_presenters()[0],
    }


_TOKEN_DETAIL_JS = """() => {
    if (window.obsSelectTokenStep) return [];
    const delivery = document.querySelector('#obs-token-step-delivery');
    if (!delivery) return [];
    const panel = () => document.querySelector('.token-step-explain [data-obs-chart-revision]');
    let serial = 0;
    let pending;
    window.obsSelectTokenStep = (index, revision) => {
        const target = panel();
        if (!Number.isSafeInteger(index) || !revision || target?.dataset.obsChartRevision !== revision) return;
        const button = document.querySelector('#obs-select-token-step button, button#obs-select-token-step');
        const intent = {index, revision, token: ++serial};
        if (!button || !window.tvSetGradioText?.('#obs-token-step-input', JSON.stringify(intent))) return;
        pending = {...intent, node: target, reset: target.dataset.obsChartReset || ''};
        queueMicrotask(() => button.click());
    };
    const apply = () => {
        if (!pending) return;
        const data = delivery.querySelector('[data-obs-token-response]')?.dataset.obsTokenResponse;
        if (!data) return;
        let result;
        try { result = JSON.parse(data); } catch { return; }
        const target = panel();
        if (target !== pending.node || (target?.dataset.obsChartReset || '') !== pending.reset
            || result.revision !== pending.revision || result.token !== pending.token || result.index !== pending.index
            || target?.dataset.obsChartRevision !== result.revision || typeof result.html !== 'string') return;
        target.innerHTML = result.html;
        pending = null;
    };
    new MutationObserver(apply).observe(delivery, {childList: true, subtree: true,
        attributes: true, attributeFilter: ['data-obs-token-response']});
    return [];
}"""


def reset_token_panel(steps, revision: str) -> str:
    """Return a fresh default token-explanation placeholder stamped with *revision*."""
    panel = _token_presenters()[0]
    return (f'<div data-obs-chart-revision="{escape(revision, quote=True)}" '
            f'data-obs-chart-reset="{uuid4().hex}">{panel(steps)}</div>')


def _token_step_choices(steps, revision: str, scope: str | None = None) -> list[tuple[str, str]]:
    """Build keyboard-selectable step options matching token-bearing steps."""
    if not isinstance(steps, list) or not steps or not revision:
        return []
    indexed = [(i, step) for i, step in enumerate(steps) if isinstance(step, dict)]
    if isinstance(scope, str) and scope.startswith("agent:"):
        agent = scope.removeprefix("agent:")
        from agent_trajviz.insight.timeline_agents import bind_timeline_agents

        _, _, identity = bind_timeline_agents(steps)
        indexed = [(i, step) for i, step in indexed if identity(step) == agent]
    if not indexed:
        return []

    def has_breakdown(step: dict) -> bool:
        role = step.get("role")
        if role == "assistant":
            return True
        if role == "user":
            return False
        tokens = step.get("tokens") if isinstance(step.get("tokens"), dict) else {}
        total = tokens.get("total")
        return dashboard_field_observed(step, "tokens.total") and isinstance(total, (int, float)) and total > 0

    candidates = [(i, step) for i, step in indexed if has_breakdown(step)]
    if not candidates:
        candidates = [(i, step) for i, step in indexed if dashboard_field_observed(step, "tokens.total")]
    if not candidates:
        candidates = indexed
    choices: list[tuple[str, str]] = []
    for index, step in candidates:
        role = str(step.get("role") or "step")
        tokens = step.get("tokens") if isinstance(step.get("tokens"), dict) else {}
        total = tokens.get("total")
        if dashboard_field_observed(step, "tokens.total") and isinstance(total, (int, float)):
            label = f"Step {index} · {role} · {int(total):,} tok"
        else:
            label = f"Step {index} · {role}"
        choices.append((label, f"{revision}:{index}"))
    return choices


def mount_token_detail(app: gr.Blocks, chart_revision: gr.State) -> None:
    """Render the clicked bar's explanation from dashboard state on demand."""
    from agent_trajviz.insight.ui.shared import is_latest_run, safe_callback

    loader = next(entry for entry in app.fns.values() if getattr(entry.fn, "__name__", "") == "_do_load")
    original_load = loader.fn
    slots = inspect.getclosurevars(inspect.unwrap(loader.fn)).nonlocals["slots"]
    target = slots["token_step_html"]
    plot_callback = next((entry for entry in app.fns.values()
                          if "window.tvBindTokenStepExplain = function" in (entry.js or "")), None)
    start = "const panel = document.querySelector('.token-step-explain');"
    end = "gd.__tvTokenExplainHandler = handler;"
    if plot_callback is None or plot_callback.js.count(start) != 1 or plot_callback.js.count(end) != 1:
        raise BridgeError("dashboard_incompatible", "TrajViz's token chart click binding changed.")
    head, _, tail = plot_callback.js.partition(start)
    _, found, tail = tail.partition(end)
    if not found:
        raise BridgeError("dashboard_incompatible", "TrajViz's token chart click binding changed.")
    plot_callback.js = head + """window.obsSelectTokenStep?.(n, gd.layout?.meta?.obsChartRevision);
                        };
                        """ + end + tail

    _, contexts, render, method = _token_presenters()

    @safe_callback("Token explanation")
    def select_token_step(steps, run, revision, value, request: gr.Request | None = None):
        session = getattr(request, "session_hash", None)
        if not steps or run is None or not is_latest_run(session, run) or not isinstance(value, str) or len(value) > 256:
            return gr.skip()
        try:
            intent = json.loads(value)
        except ValueError:
            return gr.skip()
        if not revision or not isinstance(intent, dict) or intent.get("revision") != revision:
            return gr.skip()
        index, token = intent.get("index"), intent.get("token")
        if type(index) is not int or not 0 <= index < len(steps) or type(token) is not int or not 0 < token < 2**53:
            return gr.skip()
        previous, users = contexts(steps)[index]
        detail = render(steps[index], index, previous, users)
        if not is_latest_run(session, run):
            return gr.skip()
        markup = f"<div class='tv-token-step-detail' data-step='{index}'>{detail}</div>{method}"
        response = json.dumps({"revision": revision, "index": index, "token": token, "html": markup})
        return f'<span data-obs-token-response="{escape(response, quote=True)}"></span>'

    @safe_callback("Token step picker")
    def pick_token_step(steps, run, revision, selected, request: gr.Request | None = None):
        session = getattr(request, "session_hash", None)
        if not steps or run is None or not is_latest_run(session, run) or not isinstance(selected, str):
            return gr.skip()
        source, _, raw_index = selected.partition(":")
        if not revision or source != revision or not raw_index.isdigit():
            return gr.skip()
        index = int(raw_index)
        if not 0 <= index < len(steps):
            return gr.skip()
        previous, users = contexts(steps)[index]
        detail = render(steps[index], index, previous, users)
        if not is_latest_run(session, run):
            return gr.skip()
        return (f'<div data-obs-chart-revision="{escape(revision, quote=True)}">'
                f"<div class='tv-token-step-detail' data-step='{index}'>{detail}</div>{method}</div>")

    section = target.parent
    with app, section, gr.Row(visible=False, elem_classes=["obs-token-picker-row"]) as picker_row:
        picker = gr.Dropdown(label="Inspect step tokens", choices=[], value=None, interactive=True,
                             elem_id="obs-token-step-picker")
    section.children.remove(picker_row)
    section.children.insert(section.children.index(target) + 1, picker_row)

    scope = next((b for b in app.blocks.values() if getattr(b, "elem_id", None) == "obs-step-chart-scope"), None)

    @safe_callback("Token step picker scope")
    def sync_picker_for_scope(steps, run, revision, selected, request: gr.Request | None = None):
        from .dashboard_step_charts import _scope_choices

        session = getattr(request, "session_hash", None)
        if not steps or run is None or not is_latest_run(session, run) or not isinstance(selected, str):
            return gr.skip(), gr.skip()
        source, _, scope_value = selected.partition(":")
        if not revision or source != revision or scope_value not in {value for _, value in _scope_choices(steps)}:
            return gr.skip(), gr.skip()
        choices = _token_step_choices(steps, revision, scope=scope_value)
        return gr.update(choices=choices, value=None), gr.update(visible=bool(choices))

    with app:
        step = gr.Textbox(elem_id="obs-token-step-input", elem_classes=["obs-token-control"])
        button = gr.Button("Show token explanation", elem_id="obs-select-token-step", elem_classes=["obs-token-control"])
        delivery = gr.HTML(elem_id="obs-token-step-delivery", elem_classes=["obs-token-control"])
        button.click(select_token_step, [slots["state_steps"], slots["state_run"], chart_revision, step], delivery,
                     api_name="obs_token_step_detail", api_visibility="private", trigger_mode="always_last", show_progress="hidden")
        picker.input(pick_token_step, [slots["state_steps"], slots["state_run"], chart_revision, picker], [target],
                     api_name="obs_token_step_picker", api_visibility="private", trigger_mode="always_last",
                     show_progress="hidden", preprocess=False)
        if scope is not None:
            scope.input(sync_picker_for_scope, [slots["state_steps"], slots["state_run"], chart_revision, scope],
                        [picker, picker_row], api_name="obs_token_picker_scope", api_visibility="private",
                        trigger_mode="always_last", show_progress="hidden", preprocess=False)
        app.load(fn=None, js=_TOKEN_DETAIL_JS)

    @wraps(original_load)
    def load_with_token_panel(*args, **kwargs):
        outputs = original_load(*args, **kwargs)
        revision = outputs[chart_revision]
        outputs[target] = f'<div data-obs-chart-revision="{revision}">{outputs[target]}</div>'
        outputs[delivery] = ""
        choices = _token_step_choices(outputs[slots["state_steps"]], revision)
        outputs[picker] = gr.update(choices=choices, value=None)
        outputs[picker_row] = gr.update(visible=bool(choices))
        return outputs

    loader.fn = load_with_token_panel
    loader.outputs = [*loader.outputs, delivery, picker, picker_row]
