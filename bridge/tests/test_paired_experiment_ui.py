"""Paired comparisons expose selected evidence without leaking it on page load."""

import json

import gradio as gr
import pytest

from trajviz_obs.paired_experiment_ui import _STYLE, mount_paired_experiments, render_evidence, render_pair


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
    assert '<span class="ab-add">+Check &lt;edge&gt;</span>' in evidence and "No newline at end of file" in evidence
    assert '<span class="">--- A · Baseline\n</span>' in evidence and '<span class="">+++ B · Variant\n</span>' in evidence
    assert "--ov-success" in _STYLE and "--ov-bad" in _STYLE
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


def test_gradio_keeps_pair_selection_and_raw_evidence_private(tmp_path):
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
    file_input, = callbacks["upload_study"].inputs
    assert file_input.type == "filepath" and file_input.file_types == [".json"]
    path = tmp_path / "study.json"
    path.write_text("invalid JSON")
    with pytest.raises(gr.Error):
        callbacks["upload_study"].fn(str(path))
    _, revision, chooser = callbacks["choose_pair"].inputs
    selection = chooser.choices[1][1]
    assert not callbacks["choose_pair"].fn(study, revision.value, selection)[1]
    evidence = callbacks["inspect_pair"].fn(study, revision.value, selection)
    assert "second arm text" in evidence
    assert callbacks["inspect_pair"].fn(None, revision.value, selection) == gr.skip()

    # A queued request from the previous upload must not reopen evidence
    # after the study has changed, even when both have the same pair ID.
    second["baseline"]["prompt"] = "replacement arm text"
    path.write_text(json.dumps(study))
    loaded, loaded_revision, update, *_ = callbacks["upload_study"].fn(str(path))
    loaded_selection = update["choices"][1][1]
    assert selection.partition(":")[2] == loaded_selection.partition(":")[2] == "add-2"
    assert not callbacks["choose_pair"].preprocess and not callbacks["inspect_pair"].preprocess
    assert callbacks["choose_pair"].fn(loaded, loaded_revision, selection) == (gr.skip(), gr.skip())
    assert callbacks["inspect_pair"].fn(loaded, loaded_revision, selection) == gr.skip()
    assert "replacement arm text" in callbacks["inspect_pair"].fn(loaded, loaded_revision, loaded_selection)


def test_study_upload_rejects_an_oversized_file(tmp_path):
    from trajviz_obs.paired_experiment import MAX_STUDY_BYTES

    path = tmp_path / "oversized.json"
    with path.open("wb") as stream:
        stream.seek(MAX_STUDY_BYTES)
        stream.write(b" ")
    with gr.Blocks() as app, gr.Tabs(), gr.Tab("Comparison"):
        gr.Markdown("Existing comparison.")
    mount_paired_experiments(app)
    upload = next(entry for entry in app.fns.values() if entry.fn.__name__ == "upload_study")
    with pytest.raises(gr.Error, match="at most 16 MiB"):
        upload.fn(str(path))


def test_downstream_rows_compare_build_and_user_outcome():
    from trajviz_obs.errors import BridgeError
    from trajviz_obs.paired_experiment import validate_study

    pair = _pair(level="request")
    pair["operation"] = "model"
    for arm in (pair["baseline"], pair["variant"]):
        arm["events"] = []
    pair["baseline"]["downstream"] = {
        "build": {"status": "pass"},
        "interaction": {"status": "blocked", "detail": "No <Save> screen"},
    }
    pair["variant"]["downstream"] = {
        "build": {"status": "pass"},
        "launch": {"status": "pass"},
        "interaction": {"status": "observed", "detail": "After Save", "detail_zh": "保存后"},
    }
    document = {"schema_version": 1, "pairs": [pair]}
    rendered = render_pair(validate_study(document)["pairs"][0])
    assert "Model selection" in rendered
    assert "Downstream effects" in rendered and "应用构建" in rendered
    assert "No &lt;Save&gt; screen" in rendered and "保存后" in rendered
    assert "No evidence recorded" in rendered and "Blocked" in rendered
    assert rendered.index("App build") < rendered.index("App launch") < rendered.index("User interaction")
    assert "Downstream effects" not in render_pair(_pair())
    pair["variant"]["downstream"]["interaction"]["status"] = "unchecked"
    with pytest.raises(BridgeError, match="supported evidence status"):
        validate_study(document)
