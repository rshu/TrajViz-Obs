from __future__ import annotations

import pytest

from trajviz_obs.paired_experiment_alignment import MAX_PAIRED_EVENTS, align_events


def event(step, action, *, agent="Main", status="completed", detail="", **fields):
    return {"step": step, "agent": agent, "action": action, "status": status, "detail": detail, **fields}


def test_aligns_shared_milestones_and_retains_each_extra_attempt():
    baseline = [event(1, "read"), event(2, "finish")]
    variant = [event(1, "read"), event(2, "edit", status="error"), event(3, "edit"), event(4, "finish")]

    assert align_events(baseline, variant) == [
        {"baseline": baseline[0], "variant": variant[0], "relation": "same"},
        {"baseline": None, "variant": variant[1], "relation": "variant_only"},
        {"baseline": None, "variant": variant[2], "relation": "variant_only"},
        {"baseline": baseline[1], "variant": variant[3], "relation": "same"},
    ]


@pytest.mark.parametrize("completed_first", [False, True])
def test_aligned_retries_prefer_observed_status_agreement(completed_first):
    baseline = [event(2, "edit", detail="Original edit")]
    completed = event(2, "edit", detail="Revised edit")
    rejected = event(2, "edit", status="error", detail="Original edit")
    variant = [completed, rejected] if completed_first else [rejected, completed]

    rows = align_events(baseline, variant)

    assert {"baseline": baseline[0], "variant": completed, "relation": "changed"} in rows
    assert {"baseline": None, "variant": rejected, "relation": "variant_only"} in rows
    assert [row["variant"] for row in rows] == variant


def test_matching_does_not_depend_on_step_numbers_or_phase_labels():
    baseline = [event(6, " Verify ", phase="implement", status=" Error ")]
    variant = [event(3, "verify", phase="review", status="error")]

    assert align_events(baseline, variant) == [
        {"baseline": baseline[0], "variant": variant[0], "relation": "same"},
    ]


@pytest.mark.parametrize(
    ("before", "after"),
    [
        ({"agent": "Reviewer", "scope": "main/reviewer[1]"}, {"agent": "Reviewer", "scope": "main/reviewer[2]"}),
        ({"agent": "Main", "target": "src/main.ets"}, {"agent": "Main", "target": "test/main.test.mjs"}),
        ({"agent": "Main"}, {"agent": "Reviewer"}),
        ({"target": "src/main.ets"}, {}),
    ],
)
def test_separates_evidence_from_distinct_scopes_or_targets(before, after):
    baseline = [event(2, "read", **before)]
    variant = [event(2, "read", **after)]

    assert align_events(baseline, variant) == [
        {"baseline": baseline[0], "variant": None, "relation": "baseline_only"},
        {"baseline": None, "variant": variant[0], "relation": "variant_only"},
    ]


def test_aligns_matching_action_with_a_changed_outcome():
    baseline = [event(2, "verify", status="passed", target="countdown")]
    variant = [event(3, "verify", status="failed", target="countdown")]

    assert align_events(baseline, variant) == [
        {"baseline": baseline[0], "variant": variant[0], "relation": "changed"},
    ]


def test_retains_order_when_actions_move_and_steps_share_the_same_index():
    baseline = [event(1, "read"), event(1, "verify"), event(2, "edit")]
    variant = [event(1, "edit"), event(2, "read"), event(3, "verify")]
    rows = align_events(baseline, variant)

    assert [row["baseline"] for row in rows if row["baseline"] is not None] == baseline
    assert [row["variant"] for row in rows if row["variant"] is not None] == variant
    assert [row["relation"] for row in rows] == ["variant_only", "same", "same", "baseline_only"]


def test_accepts_the_event_limit_and_refuses_larger_inputs_without_truncation():
    events = [event(step, "read") for step in range(MAX_PAIRED_EVENTS)]
    assert len(align_events(events, events)) == MAX_PAIRED_EVENTS
    with pytest.raises(ValueError, match="240"):
        align_events(events, [*events, event(MAX_PAIRED_EVENTS, "finish")])
