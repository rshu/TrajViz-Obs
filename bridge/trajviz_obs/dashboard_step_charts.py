"""Keep charts for a many-agent session usable without hiding any steps."""

from __future__ import annotations

import inspect
from dataclasses import replace
from functools import wraps
from typing import TYPE_CHECKING
from uuid import uuid4

from .native_quality import distinct_lane_labels, project_dashboard_session

if TYPE_CHECKING:
    import gradio as gr

# More than 3 stacked agent subplots exceed the chart viewport height and crush y-axes;
# the agent scope dropdown above the charts isolates any individual agent cleanly.
MAX_AGENT_PANELS = 3
_VIEWS = ("token_usage", "step_durations")
_SEGMENT_VIEWS = {"tool_durations", "agent_swimlane"}
_ALL_AGENTS = "all"
_AGENT = "agent:"


def step_chart(view, *, dark: bool = False, scope: str = _ALL_AGENTS):
    from agent_trajviz.figures import figure

    data = view.data
    if not isinstance(data, dict):
        return figure(view, dark=dark)
    if scope.startswith(_AGENT):
        agent = scope.removeprefix(_AGENT)
        rows = [row for row in data["steps"] if row["agent"] == agent]
        return figure(replace(view, data={**data, "agents": [], "steps": rows}), dark=dark)
    if len(data.get("agents", ())) <= MAX_AGENT_PANELS:
        return figure(view, dark=dark)
    # TrajViz uses one subplot per agent when agent metadata is present. A
    # single panel keeps the same disjoint token totals, global step indices,
    # durations and click-to-Workflow data without building hundreds of axes.
    return figure(replace(view, data={**data, "agents": [], "steps": data["steps"]}), dark=dark)


def overview_figure(session, view_id, *, dark: bool = False, **options):
    from agent_trajviz.insight.presenters.overview import shown_run, view_figure

    if view_id in _VIEWS:
        return step_chart(shown_run(session).view(view_id, **options), dark=dark)
    result = view_figure(session, view_id, dark=dark, **options)
    if view_id in _SEGMENT_VIEWS:
        from .dashboard_chart_traces import compact_bar_segments

        return compact_bar_segments(result)
    return result


def _scope_choices(steps):
    from agent_trajviz.insight.timeline_agents import bind_timeline_agents

    _, labels, identity = bind_timeline_agents(steps)
    if len(labels) <= min(1, MAX_AGENT_PANELS):
        return []
    first_steps = {}
    for row in steps:
        first_steps.setdefault(identity(row), row.get("index"))
    labels = distinct_lane_labels(labels, first_steps, reserved=("All agents",))
    return [("All agents", _ALL_AGENTS), *((label, _AGENT + agent) for agent, label in labels.items())]


def _stamp_token_chart(figure, revision):
    if figure is not None:
        figure.update_layout(meta={**(figure.layout.meta or {}), "obsChartRevision": revision})


def mount_step_chart_scope(app: gr.Blocks) -> gr.State:
    import gradio as gr

    from .compat import load_plugins

    load_plugins()
    from agent_trajviz.insight.session import session_from_run
    from agent_trajviz.insight.ui.shared import is_latest_run, safe_callback

    loader = next(entry for entry in app.fns.values() if getattr(entry.fn, "__name__", "") == "_do_load")
    original_load = loader.fn
    slots = inspect.getclosurevars(inspect.unwrap(original_load)).nonlocals["slots"]
    token = slots["token_chart"]
    duration = slots["duration_chart"]
    token_step_html = slots["token_step_html"]
    state_steps = slots["state_steps"]
    state_run = slots["state_run"]
    state_dark = loader.inputs[1]
    row = token.parent
    section = row.parent

    with app, section, gr.Row(visible=False) as scope_row:
        scope = gr.Dropdown(choices=[], label="Token and duration charts",
                            info="Show every step together or select an agent.",
                            elem_id="obs-step-chart-scope")
    with app:
        state_revision = gr.State("")
    section.children.remove(scope_row)
    section.children.insert(section.children.index(row), scope_row)

    @wraps(original_load)
    def load_with_scope(*args, **kwargs):
        outputs = original_load(*args, **kwargs)
        revision = uuid4().hex
        outputs[state_revision] = revision
        _stamp_token_chart(outputs[token], revision)
        choices = [(label, f"{revision}:{value}") for label, value in _scope_choices(outputs[state_steps])]
        outputs[scope] = gr.update(choices=choices, value=choices[0][1] if choices else None)
        outputs[scope_row] = gr.update(visible=bool(choices))
        return outputs

    loader.fn = load_with_scope
    loader.outputs = [*loader.outputs, state_revision, scope, scope_row]

    @safe_callback("Chart agent filter")
    def chart_scope(run, steps, dark, revision, selected, request: gr.Request | None = None):
        from .dashboard_tokens import reset_token_panel

        session_hash = getattr(request, "session_hash", None)
        if run is None or not is_latest_run(session_hash, run) or not isinstance(selected, str):
            return gr.skip(), gr.skip(), gr.skip()
        source, _, scope_value = selected.partition(":")
        if source != revision or scope_value not in {value for _, value in _scope_choices(steps)}:
            return gr.skip(), gr.skip(), gr.skip()
        shown = project_dashboard_session(session_from_run(run)).shown
        figures = tuple(step_chart(shown.view(view_id), dark=dark, scope=scope_value) for view_id in _VIEWS)
        _stamp_token_chart(figures[0], revision)
        if not is_latest_run(session_hash, run):
            return gr.skip(), gr.skip(), gr.skip()
        return (*figures, reset_token_panel(steps, revision))

    with app:
        # A queued input can contain an option from before the latest load.
        scope.input(chart_scope, [state_run, state_steps, state_dark, state_revision, scope], [token, duration, token_step_html],
                    api_name="obs_step_chart_scope", api_visibility="private", trigger_mode="always_last", preprocess=False)
    return state_revision
