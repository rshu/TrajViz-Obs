"""Private dashboard comparison for an explicit, recorded experiment pair."""

from __future__ import annotations

from difflib import unified_diff
from html import escape
from pathlib import Path
from uuid import uuid4

from agent_trajviz.i18n import paired_text as p

from .errors import BridgeError
from .paired_experiment import DOWNSTREAM_STAGES
from .paired_experiment_completion import backtrace_events, evaluate_completion

_PAIR = {"request": ("Single model response", "单次模型响应"), "agent": ("Agent run", "智能体执行")}
_BASELINE = ("A · Baseline", "A · 基线")
_VARIANT = ("B · Variant", "B · 变体")
_UNAVAILABLE = ("Unavailable", "不可用")
_TEXT_LIMIT = 48_000
_DIFF_LIMIT = 64_000
_DIFF_INPUT_LIMIT = 256_000
_DIFF_LINES_LIMIT = 4_000
_EVENT_DETAIL_LIMIT = 2_400

# Gradio sets a base URL, so fragment links can reload the dashboard and
# discard the active pair. Resolve local targets only in this result panel.
_JUMP_JS = """
element.addEventListener('click', event => {
  const origin = event.target.closest?.('button.ab-jump');
  if (!origin) return;
  const destination = element.querySelector('#' + CSS.escape(origin.getAttribute('aria-controls')));
  if (!destination) return;
  element.querySelector('.ab-selected')?.classList.remove('ab-selected');
  destination.classList.add('ab-selected');
  destination.focus({preventScroll:true});
  destination.scrollIntoView({block: 'center'});
});
"""

_STYLE = """
<style>
#obs-paired-experiments .ab-body h3, #obs-paired-experiments .ab-body h4 {
  margin: 0 0 .45rem;
}
#obs-paired-experiments .ab-body section { margin-block: 1.3rem; }
#obs-paired-experiments .ab-meta {
  display: flex; column-gap: 1rem; row-gap: .3rem; flex-wrap: wrap;
  margin: 0 0 .75rem; color: var(--body-text-color-subdued);
}
#obs-paired-experiments .ab-meta span { overflow-wrap: anywhere; }
#obs-paired-experiments .ab-body .ab-muted { color: var(--body-text-color-subdued); }
#obs-paired-experiments details.ab-details { margin-block: .55rem; }
#obs-paired-experiments details.ab-details > summary {
  cursor: pointer; font-weight: 550; overflow-wrap: anywhere;
}
#obs-paired-experiments .ab-columns {
  display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 1rem;
}
#obs-paired-experiments .ab-columns > * { min-width: 0; }
#obs-paired-experiments .ab-claim {
  border: 1px solid var(--border-color-primary); border-radius: .5rem;
  padding: .7rem .85rem; overflow-wrap: anywhere;
}
#obs-paired-experiments .ab-claim strong { display: block; margin-block: .2rem; }
#obs-paired-experiments [data-verdict="verified"] strong {
  color: color-mix(in srgb, #009568 75%, var(--body-text-color));
}
#obs-paired-experiments [data-verdict="contradicted"] strong {
  color: color-mix(in srgb, #dd4032 76%, var(--body-text-color));
}
#obs-paired-experiments .ab-route {
  display: flex; flex-wrap: wrap; gap: .4rem; margin-block: .6rem .2rem;
}
#obs-paired-experiments .ab-jump {
  color: var(--color-accent); cursor: pointer; text-decoration: underline;
  text-underline-offset: .15rem; overflow-wrap: anywhere; text-align: start;
}
#obs-paired-experiments .ab-route .ab-jump {
  padding: .2rem .45rem; border-radius: .35rem; border: 1px solid var(--border-color-primary);
  text-decoration: none; font-size: .9em;
}
#obs-paired-experiments .ab-route .ab-jump:hover { text-decoration: underline; }
#obs-paired-experiments .ab-body [id] { scroll-margin-block-start: 6rem; }
#obs-paired-experiments .ab-body :is(.ab-selected, .ab-jump:focus-visible) {
  outline: 2px solid var(--color-accent); outline-offset: -2px;
}
#obs-paired-experiments .ab-return { display: none; margin-block-start: .4rem; }
#obs-paired-experiments .ab-selected > .ab-return { display: block; }
#obs-paired-experiments .ab-scroll { overflow-x: auto; }
#obs-paired-experiments .ab-table { width: 100%; border-collapse: collapse; table-layout: fixed; }
#obs-paired-experiments .ab-table th, #obs-paired-experiments .ab-table td {
  padding: .45rem .6rem; border-bottom: 1px solid var(--border-color-primary);
  text-align: left; vertical-align: top; overflow-wrap: anywhere;
}
#obs-paired-experiments .ab-table th { font-weight: 550; }
#obs-paired-experiments .ab-metrics th:first-child { width: 30%; }
#obs-paired-experiments .ab-metrics .ab-number { font-variant-numeric: tabular-nums; }
#obs-paired-experiments .ab-first {
  background: color-mix(in srgb, var(--color-accent) 12%, transparent);
}
#obs-paired-experiments .ab-event small { display: block; margin-top: .2rem; }
#obs-paired-experiments .ab-event-badge { font-weight: 550; }
#obs-paired-experiments .ab-body pre {
  margin: .4rem 0; padding: .6rem; max-block-size: 25rem; overflow: auto;
  border: 1px solid var(--border-color-primary); border-radius: .35rem;
  background: var(--background-fill-secondary); color: var(--body-text-color);
  white-space: pre-wrap; overflow-wrap: anywhere;
}
#obs-paired-experiments .ab-body pre > code { color: inherit; }
#obs-paired-experiments .ab-diff .ab-add {
  background: color-mix(in srgb, var(--color-accent) 15%, transparent);
}
#obs-paired-experiments .ab-diff .ab-remove {
  background: color-mix(in srgb, var(--color-accent) 8%, transparent);
}
@media (max-width: 600px) {
  #obs-paired-experiments .ab-columns { grid-template-columns: 1fr; gap: .5rem; }
  #obs-paired-experiments .ab-table td, #obs-paired-experiments .ab-table th { padding-inline: .35rem; }
}
</style>
"""


def _body(markup: str) -> str:
    return f'<div class="ab-body">{markup}</div>'


def _details(title: str, body: str) -> str:
    return f'<details class="ab-details"><summary>{title}</summary>{body}</details>'


def _muted(text: str) -> str:
    return f'<p class="ab-muted">{text}</p>'


def _grade(passed: bool | None) -> str:
    if passed is None:
        return p("Not graded", "未评分")
    return p("Pass", "通过") if passed else p("Fail", "未通过")


def _checks(checks: dict | None) -> str:
    return f'{checks["passed"]:,} / {checks["total"]:,}' if checks is not None else p(*_UNAVAILABLE)


def _number(value: float | None, spec: str, suffix: str = "") -> str:
    return f"{value:{spec}}{suffix}" if value is not None else p(*_UNAVAILABLE)


def _jump(target: str, label: str, extra: str = "") -> str:
    return f'<button type="button" class="ab-jump{extra}" aria-controls="{target}">{label}</button>'


def _destination(root: str, column: int, key: str, body: str) -> str:
    """Each link belongs to a single rendering of a single A/B arm."""
    if not root:
        return body
    card = f"{root}-{column}"
    return (f'<div id="{card}-{key}" tabindex="-1">{body}'
            + _jump(card, p("Back to verification", "返回核验结果"), " ab-return") + "</div>")


def _evaluation(baseline: dict, variant: dict, root: str) -> str:
    arms = (baseline, variant)
    rows = [(p("Outcome", "结果"),
             [_destination(root, i, "grade", _grade(arm.get("passed"))) for i, arm in enumerate(arms)], "")]
    if any(arm.get("outcome") for arm in (baseline, variant)):
        rows.append((p("Grader finding", "评分发现"),
                     [escape(arm["outcome"]) if arm.get("outcome") else p(*_UNAVAILABLE)
                      for arm in (baseline, variant)], ""))
    rows.append((p("Checks passed", "通过的检查"),
                 [_destination(root, i, "checks", _checks(arm.get("checks"))) for i, arm in enumerate(arms)], ""))
    for english, chinese, key, spec, suffix in (
        ("Model requests", "模型请求", "requests", ",", ""),
        ("Total tokens", "词元总数", "tokens", ",", ""),
        ("Elapsed time", "用时", "elapsed_seconds", ",.2f", " s"),
        ("Cost (USD)", "费用（美元）", "cost_usd", ",.4f", ""),
    ):
        before, after = baseline.get(key), variant.get(key)
        delta = _number(after - before, "+" + spec, suffix) if before is not None and after is not None else ""
        rows.append((p(english, chinese), [_number(before, spec, suffix), _number(after, spec, suffix)], delta))
    headers = (p("Measure", "指标"), p(*_BASELINE), p(*_VARIANT), p("B − A", "B − A"))
    heading = "".join(f'<th scope="col">{label}</th>' for label in headers)
    data = "".join(f'<tr><th scope="row">{field}</th>'
                   + "".join(f'<td class="ab-number">{value}</td>' for value in (*values, delta))
                   + "</tr>" for field, values, delta in rows)
    return (f'<section><h4>{p("Evaluation", "评估")}</h4>'
            f'<div class="ab-scroll"><table class="ab-table ab-metrics">'
            f'<thead><tr>{heading}</tr></thead><tbody>{data}</tbody></table></div></section>')


def _controls(controls: dict) -> str:
    if not controls:
        return ""
    names = {
        "identical_initial_files": ("Same initial files", "初始文件一致"),
        "identical_system_prompt": ("Same system prompt", "系统提示词一致"),
        "non_prompt_wire_fields_equal": ("Same non-prompt request fields", "请求中的非提示词字段一致"),
        "recorded_request_settings_equal": ("Same recorded request settings", "记录的请求设置一致"),
        "same_task": ("Same task", "任务一致"),
        "same_model": ("Same model", "模型一致"),
        "same_settings": ("Same model settings", "模型设置一致"),
        "same_workspace": ("Same starting workspace", "初始工作区一致"),
    }
    statuses = {True: p("Confirmed", "已确认"), False: p("Different", "存在差异"),
                None: p("Unverified", "未验证")}
    data = "".join(f"<li>{p(*names[key]) if key in names else escape(key.replace('_', ' '))}"
                   f" · {statuses[value]}</li>" for key, value in controls.items())
    title = p("Recorded controls", "已记录的控制条件")
    if False in controls.values():
        title += " · " + p("Differences recorded", "已记录差异")
    return _details(title, f"<ul>{data}</ul>")


def _evidence_text(text: str | None, maximum: int = _TEXT_LIMIT) -> str:
    if text is None:
        return _muted(p(*_UNAVAILABLE))
    clipped = len(text) > maximum
    note = _muted(p("Preview shortened.", "预览已截短。")) if clipped else ""
    return f'<pre tabindex="0"><code>{escape(text[:maximum])}</code></pre>{note}'


def _event(event: dict | None) -> str:
    if event is None:
        return '<span class="ab-muted">' + p("No aligned event", "无对齐事件") + "</span>"
    action = escape(event["action"])
    status = escape(event["status"])
    agent = escape(event["agent"])
    phase = escape(event.get("phase") or "")
    target = escape(event.get("target") or "")
    metadata = " · ".join(value for value in (agent, phase, status, target) if value)
    step = p(f'Step {event["step"]}', f'步骤 {event["step"]}')
    lead = f'<span class="ab-event-badge">{action}</span> · {step}'
    detail = event.get("detail")
    rendered = (_details(lead, _evidence_text(detail, _EVENT_DETAIL_LIMIT)) if detail
                else lead)
    outcomes = {"passed": ("Pass", "通过"), "failed": ("Fail", "未通过"), "unknown": ("Inconclusive", "证据不足")}
    results = []
    for record in event.get("observations", []):
        label = p("Test", "测试") if record["kind"] == "test" else p("Build", "构建")
        counts = (" · " + _checks(record)) if None not in (record["passed"], record["total"]) else ""
        results.append(f'<small>{label} · {p(*outcomes[record["status"]])}{counts}</small>')
    return f'<div class="ab-event">{rendered}<small>{metadata}</small>{"".join(results)}</div>'


def _trajectory(baseline: dict, variant: dict, root: str) -> str:
    from .paired_experiment_alignment import align_events

    before, after = baseline.get("events") or [], variant.get("events") or []
    if not before and not after:
        return f'<section><h4>{p("Trajectory", "轨迹")}</h4>' + _muted(
            p("No agent events recorded for this pair.", "此配对没有已记录的智能体事件。")) + "</section>"
    states = {
        "same": ("Aligned", "已对齐"), "changed": ("Changed", "存在差异"),
        "baseline_only": ("A only", "仅 A"), "variant_only": ("B only", "仅 B"),
    }
    renders = []
    found_first = False
    position = [0, 0]
    for row in align_events(before, after):
        relation = row["relation"]
        first = relation != "same" and bool(before) and bool(after) and not found_first
        found_first = found_first or first
        marker = p("First divergence", "首个分歧") + " · " if first else ""
        attr = ' class="ab-first" data-ab-first-divergence' if first else ""
        cells = []
        for column, key in enumerate(("baseline", "variant")):
            cell = _event(row[key])
            if row[key] is not None:
                cell = _destination(root, column, f"event-{position[column]}", cell)
                position[column] += 1
            cells.append(f"<td>{cell}</td>")
        renders.append(f'<tr{attr}>{"".join(cells)}<td>{marker}{p(*states[relation])}</td></tr>')
    note = ""
    if not before or not after:
        note = _muted(p("One arm has no recorded events. Alignment coverage is incomplete.",
                        "其中一组没有已记录事件。对齐覆盖不完整。"))
    return (f'<section><h4>{p("Trajectory", "轨迹")}</h4>{note}'
            f'<div class="ab-scroll"><table class="ab-table"><thead><tr><th scope="col">{p(*_BASELINE)}</th>'
            f'<th scope="col">{p(*_VARIANT)}</th><th scope="col">{p("Alignment", "对齐")}</th>'
            f'</tr></thead><tbody>{"".join(renders)}</tbody></table></div></section>')


_STAGE_LABELS = {
    "source": ("Final source", "最终源码"),
    "behavior": ("Behavior checks", "行为检查"),
    "build": ("App build", "应用构建"),
    "launch": ("App launch", "应用启动"),
    "interaction": ("User interaction or rendering", "用户交互或界面呈现"),
}
_STAGE_STATUSES = {
    "observed": ("Observed", "已观察"),
    "pass": ("Pass", "通过"),
    "fail": ("Fail", "未通过"),
    "blocked": ("Blocked", "受阻"),
    "not_run": ("Not run", "未运行"),
}


def _stage_result(record: dict | None) -> str:
    if record is None:
        return _muted(p("No evidence recorded", "无记录"))
    status = p(*_STAGE_STATUSES[record["status"]])
    english = record.get("detail") or ""
    chinese = record.get("detail_zh") or english
    detail = p(english or chinese, chinese) if english or chinese else ""
    return f'<strong>{status}</strong>' + (f'<br>{detail}' if detail else "")


def _downstream(baseline: dict, variant: dict, root: str) -> str:
    before, after = baseline.get("downstream") or {}, variant.get("downstream") or {}
    if not before and not after:
        return ""
    rows = "".join(
        f'<tr><th scope="row">{p(*_STAGE_LABELS[stage])}</th>'
        f'<td>{_destination(root, 0, stage, _stage_result(before.get(stage)))}</td>'
        f'<td>{_destination(root, 1, stage, _stage_result(after.get(stage)))}</td></tr>'
        for stage in DOWNSTREAM_STAGES if stage in before or stage in after
    )
    headings = "".join(f'<th scope="col">{name}</th>' for name in
                       (p("Stage", "阶段"), p(*_BASELINE), p(*_VARIANT)))
    return (f'<section data-ab-downstream><h4>{p("Downstream effects", "后续影响")}</h4>'
            f'<div class="ab-scroll"><table class="ab-table"><thead><tr>{headings}</tr></thead>'
            f'<tbody>{rows}</tbody></table></div></section>')


_VERDICTS = {
    "verified": ("Verified", "已验证"),
    "contradicted": ("Contradicted", "证据不符"),
    "partial": ("Partially verified", "部分验证"),
    "unverified": ("Unverified", "未验证"),
}
_CLAIM_TYPES = {
    "task": ("Task completed", "任务已完成"),
    "test": ("Tests passed", "测试已通过"),
    "edit": ("Edit applied", "修改已应用"),
    "build": ("Build succeeded", "构建已成功"),
}


def _claim_label(claim: dict) -> str:
    step = claim["step"]
    location = p(f"Step {step}", f"步骤 {step}") if step is not None else p("Final reply", "最终回复")
    return location + " · " + p(*_CLAIM_TYPES[claim["kind"]])


_ROUTE_LABELS = {
    "finish": ("Finish", "结束"), "check": ("Check", "检查"), "edit": ("Edit", "编辑"),
    "read": ("Read", "读取"), "failed_edit": ("Edit failed", "编辑失败"),
    "failed_check": ("Check failed", "检查失败"), "tool_error": ("Tool error", "工具错误"),
}


def _trace_links(arm: dict, card: str) -> str:
    links = []
    for position, kind in backtrace_events(arm):
        step = arm["events"][position]["step"]
        links.append(_jump(f"{card}-event-{position}", f"{p(*_ROUTE_LABELS[kind])} · {step}"))
    if not links:
        return _muted(p("No linked main-agent finish.", "没有关联到主智能体的结束步骤。"))
    return f'<div class="ab-route">{"".join(links)}</div>'


def _support(arm: dict, claim: dict, card: str) -> str:
    stage = claim["evidence"]
    if stage == "grade":
        evidence = p("Task grade", "任务评分") + " · " + _grade(arm.get("passed"))
    else:
        record = (arm.get("downstream") or {}).get(stage)
        status = p(*_STAGE_STATUSES[record["status"]]) if record else p(*_UNAVAILABLE)
        if stage == "behavior" and arm.get("checks"):
            status = _checks(arm["checks"]) + (" · " + status if record else "")
        evidence = p(*_STAGE_LABELS[stage]) + " · " + status
        if not record:
            if stage != "behavior" or not arm.get("checks"):
                return evidence
            stage = "checks"
    return _jump(f"{card}-{stage}", evidence)


def _app_gap(arm: dict, claim: dict | None, card: str) -> str:
    """Show where the available app evidence ends, even after a verified repair."""
    stages = arm.get("downstream") or {}
    for stage in ("build", "launch", "interaction"):
        record = stages.get(stage)
        if record and record["status"] == "pass":
            continue
        if claim and claim["evidence"] == stage:
            return ""
        label = p(*_STAGE_LABELS[stage])
        if record:
            detail = _jump(f"{card}-{stage}", label + " · " + p(*_STAGE_STATUSES[record["status"]]))
        else:
            detail = label + " · " + p("No evidence recorded", "无记录")
        return f"<div>{detail}</div>"
    return ""


def _claims(baseline: dict, variant: dict, root: str) -> str:
    cards = []
    for column, (label, arm) in enumerate(((_BASELINE, baseline), (_VARIANT, variant))):
        claim = evaluate_completion(arm)
        card = f"{root}-{column}"
        route = _trace_links(arm, card)
        verdict = claim["verdict"] if claim else "none"
        if claim:
            status = (f' · {_claim_label(claim)}<strong>{p(*_VERDICTS[verdict])}</strong>'
                      + _support(arm, claim, card))
        else:
            status = f'<strong>{p("No completion claim identified", "未识别到完成声明")}</strong>'
        cards.append(f'<div id="{card}" tabindex="-1" class="ab-claim" data-verdict="{verdict}">'
                     f'{p(*label)}{status}{_app_gap(arm, claim, card)}{route}</div>')
    delta = (p("Recorded task result", "已记录的任务结果")
             + f' · A {_grade(baseline.get("passed"))} → B {_grade(variant.get("passed"))}')
    return (f'<section data-ab-claims><h4>{p("Completion claims", "完成声明")}</h4><p>{delta}</p>'
            f'<div class="ab-columns">{"".join(cards)}</div>'
            + _muted(p("Select the evidence to inspect the final checks. Follow the numbered actions "
                       "backward to see how each agent reached its reply. Tool completion alone cannot verify the result.",
                       "点击证据查看最终检查结果，按步骤编号逆序回看两组操作。"
                       "仅凭工具执行结束无法确认最终结果。"))
            + "</section>")


def _response(arm: dict, agent: bool) -> str:
    claim = evaluate_completion(arm) if agent else None
    excerpt = (f'<div>{_claim_label(claim)}</div><q>{escape(claim["text"])}</q>' if claim else "")
    return excerpt + _evidence_text(arm.get("response"))


def _operation_label(operation: str) -> str:
    return p("Model selection", "模型选择") if operation == "model" else escape(operation.title())


def render_pair(pair: dict | None) -> str:
    if pair is None:
        return _body(_muted(p("Load a recorded experiment study to compare a pair.",
                              "加载已记录的实验以比较配对。")))
    baseline, variant = pair["baseline"], pair["variant"]
    root = "obs-ab-" + uuid4().hex if pair["level"] == "agent" else ""
    metadata = [p(*_PAIR[pair["level"]]), _operation_label(pair["operation"]), escape(pair["model"]),
                p(f'Repeat {pair["repeat"]}', f'第 {pair["repeat"]} 次')]
    identity = (p("Recorded pair", "已记录配对") + f'<div><code>{escape(pair["id"])}</code></div>'
                f'<div>{p(*_BASELINE)} <code>{escape(baseline["id"])}</code></div>'
                f'<div>{p(*_VARIANT)} <code>{escape(variant["id"])}</code></div>')
    return _body(f'<h3>{escape(pair["task"])}</h3><div class="ab-meta">'
                 + "".join(f"<span>{value}</span>" for value in metadata) + "</div>"
                 + _controls(pair["controls"])
                 + _details(p("Pair and trial IDs", "配对与试验 ID"), identity)
                 + _evaluation(baseline, variant, root)
                 + (_claims(baseline, variant, root) if root else "")
                 + _downstream(baseline, variant, root)
                 + (_trajectory(baseline, variant, root) if root else ""))


def _prompt_diff(before: str | None, after: str | None) -> str:
    if before is None or after is None:
        return _muted(p("A prompt is unavailable for one or both arms.",
                        "一组或两组的提示词不可用。"))
    if before == after:
        return _muted(p("The recorded prompt texts are identical.", "已记录的提示词文本一致。"))
    if len(before) + len(after) > _DIFF_INPUT_LIMIT or max(before.count("\n"), after.count("\n")) >= _DIFF_LINES_LIMIT:
        return _muted(p("The prompt texts exceed the dashboard diff limit.",
                        "提示词文本超出了仪表板的差异比较上限。"))
    def split(text):
        *complete, final = text.split("\n")
        return [line + "\n" for line in complete] + ([final] if final else [])

    lines = []
    length = 0
    clipped = False
    for line in unified_diff(split(before), split(after), "A · Baseline", "B · Variant"):
        if length + len(line) > _DIFF_LIMIT:
            clipped = True
            break
        length += len(line)
        kind = "ab-add" if line.startswith("+") else "ab-remove" if line.startswith("-") else ""
        rendered = f'<span class="{kind}">{escape(line)}</span>'
        if not line.endswith("\n"):
            rendered += "\n\\ No newline at end of file\n"
        lines.append(rendered)
    note = _muted(p("Diff preview shortened.", "差异预览已截短。")) if clipped else ""
    return '<pre class="ab-diff" tabindex="0"><code>' + "".join(lines) + f"</code></pre>{note}"


def render_evidence(pair: dict | None) -> str:
    if pair is None:
        return ""
    baseline, variant = pair["baseline"], pair["variant"]
    origins = {
        "request_messages": ("Archived request messages", "已归档的请求消息"),
        "submitted_prompt": ("Submitted task prompt", "提交给智能体的任务提示词"),
    }
    source = origins.get(pair.get("prompt_scope"))
    origin = _muted(p(*source)) if source else ""
    prompts = "".join(_details(p(*label), _evidence_text(arm.get("prompt")))
                      for label, arm in ((_BASELINE, baseline), (_VARIANT, variant)))
    responses = "".join(_details(p(*label), _response(arm, pair["level"] == "agent"))
                        for label, arm in ((_BASELINE, baseline), (_VARIANT, variant)))
    return _body(f'<h3>{p("Prompt and response evidence", "提示词与响应证据")}</h3>'
                 f'<code>{escape(pair["id"])}</code>'
                 f'<section><h4>{p("Prompt difference", "提示词差异")}</h4>{origin}'
                 f'{_prompt_diff(baseline.get("prompt"), variant.get("prompt"))}'
                 f'<div class="ab-columns">{prompts}</div></section>'
                 f'<section><h4>{p("Recorded responses", "已记录的响应")}</h4>'
                 f'<div class="ab-columns">{responses}</div></section>')


def _pairs(study: dict | None) -> list[dict]:
    return study["pairs"] if study is not None else []


def _pair_choice(pair: dict, revision: str) -> tuple[str, str]:
    operation = "Model selection" if pair["operation"] == "model" else pair["operation"].title()
    label = (f'{pair["task"]} · {operation} · {pair["model"]} · '
             f'{_PAIR[pair["level"]][0]} · Repeat {pair["repeat"]} · {pair["id"]}')
    return label, f'{revision}:{pair["id"]}'


def _pick(study: dict | None, revision: str, selection: str | None) -> dict | None:
    if not isinstance(selection, str):
        return None
    source, _, pair_id = selection.partition(":")
    if source != revision:
        return None
    return next((pair for pair in _pairs(study) if pair["id"] == pair_id), None)


def mount_paired_experiments(app, study: dict | None = None) -> None:
    import gradio as gr

    from .paired_experiment import read_study_file

    tab = next((component for component in app.blocks.values()
                if isinstance(component, gr.Tab) and component.label == "Comparison"), None)
    if tab is None:
        raise BridgeError("dashboard_incompatible", "TrajViz's Comparison tab is unavailable.")
    if any(getattr(child, "elem_id", None) == "obs-paired-experiments" for child in tab.children):
        return

    pairs = _pairs(study)
    first = pairs[0] if pairs else None
    initial_revision = uuid4().hex
    initial_choices = [_pair_choice(pair, initial_revision) for pair in pairs]
    with app, tab, gr.Column(elem_id="obs-paired-experiments") as panel:
        gr.HTML(_STYLE + "<h3>" + p("Paired A/B experiments", "配对 A/B 实验") + "</h3>")
        state = gr.State(study)
        revision = gr.State(initial_revision)
        with gr.Row():
            upload = gr.File(label="Experiment study JSON", file_types=[".json"], type="filepath",
                             height=100, elem_id="obs-ab-study-upload")
            chooser = gr.Dropdown(label="Recorded pair", choices=initial_choices,
                                  value=initial_choices[0][1] if initial_choices else None,
                                  interactive=bool(pairs), elem_id="obs-ab-pair-picker")
        with gr.Row():
            inspect = gr.Button("Inspect prompt and responses", interactive=bool(pairs),
                                scale=0, elem_id="obs-ab-inspect")
        evidence = gr.HTML(elem_id="obs-ab-evidence")
        result = gr.HTML(render_pair(first), elem_id="obs-ab-result", js_on_load=_JUMP_JS)
        tab.children.remove(panel)
        tab.children.insert(0, panel)

        def upload_study(path):
            try:
                loaded = read_study_file(Path(path)) if path is not None else study
            except BridgeError as exc:
                raise gr.Error(escape(exc.message), print_exception=False) from exc
            loaded_revision = uuid4().hex
            items = _pairs(loaded)
            choices = [_pair_choice(pair, loaded_revision) for pair in items]
            return (loaded, loaded_revision, gr.update(choices=choices,
                    value=choices[0][1] if choices else None, interactive=bool(choices)),
                    render_pair(items[0] if items else None), gr.update(interactive=bool(choices)), "")

        def choose_pair(document, current_revision, selection):
            pair = _pick(document, current_revision, selection)
            return (render_pair(pair), "") if pair is not None else (gr.skip(), gr.skip())

        def inspect_pair(document, current_revision, selection):
            pair = _pick(document, current_revision, selection)
            return render_evidence(pair) if pair is not None else gr.skip()

        private = {"show_progress": "hidden", "api_visibility": "private",
                   "concurrency_id": "obs-paired-experiments", "concurrency_limit": 1}
        upload.change(upload_study, inputs=upload, outputs=[state, revision, chooser, result, inspect, evidence], **private)
        # Validate the captured choice against the active study, including IDs
        # that may occur in more than one upload.
        chooser.input(choose_pair, inputs=[state, revision, chooser], outputs=[result, evidence],
                      preprocess=False, **private)
        inspect.click(inspect_pair, inputs=[state, revision, chooser], outputs=evidence, preprocess=False, **private)
