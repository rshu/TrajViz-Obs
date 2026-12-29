// The widgets the overview card and the pane tabs are built from: pure
// functions from the surface's element table (`els = $.ui.resolve(e)`) and
// the snapshot's data to a plain-data tree. None takes `$`, so nothing here
// is a hook or a state reader. A Raster is drawn only on the terminal (the
// one surface whose table has it); elsewhere the same series is block-glyph
// text. Colours are theme keys where a theme has one (status, dim), and raw
// RGB where a Raster's cells need numbers, with the same RGB as `#rrggbb`
// on the Text beside it.
import type { ElementTable, RenderElement, RenderSurface, ThemeKey } from 'claude-code'
import type { HealthRow, Issue, Phase, Segment, Snapshot, Tokens, ToolRow } from '../../types'
import { clip, displayText, failureSummary, fmtCompact, fmtInt, fmtPct, fmtSecs, qualitySummary, quantity, stepsText, sumMeasured } from '../lib/format'
import { costText } from '../../shared/statusline'
import { displayWidth } from '../../shared/terminal-tables'
import { cellWidth, clipCells } from '../../shared/tui-widgets'
import { issueLabel, statusIcon, UNKNOWN } from '../lib/display'
import { comparisonSummary } from '../../shared/comparison-summary'
import { bar, maxOf, sparkline } from '../lib/sparkline'
import { sparklineRaster, stackedRaster, stepColumns, swimlaneRaster } from '../lib/raster'

/** The element table of whichever surface draws: the constructors every surface carries, `Raster` only on the terminal's. */
export type Els = ElementTable

/** The Raster constructor when `surface` is the terminal and the table has it; null elsewhere. */
function rasterOf(els: Els, surface: RenderSurface, colorless?: boolean): ElementTable<'terminal'>['Raster'] | null {
  return !colorless && surface === 'terminal' && 'Raster' in els ? els.Raster : null
}

/** `0xRRGGBB` as the `#rrggbb` a Text's `color` takes. */
export const hex = (rgb: number): string => `#${(rgb & 0xffffff).toString(16).padStart(6, '0')}`

// Only Raster requires RGB. These mid-tones contrast with both light and dark
// backgrounds. The corresponding text legend must use the exact same colors.
const FRESH = 0x3779db
const CACHE_READ = 0x12865d
const CACHE_WRITE = 0xc65e28
const OUTPUT = 0x9654dd
const SECONDS = 0xad760e
const OCCUPANCY = 0xc64786
export const LANE_COLORS: readonly number[] = [FRESH, SECONDS, CACHE_READ, OUTPUT, OCCUPANCY, CACHE_WRITE]
const LANE_KEYS: readonly ThemeKey[] = ['permission', 'warning', 'success', 'merged', 'claude', 'ide']

/** The theme key of a health status: `good`/`ok` → success, `warn` → warning, `bad`/`error` → error; undefined for anything else. */
export function statusColor(status: string): ThemeKey | undefined {
  switch (status.toLowerCase()) {
    case 'ok':
    case 'good':
    case 'pass':
      return 'success'
    case 'warn':
    case 'warning':
      return 'warning'
    case 'bad':
    case 'error':
    case 'fail':
    case 'critical':
      return 'error'
    default:
      return undefined
  }
}

/** Cache reads over every input token (fresh, cache read and cache write), in 0–100; null with no input at all. */
export function cacheEfficiency(t: Tokens): number | null {
  const all = sumMeasured([t.input, t.cache_read, t.cache_write])
  return all !== null && all > 0 && t.cache_read !== null ? (t.cache_read / all) * 100 : null
}

/** The Raster's limits: 1 to 512 columns, 1 to 256 rows. */
const rasterColumns = (n: number): number => Math.max(1, Math.min(512, Math.floor(n)))
const rasterRows = (n: number): number => Math.max(1, Math.min(256, Math.floor(n)))

// --- health -----------------------------------------------------------------

function healthValue(row: HealthRow): string {
  if (row.status === 'unavailable') return UNKNOWN
  return /^(?:n\/a|unknown|\?)?$/i.test(row.label.trim()) ? '—' : row.label
}

function signal(color: ThemeKey | undefined): string {
  const icon = statusIcon(color ?? '')
  return icon ? icon + ' ' : ''
}

/** Give each status a distinct mark even in a monochrome terminal. */
export function HealthChips({ els, health, compact = false }: { els: Els; health: HealthRow[]; compact?: boolean }): RenderElement {
  const { Box, Text } = els
  return (
    <Box key="health" flexDirection="row" flexWrap="wrap" columnGap={compact ? 1 : 2} rowGap={0}>
      {health.map(row => {
        const label = healthValue(row)
        const unknown = label === UNKNOWN
        const metric = row.metric.replace(/_/g, ' ').replace(/cache efficiency/i, 'Cache efficiency').replace(/tool success/i, 'Tool success')
        const name = compact ? metric.replace(/cache efficiency/i, 'Cache').replace(/tool success/i, 'Tools').replace(/throughput/i, 'Speed') : metric
        const color = unknown ? undefined : statusColor(row.status)
        const verdict = color === 'success' ? 'Good' : color === 'warning' ? 'Warning' : color === 'error' ? 'Needs attention' : ''
        const value = verdict && label === row.status ? verdict : label
        const status = !compact && verdict && value !== verdict ? ' · ' + verdict : ''
        const mark = unknown ? UNKNOWN : statusIcon(color ?? 'unknown')
        return <Text color={color} dimColor={unknown} weight="semibold">
          {unknown ? `${mark} ${name}` : `${mark} ${name} ${value}${status}`}
        </Text>
      })}
    </Box>
  )
}

/** Coverage belongs beside the figures it qualifies; the full view retains every reason. */
export function DataQualityNote({ els, snap }: { els: Els; snap: Snapshot }): RenderElement | null {
  const { Text } = els
  const summary = qualitySummary(snap)
  return summary ? <Text key="data-quality" color="warning" wrap="wrap">{summary}</Text> : null
}

// --- KPIs -------------------------------------------------------------------

type Kpi = { label: string; value: string; sub?: string }

/** The snapshot rounds to one decimal. A small nonempty prompt can round to zero. */
export function recordedFill(context: Snapshot['context'], at: 'current' | 'peak'): number | null {
  const pct = context[`${at}_pct`]
  const tokens = context[`${at}_occupancy`]
  if (pct === 0 && tokens && context.window) return 100 * tokens / context.window
  return pct
}

/** The KPI tiles: steps, prompts, agents, tokens, cache efficiency, tools, wall clock, cost and the live context fill. */
function kpis(snap: Snapshot, usage?: Snapshot['engine_usage']): Kpi[] {
  const { counts, tokens, tools, timing, context } = snap
  const cacheHealth = snap.health.find(row => /cache[\s_]*efficien/i.test(row.metric))
  const out: Kpi[] = [
    { label: 'Steps', value: fmtInt(counts.assistant_steps), sub: quantity(counts.prompts, 'prompt') },
    { label: 'Agents', value: fmtInt(counts.agents), sub: quantity(counts.compactions, 'compaction') },
    { label: 'Tokens', value: fmtCompact(tokens.total), sub: `${fmtCompact(tokens.input)} fresh · ${fmtCompact(tokens.cache_read)} cache · ${fmtCompact(tokens.output)} out` },
    { label: cacheHealth ? 'Cache efficiency' : 'Cache read', value: cacheHealth ? healthValue(cacheHealth) : fmtPct(cacheEfficiency(tokens)), sub: `${fmtCompact(tokens.cache_write)} written` },
    { label: 'Tools', value: fmtInt(tools.calls), sub: `Tool success ${fmtPct(tools.success_rate)} · ${failureSummary(tools.failed, tools.unknown)}` },
    { label: 'Elapsed', value: fmtSecs(timing.wall_clock_s), sub: `avg ${fmtSecs(timing.avg_step_s)} · p95 ${fmtSecs(timing.p95_step_s)}` },
  ]
  if (usage?.cost) out.push({ label: 'Cost', value: costText(usage.cost) })
  const live = usage?.context?.percent
  const fill = live !== undefined ? fmtPct(live) : context.window === null ? '—' : fmtPct(recordedFill(context, 'current'))
  const sub = context.window === null ? (context.window_note ?? 'window unknown') : `peak ${fmtPct(recordedFill(context, 'peak'))} of ${fmtCompact(context.window)}`
  out.push({ label: 'Context', value: fill, sub })
  return out
}

/** The cells between two tiles on a row. */
const TILE_GAP = 3

/** A tile's width in cells: its widest line. */
const tileWidth = (k: Kpi): number => Math.max(k.label.length, k.value.length, k.sub?.length ?? 0)

/**
 * Packs the tiles into rows by their measured widths: a tile joins the row
 * while the row's tiles plus `TILE_GAP` between each pair stay within
 * `columns`; a tile wider than `columns` has a row of its own.
 */
function packTiles(items: Kpi[], columns: number): Kpi[][] {
  const rows: Kpi[][] = []
  let row: Kpi[] = []
  let used = 0
  for (const k of items) {
    const w = tileWidth(k)
    const next = row.length === 0 ? w : used + TILE_GAP + w
    if (row.length > 0 && next > columns) {
      rows.push(row)
      row = []
      used = w
    } else {
      used = next
    }
    row.push(k)
  }
  if (row.length > 0) rows.push(row)
  return rows
}

/**
 * The KPIs by the breakpoints: from 72 columns tiles (a dim label over the
 * value over a dim sub), packed into as few rows as their measured widths
 * fit in `columns` (one row where the width allows, two or three on the
 * narrower terminals); below 72, each value and its dim detail on separate lines. The
 * tiles sit under a Box keyed `kpis`, one row Box each.
 */
export function KpiRow({ els, snap, usage, columns, summary = false }: { els: Els; snap: Snapshot; usage?: Snapshot['engine_usage']; columns: number; summary?: boolean }): RenderElement {
  const { Box, Text } = els
  const items = kpis(snap, usage)
  const tool = snap.health.find(row => /^tool[ _]success$/i.test(row.metric))
  const cache = snap.health.find(row => /cache[ _]efficiency/i.test(row.metric))
  const fill = usage?.context?.percent ?? recordedFill(snap.context, 'current')
  const kpiColor = (label: string): ThemeKey | undefined => {
    if (label === 'Context' && fill != null) return fill > 85 ? 'error' : fill > 70 ? 'warning' : undefined
    if (label === 'Tools') return tool ? statusColor(tool.status) : snap.tools.failed ? 'warning' : undefined
    if (label === 'Cache efficiency') return cache ? statusColor(cache.status) : undefined
    return undefined
  }
  if (summary) return (
    <Box key="kpis-summary" flexDirection="column">
      <Box flexDirection="row" flexWrap="wrap" columnGap={2}>
        {items.map(k => (
          <Box flexDirection="row" gap={1}>
            <Text dimColor>{k.label}</Text>
            <Text color={kpiColor(k.label)} weight="semibold">{k.value}</Text>
          </Box>
        ))}
      </Box>
      <Text dimColor wrap="wrap">{`${quantity(snap.counts.prompts, 'prompt')} · ${quantity(snap.counts.compactions, 'compaction')} · p95 ${fmtSecs(snap.timing.p95_step_s)}`}</Text>
    </Box>
  )
  if (columns < 72) {
    return (
      <Box key="kpis-compact" flexDirection="column" gap={1}>
        {items.map(k => (
          <Box flexDirection="column">
            <Text color={kpiColor(k.label)} weight="semibold" wrap="wrap">{`${k.label}  ${k.value}`}</Text>
            {k.sub ? <Text dimColor wrap="wrap">{k.sub}</Text> : null}
          </Box>
        ))}
      </Box>
    )
  }
  return (
    <Box key="kpis" flexDirection="column" gap={1}>
      {packTiles(items, columns).map(row => (
        <Box flexDirection="row" gap={TILE_GAP}>
          {row.map(k => (
            <Box flexDirection="column">
              <Text dimColor>{k.label}</Text>
              <Text color={kpiColor(k.label)} weight="semibold">{k.value}</Text>
              {k.sub ? <Text dimColor>{k.sub}</Text> : null}
            </Box>
          ))}
        </Box>
      ))}
    </Box>
  )
}

/** Keep primary values aligned. Choose the longest detail that fits beside each
 * value independently so a long cost never displaces all the other columns. */
export function PaneMetrics({ els, snap, usage, columns, compact = false }: {
  els: Els; snap: Snapshot; usage?: Snapshot['engine_usage']; columns: number; compact?: boolean
}): RenderElement {
  const { Box, Text } = els
  const metrics = kpis(snap, usage)
  const named = (label: string) => metrics.find(k => k.label === label)!
  const cacheLabel = metrics.some(k => k.label === 'Cache efficiency') ? 'Cache efficiency' : 'Cache read'
  const width = Math.max(1, Math.floor(columns))
  const pairWidth = Math.floor((width - 2) / 2)
  const order = compact ? ['Steps', 'Tools', 'Context', 'Cost'] : ['Steps', 'Tools', 'Tokens', cacheLabel, 'Context', 'Elapsed', 'Agents', 'Cost']
  const items = order.filter(label => label !== 'Cost' || usage?.cost).map(named)
  const labelOf = (k: Kpi) => k.label === cacheLabel && width < 76 ? 'Cache' : k.label
  const across = width >= 40 ? 2 : 1
  const cellWidth = across === 2 ? pairWidth : width
  const labelWidths = Array.from({ length: across }, (_, i) => {
    const labels = items.filter((_, n) => n % across === i).map(k => labelOf(k).length)
    return Math.min(Math.max(...labels), Math.max(1, cellWidth - 2))
  })
  const { counts, tools, timing, context } = snap
  const tool = snap.health.find(row => /^tool[ _]success$/i.test(row.metric))
  const cache = snap.health.find(row => /cache[ _]efficiency/i.test(row.metric))
  const fill = usage?.context?.percent ?? recordedFill(context, 'current')
  const capacity = usage?.context?.percent === undefined ? context.window : usage.context.window
  const contextHealth = snap.health.find(row => /^context$/i.test(row.metric) && row.label === fmtPct(fill))
  const toolColor = tool && statusColor(tool.status)
  const cacheColor = cache && statusColor(cache.status)
  const fillColor = fill != null && fill > 85 ? 'error' : fill != null && fill > 70 ? 'warning' : contextHealth && statusColor(contextHealth.status)
  const success = tools.success_rate == null || tools.unknown ? '' : `${signal(toolColor)}${fmtPct(tools.success_rate)}`
  const failed = tools.failed ? `${fmtInt(tools.failed)} failed` : ''
  const shortFailed = tools.failed ? `${fmtInt(tools.failed)} fail` : ''
  const window = capacity ? ' / ' + fmtCompact(capacity) : ''
  const compactions = counts.compactions ? ` · ${fmtInt(counts.compactions)} comp` : ''
  const details: Record<string, string[]> = {
    Steps: [' · ' + quantity(counts.prompts, 'prompt'), ` (${fmtCompact(counts.prompts)}p)`],
    Tools: [
      success && failed ? ` · ${success}, ${failed}` : '',
      success && failed ? ` ${success}, ${failed}` : '',
      success && shortFailed ? ` ${success}, ${shortFailed}` : '',
      tools.success_rate != null && !tools.unknown && shortFailed ? ` ${fmtPct(tools.success_rate)}, ${shortFailed}` : '',
      failed ? ' · ' + failed : success ? ' · ' + success : '',
      success ? ' ' + success : '',
    ],
    Context: [window + compactions, window],
    Elapsed: timing.p95_step_s == null ? [] : [' · p95 ' + fmtSecs(timing.p95_step_s)],
    'Cache read': width < 72 ? [' read'] : [],
  }
  const rows: Kpi[][] = []
  for (let i = 0; i < items.length; i += across) rows.push(items.slice(i, i + across))
  const cell = (k: Kpi, i: number) => {
    const labelCells = labelWidths[i]!
    const valueCells = Math.max(1, cellWidth - labelCells - 1)
    const color = k.label === 'Context' ? fillColor : k.label === cacheLabel ? cacheColor : undefined
    const mark = k.value === UNKNOWN ? '' : signal(color)
    const remaining = valueCells - displayWidth(mark + k.value)
    // The shortest inline seats can show only the first metric row.
    // Keep observed failures beside the tool count, above any scrolling.
    const notes = compact ? (k.label === 'Tools' && failed ? [' · ' + failed] : []) : details[k.label]
    const note = notes?.find(text => text && displayWidth(text) <= remaining)
    return <Box width={cellWidth} flexShrink={0} flexDirection="row" columnGap={1}>
      <Box width={labelCells} flexShrink={0}><Text dimColor wrap="wrap">{labelOf(k)}</Text></Box>
      <Box width={valueCells} flexShrink={0} flexDirection="row">
        {mark ? <Text color={color}>{mark}</Text> : null}
        <Text color={color} weight="semibold" wrap="wrap">{k.value}</Text>
        {note ? <Text color={k.label === 'Tools' && toolColor !== 'success' ? toolColor : undefined} dimColor={k.label !== 'Tools' || toolColor === 'success' || !toolColor}>{note}</Text> : null}
      </Box>
    </Box>
  }
  return (
    <Box key="pane-metrics" flexDirection="column">
      <Box key="pane-metric-rows" flexDirection="column">
        {rows.map(row => <Box flexDirection="row" columnGap={2}>{row.map(cell)}</Box>)}
      </Box>
      {compact ? <Text dimColor wrap="wrap">{`Tokens ${named('Tokens').value} · ${cacheLabel} ${named(cacheLabel).value} · Agents ${named('Agents').value} · Elapsed ${named('Elapsed').value}`}</Text> : null}
      {!compact && width >= 72 ? <Text dimColor wrap="wrap">{`Token split: ${fmtCompact(snap.tokens.input)} fresh · ${fmtCompact(snap.tokens.cache_read)} cached · ${fmtCompact(snap.tokens.cache_write)} written · ${fmtCompact(snap.tokens.output)} out`}</Text> : null}
    </Box>
  )
}

/** Three small, labeled trends for the pane; detailed charts remain in diagnostic views. */
export function PaneTrends({ els, snap, columns }: { els: Els; snap: Snapshot; columns: number }): RenderElement {
  const { Box, Text } = els
  const t = snap.series.tokens
  const stacks = [t.fresh, t.cache_read, t.cache_write, t.output]
  const tokens = Array.from({ length: Math.max(0, ...stacks.map(s => s.length)) }, (_, i) => sumMeasured(stacks.map(s => s[i])))
  const window = snap.context.window
  const percent = window !== null && Number.isFinite(window) && window > 0
  const context = percent ? snap.series.context.occupancy.map(v => v === null ? null : v * 100 / window) : snap.series.context.occupancy
  const trends = [
    { key: 'tokens', label: 'Tokens/step', values: tokens, color: 'success', format: (n: number) => fmtCompact(n) },
    { key: 'durations', label: 'Step time', values: snap.series.durations.seconds, color: 'warning', format: (n: number) => fmtSecs(n) },
    { key: 'context', label: 'Context est.', values: context, color: 'permission', format: (n: number) => percent ? fmtPct(n) : `${fmtCompact(n)} tok` },
  ].map(trend => {
    const max = seriesPeak(trend.values)
    return { ...trend, max, summary: max === null ? '—' : `max ${trend.format(max)}` }
  })
  const labelWidth = Math.max(...trends.map(t => t.label.length))
  const statWidth = Math.max(...trends.map(t => t.summary.length))
  const plotWidth = Math.min(72, Math.floor(columns) - labelWidth - statWidth - 2)
  return (
    <Box key="pane-trends" flexDirection="column">
      <Text dimColor>Trends · earlier → later</Text>
      {trends.map(trend => {
        const expanded = trend.values.length > 0 && trend.values.length < plotWidth
          ? Array.from({ length: plotWidth }, (_, i) => trend.values[Math.min(trend.values.length - 1, Math.floor(i * trend.values.length / plotWidth))] ?? null)
          : trend.values
        const line = sparkline(expanded, plotWidth, trend.key === 'context' && percent ? 100 : undefined)
        return (
          <Box key={`trend:${trend.key}`} flexDirection="column">
            {plotWidth < 4 ? <Text dimColor wrap="wrap">{`${trend.label}: ${trend.summary}`}</Text> : (
              <Text><Text dimColor>{`${trend.label.padEnd(labelWidth)} `}</Text><Text color={trend.color}>{line}</Text><Text dimColor>{` ${trend.summary.padStart(statWidth)}`}</Text></Text>
            )}
          </Box>
        )
      })}
    </Box>
  )
}

// --- series -----------------------------------------------------------------

/** An empty or entirely unobserved series has no measured peak. */
function seriesPeak(values: (number | null)[]): number | null {
  return values.some(value => value !== null && Number.isFinite(value)) ? maxOf(values) : null
}

type SparklineProps = {
  els: Els
  surface: RenderSurface
  label: string
  caption?: string
  colorless?: boolean
  values: (number | null)[]
  capacity?: number
  columns: number
  rows: number
  /** The bars' colour, `0xRRGGBB`. */
  color: number
  /** The Raster's address, unique in the tree. */
  key: string
}

/** A label line over one series: a Raster column chart on the terminal, a block-glyph line elsewhere. */
export function SparklineBlock({ els, surface, label, caption, values, capacity, columns, rows, color, key, colorless }: SparklineProps): RenderElement {
  const { Box, Text } = els
  const Raster = rasterOf(els, surface, colorless)
  const cols = rasterColumns(columns)
  const peak = seriesPeak(values)
  const scale = key === 'context'
    ? capacity ? `${fmtPct(peak === null ? null : peak * 100 / capacity)} of ${fmtCompact(capacity)}` : `${fmtCompact(peak)} tokens`
    : fmtSecs(peak)
  return (
    <Box flexDirection="column">
      <Text dimColor>{label}</Text>
      {Raster ? <Raster key={key} {...sparklineRaster(values, cols, rasterRows(rows), color, capacity)} /> : <Text color={key === 'context' ? 'permission' : 'warning'}>{sparkline(values, cols, capacity)}</Text>}
      <Text>{`Peak ${scale}`}</Text>
      {caption ? <Text dimColor wrap="wrap">{caption}</Text> : null}
    </Box>
  )
}

type Stack = { name: string; values: (number | null)[]; color: number }

type StackedProps = {
  els: Els
  surface: RenderSurface
  label: string
  colorless?: boolean
  stacks: Stack[]
  columns: number
  rows: number
  key: string
}

/**
 * A label and legend over stacked series (tokens by segment): a stacked
 * Raster on the terminal, elsewhere a block-glyph line of the per-step
 * totals.
 */
export function StackedBlock({ els, surface, label, stacks, columns, rows, key, colorless }: StackedProps): RenderElement {
  const { Box, Text } = els
  const Raster = rasterOf(els, surface, colorless)
  const cols = rasterColumns(columns)
  const n = Math.max(0, ...stacks.map(s => s.values.length))
  const totals = Array.from({ length: n }, (_, i) => sumMeasured(stacks.map(s => s.values[i])))
  const scale = `Peak ${fmtCompact(seriesPeak(totals))} tokens`
  if (!Raster) {
    return <Box flexDirection="column">
      <Text dimColor>{`${label} · total`}</Text>
      <Text color="success">{sparkline(totals, cols)}</Text>
      <Text>{scale}</Text>
    </Box>
  }
  // A terminal cell has only two colours. Keep the measured channel peaks
  // readable even when a small segment falls below the plot's resolution.
  return (
    <Box flexDirection="column">
      <Text dimColor>{label}</Text>
      <Raster key={key} {...stackedRaster(stacks.map(s => ({ values: s.values, fg: s.color })), cols, rasterRows(rows))} />
      <Text>{scale}</Text>
      <Box flexDirection="row" flexWrap="wrap" columnGap={1} rowGap={0}>
        <Text dimColor>Channel peaks</Text>
        {stacks.map(s => (
          <Box flexDirection="row" columnGap={1}>
            <Text color={hex(s.color)}>{`■ ${s.name}`}</Text>
            <Text>{fmtCompact(seriesPeak(s.values))}</Text>
          </Box>
        ))}
      </Box>
    </Box>
  )
}

// --- the snapshot's series --------------------------------------------------

/** `a, b, c` of the numbers, or '' with none. */
const list = (ns: number[]): string => ns.map(n => fmtInt(n)).join(', ')

type SeriesProps = { els: Els; surface: RenderSurface; snap: Snapshot; columns: number; colorless?: boolean }

/** The context occupancy series, keyed `context`, the compaction turns named on its label. */
export function ContextBlock({ els, surface, snap, columns, colorless }: SeriesProps): RenderElement {
  const c = snap.series.context
  const window = snap.context.window
  const capacity = window !== null && window > 0 && Number.isFinite(window) ? window : undefined
  return SparklineBlock({
    els,
    surface,
    colorless,
    label: capacity ? 'context occupancy' : 'context tokens · relative',
    caption: c.compactions.length ? `compactions at turns ${list(c.compactions)}` : undefined,
    key: 'context',
    values: c.occupancy,
    capacity,
    columns,
    rows: 4,
    color: OCCUPANCY,
  })
}

/**
 * One short title above each four-row chart. Legends and annotations go
 * underneath so a long list of outliers never shifts a chart down.
 */
export function seriesOf(p: SeriesProps): RenderElement[] {
  const { els, surface, snap, columns } = p
  const t = snap.series.tokens
  const d = snap.series.durations
  const outliers = d.outliers
  return [
    StackedBlock({
      els,
      surface,
      colorless: p.colorless,
      label: 'tokens per step',
      key: 'tokens',
      columns,
      rows: 4,
      stacks: [
        { name: 'fresh', values: t.fresh, color: FRESH },
        { name: 'cache', values: t.cache_read, color: CACHE_READ },
        { name: 'write', values: t.cache_write, color: CACHE_WRITE },
        { name: 'out', values: t.output, color: OUTPUT },
      ],
    }),
    SparklineBlock({
      els,
      surface,
      colorless: p.colorless,
      label: 'step seconds',
      caption: outliers.length ? `outliers at steps ${list(outliers)}` : undefined,
      key: 'durations',
      values: d.seconds,
      columns,
      rows: 4,
      color: SECONDS,
    }),
    ContextBlock(p),
  ]
}

// --- tools ------------------------------------------------------------------

/** One line per tool: the name, a bar by calls and the counts, errors in the error colour. */
export function ToolBars({ els, byTool, width, colorless }: { els: Els; byTool: ToolRow[]; width: number; colorless?: boolean }): RenderElement {
  const { Box, Text } = els
  if (byTool.length === 0) return <Text dimColor>No tool calls.</Text>
  // A bar, tool label and counters cannot share a very narrow dock. Keep the
  // full tool names and counts in a wrapping list instead of clipping them.
  if (width < 40) return (
    <Box flexDirection="column">
      {byTool.map(t => {
        const tone = t.errors !== null && t.errors > 0 ? 'error' as const : t.errors === 0 && !t.unknown ? 'success' as const : undefined
        const prefix = tone ? statusIcon(tone === 'error' ? 'danger' : 'success') + ' ' : ''
        return <Text color={tone} wrap="wrap">{`${prefix}${t.tool} · ${quantity(t.calls, 'call')}${t.errors !== 0 || t.unknown ? ` · ${failureSummary(t.errors, t.unknown)}` : ''}`}</Text>
      })}
    </Box>
  )
  const cleanNames = byTool.map(t => displayText(t.tool).replace(/\s+/g, ' '))
  const name = Math.min(14, Math.max(...cleanNames.map(s => cellWidth(s))))
  const max = Math.max(...byTool.map(t => t.calls))
  const suffixCells = (t: ToolRow): number => {
    const err = t.errors !== null && t.errors > 0 ? displayWidth(`· × ${fmtInt(t.errors)} failed`) + 1 : 0
    const unk = t.unknown ? displayWidth(`· ${fmtInt(t.unknown)} unknown`) + 1 : t.errors === null ? displayWidth('· outcomes unknown') + 1 : 0
    return 5 + err + unk + 2
  }
  const maxSuffix = Math.max(...byTool.map(suffixCells))
  const barWidth = Math.max(4, Math.min(40, width - name - maxSuffix - 2))
  const trackChar = colorless ? '-' : '░'
  return (
    <Box flexDirection="column">
      {byTool.map((t, i) => {
        const filled = bar(t.calls, max, barWidth).trimEnd()
        const unfilled = trackChar.repeat(Math.max(0, barWidth - filled.length))
        const barColor = t.errors !== null && t.errors > 0 ? 'error' : t.errors === 0 && !t.unknown ? 'success' : 'claude'
        const clipped = clipCells(cleanNames[i]!, name, colorless)
        const label = clipped + ' '.repeat(Math.max(0, name - cellWidth(clipped)))
        return (
          <Box flexDirection="row" flexWrap="wrap" columnGap={1} rowGap={0}>
            <Text>{label}</Text>
            <Text>
              {filled ? <Text color={barColor}>{filled}</Text> : null}
              {unfilled ? <Text dimColor>{unfilled}</Text> : null}
            </Text>
            <Text>{fmtInt(t.calls).padStart(5)}</Text>
            {t.errors !== null && t.errors > 0 ? <Text color="error">{`· × ${fmtInt(t.errors)} failed`}</Text> : null}
            {t.unknown ? <Text dimColor>{`· ${fmtInt(t.unknown)} unknown`}</Text> : t.errors === null ? <Text dimColor>· outcomes unknown</Text> : null}
          </Box>
        )
      })}
    </Box>
  )
}

// --- phases and agents ------------------------------------------------------

// A lane name may contain CJK or supplementary characters. Keep the first
// plot column aligned without slicing a surrogate or splitting a wide glyph.
function fitLabel(text: string, columns: number): string {
  if (displayWidth(text) <= columns) return text
  let result = ''
  for (const char of text) {
    if (displayWidth(result + char) >= columns) break
    result += char
  }
  return result + '…'
}

/** Never turn a rapid succession of phases into a row of unreadable initials. */
function recentPhases(names: string[], width: number): string {
  let line = names[names.length - 1]!
  for (let i = names.length - 2; i >= 0; i--) {
    const next = names[i] + ' → ' + line
    if (displayWidth(next) + (i ? 4 : 0) > width) {
      if (displayWidth(line) + 4 <= width) line = '… → ' + line
      break
    }
    line = next
  }
  return fitLabel(line, width)
}

/** Draw arrows between high-contrast phase names. Use the same horizontal
 * step scale as the lanes when the labels fit, otherwise show the sequence. */
export function PhaseRibbon({ els, phases, total, columns, compact }: {
  els: Els; phases: Phase[]; total: number; columns: number; colorless?: boolean; compact?: boolean
}): RenderElement {
  const { Box, Text } = els
  if (!phases.length) return <Text dimColor>No phases.</Text>
  const prefix = compact && columns >= 16 ? 'Phases ' : ''
  const width = rasterColumns(columns - prefix.length)
  const bands = phases.map(p => {
    const [first, next] = stepColumns(p.start, p.end, total, width)
    return { name: p.name.replace(/\s+/g, ' ').trim(), first, next, start: Math.min(p.start, p.end) }
  }).sort((a, b) => a.start - b.start)
  let line = '', cursor = 0
  for (const [i, band] of bands.entries()) {
    const following = bands[i + 1]
    const end = Math.min(band.next, following?.first ?? width)
    const tail = following ? '→ ' : compact ? '' : '┤'
    const room = end - band.first - displayWidth(band.name) - (tail ? 1 + tail.length : 0)
    if (room < 0) {
      line = recentPhases(bands.map(b => b.name), width)
      break
    }
    line += ' '.repeat(band.first - cursor) + band.name
    if (tail) line += ' ' + '─'.repeat(room) + tail
    cursor = end
  }
  return <Box key="phases" mono><Text>{prefix + line}</Text></Box>
}

/** A lane as block glyphs: full blocks over its segments, spaces elsewhere. */
function laneText(segments: Segment[], total: number, columns: number): string {
  const cells = Array.from({ length: columns }, () => ' ')
  for (const seg of segments) {
    const [first, next] = stepColumns(seg.start, seg.end, total, columns)
    for (let c = first; c < next; c++) cells[c] = '█'
  }
  return cells.join('')
}

type Lane = { id: string; label: string; segments: Segment[] }

/** The card's phase ribbon and agent lanes share both the step axis and
 * label gutter. The Agents tab draws just the lanes. */
export function Swimlane({ els, surface, lanes, total, columns, colorless, phases }: {
  els: Els; surface: RenderSurface; lanes: Lane[]; total: number; columns: number; colorless?: boolean; phases?: Phase[]
}): RenderElement {
  const { Box, Text } = els
  const Raster = rasterOf(els, surface, colorless)
  const shown = lanes.slice(0, 256)
  const labelWidth = Math.min(16, Math.max(0, columns - 2), Math.max(phases?.length ? 6 : 0, ...shown.map(l => displayWidth(l.label))))
  const label = (name: string) => {
    if (!labelWidth) return ''
    const text = fitLabel(name.replace(/\s+/g, ' '), labelWidth)
    return text + ' '.repeat(labelWidth - displayWidth(text))
  }
  const gap = labelWidth > 0 ? 1 : 0
  const width = rasterColumns(columns - labelWidth - gap)
  const colored = shown.map((l, i) => ({ segments: l.segments, fg: LANE_COLORS[i % LANE_COLORS.length] as number }))
  return (
    <Box flexDirection="column" mono>
      {phases?.length ? <Box flexDirection="row" gap={gap}>
        {labelWidth ? <Text dimColor>{label('Phases')}</Text> : null}
        {PhaseRibbon({ els, phases, total, columns: width })}
      </Box> : null}
      {!shown.length ? <Text dimColor>No agents.</Text> : Raster ? (
        <Box flexDirection="row" gap={gap}>
          {labelWidth ? <Box flexDirection="column">
            {shown.map((l, i) => <Text color={hex(LANE_COLORS[i % LANE_COLORS.length]!)}>{label(l.label)}</Text>)}
          </Box> : null}
          <Raster key="swimlane" {...swimlaneRaster(colored, total, width)} />
        </Box>
      ) : shown.map((l, i) => (
        <Text color={LANE_KEYS[i % LANE_KEYS.length]}>{label(l.label) + ' '.repeat(gap) + laneText(l.segments, total, width)}</Text>
      ))}
      {lanes.length > shown.length ? <Text dimColor>{`… ${fmtInt(lanes.length - shown.length)} more agent lanes`}</Text> : null}
    </Box>
  )
}

// --- issues and warnings ----------------------------------------------------

export const issueColor = (issue: Issue): ThemeKey =>
  /error|failure/.test(issue.kind) || /^System error:/i.test(issue.title) ? 'error' : 'warning'

export function Comparison({ els, snap, compact = false }: { els: Els; snap: Snapshot; compact?: boolean }): RenderElement | null {
  const result = snap.auto_fix_comparison
  if (!result) return null
  const { Box, Text } = els
  const color = result.status === 'improved' ? 'success' : result.status === 'regressed' ? 'error'
    : result.status === 'inconclusive' || result.status === 'unchanged' ? 'warning' : result.status === 'pending' ? 'permission' : 'subtle'
  const [headline = '', ...details] = comparisonSummary(result).split('\n')
  const mark = /^[✓×!⏳]/.test(headline) ? '' : result.status === 'pending' ? '⏳ ' : signal(color)
  return <Box key="comparison" flexDirection="column" {...(compact ? {} : { borderStyle: 'round', borderColor: color, paddingX: 1 })}>
    <Text color={color} weight="semibold" wrap="wrap">{mark + headline}</Text>
    {details.map(line => <Text wrap="wrap">{line}</Text>)}
  </Box>
}

export function issueTitle(issue: Issue, index: number, live = true): string {
  return signal(issueColor(issue)) + issueLabel(issue, index, live)
}

/** A fixed inset keeps wrapped evidence and recommendations under the title. */
export function IssuesList({ els, issues, limit, total = issues.length, summary = false, live = true, emptyText = 'No observed issues.' }: { els: Els; issues: Issue[]; limit: number; total?: number; summary?: boolean; live?: boolean; emptyText?: string }): RenderElement {
  const { Box, Text } = els
  const shown = issues.slice(0, Math.max(0, limit))
  if (shown.length === 0) return <Text dimColor>{emptyText}</Text>
  return (
    <Box flexDirection="column" gap={summary ? 0 : 1}>
      {shown.map((issue, i) => (
        <Box flexDirection="column">
          <Box flexDirection="row" flexWrap="wrap" columnGap={1} rowGap={0}>
            <Text color={issueColor(issue)} weight="semibold" wrap={summary ? 'truncate-end' : 'wrap'}>{issueTitle(issue, i, live)}</Text>
            {!summary && issue.steps.length > 0 ? <Text dimColor>{stepsText(issue.steps)}</Text> : null}
          </Box>
          {!summary ? <Box key={`issue-body:${i}`} flexDirection="column" paddingLeft={2}>
            {issue.detail && !issue.title.includes(issue.detail) && ![issue.evidence, issue.why, issue.suggestion].includes(issue.detail)
              ? <Text wrap="wrap">{issue.detail}</Text> : null}
            {issue.evidence ? <Text color="subtle" wrap="wrap">{issue.evidence}</Text> : null}
            {issue.why && issue.why !== issue.suggestion ? <Text wrap="wrap">{issue.why}</Text> : null}
            {issue.suggestion ? <Text wrap="wrap"><Text color="permission" weight="semibold">Try: </Text>{issue.suggestion}</Text> : null}
          </Box> : null}
        </Box>
      ))}
      {total > shown.length ? <Text dimColor>{`… ${fmtInt(total - shown.length)} more`}</Text> : null}
    </Box>
  )
}

/** TrajViz's load warnings on one line in the warning colour; null with none. */
export function WarningsLine({ els, warnings }: { els: Els; warnings: string[] }): RenderElement | null {
  const { Text } = els
  if (warnings.length === 0) return null
  return <Text color="warning">{`! ${warnings.join('; ')}`}</Text>
}

// --- tables and lines -------------------------------------------------------

const markdownCell = (text: string): string => text.replace(/\|/g, '\\|').replace(/\n/g, ' ')

/** A table when its cells fit `width`, otherwise wrapping records; the remaining rows are counted. */
export function MdTable({ els, rows, columns, limit, width }: { els: Els; rows: Record<string, unknown>[]; columns: readonly string[]; limit: number; width?: number }): RenderElement {
  const { Box, Markdown, Text } = els
  const headers = columns.map(columnLabel)
  const shown = rows.slice(0, Math.max(0, limit)).map(row => columns.map(key => recordCell(key, row[key])))
  if (shown.length === 0 || columns.length === 0) return <Text dimColor>No rows.</Text>
  // Markdown's table layout has no horizontal-scroll contract in the host.
  // Measure the actual columns before choosing it; a dock gets a wrapping
  // record list instead, retaining every field and the complete cell values.
  const cells = headers.reduce((n, header, i) =>
    n + Math.max(3, markdownCell(header).length, ...shown.map(row => markdownCell(row[i]!).length)) + 3, 1)
  // Code-point counts cannot predict a host font's CJK/emoji width. Keep
  // those cells, and multiline values, in records with native text wrapping.
  const singleWidth = [headers, ...shown].every(row => row.every(cell => /^[\x20-\x7e—]*$/.test(cell)))
  const more = rows.length - shown.length
  if (width !== undefined && (!singleWidth || cells > Math.max(1, width))) return (
    <Box key="records" flexDirection="column" gap={1}>
      {shown.map((row, i) => (
        <Box flexDirection="column" {...(width >= 44 ? { borderStyle: 'round', borderDimColor: true, paddingX: 1 } : {})}>
          <Text color="permission" weight="semibold" wrap="wrap">{`${i + 1}. ${headers[0]}: ${row[0]}`}</Text>
          <Box flexDirection="row" flexWrap="wrap" columnGap={2} paddingLeft={width >= 44 ? 0 : 2}>
            {headers.slice(1).map((header, index) => {
              const value = row[index + 1]!
              const isErr = (header === 'Errors' || header === 'Observed errors') && value !== '0' && value !== '—'
              const long = value.length + header.length > Math.min(28, Math.max(1, width) - 4) || !/^[\x20-\x7e]*$/.test(value)
              return <Box width={long ? '100%' : undefined}><Text wrap="wrap"><Text dimColor>{`${header}: `}</Text><Text color={isErr ? 'error' : undefined}>{value}</Text></Text></Box>
            })}
          </Box>
        </Box>
      ))}
      {more > 0 ? <Text dimColor>{`… ${fmtInt(more)} more; open Dashboard for the full view.`}</Text> : null}
    </Box>
  )
  const numeric = new Set(['steps', 'tokens', 'tool_calls', 'errors', 'observed_errors', 'duration_s', 'cache_pct', 'reads', 'writes', 'step'])
  const lines = [headers, columns.map(k => numeric.has(k) ? '---:' : '---'), ...shown].map(row => `| ${row.map(markdownCell).join(' | ')} |`)
  return (
    <Box flexDirection="column">
      <Markdown text={lines.join('\n')} />
      {more > 0 ? <Text dimColor>{`… ${fmtInt(more)} more`}</Text> : null}
    </Box>
  )
}

/** Familiar labels and units for the pane's common diagnostic columns. */
const COLUMN_LABELS: Readonly<Record<string, string>> = {
  label: 'Agent', type: 'Type', step: 'Step', role: 'Role', category: 'Category', agent: 'Agent',
  steps: 'Steps', tokens: 'Tokens', tool_calls: 'Tool calls', errors: 'Errors', duration_s: 'Duration',
  cache_pct: 'Cache', file: 'File', reads: 'Reads', writes: 'Writes', preview: 'Preview',
  unknown_outcomes: 'Unknown outcomes',
  observed_errors: 'Observed errors',
}

const columnLabel = (key: string): string => COLUMN_LABELS[key] ?? key.replace(/_/g, ' ')

function recordCell(key: string, value: unknown): string {
  if (value === null || value === undefined || value === '') return '—'
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return '—'
    if (key === 'duration_s') return fmtSecs(value)
    if (key === 'cache_pct') return fmtPct(value)
    if (Number.isInteger(value)) return fmtInt(value)
  }
  return typeof value === 'object' ? JSON.stringify(value) : String(value)
}

/** One dim line. */
export function DimLine({ els, text }: { els: Els; text: string }): RenderElement {
  const { Text } = els
  return <Text dimColor>{text}</Text>
}
