"""The overview text the model reads, and the inline table and sparkline renderers."""

from __future__ import annotations

import copy

from trajviz_obs.text import LINE_CHARS, _duration, render_overview, render_series, render_table


def test_workflow_summary_preserves_step_numbers_errors_and_missing_readings():
    rows = [
        {"step": 0, "category": "user", "tool_calls": 0, "tokens": 0, "tokens_observed": True},
        {"step": 92, "category": "tool_error", "tool_calls": 2, "tokens": 0, "tokens_observed": False,
         "duration_s": 0.01, "agent": "lint | check"},
        {"step": 94, "category": "final", "tool_calls": 0, "tokens": 32400, "duration_s": 245},
    ]
    table = render_table(rows, view_id="workflow", limit=2, offset=0)
    assert "| 0 | User | 0 | — | 0 |" in table
    assert r"| 92 | × Tool error · lint \| check | 2 | <0.1s | — |" in table
    assert "rows 1–2 of 3" in table
    assert "| 94 | Final | 0 | 4m05s | 32,400 |" in render_table(rows, view_id="workflow", limit=2, offset=2)


def test_cost_distinguishes_measured_estimated_zero_and_missing(fixture_snapshot):
    for value, expected in [(None, "—"), (0, "$0.00"), (0.003, "<$0.01"), (1.42, "$1.42"),
                            (-1, "—"), (float("nan"), "—"), (False, "—")]:
        snap = {**fixture_snapshot, "engine_usage": {"cost": {"usd": value}}}
        assert render_overview(snap).splitlines()[1].endswith(f"Cost {expected}")
    snap = {**fixture_snapshot, "engine_usage": {"cost": {"usd": 0.25, "source": "estimate"}}}
    assert "Cost ~$0.25" in render_overview(snap)


def test_overview_text_shape(fixture_snapshot):
    t = render_overview(fixture_snapshot)
    assert t.count("\n") <= 40 and "Health:" in t and "Issues:" in t
    assert fixture_snapshot["issues"][0]["evidence"] in t


def test_overview_does_not_rate_an_unmeasured_metric_as_good(fixture_snapshot):
    snap = {**fixture_snapshot, "health": [{"metric": "Tool Success", "status": "good", "label": "N/A"},
                                           {"metric": "Errors", "status": "good", "label": "0"}]}
    assert render_overview(snap).splitlines()[0] == "Health: Tool success — · Errors 0 (✓ Good)"


def test_overview_lines(fixture_snapshot):
    lines = render_overview(fixture_snapshot).splitlines()
    assert lines[0].startswith("Health: Cache efficiency 95.7% (✓ Good) · Tool success 95.8% (✓ Good)")
    assert "23 assistant steps" in lines[1] and "602,021 tokens" in lines[1] and "24 tool calls (95.8% success)" in lines[1]
    assert "Elapsed 1m45s" in lines[1]
    assert "Context: 15.8% of 200,000" in lines[2]
    assert any(line.startswith("1. ") and " — step 4 — " in line for line in lines)
    assert "Bottlenecks: none" in lines
    assert any(line.startswith("- Scaffold/tooling miss") for line in lines)
    assert not any(line.startswith("Warnings:") for line in lines)


def test_overview_unknown_window_and_warnings(fixture_snapshot):
    snap = copy.deepcopy(fixture_snapshot)
    snap["context"].update(window=None, window_source="unknown", current_pct=None, window_note="No window declared.")
    snap["trajviz"]["warnings"] = ["skipped 2 malformed lines"]
    t = render_overview(snap)
    assert "Context: —" in t and "\nWindow: No window declared." in t and "Warnings: skipped 2 malformed lines" in t


def test_long_window_note_cannot_hide_peak_or_compactions(fixture_snapshot):
    snap = copy.deepcopy(fixture_snapshot)
    snap["context"].update(peak_pct=88.3, compaction_count=2, window_note="OpenCode session details " * 15)
    lines = render_overview(snap).splitlines()
    assert lines[2].endswith(" · peak 88.3% · 2 compactions")
    assert lines[3].startswith("Window: OpenCode") and lines[3].endswith("…") and len(lines[3]) == LINE_CHARS
    assert lines[4] == "Issues:"


def test_compact_durations_keep_zero_distinct_from_unknown():
    assert [_duration(s) for s in (None, False, float("nan"), 0, 4.5, 10, 59.5, 245, 3721, 1225440)] == [
        "—", "—", "—", "0.0s", "4.5s", "10s", "1m00s", "4m05s", "1h02m", "14d04h"]


def test_overview_bounded(fixture_snapshot):
    snap = copy.deepcopy(fixture_snapshot)
    issue = {**snap["issues"][0], "steps": list(range(50)), "why": "w" * 500}
    snap["issues"] = [{**issue, "why": f"{i} {issue['why']}"} for i in range(10)]
    snap["bottlenecks"] = [{"step": i, "duration_s": 9.5, "cause": "tool", "title": "Tool bottleneck: Bash (9.5s)",
                            "detail": ""} for i in range(5)]
    snap["trajviz"]["warnings"] = ["x" * 400] * 30
    t = render_overview(snap)
    assert "- step 0 (9.5s, tool): Tool bottleneck: Bash (9.5s)" in t
    assert t.count("\n") < 40 and max(len(line) for line in t.splitlines()) <= 240
    assert "steps 0, 1, 2, 3, 4 (+45 more)" in t


def test_table_pages(): assert render_table([{"a": i} for i in range(100)], limit=25, offset=25).endswith("rows 26–50 of 100")


def test_table_union_and_nested():
    t = render_table([{"a": 1, "b": {"x": [1, 2]}}, {"c": "p|q"}], limit=10, offset=0)
    lines = t.splitlines()
    assert lines[0] == "| a | b | c |" and lines[1] == "|---|---|---|"
    assert lines[2] == '| 1 | {"x": [1, 2]} |  |' and lines[3] == "|  |  | p\\|q |"
    assert lines[-1] == "rows 1–2 of 2"
    assert render_table([], limit=10, offset=0) == "rows 0 of 0"


def test_table_distinguishes_unknown_values_from_measured_zero():
    table = render_table([{"tokens": None}, {"tokens": 0}], limit=2, offset=0)
    assert table.splitlines()[2:4] == ["| — |", "| 0 |"]


def test_issues_keep_judgments_only_on_pages_with_evidence():
    rows = [{"title": "First", "source_id": "private", "judgment": "Unknown"},
            {"title": "Second", "source_id": "private", "judgment": None},
            {"title": "Third", "source_id": "private", "judgment": {"fix": "Try Read"}}]
    first = render_table(rows, view_id="issues", limit=2, offset=0)
    assert first.splitlines()[0] == "| title |" and first.endswith("rows 1–2 of 3")
    mixed = render_table(rows, view_id="issues", limit=2, offset=1)
    assert mixed.splitlines()[0] == "| title | judgment |" and "Try Read" in mixed and "| Second | — |" in mixed
    assert "source_id" in render_table(rows, view_id="other", limit=2, offset=0)


def test_series_glyphs(): assert render_series([0, 1, None, 8], width=4) == "▁▂—█"


def test_series_width_and_flat():
    assert len(render_series(list(range(1000)))) <= 60 and render_series(list(range(1000)))[-1] == "█"
    assert render_series([None, None]) == "——" and render_series([]) == ""
    assert render_series([3, 3]) == "██" and render_series([0, 0]) == "▁▁"
    assert render_series([180_000, 182_000, 185_000]) == "███"
    assert render_series([20_000, 25_000], capacity=200_000) == "▂▂"
    assert render_series([-5, 0, 5]) == "▁▅█"
