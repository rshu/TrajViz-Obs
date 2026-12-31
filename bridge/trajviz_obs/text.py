"""Text renderings: the overview the model reads (the snapshot's ``text``), and inline tables and sparklines.

The overview is drawn from the snapshot document alone, so it says nothing the card does not; the mod puts the
provenance line in front of it, and the whole stays within about 40 lines.
"""

from __future__ import annotations

import json
import math
from typing import Any

#: Sparkline glyphs, lowest to highest; :data:`NULL_GLYPH` marks a bucket with no value.
UNKNOWN = "—"
GLYPHS, NULL_GLYPH = "▁▂▃▄▅▆▇█", UNKNOWN
#: Longest overview line, issue title, warning and table cell; most step numbers listed per issue.
LINE_CHARS, TITLE_CHARS, WARNING_CHARS, CELL_CHARS = 240, 100, 80, 80
ISSUE_STEPS, TOP_HINTS, TOP_WARNINGS = 5, 3, 3


def _clip(text: str, limit: int) -> str:
    """*text* on one line, cut to *limit* characters."""
    text = " ".join(str(text).split())
    return text if len(text) <= limit else text[:limit - 1] + "…"


def _num(value: Any) -> str:
    if type(value) is int:
        return f"{value:,}"
    if type(value) is not float or not math.isfinite(value):
        return UNKNOWN
    return f"{value:,.4g}" if abs(value) < 1000 else f"{value:,.0f}"


def _plural(count: Any, noun: str) -> str:
    return f"{_num(count)} {noun}{'' if count == 1 else 's'}"


def _duration(seconds: Any) -> str:
    if type(seconds) not in (int, float) or not math.isfinite(seconds) or seconds < 0:
        return UNKNOWN
    if seconds < 9.95:
        return f"{seconds:.1f}s"
    s = math.floor(seconds + 0.5)
    if s < 60:
        return f"{s}s"
    if s < 3600:
        return f"{s // 60}m{s % 60:02d}s"
    if s < 86400:
        return f"{s // 3600}h{s % 3600 // 60:02d}m"
    return f"{s // 86400}d{s % 86400 // 3600:02d}h"


def _health(snap: dict) -> str:
    pairs = []
    verdicts = {"good": "✓ Good", "ok": "✓ Good", "warn": "! Warning", "bad": "× Needs attention"}
    for row in snap.get("health") or []:
        metric, label = row.get("metric"), row.get("label")
        if metric in ("Cache Efficiency", "Tool Success"):
            metric = metric.capitalize()
        if label is None or str(label).strip().lower() in {"", "n/a", "unknown", "unavailable", "?", "—"}:
            pairs.append(f"{metric} {UNKNOWN}")
        else:
            verdict = verdicts.get(row.get("status"), UNKNOWN)
            pairs.append(f"{metric} {label} ({verdict})")
    return "Health: " + (" · ".join(pairs) if pairs else "none")


def _cost(snap: dict) -> str:
    cost = (snap.get("engine_usage") or {}).get("cost") or {}
    usd = cost.get("usd")
    if type(usd) not in (int, float) or not math.isfinite(usd) or usd < 0:
        return UNKNOWN
    amount = "<$0.01" if 0 < usd < 0.01 else f"${usd:.2f}"
    return ("~" if cost.get("source") == "estimate" else "") + amount


def _numbers(snap: dict) -> str:
    counts, tokens = snap.get("counts") or {}, snap.get("tokens") or {}
    rate, timing = (snap.get("tools") or {}).get("success_rate"), snap.get("timing") or {}
    split = " · ".join(f"{name} {_num(tokens.get(key))}" for name, key in
                       (("fresh", "input"), ("cache read", "cache_read"), ("cache write", "cache_write"),
                        ("output", "output")))
    calls = _plural(counts.get("tool_calls"), "tool call") + (f" ({_num(rate)}% success)" if rate is not None else "")
    return " · ".join([
        _plural(counts.get("assistant_steps"), "assistant step"), _plural(counts.get("prompts"), "prompt"),
        _plural(counts.get("agents"), "agent"), f"{_num(tokens.get('total'))} tokens ({split})", calls,
        f"Elapsed {_duration(timing.get('wall_clock_s'))}", f"Cost {_cost(snap)}",
    ])


def _context(snap: dict) -> list[str]:
    ctx = snap.get("context") or {}
    pct, window = ctx.get("current_pct"), ctx.get("window")
    if pct is None or not window:
        line = f"Context: {UNKNOWN}"
    else:
        assumed = " (assumed)" if ctx.get("window_source") == "default" else ""
        line = f"Context: {_num(pct)}% of {_num(window)}{assumed}"
    if ctx.get("peak_pct") is not None:
        line += f" · peak {_num(ctx['peak_pct'])}%"
    lines = [line + f" · {_plural(ctx.get('compaction_count'), 'compaction')}"]
    if ctx.get("window_note"):
        lines.append(f"Window: {ctx['window_note']}")
    return lines


def _steps(steps: list) -> str:
    shown = ", ".join(str(s) for s in steps[:ISSUE_STEPS])
    more = f" (+{len(steps) - ISSUE_STEPS} more)" if len(steps) > ISSUE_STEPS else ""
    return f"step{'' if len(steps) == 1 else 's'} {shown}{more}"


def _issues(snap: dict) -> list[str]:
    issues = snap.get("issues") or []
    if not issues:
        return ["Issues: none"]
    lines = ["Issues:"]
    for n, issue in enumerate(issues, 1):
        parts = [_clip(issue.get("title") or issue.get("kind") or "issue", TITLE_CHARS)]
        if issue.get("steps"):
            parts.append(_steps(issue["steps"]))
        if issue.get("evidence"):
            parts.append(issue["evidence"])
        number = issue.get("issue_id", n)
        prefix = f"{number}. " if number else "• "
        badge = "[auto-fix] " if issue.get("auto_fix_id") else ""
        lines.append(prefix + badge + " — ".join(parts))
    return lines


def _bottlenecks(snap: dict) -> list[str]:
    rows = snap.get("bottlenecks") or []
    if not rows:
        return ["Bottlenecks: none"]
    return ["Bottlenecks:", *(f"- step {b.get('step')} ({_duration(b.get('duration_s'))}, {b.get('cause') or UNKNOWN}): "
                              f"{_clip(b.get('title') or '', TITLE_CHARS)}" for b in rows)]


def _hints(snap: dict) -> list[str]:
    hints: list[str] = []
    for issue in snap.get("issues") or []:
        why = " ".join(str(issue.get("why") or "").split())
        if why and why not in hints:
            hints.append(why)
    return ["Hints:", *(f"- {h}" for h in hints[:TOP_HINTS])] if hints else []


def _warnings(snap: dict) -> list[str]:
    warnings = list((snap.get("trajviz") or {}).get("warnings") or [])
    if not warnings:
        return []
    line = "Warnings: " + "; ".join(_clip(w, WARNING_CHARS) for w in warnings[:TOP_WARNINGS])
    return [line + (f" (+{len(warnings) - TOP_WARNINGS} more)" if len(warnings) > TOP_WARNINGS else "")]


def render_overview(snap: dict) -> str:
    """The compact markdown diagnosis of a snapshot: health, headline numbers, context, issues with their
    steps and evidence, bottlenecks, hints (the top issues' ``why``) and TrajViz's load warnings."""
    lines = [_health(snap), _numbers(snap), *_context(snap), *_issues(snap), *_bottlenecks(snap), *_hints(snap),
             *_warnings(snap)]
    if snap.get("auto_fix_comparison"):
        lines[:0] = snap["auto_fix_comparison"]["summary"].splitlines()
    return "\n".join(_clip(line, LINE_CHARS) for line in lines)


def _cell(value: Any, limit: int = CELL_CHARS) -> str:
    if value is None:
        return UNKNOWN
    text = json.dumps(value, ensure_ascii=False, default=str) if isinstance(value, dict | list) else str(value)
    return _clip(text, limit).replace("|", "\\|")


def _workflow_line(row: dict) -> dict:
    """One scannable step. Keep the original fields in the saved view and JSON pages."""
    category = str(row.get("category") or row.get("role") or UNKNOWN)
    activity = category.replace("_", " ").capitalize()
    if row.get("error_kind") or "error" in category:
        activity = "× " + activity
    if row.get("agent") and row["agent"] not in ("main", "__main__", "__user__"):
        activity += f" · {row['agent']}"
    # Schema 2 requires a zero placeholder even for unobserved token counts.
    tokens = row.get("tokens") if row.get("tokens_observed") is not False else None
    seconds = row.get("duration_s")
    return {
        "Step": row.get("step"),
        "Activity": activity,
        "Calls": row.get("tool_calls"),
        "Time": "<0.1s" if type(seconds) in (int, float) and 0 < seconds < 0.05 else _duration(seconds),
        "Tokens": _num(tokens),
    }


def _hotspot_line(row: dict) -> dict:
    """Compact ranked hotspot row for terminals; full metrics stay in JSON."""
    ratio = row.get("cache_ratio")
    cache = f"{ratio * 100:.0f}%" if type(ratio) in (int, float) and math.isfinite(ratio) else UNKNOWN
    calls = row.get("tool_calls")
    errors = row.get("errors")
    tools = _num(calls)
    if type(errors) is int and errors > 0:
        tools = f"{tools} ({errors} failed)"
    return {
        "Rank": str(row.get("list") or UNKNOWN).replace("_", " "),
        "Step": row.get("index"),
        "Time": _duration(row.get("duration")),
        "Tokens": _num(row.get("tokens_total")),
        "Cache": cache,
        "Tools": tools,
    }


def _swimlane_line(row: dict) -> dict:
    """Compact agent swimlane summary for terminals; raw segments stay in JSON."""
    segments = [s for s in (row.get("segments") or []) if isinstance(s, dict)]
    starts = [s["start"] for s in segments if type(s.get("start")) is int]
    ends = [s["end"] for s in segments if type(s.get("end")) is int]
    span = f"#{min(starts)}–#{max(ends)}" if starts and ends else UNKNOWN
    steps = sum(s["steps"] for s in segments if type(s.get("steps")) is int)
    tools = sum(s["tool_calls"] for s in segments if type(s.get("tool_calls")) is int)
    token_vals = [s.get("tokens") for s in segments]
    tokens = sum(token_vals) if segments and all(type(v) is int for v in token_vals) else None
    return {
        "Agent": _clip(row.get("label") or row.get("id") or UNKNOWN, 28),
        "Span": span,
        "Steps": _num(steps) if segments else UNKNOWN,
        "Tools": _num(tools) if segments else UNKNOWN,
        "Tokens": _num(tokens) if tokens is not None else UNKNOWN,
    }


def render_table(rows: list[dict], *, limit: int, offset: int, view_id: str | None = None) -> str:
    """Rows ``offset`` to ``offset + limit`` as a markdown table over the union of their keys (first-seen order),
    nested values as JSON, then a ``rows N–M of T`` footer."""
    if limit < 1 or offset < 0:
        raise ValueError(f"limit must be positive and offset non-negative, not {limit} and {offset}")
    page = rows[offset:offset + limit]
    if not page:
        return f"rows 0 of {len(rows)}"
    if view_id == "workflow":
        page = [_workflow_line(row) for row in page]
    elif view_id == "hotspots":
        page = [_hotspot_line(row) for row in page]
    elif view_id == "agent_swimlane":
        page = [_swimlane_line(row) for row in page]
    keys = list(dict.fromkeys(k for row in page for k in row))
    # Keep internal identifiers in the saved view and JSON responses. Only show
    # the judgment column when at least one issue on this page has a judgment.
    if view_id == "issues":
        hidden = {"source_id"}
        if all(row.get("judgment") in (None, "", "Unknown") for row in page):
            hidden.add("judgment")
        keys = [key for key in keys if key not in hidden]
    lines = ["| " + " | ".join(_cell(k) for k in keys) + " |", "|" + "---|" * len(keys)]
    widths = {"why": LINE_CHARS} if view_id == "issues" else {}
    for row in page:
        cells = (_cell(row.get(key, ""), widths.get(key, CELL_CHARS)) for key in keys)
        lines.append("| " + " | ".join(cells) + " |")
    return "\n".join(lines) + f"\n\nrows {offset + 1}–{offset + len(page)} of {len(rows)}"


def render_series(values: list[float | None], *, width: int = 60, capacity: float | None = None) -> str:
    """A text sparkline of at most *width* glyphs (each the maximum of its bucket), anchored at zero for
    non-negative series (and scaled to *capacity* when larger than the peak) so flat or high plateaus are
    not exaggerated. ``—`` marks a bucket with no value."""
    from .snapshot import downsample  # snapshot imports this module

    clean = [v if isinstance(v, int | float) and not isinstance(v, bool) and math.isfinite(v) else None
             for v in values]
    clean = downsample(clean, width)
    present = [v for v in clean if v is not None]
    if not present:
        return NULL_GLYPH * len(clean)
    min_val, max_val = min(present), max(present)
    low = 0.0 if min_val >= 0 else min_val
    high = max(max_val, capacity) if capacity is not None and math.isfinite(capacity) and capacity > 0 else max_val
    span = high - low
    top = len(GLYPHS) - 1
    return "".join(
        NULL_GLYPH if v is None else GLYPHS[max(0, min(top, round((v - low) / span * top))) if span else 0]
        for v in clean
    )
