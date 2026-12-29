"""Patterns should explain a behavior, not recite detector tables."""

import json
from pathlib import Path
from types import SimpleNamespace

import pytest
from agent_trajviz.insight.metrics import step_duration_excluding_spawn

from trajviz_obs.compat import load_run
from trajviz_obs.pattern_insights import bilingual_insights, pattern_insights
from trajviz_obs.sidecars import TranscriptFacts
from trajviz_obs.snapshot import build_snapshot


def trace(size=10):
    return SimpleNamespace(steps=[{"index": i, "role": "assistant"} for i in range(size)], format="other", raw={})


def view(data, status="available"):
    return SimpleNamespace(data=data, availability={"status": status})


def timings(*values):
    return view({"steps": [{"step": i, "duration_s": n} for i, n in enumerate(values)]})


def test_real_claude_trace_has_the_same_evidence_in_snapshot_and_both_languages():
    path = Path(__file__).parent / "fixtures/native_claude_code/django__django-11477.jsonl"
    run = load_run(str(path))
    snap = build_snapshot(run, transcript_path=str(path), facts=TranscriptFacts(None, [], 0, 0),
                          agents_meta={}, artifacts=None)
    result = bilingual_insights(run)
    assert snap["patterns"]["insights"] == result["en"]
    assert snap["patterns"]["insights_zh"] == result["zh"]
    assert [finding["steps"] for finding in result["en"]] == [[5, 17]]
    assert result["zh"][0]["steps"] == [5, 17]
    assert "分析" in result["zh"][0]["title"]
    assert snap["patterns"]["failure_patterns"]  # an isolated error, still available in raw diagnostics


def test_ranked_findings_merge_overlapping_detectors_and_never_echo_private_fields():
    ids = [0, 1, 3, 4]
    cluster = {"steps": ids, "cluster_label": "PRIVATE"}
    built = {
        "failure_patterns": view([cluster]),
        "failure_chains": view({"chains": [cluster]}),
        "edit_thrash": view([{"path": "/PRIVATE", "steps": ids, "fail_count": 2}]),
        "repeated_searches": view([{"steps": [5, 6, 7], "display": "PRIVATE"}]),
        "fruitless_streaks": view([{"start_step": 5, "end_step": 7}]),
        "step_durations": timings(1, 1, 1, 1, 20),
        "tool_selection": view([{"step": i, "command": "PRIVATE"} for i in ids]),
    }
    result = bilingual_insights(trace(), built=built)
    assert [item["steps"] for item in result["en"]] == [[0, 3, 4], [5, 6, 7]]
    assert "4 editing steps" in result["en"][0]["evidence"]
    assert all(item["action"] for item in result["zh"])
    assert "PRIVATE" not in json.dumps(result)
    assert ids == [0, 1, 3, 4]


def test_ordinary_usage_missing_or_malformed_records_do_not_create_warnings():
    run = trace()
    run.steps[1]["role"] = "user"
    assert pattern_insights(run, built={
        "step_durations": timings(3, 99, 3, 2, 4, None, -1, True, float("nan"), float("inf")),
        "failure_patterns": view([None, {"steps": [False, 0, 1, 0, -2, "4", 99]}]),
        "failure_chains": view({"chains": [{"steps": [0]}]}),
        "repeated_searches": view([{"steps": [0, 2, 3]}], "unavailable"),
        "edit_thrash": view([{"steps": [0, 2, 3], "fail_count": 0}]),
        "phase_regressions": view([{"step_idx": n, "category": "intentional_iteration", "to_phase": "understand"}
                                   for n in (2, 3)]),
        "tool_selection": view([{"step": 2}] * 10),
        "hotspots": view({"slowest": [{"index": 2}], "top_growth": [{"index": 3, "growth": 5}]}),
    }) == []


@pytest.mark.parametrize("key", ["agent", "session_id"])
def test_interleaved_agents_do_not_share_errors_or_resource_baselines(key):
    run = trace()
    run.steps[3][key] = "child"
    built = {"step_durations": timings(1, 2, 1, 80, 1),
             "failure_patterns": view([{"steps": [2, 3]}])}
    assert pattern_insights(run, built=built) == []


def test_unreliable_error_text_does_not_imply_identical_errors():
    built = {"failure_patterns": view([{"steps": [2, 3]}]), "error_clusters": view({"reliable": False})}
    assert pattern_insights(trace(), built=built) == []
    built["failure_chains"] = view({"chains": [{"steps": [2, 3]}]})
    assert pattern_insights(trace(), built=built)[0]["title"] == "Failures clustered"


@pytest.mark.parametrize("inputs", ["unavailable", "partial", "observed"])
def test_capture_needs_observed_inputs_for_retries_and_outputs_for_matching_errors(inputs):
    run = trace(2)
    for step in run.steps:
        step["tool_calls"] = [{"input": {}, "metadata": {"_otel": {"fields": {"tool_inputs": inputs}}}}]
    built = {"issues": view([{"source_id": "antipattern:blind_retry:0", "steps": [0, 1]}]),
             "failure_patterns": view([{"steps": [0, 1]}]),
             "error_clusters": view({"reliable": False}, "unavailable"),
             "failure_chains": view({"chains": [{"steps": [0, 1]}]})}
    item, = pattern_insights(run, built=built)
    assert item["title"] == ("Unchanged retries" if inputs == "observed" else "Failures clustered")


def test_retry_does_not_assign_another_agents_failures_to_the_same_call():
    run = trace(4)
    for step in run.steps[:2]:
        step["agent"] = "child"
    built = {"issues": view([{"source_id": "antipattern:blind_retry:0", "steps": [0, 1, 2, 3]}])}
    assert pattern_insights(run, built=built) == []


def test_longest_single_tool_time_and_positive_measurements_only():
    run = trace()
    built = {"step_durations": timings(1, 2, 3, 10, None, 0, -1)}
    run.steps[3]["tool_calls"] = [{"duration_ms": 3200}] * 3
    item, = pattern_insights(run, built=built)
    assert item["title"] == "Slow step" and "2.5s" in item["evidence"]
    run.steps[3]["tool_calls"].append({"duration_ms": 9000})
    item, = pattern_insights(run, built=built)
    assert item["title"] == "Long tool call" and "9.0s" in item["evidence"]
    run.steps[3]["tool_calls"] = [{"time_start": 1000, "time_end": 9500}]
    item, = pattern_insights(run, built=built)
    assert item["title"] == "Long tool call" and "8.5s" in item["evidence"]


def test_skip_delegation_and_nested_calls_when_explaining_adjusted_step_time():
    run = trace(4)
    calls = [{"tool_name": "subagent", "duration_ms": 9000}]
    run.steps[3].update(duration=19, tool_calls=calls)
    seconds = step_duration_excluding_spawn(run.steps[3])
    assert seconds == 10
    built = {"step_durations": timings(1, 1, 1, seconds)}
    item, = pattern_insights(run, built=built)
    assert item["title"] == "Slow step"
    calls.append({"duration_ms": 8000, "metadata": {"pi_nested_parent_id": "outer"}})
    item, = pattern_insights(run, built=built)
    assert item["title"] == "Slow step"
    calls.append({"tool_name": "bash", "duration_ms": 6000})
    item, = pattern_insights(run, built=built)
    assert item["title"] == "Long tool call" and "6.0s" in item["evidence"]


@pytest.mark.parametrize("source", [{"timing_source": "model_request"}, {"_otel": {"kind": "model_request"}}])
def test_model_request_timings_do_not_include_tools(source):
    run = trace(4)
    run.steps[3].update(source, tool_calls=[{"tool_name": "bash", "duration_ms": 9000}])
    item, = pattern_insights(run, built={"step_durations": timings(1, 1, 1, 10)})
    assert item["title"] == "Slow model request" and "10.0s" in item["evidence"]


def test_separate_estimates_from_provider_costs_and_suppress_tiny_spikes():
    costs = [{"index": i, "usd": n, "source": "estimate"} for i, n in enumerate([.001, .001, .001, .009])]
    assert pattern_insights(trace(), built={}, costs=costs) == []
    costs[3].update(usd=.12, source="provider")
    assert pattern_insights(trace(), built={}, costs=costs) == []
    costs[3].update(source="estimate")
    item, = pattern_insights(trace(), built={}, costs=costs)
    assert item["title"] == "Estimated cost spike" and item["steps"] == [3]


def test_drop_in_cache_share_requires_contiguous_observed_calls():
    run = trace()
    rows = [{"step": 0, "fresh_input": 100, "cache_read": 9000, "cache_write": 900},
            {"step": 2, "fresh_input": 5000, "cache_read": 1000, "cache_write": 4000}]
    built = {"token_usage": view({"steps": rows}, "partial")}
    assert pattern_insights(run, built=built) == []  # unobserved assistant call
    run.steps[1]["role"] = "user"
    item, = pattern_insights(run, built=built)
    assert item["steps"] == [0, 2] and "90% to 10%" in item["evidence"]
    run.steps[1]["role"] = "compaction"
    assert pattern_insights(run, built=built) == []
    run.steps[1].update(agent="child", is_sub_agent=True, parent_agent_id="main")
    assert pattern_insights(run, built=built) == [item]
    run.steps[1] = {"index": 1, "role": "compaction", "session_id": "other"}
    assert pattern_insights(run, built=built) == [item]
    run.steps[1]["role"] = "user"
    run.steps[2]["model_id"] = "another"
    assert pattern_insights(run, built=built) == []
    run.steps[0]["model_id"] = "another"
    run.steps[0]["provider_id"] = "other"
    assert pattern_insights(run, built=built) == []
    run.steps[2]["provider_id"] = "other"
    rows[1]["cache_write"] = None
    assert pattern_insights(run, built=built) == []


def test_prompt_growth_uses_recorded_increment_and_separates_token_spike():
    built = {"hotspots": view({"top_growth": [{"index": 2, "growth": 5000, "new_content": 4300}]}),
             "token_usage": view({"steps": [{"step": i, "total": n} for i, n in enumerate([1000, 1100, 1200, 9100])]})}
    growth, spike = pattern_insights(trace(), built=built)
    assert growth["steps"] == [2] and "4,300" in growth["evidence"]
    assert spike["steps"] == [3] and "9,100" in spike["evidence"]


def test_findings_are_bounded_and_non_growing_compactions_without_measurements_are_ignored():
    built = {"repeated_searches": view([{"steps": [0, 1, 2]}]),
             "failure_chains": view({"chains": [{"steps": [3, 4]}]}),
             "premature_compactions": view([{"step": 5, "grew": True, "occupancy_before": 1, "occupancy_after": 1},
                                             {"step": 6, "grew": True}]),
             "step_durations": timings(1, 1, 1, 1, 1, 1, 50),
             "hotspots": view({"top_growth": [{"index": 7, "growth": 5000, "new_content": 5000}]}),
             "tool_selection": view([{"step": i} for i in [8, 9, 10]]),
             "phase_regressions": view([{"step_idx": n, "category": "unintentional_drift", "to_phase": "understand"}
                                        for n in [11, 12]])}
    assert [f["steps"] for f in pattern_insights(trace(13), built=built)] == [[0, 1, 2], [3, 4], [5], [6], [7], [8, 9, 10]]


def test_retries_outrank_generic_errors_with_no_transcript_details():
    issues = [{"source_id": "antipattern:blind_retry:1", "steps": [0, 2], "title": "PRIVATE"},
              {"source_id": "antipattern:redundant_reread:2", "steps": [3, 4, 5], "detail": "PRIVATE"},
              {"source_id": "antipattern:oversized_output", "steps": [7, 8]}]
    result = pattern_insights(trace(), built={
        "issues": view(issues), "failure_patterns": view([{"steps": [0, 2]}]),
        "tool_selection": view([{"step": i} for i in (3, 4, 5)])})
    assert [r["title"] for r in result] == ["Unchanged retries", "Repeated file reads", "Large tool results recurred"]
    assert "PRIVATE" not in json.dumps(result)


def test_rank_larger_growth_above_recent_growth_and_explain_reply_contribution():
    built = {"hotspots": view({"top_growth": [{"index": 2, "growth": 10000, "new_content": 1000},
                                              {"index": 7, "growth": 3000, "new_content": 3000}]})}
    item, = pattern_insights(trace(), built=built)
    assert item["steps"] == [2] and "reply" in item["action"]
