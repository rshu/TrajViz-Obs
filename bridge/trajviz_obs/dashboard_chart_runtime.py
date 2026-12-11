"""Keep native file-timeline sizing from feeding its own DOM observer."""

from __future__ import annotations

from typing import TYPE_CHECKING

from .errors import BridgeError

if TYPE_CHECKING:
    import gradio as gr

_START = "window.tvExpandFileTimeline = function () {"
_END = "const chartResizes = new WeakSet();"
_MARKER = "const obsFileTimelineResizes = new WeakMap();"

# Keep the native chart-height formula and the observer/binding scheduler. Hidden
# graphs have zero height forever; resizing them causes more style mutations.
# A visible graph can also be constrained by CSS, so remember each attempted
# geometry instead of retrying it on every unrelated dashboard mutation.
_EXPAND_FILE_TIMELINE = r"""const obsFileTimelineResizes = new WeakMap();
                    window.tvExpandFileTimeline = function () {
                        document.querySelectorAll('.resizable-chart').forEach((root) => {
                            const gd = root.querySelector('.js-plotly-plot')
                                || root.querySelector('[data-testid="plotly"]');
                            if (!gd || !gd.layout) return;
                            const plot = gd.classList.contains('js-plotly-plot')
                                ? gd : (gd.querySelector('.js-plotly-plot') || gd);
                            if (!plot.getClientRects().length || plot.clientWidth <= 0) {
                                obsFileTimelineResizes.delete(plot);
                                return;
                            }
                            const meta = gd.layout.meta || {};
                            const cats = (gd.layout.yaxis && gd.layout.yaxis.categoryarray)
                                || (gd._fullLayout && gd._fullLayout.yaxis
                                    && gd._fullLayout.yaxis._categories) || [];
                            const n = Array.isArray(cats) ? cats.length : 0;
                            const h = Number(meta.tv_chart_height)
                                || (n ? Math.max(MIN, ROW * n + CHROME) : 0);
                            if (!Number.isFinite(h) || h <= 0) return;
                            const height = h + 'px';
                            if (plot.style.height === height && Math.abs(plot.clientHeight - h) < 4) return;
                            if (plot.style.height !== height) plot.style.height = height;
                            if (plot.style.minHeight !== height) plot.style.minHeight = height;
                            if (root.style.height !== 'auto') root.style.height = 'auto';
                            if (root.style.maxHeight !== 'none') root.style.maxHeight = 'none';
                            if (!window.Plotly || !window.Plotly.Plots) return;
                            const geometry = `${h}:${plot.clientWidth}:${plot.clientHeight}`;
                            const previous = obsFileTimelineResizes.get(plot);
                            if (previous?.geometry === geometry && previous.layout === gd.layout) return;
                            obsFileTimelineResizes.set(plot, {geometry, layout: gd.layout});
                            try {
                                Promise.resolve(window.Plotly.Plots.resize(plot)).catch(() => {});
                            } catch (_) { /* A graph may disappear while resizing starts. */ }
                        });
                    };
                    """


def adapt_chart_runtime(app: gr.Blocks) -> None:
    """Patch only the pinned native expander, retaining every chart interaction."""
    callbacks = [entry for entry in app.fns.values() if _START in (entry.js or "")]
    if len(callbacks) != 1:
        raise BridgeError("dashboard_incompatible", "TrajViz's chart sizing callback changed.")
    callback = callbacks[0]
    script = callback.js
    if _MARKER in script:
        return
    if script.count(_START) != 1 or script.count(_END) != 1:
        raise BridgeError("dashboard_incompatible", "TrajViz's file timeline sizing changed.")
    start, end = script.index(_START), script.index(_END)
    if end <= start:
        raise BridgeError("dashboard_incompatible", "TrajViz's file timeline sizing changed.")
    callback.js = script[:start] + _EXPAND_FILE_TIMELINE + script[end:]
