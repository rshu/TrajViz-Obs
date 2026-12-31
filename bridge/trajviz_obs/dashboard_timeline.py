"""Prompt-aware timeline compression for the TrajViz dashboard."""

from __future__ import annotations

import functools
import inspect
from bisect import bisect_right
from itertools import accumulate, pairwise

_COMPRESSED_TITLE = "Execution Timeline (compressed)"
_COMPRESSED_AXIS = "Elapsed time from the first message · idle gaps compressed"
_PROMPT_WINDOW_S = 5.0
_PROMPT_GAP_CAP_S = 15.0
# Individual wait labels overlap long before a session reaches hundreds of turns.
_MAX_WAIT_LABELS = 8
TIMELINE_TRANSLATIONS = {
    "Compress idle gaps (default)": "压缩空闲间隔（默认）",
    _COMPRESSED_TITLE: "执行时间线（压缩空闲间隔）",
    _COMPRESSED_AXIS: "距第一条消息的经过时间 · 空闲间隔已压缩",
    "Execution Timeline (wall-clock)": "执行时间线（实际经过时间）",
    "Time (s) — relative to the first message": "距第一条消息的时间（秒）",
}


def _legend_header(fig):
    """Keep wrapped legends clear of the top lane on every engine path."""
    if fig is None:
        return None
    top = fig.layout.margin.t or 0
    fig.update_layout(legend={"y": 1.02, "yanchor": "bottom"},
                      margin={"t": max(120, top)}, height=fig.layout.height + max(0, 120 - top))
    return fig


class _DenseWaitAxis:
    """Keep the native wait lane and style, drawing its many intervals in one trace.

    Plotly revalidates every existing annotation on each add_annotation. Let the
    presenter build one example wait band, then fill it with all the intervals
    and move the labels to per-interval hover text. The full set of gaps still
    controls time mapping, compression, and the real elapsed-time tick labels.
    """

    def __init__(self, axis):
        self.compressed = axis.compressed
        self.gaps = axis.gaps[:1]
        self._all = axis.gaps
        self._starts = [start for start, *_ in self._all]
        self._shifts = list(accumulate((end - start - width for start, end, width, _ in self._all), initial=0.0))
        self._shown = [start - self._shifts[i] for i, start in enumerate(self._starts)]

    def map(self, time):
        index = bisect_right(self._starts, time) - 1
        if index < 0:
            return time
        start, end, width, _ = self._all[index]
        if time >= end:
            return time - self._shifts[index + 1]
        return self._shown[index] + width * (time - start) / (end - start)

    def _elapsed(self, position):
        index = bisect_right(self._shown, position) - 1
        if index < 0:
            return position
        start, end, width, _ = self._all[index]
        offset = position - self._shown[index]
        if offset >= width:
            return position + self._shifts[index + 1]
        return start + (end - start) * offset / width

    def ticks(self, real_max, fmt):
        # Uniform visual spacing with the *real* time at each tick, including
        # ticks inside compressed gaps. Native boundaries can number thousands.
        span = self.map(real_max)
        positions = [span * i / 8 for i in range(9)]
        return positions, [fmt(self._elapsed(x)) for x in positions]

    def populate(self, fig, gantt):
        trace = next(item for item in fig.data if item.name == gantt._WAIT_LEGEND)
        labels = []
        for start, end, width, prompt in self._all:
            label = f"idle {gantt._fmt_duration(end - start)}"
            if prompt:
                label += " before user message"
            if width < end - start - 0.5:
                label += f"<br>(axis compressed, real {start:.0f}s → {end:.0f}s)"
            labels.append(label)
        trace.update(x=[width for _, _, width, _ in self._all], base=self._shown,
                     y=[gantt._WAIT_LANE_LABEL] * len(labels), hovertext=labels)
        fig.layout.annotations = [a for a in fig.layout.annotations if a.y != gantt._WAIT_LANE_LABEL]


@functools.cache
def timeline_builder():
    """Apply upstream's prompt-aware mapping without replacing chart rendering."""
    from agent_trajviz.i18n import localize_figure
    from agent_trajviz.insight.charts import gantt

    from .compat import TRAJVIZ_VERSION
    from .native_quality import _clone_native_function, distinct_lane_labels

    def bind_distinct(steps):
        colors, labels, identity = gantt.bind_timeline_agents(steps)
        first_steps = {}
        for step in steps:
            first_steps.setdefault(identity(step), step.get("index"))
        return colors, distinct_lane_labels(
            labels, first_steps, reserved=(gantt._USER_LANE_LABEL, gantt._WAIT_LANE_LABEL)
        ), identity

    build = _clone_native_function(gantt.build_execution_gantt_chart, {"bind_timeline_agents": bind_distinct})
    original_axis = getattr(gantt, "_IdleGapAxis", None)
    if original_axis is None or "user_times" in inspect.signature(original_axis).parameters:
        # Newer engines identify prompt gaps natively. Preserve their selection
        # and actual widths on both compressed and wall-clock axes.
        def render_native(steps, dark=False, axis_mode=gantt.GANTT_AXIS_SKIP_IDLE):
            # Batching relies on the 0.7.1 four-field gaps and wait-trace
            # metadata. A different engine may use another layout entirely.
            if original_axis is None or TRAJVIZ_VERSION != "0.7.1":
                return _legend_header(build(steps, dark=dark, axis_mode=axis_mode))
            dense = None

            def idle_axis(*args, **kwargs):
                nonlocal dense
                axis = original_axis(*args, **kwargs)
                if len(axis.gaps) <= _MAX_WAIT_LABELS:
                    return axis
                dense = _DenseWaitAxis(axis)
                return dense

            def ticks(axis, real_max):
                if isinstance(axis, _DenseWaitAxis):
                    return axis.ticks(real_max, gantt._fmt_duration)
                return gantt._axis_ticks(axis, real_max)

            native = _clone_native_function(build, {"_IdleGapAxis": idle_axis, "_axis_ticks": ticks})
            fig = native(steps, dark=dark, axis_mode=axis_mode)
            if dense is not None and fig is not None:
                dense.populate(fig, gantt)
            return _legend_header(fig)

        return render_native

    def render(steps, dark=False, axis_mode=gantt.GANTT_AXIS_SKIP_IDLE):
        timed = [(step, gantt._epoch_ms(step.get("time_created_ms"))) for step in steps if isinstance(step, dict)]
        times = [t for _, t in timed if t is not None]
        if not times:
            return build(steps, dark=dark, axis_mode=axis_mode)
        origin = min(times)
        prompts = sorted((t - origin) / 1000.0 for step, t in timed
                         if t is not None and gantt.workflow_role(step) == "user")
        prompt_gaps = set()
        idle_gaps = []

        def idle_axis(spans, compress):
            # Include spans of parallel tools and agents when finding idle periods.
            axis = original_axis(spans, compress)
            merged = []
            for start, end in sorted(spans):
                if merged and start <= merged[-1][1]:
                    merged[-1][1] = max(end, merged[-1][1])
                else:
                    merged.append([start, end])
            gaps = {(start, end): width for start, end, width in axis.gaps}
            for (_, start), (end, _) in pairwise(merged):
                prompt = bisect_right(prompts, end) - 1
                if (end - start >= gantt._MIN_IDLE_GAP_S and prompt >= 0
                        and start < prompts[prompt] and end - prompts[prompt] <= _PROMPT_WINDOW_S):
                    prompt_gaps.add((start, end))
                    gaps[start, end] = min(end - start, _PROMPT_GAP_CAP_S) if compress else end - start
            idle_gaps.extend(sorted(gaps))
            axis.gaps = [(start, end, gaps[start, end]) for start, end in idle_gaps]
            shifts = [(start, end, end - start - width) for start, end, width in axis.gaps]

            def map_time(t):
                shown = t
                for start, end, shift in shifts:
                    if t >= end:
                        shown -= shift
                    elif t > start:
                        shown -= shift * (t - start) / (end - start)
                        break
                return shown

            axis._shifts = shifts
            axis.map = map_time
            return axis

        native = _clone_native_function(build, {"_IdleGapAxis": idle_axis})
        fig = native(steps, dark=dark, axis_mode=axis_mode)
        if fig is None:
            return None
        _legend_header(fig)
        if fig.layout.xaxis.tickvals is not None:
            fig.update_layout(title_text=_COMPRESSED_TITLE, xaxis_title=_COMPRESSED_AXIS)
        bands = [trace for trace in fig.data if trace.name == gantt._WAIT_LEGEND]
        # Native bands and their annotations share chronological order.
        annotations = [annotation for annotation in fig.layout.annotations if annotation.y == gantt._WAIT_LANE_LABEL]
        for gap, trace, annotation in zip(idle_gaps, bands, annotations, strict=True):
            label = annotation.text.replace(" — waiting for user", "")
            if gap in prompt_gaps:
                parts = label.split("<br>", 1)
                parts[0] += " before user message"
                label = "<br>".join(parts)
            trace.hovertext = annotation.text = label
        return localize_figure(fig)

    return render
