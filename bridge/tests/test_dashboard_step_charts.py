"""Large multi-agent charts keep full step evidence without one subplot per agent."""

from __future__ import annotations

import pytest
from agent_trajviz.views import View

from trajviz_obs.dashboard_step_charts import MAX_AGENT_PANELS, step_chart


def test_max_agent_panels_keeps_many_agent_charts_legible():
    assert MAX_AGENT_PANELS == 3


@pytest.mark.parametrize("view_id", ["token_usage", "step_durations"])
def test_large_agent_charts_keep_global_step_positions_and_allow_single_agent(view_id):
    count = MAX_AGENT_PANELS + 1
    agents = [{"id": str(i), "label": f"Agent {i}"} for i in range(count)]
    steps = [{"agent": str(i % count), "step": i, "position": i, "fresh_input": i + 1,
              "cache_read": 0, "cache_write": 0, "output": 0, "reasoning": 0, "total": i + 1,
              "usable_total": i + 1, "invalid": [], "duration_s": i + 0.5, "error_kind": None,
              "spawn_adjusted": False, "outlier": False}
             for i in range(count * 2)]
    view = View(view_id, "Chart", "chart", "", {"agents": agents, "steps": steps, "has_breakdown": True})
    overview = step_chart(view)
    assert "xaxis2" not in overview.layout
    assert set(overview.data[0].x) == set(range(count * 2))
    agent = step_chart(view, scope="agent:1")
    assert "xaxis2" not in agent.layout
    assert list(agent.data[0].x) == [1, count + 1]
    if view_id == "step_durations":
        assert [row[0] for row in agent.data[0].customdata] == [1, count + 1]
    assert view.data["agents"] == agents and view.data["steps"] == steps


def test_agent_choices_are_bound_to_the_loaded_chart(fixture_session, monkeypatch):
    from trajviz_obs import dashboard_step_charts
    from trajviz_obs.dashboard_cmd import build_preloaded_insight

    monkeypatch.setattr(dashboard_step_charts, "MAX_AGENT_PANELS", 0)
    source = str(fixture_session)
    app = build_preloaded_insight(source)
    loader = next(entry for entry in app.fns.values() if getattr(entry.fn, "__name__", "") == "_do_load")
    callback = next(entry for entry in app.fns.values() if entry.api_name == "obs_step_chart_scope")
    run, steps, _, revision, dropdown = callback.inputs
    before = loader.fn(source, False, "")
    after = loader.fn(source, False, "")
    old_choice = before[dropdown]["choices"][1][1]
    new_choice = after[dropdown]["choices"][1][1]
    assert not callback.preprocess
    assert old_choice != new_choice
    assert old_choice.partition(":")[2] == new_choice.partition(":")[2]
    args = (after[run], after[steps], False, after[revision])
    assert callback.fn(*args, old_choice) == ({"__type__": "update"},) * 3
    filtered, _, reset_html = callback.fn(*args, new_choice)
    assert filtered.layout.meta["obsChartRevision"] == after[revision]
    assert f'data-obs-chart-revision="{after[revision]}"' in reset_html
    assert "data-obs-chart-reset=" in reset_html
    _, _, second_reset_html = callback.fn(*args, new_choice)
    assert second_reset_html != reset_html
