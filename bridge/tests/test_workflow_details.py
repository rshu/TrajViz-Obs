"""Live Workflow selection renders only the requested step's native detail panel."""

from __future__ import annotations

import html
import json
import re
from types import SimpleNamespace

import gradio as gr
import pytest
from agent_trajviz.insight.presenters import workflow
from agent_trajviz.insight.rendering import format_step_detail
from agent_trajviz.insight.ui.shared import drop_latest_run, record_latest_run

from trajviz_obs.dashboard_cmd import build_preloaded_insight
from trajviz_obs.workflow_details import DETAIL_JS, detail_store, render_detail


def _loaded(fixture_session):
    app = build_preloaded_insight(str(fixture_session))
    loader = next(fn for fn in app.fns.values() if getattr(fn.fn, "__name__", "") == "_do_load")
    detail = next(fn for fn in app.fns.values() if fn.api_name == "obs_workflow_step_detail")
    values = loader.fn(str(fixture_session))
    return app, detail, values[detail.inputs[0]], values[detail.inputs[1]], values


def _response(value):
    match = re.search(r'data-obs-workflow-detail-response="([^"]+)"', value)
    assert match
    return json.loads(html.unescape(match[1]))


def _intent(index, **extra):
    return json.dumps({"index": index, "revision": "a" * 32, "token": 1, **extra})


def test_initial_workflow_load_does_not_prerender_detail_panels(fixture_session, monkeypatch):
    def forbidden(_step):
        pytest.fail("Initial load must not render the full detail of every step")

    monkeypatch.setattr(workflow, "format_step_detail", forbidden)
    app, detail, run, steps, values = _loaded(fixture_session)
    store = next(block for block in app.blocks.values() if getattr(block, "elem_id", None) == "wf-detail-store")
    assert len(values[store]) < 200 and 'data-b64="e30="' in values[store]
    assert 'data-obs-workflow-details="' in values[store]
    assert steps and run.steps
    assert all(isinstance(block, gr.State) for block in detail.inputs[:3])
    assert detail.trigger_mode == "always_last"
    assert any(fn.js == DETAIL_JS for fn in app.fns.values())
    assert detail_store(steps) != detail_store(steps)  # A reload invalidates pending responses, even for the same file.


def test_selected_detail_uses_native_content_metrics_raw_and_preserves_other_steps(fixture_session):
    _app, detail, run, steps, values = _loaded(fixture_session)
    before = json.dumps(steps, sort_keys=True)
    index = steps[-1]["index"]
    revision = values[detail.inputs[2]]
    result = _response(detail.fn(run, steps, revision, _intent(index, revision=revision)))
    assert result["html"] == format_step_detail(steps[-1])
    assert result["index"] == index and result["token"] == 1 and result["revision"] == revision
    assert all(f"data-tab='{tab}'" in result["html"] for tab in ("content", "metrics", "raw"))
    assert json.dumps(steps, sort_keys=True) == before


def test_a_reload_rejects_the_previous_display_revision(fixture_session):
    app, detail, _run, _steps, first = _loaded(fixture_session)
    loader = next(fn for fn in app.fns.values() if getattr(fn.fn, "__name__", "") == "_do_load")
    second = loader.fn(str(fixture_session))
    revision = second[detail.inputs[2]]
    assert revision != first[detail.inputs[2]]
    run, steps = second[detail.inputs[0]], second[detail.inputs[1]]
    assert detail.fn(run, steps, revision, _intent(steps[0]["index"], revision=first[detail.inputs[2]])) == gr.skip()
    cleared = loader.fn(None)
    assert cleared[detail.inputs[2]] == ""
    assert cleared[detail.outputs[0]] == ""


@pytest.mark.parametrize("intent", ["", "[]", "null", "x" * 513, _intent(-1), _intent(True),
                                    _intent(0, token=True), _intent(0, token=-1), _intent(0, revision="bad"),
                                    _intent(0, revision="b" * 32)])
def test_detail_rejects_unknown_steps_and_malformed_actions(fixture_session, intent):
    _app, _detail, run, steps, _values = _loaded(fixture_session)
    assert render_detail(run, steps, "a" * 32, intent) == gr.skip()


def test_detail_drops_a_superseded_or_cleared_browser_run(fixture_session, monkeypatch):
    from agent_trajviz.insight import rendering

    _app, _detail, run, steps, _values = _loaded(fixture_session)
    request = SimpleNamespace(session_hash="workflow-detail-test")
    drop_latest_run(request.session_hash)
    assert render_detail(run, steps, "a" * 32, _intent(steps[0]["index"]), request) == gr.skip()
    record_latest_run(request.session_hash, run)
    original = rendering.format_step_detail

    def supersede(step):
        drop_latest_run(request.session_hash)
        return original(step)

    monkeypatch.setattr(rendering, "format_step_detail", supersede)
    assert render_detail(run, steps, "a" * 32, _intent(steps[0]["index"]), request) == gr.skip()


def test_native_detail_failures_do_not_expose_source_contents(fixture_session, monkeypatch):
    from agent_trajviz.insight import rendering

    _app, _detail, run, steps, _values = _loaded(fixture_session)

    def failed(_step):
        raise ValueError("PRIVATE_STEP_CONTENT")

    monkeypatch.setattr(rendering, "format_step_detail", failed)
    result = _response(render_detail(run, steps, "a" * 32, _intent(steps[0]["index"])))
    assert "could not be rendered" in result["html"]
    assert "PRIVATE_STEP_CONTENT" not in result["html"]
