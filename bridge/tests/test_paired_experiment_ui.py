"""Paired comparisons expose selected evidence without leaking it on page load."""

import json

import gradio as gr
import pytest

from trajviz_obs.paired_experiment_ui import mount_paired_experiments, render_evidence, render_pair


def _event(step, action, status, target=None):
    return {"step": step, "agent": "main", "action": action, "status": status,
            "target": target, "phase": "Investigate", "detail": "<b>event evidence</b>"}


def _pair(identity="add-1", level="agent"):
    return {
        "id": identity, "task": "Save <state>", "model": "Qwen 2.5", "operation": "add",
        "level": level, "repeat": 1, "controls": {"identical_initial_files": True, "same_model": None},
        "baseline": {"id": "base", "prompt": "private prompt\r\n", "response": "<script>x</script>",
                     "passed": False, "outcome": "Some checks failed", "tokens": 8, "requests": 0,
                     "checks": {"passed": 1, "total": 2},
                     "events": [_event(1, "read", "completed", "<source>"), _event(2, "stop", "completed")]},
        "variant": {"id": "variant", "prompt": "private prompt\r\nCheck <edge>", "response": None,
                    "passed": None, "tokens": 12, "requests": 1, "elapsed_seconds": 1.45,
                    "events": [_event(1, "read", "completed", "<source>"), _event(2, "edit", "rejected"),
                               _event(3, "stop", "completed")]},
    }


def test_pair_summary_has_grades_metric_deltas_and_aligned_event_evidence():
    html = render_pair(_pair())
    assert "Save &lt;state&gt;" in html
    assert "Some checks failed" in html and "Not graded" in html
    assert "1 / 2" in html and "Unavailable" in html and ">+4<" in html
    assert html.count("data-ab-first-divergence") == 1
    assert "First divergence" in html and "B only" in html and "No aligned event" in html
    assert "Investigate" in html and "&lt;source&gt;" in html and "&lt;b&gt;event evidence&lt;/b&gt;" in html
    assert "private prompt" not in html and "<script>" not in html


def test_request_pair_evidence_keeps_prompt_and_each_response_inspectable():
    pair = _pair(level="request")
    assert "Single model response" in render_pair(pair)
    assert "data-ab-first-divergence" not in render_pair(pair)
    evidence = render_evidence(pair)
    assert "Prompt difference" in evidence and "Recorded responses" in evidence
    assert "+Check &lt;edge&gt;" in evidence and "No newline at end of file" in evidence
    assert "&lt;script&gt;x&lt;/script&gt;" in evidence and "<script>" not in evidence
    assert "Unavailable" in evidence and "private prompt\r\n" in evidence
    pair["variant"]["prompt"] = "x" * 200_000
    evidence = render_evidence(pair)
    assert "The prompt texts exceed the dashboard diff limit" not in evidence
    assert "Diff preview shortened." in evidence and "Preview shortened." in evidence
    assert len(evidence) < 54_000


def test_incomplete_trajectory_does_not_claim_a_divergence():
    pair = _pair()
    pair["variant"]["events"] = []
    rendered = render_pair(pair)
    assert "Alignment coverage is incomplete" in rendered
    assert "First divergence" not in rendered and "A only" in rendered


def test_gradio_keeps_pair_selection_and_raw_evidence_private():
    first, second = _pair(), _pair("add-2", "request")
    second["baseline"]["id"] = "base-other"
    second["variant"]["id"] = "variant-other"
    second["baseline"]["prompt"] = "second arm text"
    second["baseline"]["events"] = []
    second["variant"]["events"] = []
    study = {"schema_version": 1, "pairs": [first, second]}
    with gr.Blocks() as app, gr.Tabs(), gr.Tab("Comparison") as tab:
        original = gr.Markdown("Existing comparison.")
    mount_paired_experiments(app, study)
    assert tab.children[-1] is original
    assert tab.children[0].elem_id == "obs-paired-experiments"
    assert "private prompt" not in json.dumps(app.get_config_file(), default=str)
    callbacks = {entry.fn.__name__: entry for entry in app.fns.values()}
    assert set(callbacks) == {"upload_study", "choose_pair", "inspect_pair"}
    assert all(entry.api_visibility == "private" for entry in callbacks.values())
    with pytest.raises(gr.Error):
        callbacks["upload_study"].fn(b"invalid JSON")
    assert not callbacks["choose_pair"].fn(study, "add-2")[1]  # A change clears prior evidence.
    evidence = callbacks["inspect_pair"].fn(study, "add-2")
    assert "second arm text" in evidence
    assert callbacks["inspect_pair"].fn(None, "add-2") == ""
