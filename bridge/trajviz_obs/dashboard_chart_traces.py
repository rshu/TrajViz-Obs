"""Keep native clickable bar segments without a Plotly trace per segment."""

from __future__ import annotations

import json
from copy import deepcopy

import plotly.graph_objects as go

_POINT_FIELDS = ("x", "y", "base", "customdata", "text", "hovertext", "hovertemplate")
_LABEL_FIELDS = {"text", "hovertext", "hovertemplate"}


def compact_bar_segments(fig: go.Figure) -> go.Figure:
    """Coalesce dense native Tools/Agents bars, retaining every step and label.

    Only single-point horizontal bars with explicit bases are eligible. Each
    shared style/axis/legend identity becomes one array-valued trace. Explicit
    bases preserve the native positions, and point customdata keeps Workflow
    jumps independent of the new trace indices. Small figures stay unchanged.
    """
    if len(fig.data) < 200:
        return fig
    document = fig.to_plotly_json()
    layout = document.get("layout", {})
    meta = layout.get("meta")
    translations = meta.get("tv_i18n", {}) if isinstance(meta, dict) else {}
    names = translations.get("traces", {})
    labels = translations.get("trace_labels", {})
    groups: dict[str, int] = {}
    traces: list[dict] = []
    trace_names: dict[str, object] = {}
    trace_labels: dict[str, dict] = {}

    for old_index, original in enumerate(document["data"]):
        source_labels = labels.get(str(old_index), {})
        source_name = names.get(str(old_index))
        points = _segment_points(original)
        eligible = points is not None and set(source_labels) <= _LABEL_FIELDS | {"name"}
        if eligible:
            fixed = {key: value for key, value in original.items()
                     if key not in _POINT_FIELDS and key != "showlegend"}
            # Future array-valued style fields need explicit point handling;
            # never turn a one-element marker/width array into a short array.
            eligible = not _has_array(fixed)
        if eligible:
            key = json.dumps({
                "fixed": fixed, "fields": sorted(points), "name": source_name,
                "label_name": source_labels.get("name"),
                "label_fields": sorted(set(source_labels) & _LABEL_FIELDS),
            }, sort_keys=True)
            new_index = groups.get(key)
        else:
            new_index = None

        if new_index is None:
            new_index = len(traces)
            if eligible:
                groups[key] = new_index
                trace = deepcopy(fixed)
                if "showlegend" in original:
                    trace["showlegend"] = original["showlegend"]
                trace.update({field: [value] for field, value in points.items()})
            else:
                trace = deepcopy(original)
            traces.append(trace)
            if str(old_index) in names:
                trace_names[str(new_index)] = deepcopy(source_name)
            if source_labels:
                trace_labels[str(new_index)] = {
                    field: ([deepcopy(_label_point(value))] if eligible and field in _LABEL_FIELDS
                            else deepcopy(value))
                    for field, value in source_labels.items()
                }
        else:
            trace = traces[new_index]
            for field, value in points.items():
                trace[field].append(value)
            if original.get("showlegend"):
                trace["showlegend"] = True
            for field in set(source_labels) & _LABEL_FIELDS:
                trace_labels[str(new_index)][field].append(deepcopy(_label_point(source_labels[field])))

    if len(traces) == len(document["data"]):
        return fig
    document["data"] = traces
    if translations:
        if "traces" in translations:
            translations["traces"] = trace_names
        if "trace_labels" in translations:
            translations["trace_labels"] = trace_labels
    return go.Figure(document)


def _segment_points(trace: dict) -> dict | None:
    if trace.get("type") != "bar" or trace.get("orientation") != "h":
        return None
    if not all(field in trace for field in ("x", "y", "base", "customdata")):
        return None
    points = {}
    for field in _POINT_FIELDS:
        if field not in trace:
            continue
        value = trace[field]
        if isinstance(value, (list, tuple)):
            if len(value) != 1:
                return None
            value = value[0]
        elif field in {"x", "y", "customdata"}:
            return None
        points[field] = value
    return points


def _label_point(expression):
    return expression[0] if isinstance(expression, (list, tuple)) and len(expression) == 1 else expression


def _has_array(value) -> bool:
    if isinstance(value, (list, tuple)):
        return True
    return isinstance(value, dict) and any(_has_array(child) for child in value.values())
