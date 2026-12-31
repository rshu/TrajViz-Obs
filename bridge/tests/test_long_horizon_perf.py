"""Long-horizon multi-SWE scaling, equivalence, and bounded-render regression tests."""

from __future__ import annotations

import copy
import json
import time
from datetime import UTC, datetime, timedelta
from pathlib import Path

from agent_trajviz.views import VIEW_CATALOG

from trajviz_obs.compat import load_plugins, load_run, project_view, transcript_facts, write_dashboard_report
from trajviz_obs.dashboard_cmd import build_preloaded_insight
from trajviz_obs.native_quality import project_dashboard_session
from trajviz_obs.sidecars import agent_meta, scan_transcript
from trajviz_obs.snapshot import build_snapshot


def _rewrite_ids(obj, task_idx: int, id_map: dict[str, str]):
    if isinstance(obj, dict):
        out = {}
        for key, value in obj.items():
            if key in ("id", "tool_use_id", "requestId") and isinstance(value, str) and (
                value.startswith(("toolu_", "msg_", "req_"))
            ):
                out[key] = id_map.setdefault(value, f"{value}_t{task_idx}")
            elif key == "file_path" and isinstance(value, str):
                out[key] = value.replace("django/", f"pkg_{task_idx % 8}/")
            else:
                out[key] = _rewrite_ids(value, task_idx, id_map)
        return out
    if isinstance(obj, list):
        return [_rewrite_ids(item, task_idx, id_map) for item in obj]
    return obj


def _build_stitched_multi_swe(fixture_path: Path, out_dir: Path, *, repeats: int, subagents: int) -> Path:
    base = [json.loads(line) for line in fixture_path.read_text(encoding="utf-8").splitlines() if line.strip()]
    session_id = "multi-swe-horizon"
    transcript = out_dir / f"{session_id}.jsonl"
    stamp = datetime(2026, 10, 1, 10, 0, 0, tzinfo=UTC)
    prev_uuid = None
    seq = 0
    ctx_tokens = 20_000

    with transcript.open("w", encoding="utf-8") as handle:
        for task_idx in range(repeats):
            id_map: dict[str, str] = {}
            for rec in base:
                if rec.get("type") == "queue-operation" and task_idx > 0:
                    continue
                clone = _rewrite_ids(rec, task_idx, id_map)
                clone["sessionId"] = session_id
                uid = f"{session_id}-u-{seq}"
                seq += 1
                clone["uuid"] = uid
                if prev_uuid is not None:
                    clone["parentUuid"] = prev_uuid
                prev_uuid = uid
                stamp += timedelta(seconds=3 + (seq % 5))
                clone["timestamp"] = stamp.isoformat().replace("+00:00", "Z")
                msg = clone.get("message")
                if isinstance(msg, dict) and isinstance(msg.get("usage"), dict):
                    ctx_tokens = 24_000 if ctx_tokens > 170_000 else ctx_tokens + 1_800
                    msg["usage"]["cache_read_input_tokens"] = int(ctx_tokens * 0.9)
                    msg["usage"]["input_tokens"] = int(ctx_tokens * 0.06)
                    msg["usage"]["cache_creation_input_tokens"] = int(ctx_tokens * 0.04)
                handle.write(json.dumps(clone, ensure_ascii=False) + "\n")

    if subagents > 0:
        sub_dir = out_dir / session_id / "subagents"
        sub_dir.mkdir(parents=True, exist_ok=True)
        for idx in range(subagents):
            ag_id = f"sub{idx:03d}"
            meta = {"agentType": "Explore" if idx % 2 == 0 else "verifier", "description": f"Subagent #{idx}"}
            (sub_dir / f"agent-{ag_id}.meta.json").write_text(json.dumps(meta), encoding="utf-8")
            sub_ts = datetime(2026, 10, 1, 10, 3, 0, tzinfo=UTC) + timedelta(minutes=idx * 2)
            sub_prev = None
            id_map = {}
            with (sub_dir / f"agent-{ag_id}.jsonl").open("w", encoding="utf-8") as sf:
                for k, rec in enumerate(base[:12]):
                    if rec.get("type") == "queue-operation":
                        continue
                    clone = _rewrite_ids(rec, 1000 + idx, id_map)
                    clone["sessionId"] = session_id
                    clone["agentId"] = ag_id
                    clone["isSidechain"] = True
                    clone["uuid"] = f"{ag_id}-u-{k}"
                    clone["parentUuid"] = sub_prev
                    sub_prev = clone["uuid"]
                    sub_ts += timedelta(seconds=3)
                    clone["timestamp"] = sub_ts.isoformat().replace("+00:00", "Z")
                    sf.write(json.dumps(clone, ensure_ascii=False) + "\n")
    return transcript


def test_linear_agent_label_shims_match_upstream_semantics():
    load_plugins()
    from agent_trajviz.insight import context_usage, metrics, timeline_agents

    orig_bind = timeline_agents.bind_timeline_agents.__wrapped__
    orig_tl_disambig = timeline_agents._disambiguate_timeline_labels.__wrapped__
    orig_ag_disambig = metrics.disambiguate_agent_labels.__wrapped__
    orig_pr_disambig = context_usage._disambiguate_pressure_labels.__wrapped__

    # Exercise multi-session modes, unnamed prompt/default modes, colliding labels, and tagged subagents.
    multi_session_steps = [
        {"index": 0, "role": "user", "session_id": "sess-root01", "agent": "", "is_sub_agent": False},
        {"index": 1, "role": "assistant", "session_id": "sess-root01", "agent": "build", "is_sub_agent": False},
        {"index": 2, "role": "assistant", "session_id": "sess-root01", "agent": "plan", "is_sub_agent": False},
        {"index": 3, "role": "compaction", "session_id": "sess-root01", "agent": "compaction", "is_sub_agent": False},
        {"index": 4, "role": "user", "session_id": "sess-child1", "agent": "", "session_title": "Explore", "is_sub_agent": False},
        {"index": 5, "role": "assistant", "session_id": "sess-child1", "agent": "Explore", "is_sub_agent": False},
        {"index": 6, "role": "assistant", "session_id": "sess-child2", "agent": "Explore", "is_sub_agent": False},
        {"index": 7, "role": "assistant", "session_id": "sess-notitle", "agent": "", "is_sub_agent": False},
    ]
    tagged_steps = [
        {"index": 0, "role": "user", "session_id": "root", "agent": "coder", "is_sub_agent": False},
        {"index": 1, "role": "assistant", "session_id": "root", "agent": "coder", "is_sub_agent": False},
        {"index": 2, "role": "assistant", "session_id": "child-a123456", "agent": "coder", "is_sub_agent": True},
        {"index": 3, "role": "assistant", "session_id": "child-b654321", "agent": "auditor", "is_sub_agent": True},
        {"index": 4, "role": "assistant", "session_id": "child-titled99", "agent": "coder",
         "session_title": "Security Audit", "is_sub_agent": True},
    ]

    for sample in (multi_session_steps, tagged_steps):
        c_fast, l_fast, id_fast = timeline_agents.bind_timeline_agents(sample)
        c_orig, l_orig, id_orig = orig_bind(sample)
        assert c_fast == c_orig
        assert l_fast == l_orig
        assert [id_fast(s) for s in sample] == [id_orig(s) for s in sample]

        ids = list(c_orig.keys())
        assert timeline_agents._disambiguate_timeline_labels(ids, sample) == orig_tl_disambig(ids, sample)
        assert metrics.disambiguate_agent_labels(ids, sample) == orig_ag_disambig(ids, sample)
        assert context_usage._disambiguate_pressure_labels(ids, sample) == orig_pr_disambig(ids, sample)

    # Edge cases: empty sid with ::mode collision, trailing "::" agent IDs, and trailing non-dict steps.
    empty_sid_steps = [{"role": "user", "session_id": "", "agent": ""}]
    assert (timeline_agents._disambiguate_timeline_labels(["::", "::sub ::"], empty_sid_steps)
            == orig_tl_disambig(["::", "::sub ::"], empty_sid_steps))
    trailing_colon_steps = [{"role": "assistant", "session_id": "foo::", "agent": "foo::"}]
    assert (timeline_agents._disambiguate_timeline_labels(["foo::"], trailing_colon_steps)
            == orig_tl_disambig(["foo::"], trailing_colon_steps))
    trailing_nondict_steps = [{"role": "assistant", "session_id": "s2", "agent": "helper"}, None]
    assert (context_usage._disambiguate_pressure_labels(["s2"], trailing_nondict_steps)
            == orig_pr_disambig(["s2"], trailing_nondict_steps))


def test_project_view_does_not_mutate_input_views_or_projection_caches(fixture_run):
    from trajviz_obs.native_quality import project_analysis

    projection = project_analysis(fixture_run)
    snap_rows_before = copy.deepcopy(projection.message_rows)
    snap_analytics_before = copy.deepcopy(projection.step_analytics)

    for view_id, spec in VIEW_CATALOG.items():
        if spec.get("options") and "request_id" in spec["options"]:
            continue
        raw_view = fixture_run.view(view_id)
        frozen_input = copy.deepcopy(raw_view.data)
        projected = project_view(fixture_run, raw_view)
        assert raw_view.data == frozen_input, f"project_view mutated input view.data for {view_id}"
        # Mutating returned top-level containers must not corrupt projection caches.
        if isinstance(projected.data, list) and projected.data and isinstance(projected.data[0], dict):
            projected.data[0]["_caller_mutated"] = True

    assert projection.message_rows == snap_rows_before
    assert projection.step_analytics == snap_analytics_before


def test_multi_swe_long_horizon_snapshot_and_cached_truncated_session(fixture_session, tmp_path):
    load_plugins()
    from agent_trajviz.insight.session import MAX_STEPS, session_from_run

    # Build > MAX_STEPS (2,000+) stitched multi-SWE session with 24 subagents.
    transcript = _build_stitched_multi_swe(Path(fixture_session), tmp_path, repeats=90, subagents=24)
    run = load_run(str(transcript), current=True)
    assert len(run.steps) > MAX_STEPS

    # In-memory facts captured during load_run must match disk scan_transcript bit-for-bit.
    in_mem_facts = transcript_facts(run)
    assert in_mem_facts is not None
    assert in_mem_facts == scan_transcript(str(transcript))

    meta = agent_meta(str(transcript))
    t0 = time.perf_counter()
    snap = build_snapshot(run, transcript_path=str(transcript), facts=in_mem_facts,
                          agents_meta=meta, live=True, artifacts=None)
    snap_elapsed_s = time.perf_counter() - t0
    assert snap["counts"]["records"] == len(run.steps)
    assert snap["counts"]["agents"] == 25
    assert snap["counts"]["compactions"] >= 1
    assert len(json.dumps(snap)) < 200 * 1024
    # Guard against regression back to O(Steps * Agents) + blanket deepcopy (>2s on ~2.3k steps x 25 agents).
    assert snap_elapsed_s < 1.5, f"build_snapshot regressed on 2k+ multi-SWE run: {snap_elapsed_s:.2f}s"

    # First session_from_run truncates to MAX_STEPS; repeated calls reuse the cached truncated Trajectory slice.
    first = session_from_run(run)
    assert first.truncated is True
    assert len(first.steps) == MAX_STEPS

    t_rep0 = time.perf_counter()
    second = session_from_run(run, "custom.jsonl")
    repeat_ms = (time.perf_counter() - t_rep0) * 1000
    assert second.shown is first.shown
    assert second.path == "custom.jsonl"
    assert repeat_ms < 50.0, f"Repeated session_from_run recomputed truncated analysis: {repeat_ms:.1f}ms"

    projected = project_dashboard_session(second)
    assert len(projected.steps) == MAX_STEPS

    # Offline HTML export on many-agent runs must consolidate >3 agent panels instead of O(A^2) subplots.
    from agent_trajviz.insight.ui import upload

    report_path = tmp_path / "report.html"
    t_html0 = time.perf_counter()
    write_dashboard_report(upload.write_report_file, projected, dest=str(report_path),
                           dark=False, inline_plotly=False)
    html_elapsed_s = time.perf_counter() - t_html0
    html = report_path.read_text(encoding="utf-8")
    assert '"xaxis10"' not in html
    assert html_elapsed_s < 8.0, f"Many-agent offline HTML export regressed: {html_elapsed_s:.2f}s"


def test_expanded_workflow_enforces_total_page_dom_budget(fixture_session, fixture_run):
    app = build_preloaded_insight(str(fixture_session))
    render = next(entry.fn for entry in app.fns.values() if entry.api_name == "do_filter_workflow")
    base_step, base_part = next((step, part) for step in fixture_run.steps for part in step["parts"]
                                if part.get("type") == "tool_call")

    # 15 steps x (150k input + 150k output) = 4.5M chars raw -> must cap total expanded DOM well below 4.5M.
    payload = "log-line-" + ("x" * 150_000)
    steps = [
        {
            **base_step,
            "index": idx,
            "parts": [{**base_part, "input": payload, "output": payload}],
        }
        for idx in range(15)
    ]
    expanded, _, _ = render(steps, "Assistant,User,All", "", "", "Expanded")
    assert "page budget reached" in expanded
    assert len(expanded) < 3_000_000
    # Source records remain untouched.
    assert len(steps[-1]["parts"][0]["output"]) == len(payload)
