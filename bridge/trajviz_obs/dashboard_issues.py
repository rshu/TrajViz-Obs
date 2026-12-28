"""Attach the same local guidance to live and saved TrajViz Overview cards."""

from functools import cache
from html import escape

from agent_trajviz.i18n import paired_text
from agent_trajviz.insight.presenters import issues

from .fix_comparison import REASONS, comparison, percent_delta
from .issue_guidance import guidance_for, issue_row, issue_title
from .native_quality import _clone_native_function as clone


def _guided_card(issue, number, *, workflow_links):
    card = issues._issue_card(issue, number, workflow_links=workflow_links)
    guide = guidance_for(issue)
    rows = "".join(
        f"<div class='overview-issue-detail'><span class='overview-issue-label'>{paired_text(*label)}</span>"
        f"{paired_text(*advice)}</div>"
        for label, advice in (
            (("Inspect", "排查"), guide.inspect),
            (("Adjust", "调整"), guide.fix),
            (("Verify", "验证"), guide.verify),
        )
    )
    details = (
        "<details class='overview-issue-tech obs-issue-guidance'>"
        f"<summary>{paired_text('Detailed fix suggestions', '详细修复建议')}</summary>{rows}</details>"
    )
    # Keep the native evidence and AI action after the guidance. Both are optional.
    for marker in ("<details class='overview-issue-tech'>", "<button type='button' class='overview-issue-analyze'"):
        if marker in card:
            card = card.replace(marker, details + marker, 1)
            break
    else:
        card = card.removesuffix("</div>") + details + "</div>"

    # Keep all evidence visible in passive reports. In the live view use the
    # existing, localized title as a native keyboard-operable disclosure.
    frame, head, content = card.partition("<div class='overview-issue-head'>")
    title, end, body = content.partition("</div>")
    if not (workflow_links and head and end and frame.startswith("<div ") and body.endswith("</div>")):
        return card
    opened = " open" if number == 1 else ""
    if issue.judgment is not None:
        title += "<span class='overview-issue-label overview-issue-label-ai'>AI</span>"
    evidence, guidance, controls = body.removesuffix("</div>").partition(details)
    return (
        frame.replace("<div ", f"<details{opened} ", 1)
        + f"<summary class='overview-issue-head'>{title}</summary>"
        + evidence + f"<div class='obs-issue-actions'>{guidance}{controls}</div></details>"
    )


def _issue_text(key, **values):
    if key == "Ranked problems — click a step to open Workflow; expand Why for context":
        return paired_text("Select a step to inspect it in Workflow", "选择步骤，在工作流中查看证据")
    if key == "Ranked problems — step numbers refer to the recorded trajectory; expand Why for context":
        return paired_text("Step numbers refer to the recorded trajectory.", "步骤编号对应原始轨迹。")
    return issues.ui_text(key, **values)


def _summary_numbers(steps, metrics):
    # The native story divides cache reads by reads + input, ignoring cache
    # writes and missing observations. Leave cache hit rate to the token chart.
    tokens = metrics.get("tokens") or {}
    return issues._run_numbers_html(steps, {**metrics, "tokens": {"total": tokens.get("total")}})


_VERDICTS = {
    "pending": ("Waiting", "等待重试", "#64748b"),
    "inconclusive": ("Inconclusive", "证据不足", "#b45309"),
    "improved": ("Improved", "有所改善", "#07845e"),
    "unchanged": ("Unchanged", "未见变化", "#64748b"),
    "regressed": ("Regressed", "表现变差", "#c2410c"),
}
_MEASURES = {
    "affected_steps": ("Flagged steps", "问题步骤数"),
    "largest_output_chars": ("Largest result (chars)", "最长工具输出（字符）"),
    "tool_calls": ("Tool calls", "工具调用"),
    "tool_errors": ("Tool errors", "工具错误"),
    "total_tokens": ("Total tokens", "Token 总量"),
    "step_seconds": ("Step time (s)", "步骤总耗时（秒）"),
}


def _comparison_card(report):
    en, zh, color = _VERDICTS[report["status"]]
    before, after = report["before_turn"], report["after_turn"]
    caption = paired_text(f"Original turn {before}", f"原始第 {before} 轮") if before else ""
    cells = ""
    if report["after"]:
        caption += " → " + paired_text(f"Retry turn {after}", f"重试第 {after} 轮")
        for key, label in _MEASURES.items():
            pair = report["before"][key], report["after"][key]
            values = ["—" if value is None else f"{value:,}" for value in pair]
            delta = escape(percent_delta(*pair))
            cells += (f"<div><div style='font-size:12px;opacity:.85'>{paired_text(*label)}</div>"
                      f"<strong>{values[0]} → {values[1]}</strong> {delta}</div>")
    scope = paired_text(
        "This compares two main-agent turns. The issues below include earlier history. Verify the task result separately.",
        "仅对比主智能体的这两轮操作。下方的问题列表包含继承的历史记录，请另行核对任务结果。",
    ) if cells else ""
    actions = []
    if report["reason"] in {"waiting", "different_prompt", "incomplete"}:
        actions.append(
            f"{paired_text('Review and resend the exact prompt with', '核对并原样发送原提示词：')} "
            "<code class='obs-cli-cmd'>/obs auto_fix --retry</code>."
        )
    if report["reason"] != "wrong_directory":
        actions.append(
            f"{paired_text('In the fork, run', '在分支会话中运行')} "
            "<code class='obs-cli-cmd'>/obs auto_fix --finish</code> "
            f"{paired_text('to review the fix or', '查看修复建议，或运行')} "
            "<code class='obs-cli-cmd'>/obs auto_fix cleanup</code> "
            f"{paired_text('to check removal.', '检查如何移除副本。')}"
        )
    return (
        f"<section class='obs-fix-comparison' style='border:1px solid var(--ov-border,#cbd5e1);"
        f"border-left:4px solid {color};border-radius:8px;padding:12px 16px;margin:0 0 14px;overflow-wrap:anywhere'>"
        f"<strong>{paired_text('Auto-fix comparison', '自动修复前后对比')} · "
        f"{paired_text(*issue_title(report['category']))} · {paired_text(en, zh)}</strong>"
        f"<div>{caption + ' · ' if caption else ''}{paired_text(*REASONS[report['reason']])}</div>"
        f"<div style='display:flex;flex-wrap:wrap;gap:8px 24px;font-variant-numeric:tabular-nums;margin:6px 0'>{cells}</div>"
        f"<div style='font-size:12px;opacity:.85'>{scope}</div>"
        f"<div>{' '.join(actions)}</div></section>"
    )


@cache
def guided_issues_renderer():
    """Bind the leaf renderer locally, retaining native grouping, numbering and AI controls."""
    children = clone(issues._issue_group_children_html, {"_issue_card": _guided_card})
    group = clone(issues._issue_group_html, {"_issue_card": _guided_card, "_issue_group_children_html": children})
    cards = clone(issues._issue_cards_html, {"_issue_group_html": group})
    render = clone(issues.render_overview_issues_html, {"_issue_cards_html": cards, "ui_text": _issue_text})
    summary = clone(issues.build_run_summary_html, {"_run_numbers_html": _summary_numbers})
    # An expanded top finding already shows the title and action. Retain the
    # native verdict for empty states (including limited evidence) and reports.
    live = clone(render, {"_verdict_banner_html": lambda *args, **kwargs: ""})

    def ranked(rows, *, run_summary, workflow_links, **options):
        if not workflow_links or not rows:
            return render(rows, run_summary=run_summary, workflow_links=workflow_links, **options)
        # Keep task/outcome and progress visible. A metrics-only recap duplicates
        # the KPI strip, so give it a separate disclosure below the findings.
        recap = ""
        if run_summary.count("class='ov-run-row'") == 1:
            recap = ("<details class='obs-recap'><summary>" + paired_text("Run metrics", "运行指标")
                     + "</summary>" + run_summary + "</details>")
            run_summary = ""
        panel = live(rows, workflow_links=True, **options)
        urgent = any(row.kind in {"error", "risk"} for row in rows)
        label = paired_text("Needs attention", "需要关注") if urgent else paired_text("Review findings", "优先排查")
        return run_summary + panel.replace(issues.ui_text("Issues"), label, 1) + recap

    native = clone(issues.build_overview_issues_html, {
        "render_overview_issues_html": ranked, "build_run_summary_html": summary,
    })

    def overview(session, **kwargs):
        report = comparison(session.run)
        return (_comparison_card(report) if report else "") + native(session, **kwargs)

    return overview


def guided_issues_download():
    """Extend the browser's evidence-rich JSON while preserving its native fields and schema."""
    # The live JSON exporter imports the assistant's HTTP client. Offline charts do not need it.
    from agent_trajviz.insight import issue_export

    def pack(issue, number, steps):
        return issue_row(issue, number) | issue_export._pack_issue(issue, number, steps)

    native = clone(issue_export.build_issues_agent_export, {"_pack_issue": pack})

    def build(session, issues=None):
        doc = native(session, issues=issues)
        if report := comparison(session.run):
            doc["auto_fix_comparison"] = report
        return doc

    return clone(issue_export.write_issues_agent_export, {"build_issues_agent_export": build})
