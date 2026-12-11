"""Dense native bar charts retain every point with far fewer Plotly traces."""

import json
from collections import Counter
from copy import deepcopy

import plotly.graph_objects as go
import pytest
from agent_trajviz.i18n import _chart_label_source
from agent_trajviz.insight.charts.swimlanes import draw_agent_swimlane
from agent_trajviz.insight.charts.usage import draw_tool_durations

from trajviz_obs.dashboard_chart_traces import compact_bar_segments


def _points(fig):
    points = []
    for trace in fig.to_plotly_json()["data"]:
        for offset in range(len(trace["x"])):
            point = {"name": trace.get("name"), "marker": trace.get("marker"),
                     "legendgroup": trace.get("legendgroup"), "xaxis": trace.get("xaxis"),
                     "yaxis": trace.get("yaxis"), "hoverinfo": trace.get("hoverinfo")}
            for field in ("x", "y", "base", "customdata", "text", "hovertext", "hovertemplate"):
                if field in trace:
                    value = trace[field]
                    point[field] = value[offset] if isinstance(value, (list, tuple)) else value
            points.append(json.dumps(point, sort_keys=True))
    return Counter(points)


def _legends(fig):
    return [(trace.name, trace.legendgroup, trace.marker.color) for trace in fig.data if trace.showlegend]


@pytest.mark.parametrize("dark", [False, True])
def test_native_tool_duration_segments_keep_bases_hovers_steps_and_legends(dark):
    agents = [{"id": f"a{index}", "label": f"worker {index}"} for index in range(141)]
    tools = [{"tool": name, "calls": [
        {"step": tool_index * 750 + offset, "seconds": (offset % 7 + 1) / 10,
         "agent": agents[offset % len(agents)]["id"]}
        for offset in range(750)
    ]} for tool_index, name in enumerate(("Read", "Bash"))]
    for tool in tools:
        tool["total_s"] = sum(call["seconds"] for call in tool["calls"])
    native = draw_tool_durations({"agents": agents, "tools": tools}, dark=dark)
    before = native.to_json()
    compact = compact_bar_segments(native)
    assert len(native.data) == 1500
    assert len(compact.data) == 141
    assert _points(compact) == _points(native)
    assert _legends(compact) == _legends(native)
    assert compact.layout.to_plotly_json() == native.layout.to_plotly_json()
    assert native.to_json() == before
    assert compact_bar_segments(compact) is compact


@pytest.mark.parametrize("dark", [False, True])
def test_native_swimlane_preserves_clicks_category_order_and_localized_point_labels(dark):
    lanes = [{"label": "user" if index == 0 else f"worker {index}",
              "color_index": None if index == 0 else index,
              "segments": [{"start": offset * 141 + index, "end": offset * 141 + index + 1,
                            "tokens": None if offset == 0 else offset * 10, "tool_calls": offset % 3}
                           for offset in range(12)]}
             for index in range(141)]
    native = draw_agent_swimlane({"lanes": lanes}, dark=dark)
    original_layout = deepcopy(native.layout.to_plotly_json())
    compact = compact_bar_segments(native)
    assert len(native.data) == 1692
    assert len(compact.data) == 141
    assert _points(compact) == _points(native)
    assert _legends(compact) == _legends(native) == []
    metadata = compact.layout.meta["tv_i18n"]
    for index, trace in enumerate(compact.data):
        assert tuple(_chart_label_source(metadata["trace_labels"][str(index)]["text"])) == trace.text
        assert tuple(_chart_label_source(metadata["trace_labels"][str(index)]["hovertext"])) == trace.hovertext
        assert len(trace.customdata) == len(trace.hovertext) == 12
    comparison = compact.layout.to_plotly_json()
    comparison["meta"]["tv_i18n"]["trace_labels"] = original_layout["meta"]["tv_i18n"]["trace_labels"]
    assert comparison == original_layout
    assert native.layout.to_plotly_json() == original_layout


def test_small_figures_and_unrecognized_point_styles_are_not_rewritten():
    native = go.Figure(go.Bar(x=[1], y=["tool"], base=[0], customdata=[4], orientation="h"))
    assert compact_bar_segments(native) is native
    styled = go.Figure([go.Bar(x=[1], y=["tool"], base=[index], customdata=[index],
                              orientation="h", marker_color=["red"])
                       for index in range(250)])
    assert compact_bar_segments(styled) is styled


def test_ineligible_traces_and_i18n_name_and_axis_identities_remain_distinct():
    traces = [go.Bar(x=[1], y=["tool"], base=[index], customdata=[index], orientation="h",
                     name="Read", xaxis="x2" if index % 2 else "x", showlegend=index == 0)
              for index in range(250)]
    traces.append(go.Scatter(x=[3, 4], y=[5, 6], name="reference"))
    native = go.Figure(traces)
    native.update_layout(meta={"recorded": "unchanged", "tv_i18n": {
        "layout": {"title.text": "Tools"},
        "traces": {str(index): {"literal": trace.name} for index, trace in enumerate(traces)},
    }})
    compact = compact_bar_segments(native)
    assert len(compact.data) == 3
    assert compact.data[0].xaxis == "x"
    assert compact.data[1].xaxis == "x2"
    assert compact.data[2].type == "scatter"
    assert compact.data[2].to_plotly_json() == traces[-1].to_plotly_json()
    assert compact.layout.meta["recorded"] == "unchanged"
    assert compact.layout.meta["tv_i18n"]["traces"] == {
        "0": {"literal": "Read"}, "1": {"literal": "Read"}, "2": {"literal": "reference"},
    }
