"""Deterministic, bilingual guidance for the dashboard and local issue exports."""

from __future__ import annotations

from dataclasses import dataclass

from agent_trajviz import Trajectory
from agent_trajviz.insight.issues import OverviewIssue, prepare_overview_issues
from agent_trajviz.insight.session import MAX_STEPS, session_from_run

from .native_quality import project_analysis, project_dashboard_session

Pair = tuple[str, str]


@dataclass(frozen=True)
class Guidance:
    title: Pair
    inspect: Pair
    fix: Pair
    verify: Pair
    # Only reusable project instructions can be proposed in a separate worktree.
    auto_fix: bool = False


_GUIDES = {
    "fruitless": Guidance(
        ("Searches without matches", "连续搜索无结果"),
        ("Compare the search roots, file filters and spelling across the empty results.",
         "对比连续未命中的搜索，检查目录、文件过滤条件和拼写。"),
        ("After several empty searches, check the working directory and try a shorter, known identifier.",
         "多次搜索无结果时，先确认工作目录，再用已知的短标识符搜索。"),
        ("Check that the search finds a known example before narrowing the query.",
         "先确认能找到已知示例，再逐步收窄搜索范围。"),
        auto_fix=True,
    ),
    "repeated_search": Guidance(
        ("Repeated empty search", "重复执行无结果的搜索"),
        ("Compare the repeated query and path. Check whether files changed between attempts.",
         "对比重复搜索的关键词和路径，确认期间文件是否发生变化。"),
        ("If a search returns no matches and files are unchanged, adjust the query or scope before retrying.",
         "搜索无结果且文件未变时，先调整关键词或范围再重试。"),
        ("Check that the next search finds a relevant location or rules out a different possibility.",
         "确认下一次搜索能定位相关内容，或排除另一种可能。"),
        auto_fix=True,
    ),
    "bash_read": Guidance(
        ("Shell used to read files", "通过命令行读取文件"),
        ("Check which lines were needed and whether the agent had a file reader.",
         "查看实际需要哪些行，以及智能体当时是否能使用文件读取工具。"),
        ("For plain file inspection, prefer a line range in the file reader when available.",
         "只需查看文件内容时，优先使用可用的文件读取工具，并指定行范围。"),
        ("Check that the excerpt includes the relevant definition and enough surrounding lines.",
         "确认片段包含目标定义和必要的上下文。"),
        auto_fix=True,
    ),
    "oversized_output": Guidance(
        ("Oversized tool output", "工具输出过长"),
        ("Compare the largest result with the lines used in the next decision.",
         "找出最长的工具输出，对照下一步实际用到了哪些行。"),
        ("For large results, request a relevant line range or a concise summary while preserving errors and exit status.",
         "结果过长时，按行截取相关内容或请求简短摘要，同时保留错误信息和退出状态。"),
        ("Compare token use on a similar step and confirm the first failure is still visible.",
         "对比相似步骤的 Token 用量，确认仍能看到首个失败原因。"),
        auto_fix=True,
    ),
    "redundant_reread": Guidance(
        ("Repeated file read", "重复读取文件"),
        ("Check whether the file changed or the earlier excerpt left the context.",
         "检查文件是否已修改，先前的片段是否仍在上下文中。"),
        ("Reuse a recent file excerpt when it is still current and in context. Recheck it before editing if unsure.",
         "若最近读取的片段仍然有效且在上下文中，直接复用。编辑前如有疑问，先核对最新内容。"),
        ("Confirm the next edit applies to the expected lines without another full read.",
         "确认下一次编辑准确落在目标行，无需再读取整个文件。"),
        auto_fix=True,
    ),
    "blind_retry": Guidance(
        ("Repeated failed call", "重复调用失败"),
        ("Compare the inputs and first error. Distinguish invalid input from a transient failure or a denial.",
         "对照输入和首条错误，区分参数错误、临时故障和授权被拒。"),
        ("Before retrying a failed call, check the cause and what changed. Stop if permission was denied.",
         "重试前先查明失败原因和已变化的条件。若授权被拒，停止该操作。"),
        ("Confirm one corrected attempt succeeds or record the unresolved blocker.",
         "确认修正后一次即可成功，否则记录尚未解决的阻碍。"),
        auto_fix=True,
    ),
    "stalled_plan": Guidance(
        ("Stalled plan item", "计划项停滞"),
        ("Find the last completed item and the first unmet prerequisite.",
         "找到最后完成的一项，以及尚未满足的第一个前置条件。"),
        ("Split the blocked item into one testable next step and record what still depends on others.",
         "把受阻项拆成一个可以验证的下一步，并记录仍依赖外部的部分。"),
        ("Mark the step complete only when its result is visible.",
         "看到具体结果后再将该步骤标记为完成。"),
    ),
    "plan_resets": Guidance(
        ("Plan resets", "反复重置计划"),
        ("Compare the last two plans for changes to the goal or acceptance criteria.",
         "对比最近两份计划，检查目标或验收条件是否变化。"),
        ("Keep completed items and revise only the steps affected by new evidence.",
         "保留已完成项，仅修改受新证据影响的步骤。"),
        ("Check that each original requirement still maps to an item or a documented scope change.",
         "逐项确认原需求仍有对应任务，或已记录范围变化。"),
    ),
    "edit_thrash": Guidance(
        ("Repeated edits to the same file", "反复修改同一文件"),
        ("Review the cumulative diff for reversals or overlapping edits.",
         "查看累计差异，定位反复撤回或相互覆盖的修改。"),
        ("Define a failing case first, then change the smallest block that addresses it.",
         "先明确一个失败用例，再仅修改能解决该问题的最小代码块。"),
        ("Run the focused check and review the diff for unrelated changes.",
         "运行针对性检查，确认差异中没有无关修改。"),
    ),
    "user_repeat": Guidance(
        ("Repeated user request", "用户重复提出要求"),
        ("Compare the requests and the intervening reply for an omitted requirement.",
         "对照两次请求及中间的答复，查找遗漏的要求。"),
        ("Address the missing deliverable directly. Ask for clarification only if a decision is still needed.",
         "直接补上缺失的交付内容。只有仍需用户决策时才追问。"),
        ("Check the result against the latest wording and show the evidence.",
         "按用户最近的表述核对结果，并展示验证依据。"),
    ),
    "unvalidated_writes": Guidance(
        ("Changes without visible validation", "修改后未见验证记录"),
        ("Check whether tests ran elsewhere or the recording ended before validation.",
         "确认是否已在别处运行测试，或记录是否在验证前就已结束。"),
        ("Choose the smallest relevant test or a read-only diff check. Note any missing prerequisites.",
         "选择最相关的小范围测试，或只读检查差异，并记录缺少的前置条件。"),
        ("Record the check and outcome, including anything still untested.",
         "记录验证方式和结果，明确标注仍未验证的部分。"),
    ),
    "compaction_grew": Guidance(
        ("Context grew after compaction", "压缩后上下文变大"),
        ("Compare input tokens before and after compaction. Look for a new large result in the same turn.",
         "对比压缩前后的输入 Token，检查同一轮是否新增了大量工具输出。"),
        ("Keep decisions, constraints and pending checks in the summary. Refer to long logs by location.",
         "摘要中保留决策、约束和待验证项。长日志只记录位置。"),
        ("Compare the next prompt size and confirm pending tasks survived the summary.",
         "对比下一次请求的大小，并确认待办项没有丢失。"),
    ),
    "compaction_premature": Guidance(
        ("Early context compaction", "提前压缩上下文"),
        ("Check the window limit and whether the user requested compaction at a task boundary.",
         "核对上下文上限，查看用户是否在任务切换时主动要求压缩。"),
        ("Keep intentional compactions. For avoidable ones, narrow the next large read before compressing again.",
         "保留有意进行的压缩。若压缩并非必要，先限制下一次大量读取的范围。"),
        ("Check that later steps retain key constraints without reloading earlier results.",
         "确认后续步骤仍保留关键约束，无需重新加载先前结果。"),
    ),
    "compaction_thin_read": Guidance(
        ("Limited context after compaction", "压缩后上下文不足"),
        ("Compare the first edit after compaction with the facts preserved in the summary.",
         "核对压缩后的首次编辑，检查摘要是否保留了所需信息。"),
        ("Reopen the affected lines and confirm the current constraints before continuing edits.",
         "继续编辑前重新查看受影响的行，并确认当前约束。"),
        ("Review the diff and run a focused check for the behavior that changed.",
         "复查修改差异，针对变化的行为执行验证。"),
    ),
    "bottleneck_idle": Guidance(
        ("Idle or queue delay", "空闲或排队耗时"),
        ("Compare the gap with user pauses, queue times and rate-limit responses.",
         "把时间间隔与用户暂停、排队和限流记录进行对照。"),
        ("Leave intentional pauses alone. If throttling is confirmed, reduce concurrent calls and honor retry delays.",
         "主动暂停无需处理。若确认限流，减少并发调用，并遵守重试等待时间。"),
        ("Compare idle time for similar runs with the same workload.",
         "在相同负载下对比类似运行的空闲时间。"),
    ),
    "bottleneck_tool": Guidance(
        ("Slow tool execution", "工具执行缓慢"),
        ("Find the longest tool call and check its paths, input size and network wait.",
         "定位耗时最长的工具调用，检查路径、输入规模和网络等待。"),
        ("Narrow the target for exploratory runs. Keep the required full validation before completion.",
         "探索时缩小目标范围。完成前仍需执行必要的完整验证。"),
        ("Compare tool time on equivalent inputs and check that the result is complete.",
         "对比等价输入下的工具耗时，并确认结果完整。"),
    ),
    "bottleneck_context": Guidance(
        ("Slow prompt processing", "上下文处理缓慢"),
        ("Compare fresh input and cache reads with the preceding model call.",
         "对比上一次模型调用，查看新增输入和缓存读取量。"),
        ("Keep stable instructions together and replace repeated large excerpts with focused ranges.",
         "将固定指令集中保留，对反复出现的大段内容只引用必要范围。"),
        ("Compare fresh tokens and prompt processing time on similar steps.",
         "对比相似步骤的新增 Token 和上下文处理耗时。"),
    ),
    "bottleneck_inference": Guidance(
        ("Slow model response", "模型响应缓慢"),
        ("Compare response length and model time with adjacent steps using the same model.",
         "对比相邻步骤中同一模型的回复长度和耗时。"),
        ("Request one concrete result at a time and omit repeated recaps of completed work.",
         "每次聚焦一个具体结果，省去对已完成工作的反复回顾。"),
        ("Check that response time improves without losing any acceptance criteria.",
         "确认响应时间缩短，且所有验收条件仍得到满足。"),
    ),
    "system_error": Guidance(
        ("System tool error", "系统工具错误"),
        ("Check the first failure for missing paths, unavailable tools or an expected empty result.",
         "检查首次失败是否由路径缺失、工具不可用或预期的空结果引起。"),
        ("Correct a confirmed path or argument error. Keep existing permissions and stop on denied access.",
         "仅修正确认有误的路径或参数。保留权限设置，遇到拒绝访问时停止。"),
        ("Check the next successful read or record the environment prerequisite.",
         "核实后续读取是否成功，或记录所需的环境条件。"),
    ),
    "cascade": Guidance(
        ("Failure chain", "连续失败"),
        ("Start at the first failed step and identify which later steps depended on its output.",
         "从第一个失败步骤开始，查明哪些后续步骤依赖其输出。"),
        ("Resolve the earliest confirmed cause before revisiting dependent operations.",
         "先解决最早确认的原因，再检查依赖该结果的操作。"),
        ("Verify the prerequisite separately and check whether downstream errors still occur.",
         "单独验证前置条件，再检查后续错误是否仍然出现。"),
    ),
    "recovered_error": Guidance(
        ("Error with an observed recovery", "有恢复记录的错误"),
        ("Compare the failed attempt with the next successful operation.",
         "对比失败尝试和后续成功的操作。"),
        ("Keep the successful approach if it meets the original goal. Avoid repeating a completed operation.",
         "若恢复后已达到原目标，沿用成功做法，避免重复执行已完成的操作。"),
        ("Confirm that every affected step recovered before closing the issue.",
         "逐项确认受影响的步骤均已恢复，再关闭该问题。"),
    ),
    "tool_errors": Guidance(
        ("Tool error", "工具错误"),
        ("Check the first error and exit status. An empty search, cancellation or denied action can be expected.",
         "核对首条错误和退出状态。搜索无结果、取消或授权被拒都可能符合预期。"),
        ("Correct only a confirmed input or prerequisite problem. Respect cancellations and permission decisions.",
         "仅修正确认存在的输入或前置条件问题。尊重用户的取消和权限选择。"),
        ("Verify the intended result with a read-only check before considering another attempt.",
         "先通过只读检查确认预期结果，再考虑是否需要重试。"),
    ),
    "other": Guidance(
        ("Finding for review", "待核实的问题"),
        ("Review the linked steps and the next outcome to confirm the effect on the task.",
         "查看相关步骤和后续结果，确认对任务的影响。"),
        ("If the issue persists, isolate one cause and try the smallest reversible change.",
         "若问题仍存在，先定位一个原因，再尝试最小的可撤销修改。"),
        ("Repeat the focused check under the same conditions and compare the outcomes.",
         "在相同条件下重复针对性检查并对比结果。"),
    ),
}


def category_for(issue: OverviewIssue) -> str:
    """Use only the detector and its subtype. Later fields may contain paths or arbitrary text."""
    family, _, rest = issue.source_id.partition(":")
    subtype = rest.partition(":")[0]
    if family == "fail":
        if subtype == "system":
            return "system_error"
        return "recovered_error" if issue.why.startswith("Typical recovery: ") else "tool_errors"
    if family == "cascade":
        return "cascade"
    if family == "bottleneck":
        subtype = "bottleneck_" + subtype
    elif family != "antipattern":
        return "other"
    return subtype if subtype in _GUIDES else "other"


def issue_title(category: str) -> Pair:
    return _GUIDES[category].title


def instruction_for(category: str) -> str | None:
    """Never use diagnostic excerpts or generated text as project instructions."""
    guide = _GUIDES.get(category)
    return guide.fix[0] if guide and guide.auto_fix else None


def guidance_for(issue: OverviewIssue) -> Guidance:
    return _GUIDES[category_for(issue)]


def issue_row(issue: OverviewIssue, number: int) -> dict:
    category = category_for(issue)
    guide = _GUIDES[category]
    return {
        "id": number,
        "kind": issue.kind,
        "category": category,
        "related_steps": list(dict.fromkeys(issue.steps)),
        "title": guide.title[0],
        "title_zh": guide.title[1],
        "guidance": {
            language: {"inspect": guide.inspect[i], "fix": guide.fix[i], "verify": guide.verify[i]}
            for i, language in enumerate(("en", "zh"))
        },
        # Downloads are also available on read-only hosts and for historical sessions.
        "has_predefined_instruction": guide.auto_fix,
    }


def applied_category(run: Trajectory) -> str | None:
    """An inherited issue stays visible, but its installed instruction is no longer an action."""
    report = getattr(project_analysis(run), "auto_fix_comparison", None)
    if not report or report["reason"] in {"instruction_missing", "wrong_directory"}:
        return None
    return report["category"]


def issue_actions(run: Trajectory, rows: list[dict], *, live: bool) -> list[dict]:
    """Resolve against the dashboard's ranking. A pane row number is never an approval ID."""
    if not rows:
        return []
    # Auto-fix excludes truncated dashboards. Avoid reanalyzing a 2,000-step slice on every refresh.
    ranked = (prepare_overview_issues(project_dashboard_session(session_from_run(run)))
              if len(run.steps) <= MAX_STEPS else [])
    numbers = {(i.source_id, i.kind, i.title, i.steps): n for n, i in enumerate(ranked, 1)}
    applied = applied_category(run) if live else None
    actions = []
    for row in rows:
        issue = OverviewIssue(**row)
        category = category_for(issue)
        guide = guidance_for(issue)
        number = numbers.get((issue.source_id, issue.kind, issue.title, tuple(issue.steps)))
        actions.append({"issue_id": number, "category": category, "title_zh": guide.title[1],
                        "suggestion": guide.fix[0], "suggestion_zh": guide.fix[1],
                        "auto_fix_id": number if live and guide.auto_fix and category != applied else None})
    return actions


def issue_export(run: Trajectory) -> dict:
    """Match the dashboard's ranking and step limit without exporting transcript content."""
    session = project_dashboard_session(session_from_run(run))
    issues = prepare_overview_issues(session)
    return {
        "schema": "trajviz_obs.issues.v1",
        "steps_total": session.steps_total,
        "steps_shown": len(session.steps),
        "truncated": session.truncated,
        "issue_count": len(issues),
        "issues": [issue_row(issue, i) for i, issue in enumerate(issues, start=1)],
    }
