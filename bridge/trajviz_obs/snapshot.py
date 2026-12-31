"""The snapshot document: what the overview card, the pane and the status line draw, in one bounded JSON object.

Every number comes from a TrajViz view (computed with ``run.views(only=VIEWS)``) except the enrichments the
bridge reads itself (title, prompts, sub-agent names, native costs), which sit beside them. Series are downsampled to
``max_points`` (``--max-points`` takes at most :data:`MAX_POINTS`) and tables cut to their top N, so the document
stays small on any session.
"""

from __future__ import annotations

import argparse
import heapq
import math
import os
import re
import time
import zipfile
from bisect import bisect_right
from collections import Counter
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

from agent_trajviz import Trajectory
from agent_trajviz.insight.metrics import format_duration_seconds

from .cli import register
from .compat import TRAJVIZ_VERSION, EmptySession, input_path, load_run, project_view, transcript_facts, window_info
from .fix_comparison import comparison, turn_records
from .fix_comparison import summary as fix_summary
from .issue_guidance import issue_actions
from .opencode import _SPAWN_TOOLS, NATIVE_KEY, _number
from .pattern_insights import bilingual_insights, step_costs
from .sessions import _positive_int, capture_session_id
from .sidecars import AgentMeta, TranscriptFacts, agent_meta, scan_transcript
from .text import render_overview

SCHEMA_VERSION = 1

#: The TrajViz views the snapshot draws from; nothing else is computed.
VIEWS = (
    "summary", "data_quality", "session", "metrics", "health", "issues", "bottlenecks", "context_pressure", "token_usage",
    "step_durations", "phases", "agents", "agent_swimlane", "tool_outcomes", "workflow", "diagnostics",
    "file_interactions", "plan", "skill_calls", "tool_sequences", "failure_patterns", "error_clusters",
    "failure_chains", "fruitless_streaks", "tool_selection", "edit_thrash", "repeated_searches",
    "phase_regressions", "premature_compactions", "hotspots",
)

#: Pattern views copied into ``patterns`` (each list cut to :data:`TOP_PATTERNS`; ``hotspots`` to :data:`TOP_HOTSPOTS`).
PATTERN_VIEWS = (
    "tool_sequences", "failure_patterns", "error_clusters", "failure_chains", "fruitless_streaks", "tool_selection",
    "edit_thrash", "repeated_searches", "phase_regressions", "premature_compactions",
)

TOP_TOOLS, TOP_ISSUES, TOP_BOTTLENECKS, TOP_PATTERNS, TOP_HOTSPOTS, TOP_FILES = 12, 10, 5, 8, 5, 8
TIMELINE_STEPS = 60
#: Longest step list kept inside one issue or pattern row.
ROW_STEPS = 50
#: Longest agent label taken from a ``.meta.json`` description, and longest timeline preview.
LABEL_CHARS, PREVIEW_CHARS, EVIDENCE_CHARS = 40, 120, 80
#: Text copied from engine views is a display preview. Commands and errors can be megabytes long.
DISPLAY_TEXT_CHARS = 512
#: Tool-call input keys tried, in order, for an issue's evidence excerpt.
EVIDENCE_KEYS = ("command", "file_path", "path", "notebook_path", "pattern", "url", "query")
#: Segment budget shared by the swimlane's lanes, as a multiple of ``max_points``.
LANE_BUDGET = 4
#: Largest ``--max-points``, which bounds every series, the phase band and each swimlane lane.
MAX_POINTS = 2000


def downsample(values: list[float | None], n: int) -> list[float | None]:
    """Take the maximum from each of at most *n* equal buckets, retaining all-missing gaps."""
    if n < 1:
        raise ValueError(f"n must be positive, not {n}")
    if len(values) <= n:
        return list(values)
    size = math.ceil(len(values) / n)
    out: list[float | None] = []
    for start in range(0, len(values), size):
        present = [v for v in values[start:start + size] if v is not None]
        out.append(max(present) if present else None)
    return out


def _sample_rows(rows: list[dict], n: int, fields: tuple[str, ...]) -> list[dict]:
    """Keep the largest observed row per bucket, with all its fields and its step index."""
    if len(rows) <= n:
        return rows

    def score(row: dict) -> float:
        values = [row[field] for field in fields if row[field] is not None]
        return sum(values) if values else -1

    size = math.ceil(len(rows) / n)
    return [max(rows[start:start + size], key=score) for start in range(0, len(rows), size)]


def _native_cost(run: Trajectory) -> float | None:
    """Pi's native total or OpenCode's reported family cost, without recalculating prices."""
    if run.raw.get("_pi_format"):
        value = run.raw.get("_pi_reported_cost_usd")
        return value if _number(value) and value >= 0 else None
    if not isinstance(run.raw.get(NATIVE_KEY), dict):
        return None
    manifest = run.raw.get("session_manifest")
    if not isinstance(manifest, list) or not manifest:
        return None
    total = 0.0
    for member in manifest:
        info = member.get("info") if isinstance(member, dict) else None
        value = info.get("cost") if isinstance(info, dict) else None
        if not _number(value) or value < 0:
            return None
        if member.get("depth") and info.get("parentID", member.get("parent_session_id")) != member.get("parent_session_id"):
            return None
        total += value
        if not math.isfinite(total):
            return None
    known = {member["info"].get("id") for member in manifest}
    for step in run.steps:
        for call in step.get("tool_calls", []):
            metadata = call.get("metadata")
            child = metadata.get("sessionID") if isinstance(metadata, dict) else None
            if (str(call.get("tool_name", "")).lower() in _SPAWN_TOOLS and isinstance(child, str) and child
                    and child != step.get("session_id") and child not in known):
                return None
    return total


def _clip(text: str, limit: int) -> str:
    return text if len(text) <= limit else text[:limit - 1] + "…"


def _transcript(path: str, session_id: str | None, sha256: str | None) -> dict[str, Any]:
    try:
        st = os.stat(path)
        size, mtime_ms = st.st_size, st.st_mtime_ns // 1_000_000
    except OSError:
        size = mtime_ms = None
    return {"path": path, "session_id": session_id or Path(path).stem, "size": size, "mtime_ms": mtime_ms,
            "sha256": sha256}


def empty_snapshot(reason: str, transcript_path: str) -> dict:
    """The document for a session with nothing to analyze yet (no assistant step)."""
    return {"schema_version": SCHEMA_VERSION, "empty": True, "reason": reason,
            "transcript": _transcript(transcript_path, None, None)}


_SHELL_READ_RE = re.compile(r"\b(?:cat|head|tail|sed|awk|nl|less|more|bat)\b")


def _unique_steps(steps: list | tuple | None, limit: int = ROW_STEPS) -> list[int]:
    """Deduplicate non-negative integer step indices while preserving original order."""
    seen: set[int] = set()
    out: list[int] = []
    for step in steps or ():
        if type(step) is int and step >= 0 and step not in seen:
            seen.add(step)
            out.append(step)
            if len(out) >= limit:
                break
    return out


def _call_input(call: dict) -> dict:
    return call.get("input") if isinstance(call.get("input"), dict) else {}


def _pick_evidence_call(calls: list[dict], *, kind: str, title: str, category: str, detail: str) -> dict:
    if len(calls) == 1:
        return calls[0]
    if kind == "error" or category in {"tool_errors", "recovered_error", "system_error", "cascade"}:
        from agent_trajviz.insight.shell_cmd import tool_chart_name
        from agent_trajviz.insight.tool_failure import tool_call_failed

        failed = [c for c in calls if tool_call_failed(c)]
        if failed:
            return next((c for c in failed if title.startswith(tool_chart_name(c) + ":")), failed[0])
    if category == "bash_read":
        cmds = [c for c in calls if isinstance(_call_input(c).get("command"), str) and _call_input(c)["command"].strip()]
        if cmds:
            return next((c for c in cmds if _SHELL_READ_RE.search(_call_input(c)["command"])), cmds[0])
    if category == "oversized_output":
        sized = [c for c in calls if isinstance(c.get("output"), str) and c["output"]]
        if sized:
            return max(sized, key=lambda c: len(c["output"]))
    if category == "redundant_reread":
        reads = [c for c in calls if any(isinstance(_call_input(c).get(k), str) and _call_input(c)[k].strip()
                                         for k in ("file_path", "path", "notebook_path"))]
        if reads:
            if detail:
                by_detail = next((c for c in reads if any(
                    str(_call_input(c).get(k) or "").strip() and str(_call_input(c)[k]).strip() in detail
                    for k in ("file_path", "path", "notebook_path"))), None)
                if by_detail is not None:
                    return by_detail
            return next((c for c in reads if any(tok in str(c.get("tool_name") or "").lower()
                                                 for tok in ("read", "view", "file"))), reads[0])
    if category in {"fruitless", "repeated_search"}:
        searches = [c for c in calls if any(isinstance(_call_input(c).get(k), str) and _call_input(c)[k].strip()
                                            for k in ("pattern", "query"))
                    or any(tok in str(c.get("tool_name") or "").lower() for tok in ("grep", "glob", "search", "find"))]
        if searches:
            return searches[0]
    if category in {"edit_thrash", "unvalidated_writes"}:
        writes = [c for c in calls if any(tok in str(c.get("tool_name") or "").lower()
                                          for tok in ("edit", "write", "patch", "replace", "notebook"))]
        if writes:
            return writes[0]
    if category == "bottleneck_tool":
        from agent_trajviz.insight.shell_cmd import tool_chart_name

        matched = next((c for c in calls if f"{tool_chart_name(c)}:" in title
                        or f"{c.get('tool_name') or ''}:" in title), None)
        if matched is not None:
            return matched
        timed = [c for c in calls if _number(c.get("duration_s") or c.get("duration"))]
        if timed:
            return max(timed, key=lambda c: float(c.get("duration_s") or c.get("duration") or 0))
    titled = next((c for c in calls if c.get("tool_name") and f"{c['tool_name']}:" in title), None)
    return titled if titled is not None else calls[0]


def _evidence(run: Trajectory, steps: list, *, kind: str = "", title: str = "",
              category: str = "", detail: str = "") -> str:
    """``"<tool>: <command or path excerpt>"`` of the first step's matching tool call; ``""`` when there is none."""
    index = steps[0] if steps else None
    if not isinstance(index, int) or not 0 <= index < len(run.steps):
        return ""
    calls = [c for c in (run.steps[index].get("tool_calls") or []) if isinstance(c, dict)]
    if not calls:
        return ""
    call = _pick_evidence_call(calls, kind=kind, title=title, category=category, detail=detail)
    tool = str(call.get("tool_name") or "tool")
    params = _call_input(call)
    excerpt = next((params[k] for k in EVIDENCE_KEYS if isinstance(params.get(k), str) and params[k].strip()), "")
    excerpt = " ".join(excerpt.split())
    return f"{tool}: {_clip(excerpt, EVIDENCE_CHARS)}" if excerpt else tool


def _row(row: Any) -> Any:
    """A pattern or issue row with every list inside it cut to :data:`ROW_STEPS`."""
    if not isinstance(row, dict):
        return row
    return {k: v[:ROW_STEPS] if isinstance(v, list) else v for k, v in row.items()}


def _top(data: Any, n: int) -> Any:
    """A list view's first *n* rows; for a dict view, each of its lists cut the same way."""
    if isinstance(data, list):
        return [_row(r) for r in data[:n]]
    if isinstance(data, dict):
        return {k: [_row(r) for r in v[:n]] if isinstance(v, list) else v for k, v in data.items()}
    return data


def _hotspots(costs: list[dict], data: Any) -> Any:
    rankings = _top(data, TOP_HOTSPOTS)
    if isinstance(rankings, dict):
        costly = heapq.nlargest(TOP_HOTSPOTS, costs, key=lambda row: row["usd"])
        if costly:
            rankings["costliest"] = costly
    return rankings


def _label(agent_id: str, label: str, meta: AgentMeta | None) -> str:
    """TrajViz's label, or the ``.meta.json`` description when TrajViz has only the (possibly clipped) raw id."""
    if not (agent_id and meta and meta.description):
        return label
    stem = label.removesuffix("…")
    if label == agent_id or (stem != label and stem and agent_id.startswith(stem)):
        return _clip(meta.description, LABEL_CHARS)
    return label


def _merge_segments(segments: list[dict], cap: int) -> list[dict]:
    """Join spans within a lane without treating an unmeasured segment as zero usage."""
    size = max(1, math.ceil(len(segments) / cap))
    spans = []
    for start in range(0, len(segments), size):
        group = segments[start:start + size]
        tokens = [segment["tokens"] for segment in group]
        spans.append({"start": group[0]["start"], "end": group[-1]["end"],
                      "tokens": None if None in tokens else sum(tokens),
                      "tool_calls": sum(segment["tool_calls"] for segment in group)})
    return spans


def _phase_band(phases: list[dict], n: int) -> list[dict]:
    """``{name, start, end}`` per phase; above *n* phases, the dominant phase of each of *n* step buckets."""
    rows = [{"name": p["name"], "start": p["start_idx"], "end": p["end_idx"]} for p in phases]
    if len(rows) <= n:
        return rows
    low, high = rows[0]["start"], max(r["end"] for r in rows)
    size = math.ceil((high - low + 1) / n)
    band: list[dict] = []
    first = 0
    for start in range(low, high + 1, size):
        end = min(start + size - 1, high)
        while first < len(rows) and rows[first]["end"] < start:
            first += 1
        weight: Counter[str] = Counter()
        for r in rows[first:]:
            if r["start"] > end:
                break
            weight[r["name"]] += min(r["end"], end) - max(r["start"], start) + 1
        if not weight:
            continue
        name = weight.most_common(1)[0][0]
        if band and band[-1]["name"] == name and band[-1]["end"] == start - 1:
            band[-1]["end"] = end
        else:
            band.append({"name": name, "start": start, "end": end})
    return band


def _context(run: Trajectory, pressure: dict, n: int) -> tuple[dict, dict]:
    """The ``context`` block and the ``series.context`` block (the main agent's occupancy by step)."""
    stats = pressure["stats"]
    metadata = run.raw.get("metadata", {})
    root_session = metadata.get("session_id") if isinstance(metadata, dict) else None
    agents = pressure["series"]["agents"]
    main = next((a for a in agents if a.get("key") == "__main__"), None)
    if main is None and root_session:
        main = next((a for a in agents if a.get("agent_id") == root_session), None)
    points = main["points"] if main else []
    window = window_info(run)
    if isinstance(window.get("window_note"), str):
        window["window_note"] = window["window_note"].replace(
            "Enter the model's window to compute one.",
            "Run /obs view context_pressure window_limit=<tokens> to compute pressure.",
        )
    current = points[-1]["occupancy"] if points else None
    from .pi import CAPTURE_KEY

    capture = run.raw.get(CAPTURE_KEY)
    if isinstance(capture, dict) and "context_tokens" in capture:
        # The live SDK knows the current model-visible context, including
        # edits and compaction. Explicit null is an observation of uncertainty.
        current = capture["context_tokens"]
    from .opencode import NATIVE_KEY

    if NATIVE_KEY in run.raw:
        latest = next((s for s in reversed(run.steps) if s.get("session_id") == root_session
                       and s.get("role") in {"assistant", "compaction"}), None)
        # Compaction usage bills the summary request, not its resulting window.
        # An interrupted response may likewise leave no measured prompt usage.
        missing = set(latest.get("_metrics_unavailable_fields") or []) if latest else set()
        if latest and (latest.get("role") == "compaction" or missing & {"Input Tokens", "Cache Read"}):
            current = None
        window["window_note"] = ((window.get("window_note") or "") + " Latest logged model request; "
                                 "post-compaction occupancy is unknown until another measured response.").strip()
    pct = round(current / window["window"] * 100, 1) if current is not None and window["window"] else None
    peak, peak_pct = stats.get("peak_occupancy"), stats.get("peak_pct")
    if isinstance(capture, dict) and current is not None and (peak is None or current > peak):
        peak, peak_pct = current, pct
    context = {**window, "current_occupancy": current, "current_pct": pct,
               "peak_occupancy": peak, "peak_pct": peak_pct,
               "compaction_count": stats.get("compaction_count"), "largest_drop": stats.get("largest_drop")}
    sampled = _sample_rows(points, n, ("occupancy",))
    series = {"turns": [point["step"] for point in sampled],
              "occupancy": [point["occupancy"] for point in sampled],
              "compactions": [c["step"] for c in (main["compactions"] if main else [])][:n]}
    return context, series


def _by_tool(calls: list[dict]) -> list[dict]:
    counts: Counter[str] = Counter()
    errors: Counter[str] = Counter()
    unknown: Counter[str] = Counter()
    for call in calls:
        counts[call["tool"]] += 1
        errors[call["tool"]] += call.get("ok") is False
        unknown[call["tool"]] += not isinstance(call.get("ok"), bool)
    ranked = sorted(counts, key=lambda tool: (-counts[tool], tool))[:TOP_TOOLS]
    return [{"tool": tool, "calls": counts[tool], "errors": errors[tool], "unknown": unknown[tool]} for tool in ranked]


def _files(data: dict) -> dict:
    reads: Counter[str] = Counter()
    writes: Counter[str] = Counter()
    kinds: Counter[str] = Counter()
    for item in data["interactions"]:
        kinds[item["type"]] += 1
        if item["type"] == "read":
            reads[item["path"]] += 1
        elif item["type"] == "write":
            writes[item["path"]] += 1
    touched = sorted(set(reads) | set(writes), key=lambda f: (-(reads[f] + writes[f]), f))[:TOP_FILES]
    return {"unique": len({i["path"] for i in data["interactions"] if i.get("path")}), "reads": kinds["read"],
            "writes": kinds["write"], "searches": kinds["search"],
            "top": [{"file": f, "reads": reads[f], "writes": writes[f]} for f in touched]}


def _skills(links: list[dict]) -> list[dict]:
    calls: Counter[str] = Counter()
    for link in links:
        calls[link["skill"]] += link["calls"]
    return [{"skill": s, "calls": c} for s, c in sorted(calls.items(), key=lambda item: (-item[1], item[0]))]


def _timeline(run: Trajectory, workflow: list[dict], calls: list[dict], tokens: list[dict], cited: set[int]) -> dict:
    """Keep the recent window intact and a bounded, non-overlapping list of older evidence."""
    unknown = Counter(call["step"] for call in calls if not isinstance(call.get("ok"), bool))
    failed = Counter(call["step"] for call in calls if call.get("ok") is False)
    visible_tokens = {row["step"]: row["total"] for row in tokens}
    starts = [index for index, _, prompt in turn_records(run) if prompt is not None]
    rows, failures, related = [], [], []
    omitted = 0
    for position, w in enumerate(reversed(workflow)):
        index = w["step"]
        step = run.steps[index] if 0 <= index < len(run.steps) else {}
        errors = step.get("error_count", 0)
        if failed[index]:
            errors = max(errors or 0, failed[index])
        target = rows
        if position >= TIMELINE_STEPS:
            if errors or "error" in w["category"]:
                if len(failures) >= TIMELINE_STEPS:
                    omitted += 1
                    continue
                target = failures
            elif index in cited and len(related) < TIMELINE_STEPS:
                target = related
            else:
                continue
        target.append({"step": index, "turn": bisect_right(starts, index) or None,
                       "role": w["role"], "category": w["category"], "agent": w["agent"],
                       "errors": errors, "unknown_outcomes": unknown[index], "tool_calls": w["tool_calls"],
                       "duration_s": w["duration_s"], "tokens": visible_tokens.get(index, w["tokens"]),
                       "preview": _clip(" ".join(str(step.get("text_preview") or "").split()), PREVIEW_CHARS)})
    # Frequent non-error findings must not push the only failure out of the Errors filter.
    earlier = failures + related[:TIMELINE_STEPS - len(failures)]
    earlier.sort(key=lambda row: row["step"])
    return {"timeline": rows[::-1], "timeline_history": {"steps": earlier, "omitted_errors": omitted}}


def _artifacts(folder: Path | None) -> dict:
    def existing(path: Path | None) -> str | None:
        return str(path) if path is not None and path.exists() else None

    root = folder if folder is not None and folder.is_dir() else None
    return {"dir": existing(root), "views": existing(root and root / "views"), "labels": existing(root and root / "labels.json")}


def _display_previews(value: Any, path: tuple[str | int, ...], clipped: list[str]) -> Any:
    """Bound display text recursively without changing numbers, keys, routing ids or provenance paths.

    A native failed Bash command can become a tool label and a pattern signature. Limiting only the number
    of rows therefore leaves several copies of an arbitrarily large command in a small snapshot. Keep the
    full data in the engine/export; this makes independent preview copies for the card and pane.
    """
    if isinstance(value, str):
        if (path[0] in {"transcript", "artifacts"}
                or path[-1] in {"id", "agent_id", "session_id", "sha256"}):
            return value
        if len(value) > DISPLAY_TEXT_CHARS:
            clipped.append(".".join(str(part)[:80] for part in path))
            return _clip(value, DISPLAY_TEXT_CHARS)
        return value
    if isinstance(value, dict):
        return {key: _display_previews(item, (*path, key), clipped) for key, item in value.items()}
    if isinstance(value, list):
        return [_display_previews(item, (*path, index), clipped) for index, item in enumerate(value)]
    return value


def build_snapshot(run: Trajectory, *, transcript_path: str, facts: TranscriptFacts,
                   agents_meta: dict[str, AgentMeta], artifacts: Path | None, max_points: int = 400,
                   duration_ms: int = 0, live: bool = False) -> dict:
    """The snapshot document for *run* (see the contract in the bridge plan, Task 5).

    *duration_ms* is the time already spent (loading); the document's ``duration_ms`` adds this call's own.
    """
    started = time.monotonic()
    pi_prompts = None
    if run.raw.get("_pi_format"):
        from .pi import is_user_prompt

        pi_prompts = [step for step in run.steps if is_user_prompt(step)]
        prompts = [str(step.get("text_preview") or "")[:200] for step in pi_prompts]
        facts = TranscriptFacts(facts.title, prompts[:20], len(pi_prompts), facts.meta_count)
    built = {view_id: project_view(run, view) for view_id, view in run.views(only=VIEWS).items()}
    views = {view_id: view.data for view_id, view in built.items()}
    summary, session, metrics = views["summary"], views["session"], views["metrics"]
    wall_clock = summary.get("wall_clock_s")
    pressure = views["context_pressure"]
    context, context_series = _context(run, pressure, max_points)
    tokens, durations = views["token_usage"]["steps"], views["step_durations"]["steps"]
    agents = views["agents"]
    lanes = views["agent_swimlane"]["lanes"]
    lane_cap = min(max_points, max(10, LANE_BUDGET * max_points // max(1, len(lanes))))
    plan = views["plan"]["metrics"]
    # A prompt is a timeline event, not an inference with zero usage and missing
    # latency. Exclude it before downsampling, keeping the original step numbers.
    prompts = {row["step"] for row in views["workflow"]["steps"] if row["role"] == "user"}
    usage = [row for row in tokens if row["step"] not in prompts]
    durations = [row for row in durations if row["step"] not in prompts]
    token_points = _sample_rows(usage, max_points, ("fresh_input", "cache_read", "cache_write", "output"))
    duration_points = _sample_rows(durations, max_points, ("duration_s",))
    top_issues = views["issues"][:TOP_ISSUES]
    costs = list(step_costs(run))
    ranked = bilingual_insights(run, built=built, costs=costs)
    insights = ranked["en"]
    snap = {
        "schema_version": SCHEMA_VERSION,
        "generated_at": datetime.now(UTC).isoformat(timespec="seconds").replace("+00:00", "Z"),
        "duration_ms": duration_ms,
        "transcript": _transcript(transcript_path, session.get("session_id"), run.sha256),
        "trajviz": {"version": TRAJVIZ_VERSION, "format": run.format, "format_label": run.format_label,
                    "warnings": list(run.warnings)},
        "data_quality": views["data_quality"],
        "availability": {view_id: dict(view.availability) for view_id, view in built.items()
                         if view.availability is not None},
        "title": facts.title or session.get("title"),
        "task": facts.prompts[0] if facts.prompts else None,
        "counts": {"records": summary["steps"], "assistant_steps": summary["assistant_steps"],
                   "user_records": len(pi_prompts) if pi_prompts is not None else metrics.get("user_steps"),
                   "prompts": facts.prompt_count,
                   "compactions": pressure["stats"].get("compaction_count"), "agents": summary["agents"],
                   "tool_calls": summary["tool_calls"], "issues": len(views["issues"])},
        "tokens": {k: summary["tokens"].get(k) for k in
                   ("total", "input", "output", "cache_read", "cache_write", "reasoning")},
        "timing": {"wall_clock_s": wall_clock,
                   "wall_clock_fmt": format_duration_seconds(wall_clock) if wall_clock is not None else None,
                   "started_at": session.get("started_at"),
                   "finished_at": session.get("finished_at"), "avg_step_s": metrics.get("avg_duration"),
                   "p95_step_s": metrics.get("p95_duration"),
                   "output_tokens_per_sec": metrics.get("output_tokens_per_sec"),
                   "tool_wait_share": metrics.get("tool_wait_share")},
        "tools": {"success_rate": summary.get("tool_success_rate"), "calls": summary["tool_calls"],
                  "failed": sum(call.get("ok") is False for call in views["tool_outcomes"]["calls"]),
                  "unknown": sum(not isinstance(call.get("ok"), bool) for call in views["tool_outcomes"]["calls"]),
                  "by_tool": _by_tool(views["tool_outcomes"]["calls"])},
        "health": [{k: h.get(k) for k in ("metric", "status", "label", "detail")} for h in views["health"]],
        "issues": [{**action, "kind": i.get("kind"), "title": i.get("title"), "detail": i.get("detail"), "why": i.get("why"),
                    "steps": _unique_steps(i.get("steps")), "evidence": _evidence(
                        run, i.get("steps") or [], kind=i.get("kind", ""), title=i.get("title", ""),
                        category=action.get("category", ""), detail=i.get("detail", ""))}
                   for i, action in zip(top_issues, issue_actions(run, top_issues, live=live), strict=True)],
        "bottlenecks": [{"step": b.get("step_idx"), "duration_s": b.get("duration"), "cause": b.get("cause"),
                         "title": b.get("title"), "detail": b.get("detail")}
                        for b in views["bottlenecks"][:TOP_BOTTLENECKS]],
        "context": context,
        "series": {
            "tokens": {"steps": [t["step"] for t in token_points],
                       "fresh": [t["fresh_input"] for t in token_points],
                       "cache_read": [t["cache_read"] for t in token_points],
                       "cache_write": [t["cache_write"] for t in token_points],
                       "output": [t["output"] for t in token_points]},
            "durations": {"steps": [d["step"] for d in duration_points],
                          "seconds": [d["duration_s"] for d in duration_points],
                          "outliers": [d["step"] for d in durations if d.get("outlier")][:max_points]},
            "context": context_series,
        },
        "phases": _phase_band(views["phases"], max_points),
        "agents": [{"id": a["agent_id"], "label": _label(a["agent_id"], a["label"], agents_meta.get(a["agent_id"])),
                    "type": (m.agent_type or None) if (m := agents_meta.get(a["agent_id"])) else None,
                    "description": (m.description or None) if m else None,
                    "spawned_by_step": a.get("spawned_by_step"),
                    "steps": a["step_count"], "tokens": a["total_tokens"], "tool_calls": a["tool_call_count"],
                    "errors": a["error_count"], "observed_errors": a.get("observed_errors", a["error_count"]),
                    "unknown_outcomes": a.get("unknown_outcomes", 0), "duration_s": a["total_duration_s"],
                    "cache_pct": a["cache_efficiency_pct"], "gen_tps": a["output_tokens_per_sec"]}
                   for a in agents],
        "swimlane": {"total_steps": summary["steps"],
                     "lanes": [{"id": lane["id"], "label": _label(lane["id"], lane["label"], agents_meta.get(lane["id"])),
                                "segments": _merge_segments(lane["segments"], lane_cap)} for lane in lanes]},
        "patterns": {**{name: _top(views[name], TOP_PATTERNS) for name in PATTERN_VIEWS},
                     "hotspots": _hotspots(costs, views["hotspots"]), "insights": insights, "insights_zh": ranked["zh"]},
        "diagnostics": views["diagnostics"],
        "files": _files(views["file_interactions"]),
        "plan": {"items": plan["total_items"], "done": sum(1 for i in plan["items"] if i.get("end_step") is not None),
                 "stalled": len(plan["stalled"])},
        "skills": _skills(views["skill_calls"]["links"]),
        "artifacts": _artifacts(artifacts),
        "text": "",
    }
    cited = {index for issue in snap["issues"] for index in issue["steps"]}
    cited.update(b["step"] for b in snap["bottlenecks"])
    cited.update(i for finding in insights for i in finding["steps"])
    snap.update(_timeline(run, views["workflow"]["steps"], views["tool_outcomes"]["calls"], tokens, cited))
    if (cost := _native_cost(run)) is not None:
        snap["engine_usage"] = {"cost": {"usd": cost}}
        if run.raw.get("_pi_format"):
            snap["engine_usage"]["cost"]["source"] = (
                "provider" if run.raw.get("_pi_reported_cost_source") == "provider" else "estimate")
    if snap["availability"].get("context_pressure", {}).get("status") == "unavailable":
        for key in ("current_occupancy", "current_pct", "peak_occupancy", "peak_pct", "compaction_count", "largest_drop"):
            snap["context"][key] = None
        snap["counts"]["compactions"] = None
    if snap["availability"].get("file_interactions", {}).get("status") == "unavailable":
        snap["files"] = {"unique": None, "reads": None, "writes": None, "searches": None, "top": []}
    if snap["availability"].get("plan", {}).get("status") == "unavailable":
        snap["plan"] = {"items": None, "done": None, "stalled": None}
    clipped: list[str] = []
    snap = _display_previews(snap, (), clipped)
    if clipped:
        fields = ", ".join(clipped[:4]) + (f" (+{len(clipped) - 4} more)" if len(clipped) > 4 else "")
        snap["trajviz"]["warnings"].append(
            f"Snapshot preview text clipped; full data: /obs view or /obs json. Fields: {fields}.")
    observation = comparison(run)
    if observation:
        snap["auto_fix_comparison"] = {**observation, "summary": fix_summary(observation)}
    snap["text"] = render_overview(snap)
    snap["duration_ms"] = duration_ms + int((time.monotonic() - started) * 1000)
    return snap


def _points_limit(text: str) -> int:
    """``--max-points`` (an argparse type): a whole number from 1 to :data:`MAX_POINTS`."""
    try:
        value = int(text)
    except ValueError:
        value = 0
    if not 1 <= value <= MAX_POINTS:
        raise argparse.ArgumentTypeError(f"expected a whole number from 1 to {MAX_POINTS}, got {text!r}")
    return value


def add_parser(sub: argparse._SubParsersAction) -> None:
    p = sub.add_parser("snapshot", help="The snapshot document the overview card, pane and status line draw.")
    p.add_argument("--transcript", required=True, help="The session transcript (or session directory).")
    p.add_argument("--session-id", type=capture_session_id, default=None,
                   help="Select this exact session inside a saved OTLP capture.")
    p.add_argument("--window", type=_positive_int, default=None,
                   help="The real context window in tokens (default: TrajViz's own estimate).")
    p.add_argument("--artifacts", type=Path, default=None, help="The session's artifact folder (read, never created).")
    p.add_argument("--max-points", type=_points_limit, default=400,
                   help=f"Longest series kept (default: 400, at most {MAX_POINTS}).")
    p.add_argument("--kind", choices=("current", "other"), default="other",
                   help="'current' (the session being written) answers {\"empty\": true} before its first step.")


@register("snapshot")
def _snapshot(args: argparse.Namespace) -> dict:
    started = time.monotonic()
    try:
        run = load_run(args.transcript, window_limit=args.window, current=args.kind == "current",
                       session_id=getattr(args, "session_id", None))
    except EmptySession as exc:
        return empty_snapshot(exc.reason, args.transcript)
    source = input_path(run)
    is_file = source is not None and source.is_file()
    if run.format == "claude_code" and is_file and source.suffix.lower() == ".jsonl" and not zipfile.is_zipfile(source):
        facts = transcript_facts(run) or scan_transcript(str(source))
        meta = agent_meta(str(source))
    else:
        roots = {agent["agent_id"] for agent in run.raw.get("_otel", {}).get("agents", [])
                 if isinstance(agent, dict) and agent.get("agent_id") and not agent.get("parent_agent_id")}
        users = [step for step in run.steps if step.get("role") == "user"
                 and (not step.get("is_sub_agent") or run.format == "otlp" and step.get("agent") in roots)]
        prompts = [text for step in users if (text := str(step.get("text_preview") or "")).strip()]
        metadata = run.raw.get("metadata", {})
        facts = TranscriptFacts(metadata.get("title") or None, [p[:200] for p in prompts[:20]], len(users), 0)
        meta = {}
    selection = getattr(args, "session_id", None)
    snap = build_snapshot(run, transcript_path=args.transcript, facts=facts, agents_meta=meta,
                         live=args.kind == "current" and selection is None,
                         artifacts=args.artifacts, max_points=args.max_points,
                         duration_ms=int((time.monotonic() - started) * 1000))
    if selection:
        snap["transcript"]["capture_session_id"] = selection
    return snap
