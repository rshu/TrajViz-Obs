"""Overview suggestions, bounded exports and instructions share one trusted catalogue."""

import json
from pathlib import Path
from types import SimpleNamespace

from agent_trajviz.insight import session
from agent_trajviz.insight.issues import IssueJudgment, OverviewIssue
from agent_trajviz.insight.presenters import issues
from agent_trajviz.insight.report import write_report_file
from agent_trajviz.insight.ui import overview_tab
from agent_trajviz.insight.ui.shared import drop_latest_run

from trajviz_obs.compat import write_dashboard_report
from trajviz_obs.dashboard_cmd import build_preloaded_insight
from trajviz_obs.dashboard_issues import guided_issues_renderer
from trajviz_obs.issue_guidance import instruction_for, issue_export, issue_row


def test_categories_preserve_step_zero_without_exporting_transcript_or_judge_text():
    secret = "private input and paths"
    safe = {"fruitless", "repeated_search", "bash_read", "oversized_output", "redundant_reread", "blind_retry"}
    patterns = safe | {"stalled_plan", "plan_resets", "edit_thrash", "user_repeat", "unvalidated_writes",
                       "compaction_grew", "compaction_premature", "compaction_thin_read", "tool_errors"}
    sources = {
        **{f"antipattern:{key}:0:{secret}": key for key in patterns},
        **{f"bottleneck:{key}:1:0": f"bottleneck_{key}" for key in ("idle", "tool", "context", "inference")},
        f"cascade:1:{secret}": "cascade", f"fail:system:0:{secret}": "system_error",
        f"fail:0:{secret}": "tool_errors", f"unknown:{secret}": "other", "unknown:oversized_output": "other",
    }
    for source, category in sources.items():
        issue = OverviewIssue("antipattern", secret, secret, secret, (0, 7), source, IssueJudgment(secret, secret))
        row = issue_row(issue, 5)
        assert secret not in json.dumps(row)
        assert row["id"] == 5 and row["related_steps"] == [0, 7] and row["category"] == category
        assert row["has_predefined_instruction"] is (category in safe)
        assert "auto_fix" not in row
        for name in ("inspect", "fix", "verify"):
            assert row["guidance"]["en"][name].isascii()
            assert not row["guidance"]["zh"][name].isascii()
        assert instruction_for(category) == (row["guidance"]["en"]["fix"] if category in safe else None)
    assert instruction_for(secret) is None
    recovered = OverviewIssue("error", secret, secret, f"Typical recovery: {secret}", source_id=f"fail:0:{secret}")
    assert issue_row(recovered, 1)["category"] == "recovered_error"


def test_export_is_stable_and_covers_only_the_visible_dashboard_steps(fixture_run, monkeypatch):
    report = issue_export(fixture_run)
    assert report == issue_export(fixture_run)
    assert report["issue_count"] > 0 and report["steps_shown"] == report["steps_total"] == len(fixture_run.steps)
    monkeypatch.setattr(session, "MAX_STEPS", 1)
    limited = issue_export(fixture_run)
    assert limited["truncated"] and limited["steps_total"] == report["steps_total"] and limited["steps_shown"] == 1
    assert limited["issues"] == [] and limited["issue_count"] == 0


def test_guidance_preserves_native_grouped_cards_and_ai_actions(fixture_run):
    loaded = session.session_from_run(fixture_run)
    rows = [
        OverviewIssue("bottleneck", f"Slow step {i}", "detail", steps=(i,), source_id=f"bottleneck:tool:{i}:{i}")
        for i in range(5)
    ]
    rows[1] = rows[1].with_judgment(IssueJudgment("the command", "Check input"))
    live = guided_issues_renderer()(loaded, issues=rows)
    assert "overview-issue-more" in live and "Check input" in live
    assert live.count("<details open class='overview-issue-card'") == 1
    assert live.count("<details class='overview-issue-card'") == len(rows) - 1
    assert live.count("<summary class='overview-issue-head'>") == len(rows)
    assert live.count("overview-issue-label-ai'>AI</span></summary>") == 1
    assert live.count("obs-issue-actions") == len(rows)
    for number in range(1, len(rows) + 1):
        assert live.count(f'data-issue-index="{number}"') == 1
    assert live.count("obs-issue-guidance") == len(rows) == live.count("overview-issue-analyze")
    assert "obs-issue-guidance" not in issues.build_overview_issues_html(loaded, issues=rows)


def test_triage_preserves_warnings_progress_and_escaped_evidence(fixture_run):
    loaded = session.session_from_run(fixture_run)
    render = guided_issues_renderer()
    rows = [OverviewIssue("error", "bad </summary><script>", "details", steps=(0,))]
    live = render(loaded, issues=rows)
    assert "Needs attention" in live and "需要关注" in live
    assert "expand Why" not in live and "Top issue:" not in live
    assert "<script>" not in live and "&lt;script&gt;" in live
    assert "tvGotoWorkflowStep(0)" in live
    assert live.index("overview-issue-card") < live.index("obs-recap")
    progress = render(loaded, issues=rows, ai_pending=True, progress=("Checking", "检查中"))
    assert "obs-recap" not in progress and "检查中" in progress and "aria-live='polite'" in progress
    done = render(loaded, issues=rows, ai_summary=("Task <one>", "Outcome <two>"))
    assert "obs-recap" not in done and "Task &lt;one&gt;" in done and "Outcome &lt;two&gt;" in done
    assert "No major issues detected" in render(loaded, issues=[])
    loaded.metrics["tool_unknown_outcomes"] = 1
    limited = render(loaded, issues=[])
    assert "Limited evidence" in limited and "No major issues detected" not in limited
    assert "limited evidence" in render(loaded, issues=rows)


def test_cache_hit_rate_uses_the_chart_denominator_only(fixture_run):
    from agent_trajviz.insight.presenters.overview import build_token_summary_html

    loaded = session.session_from_run(fixture_run)
    tokens = loaded.metrics["tokens"].copy()
    assert tokens["cache_write"] > 0
    assert "97% cache hit" in build_token_summary_html(loaded)
    for live in (True, False):
        assert "% cache hit" not in guided_issues_renderer()(loaded, workflow_links=live)
    assert loaded.metrics["tokens"] == tokens


def test_saved_token_summary_omits_rate_for_partial_cache_coverage(fixture_run, tmp_path):
    loaded = session.session_from_run(fixture_run)
    step = next(step for step in loaded.steps if step.get("role") == "assistant")
    step["_metrics_unavailable_fields"] = ["Cache Write"]
    dest = tmp_path / "partial.html"
    write_dashboard_report(write_report_file, loaded, dest=str(dest), dark=False, inline_plotly=False)
    saved = dest.read_text()
    assert "Largest step:" in saved
    assert "% cache hit" not in saved


def test_guidance_survives_browser_actions_and_saved_report(fixture_session, tmp_path, monkeypatch):
    monkeypatch.setenv("GRADIO_TEMP_DIR", str(tmp_path / "gradio"))
    settings = SimpleNamespace(config=SimpleNamespace(ready=False, missing=("ANALYZE_API_KEY",)))
    monkeypatch.setattr(overview_tab, "resolve_session_settings", lambda _settings: settings)
    app = build_preloaded_insight(str(fixture_session))
    request = SimpleNamespace(session_hash="issue-guidance")
    callbacks = {entry.api_name: entry for entry in app.fns.values()}
    export = callbacks["prepare_issues_agent_download"]
    suggest = callbacks["on_suggest_fixes"]
    reset = callbacks["reset_settings"]
    loader = next(entry for entry in app.fns.values() if getattr(entry.fn, "__name__", "") == "_do_load")
    try:
        loaded = loader.fn(str(fixture_session), False, "", request=request)
        strip = next(block for block in loaded if "overview-kpi-strip" in (block.elem_classes or []))
        assert "obs-metric-toggle" in loaded[strip]["value"]
        run, payload = (loaded[field] for field in export.inputs)
        rows = issue_export(run)["issues"]
        assert len(rows) == len(payload) > 0
        result = export.fn(run, payload, request=request)
        download = json.loads(Path(result["value"]).read_text())["issues"]
        for brief, detailed in zip(rows, download, strict=True):
            assert "evidence" in detailed
            for key in ("id", "category", "guidance", "related_steps", "has_predefined_instruction"):
                assert brief[key] == detailed[key]
        dest = tmp_path / "report.html"
        write_dashboard_report(write_report_file, session.session_from_run(run), dest=str(dest),
                               dark=False, inline_plotly=False)
        saved = dest.read_text()
        summary = next(loaded[block] for block in loaded if "token-summary-wrap" in (block.elem_classes or []))
        assert "97% cache hit" in summary and "缓存命中 97%" in summary
        assert saved.count(summary) == 1
        assert "data-issue-index=" not in saved
        assert "obs-metric-toggle" not in saved and "obs-issue-actions" not in saved
        assert ">Step numbers refer to the recorded trajectory.</span>" in saved
        assert "insight-step-index" in saved
        panel = suggest.outputs[0]
        markup = [loaded[panel], reset.fn(run.steps, run)[reset.outputs.index(panel)], saved]
        markup.extend(page for page, _ in suggest.fn(run, request=request))
        for page in markup:
            assert page.count("obs-issue-guidance") == len(rows)
            assert "Detailed fix suggestions" in page and "详细修复建议" in page
            for row in rows:
                assert row["guidance"]["zh"]["fix"] in page
                assert row["guidance"]["en"]["verify"] in page
    finally:
        drop_latest_run(request.session_hash)
