"""Batch native chart-label translation without repeated Plotly redraws."""

from __future__ import annotations

from .errors import BridgeError

_START = "    function plot(node) {"
_END = "    function apply(root) {"
_MARKER = "// Obs: one translation pass per figure generation, with grouped trace writes."

_PLOT = r"""    function plot(node) {
        // Obs: one translation pass per figure generation, with grouped trace writes.
        const {data, layout} = node;
        const metadata = layout?.meta?.tv_i18n;
        if (!metadata || !window.Plotly?.relayout) return;
        let state = figures.get(node);
        if (!state) {
            state = {language: null, metadata: null, data: null, layout: null, pending: false};
            figures.set(node, state);
            node.on?.("plotly_afterplot", () => plot(node));
        }
        // Plotly creates many subtree mutations during a redraw. Check this
        // before traversing metadata or translating thousands of trace labels.
        if (state.pending || state.language === language && state.metadata === metadata
                && state.data === data && state.layout === layout) return;
        const chrome = value => {
            if (typeof value === "string") return window.tvTranslate(value);
            if (Array.isArray(value)) return value.map(chrome);
            if (value == null || typeof value !== "object") return value;
            if (Object.prototype.hasOwnProperty.call(value, "literal")) return value.literal;
            const params = {...value.params};
            for (const [key, expression] of Object.entries(value.labels || {})) params[key] = chrome(expression);
            return window.tvTranslate(value.template, params);
        };
        const same = (actual, expected) => Array.isArray(expected)
            ? (Array.isArray(actual) || ArrayBuffer.isView(actual)) && actual.length === expected.length
                && expected.every((item, index) => same(actual[index], item))
            : actual === expected || actual == null && expected == null;
        const read = (object, path) => path.replace(/\[(\d+)\]/g, ".$1").split(".")
            .reduce((value, key) => value == null ? undefined : value[key], object);
        const layoutLabels = {...metadata.layout};
        for (const [path, expression] of Object.entries(metadata.layout_labels || {})) {
            if (/^(?:title\.text|legend\.title\.text|[xy]axis\d*\.(?:title\.text|ticktext)|annotations\[\d+\]\.text)$/.test(path)) {
                layoutLabels[path] = expression;
            }
        }
        const traceLabels = {};
        for (const [index, original] of Object.entries(metadata.traces || {})) traceLabels[index] = {name: original};
        for (const [index, fields] of Object.entries(metadata.trace_labels || {})) {
            for (const [field, expression] of Object.entries(fields)) {
                if (["name", "text", "hovertext", "hovertemplate"].includes(field)) {
                    (traceLabels[index] ||= {})[field] = expression;
                }
            }
        }
        const layoutUpdate = {};
        for (const [key, original] of Object.entries(layoutLabels)) {
            const value = chrome(original);
            if (!same(read(layout, key), value)) layoutUpdate[key] = value;
        }
        const groups = new Map();
        for (const [key, fields] of Object.entries(traceLabels)) {
            const index = Number(key), trace = data?.[index];
            if (!Number.isInteger(index) || index < 0 || !trace) continue;
            const delta = {};
            for (const [field, original] of Object.entries(fields)) {
                const value = chrome(original);
                if (!same(trace[field], value)) delta[field] = value;
            }
            const keys = Object.keys(delta).sort();
            if (!keys.length) continue;
            const shape = keys.join("|");
            if (!groups.has(shape)) groups.set(shape, {indices: [], update: Object.fromEntries(keys.map(field => [field, []]))});
            const group = groups.get(shape);
            group.indices.push(index);
            // Each outer slot belongs to one trace; a trace's list of labels
            // remains nested, exactly as Plotly.restyle requires.
            for (const field of keys) group.update[field].push(delta[field]);
        }
        state.language = language;
        state.metadata = metadata;
        state.data = data;
        state.layout = layout;
        if (!Object.keys(layoutUpdate).length && !groups.size) return;
        const requested = language;
        // A chart refresh can reuse the element and translation metadata while
        // replacing its English data and layout during an outstanding write.
        const current = () => requested === language && node.data === data && node.layout === layout
            && node.layout?.meta?.tv_i18n === metadata;
        state.pending = true;
        Promise.resolve().then(async () => {
            if (!current()) return;
            if (Object.keys(layoutUpdate).length) await window.Plotly.relayout(node, layoutUpdate);
            for (const {indices, update} of groups.values()) {
                if (!current()) break;
                await window.Plotly.restyle(node, update, indices);
            }
        }).catch(() => {
            // A removed graph or a coerced/unwritable display field must not
            // start an immediate retry loop. A new figure or locale can retry.
        }).finally(() => {
            state.pending = false;
            if (!current()) requestAnimationFrame(() => plot(node));
        });
    }
"""


def adapt_chart_translation(head: str) -> str:
    """Replace only the pinned translator's Plotly writer; retain DOM translation."""
    if _MARKER in head or "window.__tvLanguageBound" not in head:
        return head
    if head.count(_START) != 1 or head.count(_END) != 1:
        raise BridgeError("dashboard_incompatible", "TrajViz's chart translation callback changed.")
    start, end = head.index(_START), head.index(_END)
    if end <= start:
        raise BridgeError("dashboard_incompatible", "TrajViz's chart translation callback changed.")
    return head[:start] + _PLOT + head[end:]
