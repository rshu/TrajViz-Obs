import { localizedIssue, tr, uiText, type Language } from '../../shared/language'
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
import { clip, displayText, failureSummary, fmtCompact, fmtInt, fmtPct, fmtSecs, qualitySummary, quantity, stepsText, sumMeasured, uniqueSteps } from '../lib/format'
import { costText } from '../../shared/statusline'
import { displayWidth } from '../../shared/terminal-tables'
import { activityRows, cellWidth, clipCells, contextTone, failureBadge, findingSignal, lineGaugeParts, panePercent, sectionRuleParts, sessionReadings } from '../../shared/tui-widgets'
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

export function SectionHeading({ els, title, width, right, tone, badgeTone, colorless }: {
  els: Els; title: string; width: number; right?: string; badgeTone?: ThemeKey; tone?: 'permission' | 'warning' | 'error' | 'success'; colorless?: boolean
}): RenderElement {
  const { Box, Text } = els
  const { head, label, gap, badge, tail } = sectionRuleParts(title, width, right, colorless)
  return <Box flexDirection="row">
    <Text dimColor>{head}</Text>
    <Text weight="semibold" color={tone}>{label}</Text>
    <Text dimColor>{gap}</Text>
    {badge ? <Text dimColor={!badgeTone} color={badgeTone}>{badge}</Text> : null}
    {tail ? <Text dimColor>{tail}</Text> : null}
  </Box>
}

// --- health -----------------------------------------------------------------

function healthValue(row: HealthRow): string {
  if (row.status === 'unavailable') return UNKNOWN
  return /^(?:n\/a|unknown|\?)?$/i.test(row.label.trim()) ? '—' : row.label
}

function signal(color: ThemeKey | undefined, ascii = false): string {
  const icon = statusIcon(color ?? '')
  if (ascii && icon === '✓') return '+ '
  if (ascii && icon === '×') return 'x '
  return icon ? icon + ' ' : ''
}

/** Give each status a distinct mark even in a monochrome terminal. */
export function HealthChips({ els, health, language, compact = false, brief = false }: { language?: Language; els: Els; health: HealthRow[]; compact?: boolean; brief?: boolean }): RenderElement {
  const { Box, Text } = els
  return (
    <Box key="health" flexDirection="row" flexWrap="wrap" columnGap={compact ? 1 : 2} rowGap={0}>
      {health.map(row => {
        const label = healthValue(row)
        const unknown = label === UNKNOWN
        const metric = row.metric.replace(/_/g, ' ').replace(/cache efficiency/i, 'Cache efficiency').replace(/tool success/i, 'Tool success')
        const name = tr(language, compact ? metric.replace(/cache efficiency/i, 'Cache').replace(/tool success/i, 'Tools').replace(/throughput/i, 'Speed') : metric)
        const color = unknown ? undefined : statusColor(row.status)
        const verdict = tr(language, color === 'success' ? 'Good' : color === 'warning' ? 'Warning' : color === 'error' ? 'Needs attention' : '')
        const value = verdict && label === row.status ? verdict : label
        const status = !compact && !brief && verdict && value !== verdict ? ' · ' + verdict : ''
        const mark = unknown ? UNKNOWN : statusIcon(color ?? 'unknown')
        return <Text color={color} dimColor={unknown}>
          {unknown ? `${mark} ${name}` : `${mark} ${name} ${value}${status}`}
        </Text>
      })}
    </Box>
  )
}

/** Coverage belongs beside the figures it qualifies; the full view retains every reason. */
export function DataQualityNote({ els, snap, language }: { els: Els; snap: Snapshot; language?: Language }): RenderElement | null {
  const { Text } = els
  const summary = qualitySummary(snap, language)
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
  const { success, cache } = sessionReadings(snap)
  const cacheHealth = snap.health.find(row => /cache[\s_]*efficien/i.test(row.metric))
  const out: Kpi[] = [
    { label: 'Steps', value: fmtInt(counts.assistant_steps), sub: quantity(counts.prompts, 'prompt') },
    { label: 'Agents', value: fmtInt(counts.agents), sub: quantity(counts.compactions, 'compaction') },
    { label: 'Tokens', value: fmtCompact(tokens.total), sub: `${fmtCompact(tokens.input)} fresh · ${fmtCompact(tokens.cache_read)} cache · ${fmtCompact(tokens.output)} out` },
    { label: cacheHealth ? 'Cache efficiency' : 'Cache read', value: cacheHealth ? cache ?? UNKNOWN : fmtPct(cacheEfficiency(tokens)), sub: `${fmtCompact(tokens.cache_write)} written` },
    { label: 'Tools', value: fmtInt(tools.calls), sub: `Tool success ${success} · ${failureSummary(tools.failed, tools.unknown)}` },
    { label: 'Elapsed', value: fmtSecs(timing.wall_clock_s), sub: `avg ${fmtSecs(timing.avg_step_s)} · p95 ${fmtSecs(timing.p95_step_s)}` },
  ]
  if (usage?.cost) out.push({ label: 'Cost', value: costText(usage.cost) })
  const live = usage?.context?.percent
  const fill = live !== undefined ? panePercent(live) : context.window === null ? '—' : panePercent(recordedFill(context, 'current'))
  const sub = context.window === null ? (context.window_note ?? 'window unknown') : `peak ${panePercent(recordedFill(context, 'peak'))} of ${fmtCompact(context.window)}`
  out.push({ label: 'Context', value: fill, sub })
  return out
}

/** The cells between two tiles on a row. */
const TILE_GAP = 3

/** A tile's width in cells: its widest line. */
const tileWidth = (k: Kpi): number => Math.max(cellWidth(k.label), cellWidth(k.value), cellWidth(k.sub ?? ''))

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
export function KpiRow({ els, snap, usage, columns, summary = false, language }: { els: Els; snap: Snapshot; usage?: Snapshot['engine_usage']; columns: number; summary?: boolean; language?: Language }): RenderElement {
  const { Box, Text } = els
  const items = kpis(snap, usage).map(k => language === 'zh-CN'
    ? { ...k, displayLabel: tr(language, k.label), displaySub: k.sub ? uiText(language, k.sub) : undefined }
    : { ...k, displayLabel: k.label, displaySub: k.sub })
  const tool = snap.health.find(row => /^tool[ _]success$/i.test(row.metric))
  const cache = snap.health.find(row => /cache[ _]efficiency/i.test(row.metric))
  const fill = usage?.context?.percent ?? recordedFill(snap.context, 'current')
  const kpiColor = (label: string): ThemeKey | undefined => {
    if (label === 'Context') return contextTone(snap, fill)
    if (label === 'Tools') return tool ? statusColor(tool.status) : snap.tools.failed ? 'warning' : undefined
    if (label === 'Cache efficiency') return cache ? statusColor(cache.status) : undefined
    return undefined
  }
  if (summary) return (
    <Box key="kpis-summary" flexDirection="column">
      <Box flexDirection="row" flexWrap="wrap" columnGap={2}>
        {items.map(k => (
          <Box flexDirection="row" gap={1}>
            <Text dimColor>{k.displayLabel}</Text>
            <Text color={kpiColor(k.label)} weight="semibold">{k.value}</Text>
          </Box>
        ))}
      </Box>
      <Text dimColor wrap="wrap">{uiText(language, `${quantity(snap.counts.prompts, 'prompt')} · ${quantity(snap.counts.compactions, 'compaction')} · p95 ${fmtSecs(snap.timing.p95_step_s)}`)}</Text>
    </Box>
  )
  if (columns < 72) {
    return (
      <Box key="kpis-compact" flexDirection="column" gap={1}>
        {items.map(k => (
          <Box flexDirection="column">
            <Text color={kpiColor(k.label)} weight="semibold" wrap="wrap">{`${k.displayLabel}  ${k.value}`}</Text>
            {k.displaySub ? <Text dimColor wrap="wrap">{k.displaySub}</Text> : null}
          </Box>
        ))}
      </Box>
    )
  }
  const displayItems = items.map(k => ({ ...k, label: k.displayLabel, sub: k.displaySub, rawLabel: k.label }))
  return (
    <Box key="kpis" flexDirection="column" gap={1}>
      {packTiles(displayItems, columns).map(row => (
        <Box flexDirection="row" gap={TILE_GAP}>
          {row.map(k => (
            <Box flexDirection="column">
              <Text dimColor>{k.label}</Text>
              <Text color={kpiColor((k as typeof displayItems[number]).rawLabel)} weight="semibold">{k.value}</Text>
              {k.sub ? <Text dimColor>{k.sub}</Text> : null}
            </Box>
          ))}
        </Box>
      ))}
    </Box>
  )
}

/** Keep a single capacity gauge separate from the per-step activity charts. */
export function SessionSummary({ els, snap, usage, columns, short, colorless, language, qualityAction }: {
  language?: Language; qualityAction?: RenderElement
  els: Els; snap: Snapshot; usage?: Snapshot['engine_usage']; columns: number; short: boolean; colorless?: boolean
}): RenderElement {
  const { Box, Text } = els
  const { tools, counts, timing } = snap
  const { success, toolTone, cache, cacheTone } = sessionReadings(snap)
  const fill = usage?.context?.percent ?? recordedFill(snap.context, 'current')
  const badge = tools.calls ? failureBadge(tools.failed, language, colorless) : ''
  const badgeTone = tools.failed ? 'error' : undefined
  const title = tr(language, 'Session')
  const heading = !short && columns >= 26
  const inlineBadge = heading && !!sectionRuleParts(title, columns, badge, colorless).badge
  const gap = columns < 40 ? 2 : TILE_GAP
  const col = Math.max(1, Math.floor((columns - gap) / 2))
  const reading = (label: string, value: string, tone?: ThemeKey, gauge?: number | null) => {
    const name = tr(language, label)
    const mark = value === UNKNOWN ? '' : signal(tone, colorless)
    const cells = cellWidth(name + mark + value) + 1
    // Keep unusual values (e.g. a large cost) on their own line rather than
    // truncating them or forcing every other metric into a vertical stack.
    const width = cells <= col ? col : columns
    const track = gauge != null && width - cells >= 6
      ? lineGaugeParts(gauge / 100, Math.min(18, width - cells - 1), colorless) : null
    return <Box width={width} flexShrink={0} flexDirection="row" justifyContent="space-between" columnGap={1}>
      <Text dimColor>{name}</Text>
      {track ? <Text key="gauge:ctx"><Text color={tone ?? 'permission'}>{track.filled}</Text><Text dimColor>{track.unfilled}</Text></Text> : null}
      <Text weight="bold" color={tone}>{mark + value}</Text>
    </Box>
  }
  const info = language === 'zh-CN' ? `${fmtInt(counts.prompts)} 轮 · ${fmtInt(counts.agents)} 个智能体`
    : `${quantity(counts.prompts, 'prompt')} · ${quantity(counts.agents, 'agent')}`
  const p95 = timing.p95_step_s == null ? '' : 'p95 ' + fmtSecs(timing.p95_step_s)
  return <Box key="pane-metrics" flexDirection="column">
    {heading ? <SectionHeading els={els} title={title} width={columns} right={badge} badgeTone={badgeTone} colorless={colorless} /> : null}
    <Box key="summary-grid" flexDirection="row" flexWrap="wrap" columnGap={gap}>
      {reading('Context', panePercent(fill), contextTone(snap, fill), fill)}
      {reading(columns < 46 ? 'Success' : 'Tool success', success, toolTone)}
      {reading('Steps', fmtInt(counts.assistant_steps))}
      {reading('Tools', fmtInt(tools.calls))}
      {reading('Tokens', fmtCompact(snap.tokens.total))}
      {reading('Elapsed', fmtSecs(timing.wall_clock_s))}
      {reading('Cost', costText(usage?.cost))}
      {cache ? reading(columns >= 76 ? 'Cache efficiency' : 'Cache', cache, cacheTone)
        : p95 ? reading('p95', fmtSecs(timing.p95_step_s)) : null}
    </Box>
    <Box flexDirection="row" flexWrap="wrap" justifyContent="space-between" columnGap={1}>
      {badge && !inlineBadge ? <Text color={badgeTone}>{badge}</Text> : null}
      {!short ? <Text dimColor>{cache && p95 && columns >= 68 ? info + ' · ' + p95 : info}</Text> : null}
      {qualityAction}
    </Box>
  </Box>
}

/** Keep primary values aligned. Choose the longest detail that fits beside each
 * value independently so a long cost never displaces all the other columns. */
export function PaneMetrics({ els, snap, usage, columns, compact = false, colorless, language }: {
  language?: Language
  els: Els; snap: Snapshot; usage?: Snapshot['engine_usage']; columns: number; compact?: boolean; colorless?: boolean
}): RenderElement {
  const { Box, Text } = els
  const metrics = kpis(snap, usage)
  const named = (label: string) => metrics.find(k => k.label === label)!
  const cacheLabel = metrics.some(k => k.label === 'Cache efficiency') ? 'Cache efficiency' : 'Cache read'
  const width = Math.max(1, Math.floor(columns))
  const pairWidth = Math.floor((width - 2) / 2)
  const order = compact ? ['Steps', 'Tools', 'Context', 'Cost'] : ['Steps', 'Tools', 'Tokens', 'Elapsed', 'Agents', 'Cost', 'Context', cacheLabel]
  const labelOf = (k: Kpi) => tr(language, k.label === cacheLabel && width < 76 ? 'Cache' : k.label)
  const across = width >= 40 ? 2 : 1
  const cellWidth = across === 2 ? pairWidth : width
  const rows: Kpi[][] = []
  for (let i = 0; i < order.length; i += across) {
    // Missing cost should not shift the two gauges onto different rows.
    const row = order.slice(i, i + across).filter(label => label !== 'Cost' || usage?.cost).map(named)
    if (row.length) rows.push(row)
  }
  const labelWidths = Array.from({ length: across }, (_, i) => {
    const labels = rows.flatMap(row => row[i] ? [displayWidth(labelOf(row[i]))] : [])
    return Math.min(Math.max(...labels), Math.max(1, cellWidth - 2))
  })
  const { counts, tools, timing, context } = snap
  const { success: rate, toolTone: toolColor, cacheTone: cacheColor } = sessionReadings(snap)
  const fill = usage?.context?.percent ?? recordedFill(context, 'current')
  const capacity = usage?.context?.percent === undefined ? context.window : usage.context.window
  const measured = /^(\d+(?:\.\d+)?)%$/.exec(named(cacheLabel).value)
  const cachePct = cacheLabel === 'Cache efficiency' ? (measured ? Number(measured[1]) : null) : cacheEfficiency(snap.tokens)
  const fillColor = contextTone(snap, fill)
  const success = rate === UNKNOWN ? '' : signal(toolColor, colorless) + rate
  const failed = tools.failed ? `${fmtInt(tools.failed)} failed` : ''
  const shortFailed = tools.failed ? `${fmtInt(tools.failed)} fail` : ''
  const window = capacity ? ' / ' + fmtCompact(capacity) : ''
  const compactions = counts.compactions ? language === 'zh-CN' ? ` · ${fmtInt(counts.compactions)} 次压缩` : ` · ${fmtInt(counts.compactions)} comp` : ''
  const details: Record<string, string[]> = {
    Steps: [' · ' + quantity(counts.prompts, 'prompt'), ` (${fmtCompact(counts.prompts)}p)`],
    Tools: [
      success && failed ? ` · ${success}, ${failed}` : '',
      success && failed ? ` ${success}, ${failed}` : '',
      success && shortFailed ? ` ${success}, ${shortFailed}` : '',
      success && shortFailed ? ` ${rate}, ${shortFailed}` : '',
      failed ? ' · ' + failed : success ? ' · ' + success : '',
      success ? ' ' + success : '',
    ],
    Context: [window],
    Agents: [compactions],
    Elapsed: timing.p95_step_s == null ? [] : [' · p95 ' + fmtSecs(timing.p95_step_s)],
    'Cache read': width < 72 && language !== 'zh-CN' ? [' read'] : [],
  }
  const cells = rows.map(row => row.map((k, i) => {
    const labelCells = labelWidths[i]!
    const valueCells = Math.max(1, cellWidth - labelCells - 1)
    const color = k.label === 'Context' ? fillColor : k.label === cacheLabel ? cacheColor : undefined
    const mark = k.value === UNKNOWN ? '' : signal(color, colorless)
    const remaining = valueCells - displayWidth(mark + k.value)
    // Narrow docks show the rate in HealthChips. Keep only the failure count by Tools.
    const notes = k.label === 'Tools' && (compact || width < 56)
      ? failed ? [' · ' + failed, ' · ' + shortFailed, ' ×' + fmtCompact(tools.failed)] : []
      : compact ? [] : details[k.label]
    const note = notes?.map(text => uiText(language, text)).find(text => text && displayWidth(text) <= remaining) ?? ''
    const pct = k.label === 'Context' ? fill : k.label === cacheLabel ? cachePct : null
    return { k, color, mark, note, pct, labelCells, valueCells, room: remaining - displayWidth(note) - 1 }
  }))
  // Both tracks share a scale and length. The measured value always takes priority.
  const barWidth = compact ? 0 : Math.min(16, ...cells.flat().filter(c => c.pct != null).map(c => c.room))
  const cell = ({ k, color, mark, note, pct, labelCells, valueCells }: typeof cells[number][number]) => {
    const bar = barWidth >= 5 && pct != null && Number.isFinite(pct) && k.value !== UNKNOWN
      ? lineGaugeParts(pct / 100, barWidth, colorless) : null
    return <Box width={cellWidth} flexShrink={0} flexDirection="row" columnGap={1}>
      <Box width={labelCells} flexShrink={0}><Text dimColor wrap="wrap">{labelOf(k)}</Text></Box>
      <Box width={valueCells} flexShrink={0} flexDirection="row">
        {bar ? <Text key={k.label === 'Context' ? 'gauge:ctx' : 'gauge:cache'}>
          <Text color={color ?? 'permission'}>{bar.filled}</Text><Text dimColor>{bar.unfilled + ' '}</Text>
        </Text> : null}
        {mark ? <Text color={color}>{mark}</Text> : null}
        <Text color={color} weight={color === 'error' || color === 'warning' ? 'semibold' : 'regular'} wrap="wrap">{k.value}</Text>
        {note ? <Text color={k.label === 'Tools' && toolColor !== 'success' ? toolColor : undefined} dimColor={k.label !== 'Tools' || toolColor === 'success' || !toolColor}>{note}</Text> : null}
      </Box>
    </Box>
  }
  return (
    <Box key="pane-metrics" flexDirection="column">
      <Box key="pane-metric-rows" flexDirection="column">
        {cells.map(row => <Box flexDirection="row" columnGap={2}>{row.map(cell)}</Box>)}
      </Box>
      {compact ? <Text dimColor wrap="wrap">{['Tokens', cacheLabel, 'Agents', 'Elapsed'].map(label => tr(language, label) + ' ' + named(label).value).join(' · ')}</Text> : null}
      {!compact && width >= 72 ? <Text dimColor wrap="wrap">{language === 'zh-CN'
          ? `令牌明细：新输入 ${fmtCompact(snap.tokens.input)} · 读缓存 ${fmtCompact(snap.tokens.cache_read)} · 写缓存 ${fmtCompact(snap.tokens.cache_write)} · 输出 ${fmtCompact(snap.tokens.output)}`
          : `Token split: ${fmtCompact(snap.tokens.input)} fresh · ${fmtCompact(snap.tokens.cache_read)} cached · ${fmtCompact(snap.tokens.cache_write)} written · ${fmtCompact(snap.tokens.output)} out`}</Text> : null}
    </Box>
  )
}

/** Three small, labeled trends for the pane; detailed charts remain in diagnostic views. */
export function PaneTrends({ els, snap, columns, colorless, language, onPeak }: { language?: Language; els: Els; snap: Snapshot; columns: number; colorless?: boolean; onPeak?: (step: number) => void }): RenderElement {
  const { Box, Button, Text } = els
  const t = snap.series.tokens
  const stacks = [t.fresh, t.cache_read, t.cache_write, t.output]
  const tokens = Array.from({ length: Math.max(0, ...stacks.map(s => s.length)) }, (_, i) => sumMeasured(stacks.map(s => s[i])))
  const window = snap.context.window
  const percent = window !== null && Number.isFinite(window) && window > 0
  const context = percent ? snap.series.context.occupancy.map(v => v === null ? null : v * 100 / window) : snap.series.context.occupancy
  const peaks = new Map(activityRows(snap, 80, colorless, language).map(r => [r.kind, r.step]))
  const trends = [
    { key: 'tokens', label: 'Tokens/step', values: tokens, color: 'success', format: (n: number) => fmtCompact(n), hotkey: 'u', peakStep: peaks.get('tokens') },
    { key: 'durations', label: 'Step time', values: snap.series.durations.seconds, color: 'warning', format: (n: number) => fmtSecs(n), hotkey: 't', peakStep: peaks.get('time') },
    { key: 'context', label: 'Context est.', values: context, color: 'permission', format: (n: number) => percent ? fmtPct(n) : `${fmtCompact(n)} tok`, hotkey: undefined, peakStep: undefined },
  ].map(trend => {
    const max = seriesPeak(trend.values)
    return { ...trend, label: tr(language, trend.label), max, summary: max === null ? '—' : (language === 'zh-CN' ? '峰值 ' : 'max ') + trend.format(max) }
  })
  const hasPeakButtons = Boolean(onPeak && trends.some(t => t.hotkey && t.peakStep !== undefined))
  const labelWidth = Math.max(...trends.map(t => displayWidth(t.label)))
  const statWidth = Math.max(...trends.map(t => displayWidth(t.summary)))
  const plotWidth = Math.min(72, Math.floor(columns) - labelWidth - statWidth - 2 - (hasPeakButtons ? 3 : 0))
  return (
    <Box key="pane-trends" flexDirection="column">
      <SectionHeading els={els} title={tr(language, 'Trends · earlier → later')} width={columns} colorless={colorless} />
      {trends.map(trend => {
        const expanded = trend.values.length > 0 && trend.values.length < plotWidth
          ? Array.from({ length: plotWidth }, (_, i) => trend.values[Math.min(trend.values.length - 1, Math.floor(i * trend.values.length / plotWidth))] ?? null)
          : trend.values
        const line = sparkline(expanded, plotWidth, trend.key === 'context' && percent ? 100 : undefined)
        const content = plotWidth < 4 ? <Text dimColor wrap="wrap">{`${trend.label}: ${trend.summary}`}</Text> : (
          <Text><Text dimColor>{`${trend.label + ' '.repeat(labelWidth - displayWidth(trend.label))} `}</Text><Text color={trend.color}>{line}</Text><Text dimColor>{` ${' '.repeat(statWidth - displayWidth(trend.summary)) + trend.summary}`}</Text></Text>
        )
        const step = trend.peakStep
        return (
          <Box key={`trend:${trend.key}`} flexDirection="column">
            {onPeak && trend.hotkey && step !== undefined ? (
              <Button key={`peak:${trend.key === 'durations' ? 'time' : 'tokens'}`} hotkey={trend.hotkey} plain
                label={`${trend.label} · ${tr(language, 'Step ' + step)}`}
                onPress={() => onPeak(step)}>{content}</Button>
            ) : content}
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
  language?: Language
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
export function SparklineBlock({ els, surface, label, caption, values, capacity, columns, rows, color, key, colorless, language }: SparklineProps): RenderElement {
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
      <Text>{tr(language, 'Peak') + ' ' + (language === 'zh-CN' ? scale.replace(' of ', ' / ') : scale)}</Text>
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

type SeriesProps = { language?: Language; els: Els; surface: RenderSurface; snap: Snapshot; columns: number; colorless?: boolean }

/** The context occupancy series, keyed `context`, the compaction turns named on its label. */
export function ContextBlock({ els, surface, snap, columns, colorless, language }: SeriesProps): RenderElement {
  const c = snap.series.context
  const window = snap.context.window
  const capacity = window !== null && window > 0 && Number.isFinite(window) ? window : undefined
  const compactions = c.compactions.length
    ? (language === 'zh-CN' ? '压缩轮次 ' : 'compactions at turns ') + list(c.compactions)
    : undefined
  const scope = !capacity && snap.counts.agents > 1
    ? (language === 'zh-CN' ? '仅主智能体序列' : 'main-agent series')
    : undefined
  const caption = [scope, compactions].filter(Boolean).join(' · ') || undefined
  return SparklineBlock({
    els,
    surface,
    colorless,
    language,
    label: language === 'zh-CN' ? (capacity ? '上下文占用' : '相对上下文用量') : (capacity ? 'context occupancy' : 'context tokens · relative'),
    caption,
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
export function ToolBars({ els, byTool, width, colorless, language }: { language?: Language; els: Els; byTool: ToolRow[]; width: number; colorless?: boolean }): RenderElement {
  const { Box, Text } = els
  if (byTool.length === 0) return <Text dimColor>{language === 'zh-CN' ? '未记录工具调用。' : 'No tool calls.'}</Text>
  // A bar, tool label and counters cannot share a very narrow dock. Keep the
  // full tool names and counts in a wrapping list instead of clipping them.
  if (width < 40) return (
    <Box flexDirection="column">
      {byTool.map(t => {
        const tone = t.errors !== null && t.errors > 0 ? 'error' as const : t.errors === 0 && !t.unknown ? 'success' as const : undefined
        const prefix = tone ? statusIcon(tone === 'error' ? 'danger' : 'success') + ' ' : ''
        const stats = quantity(t.calls, 'call') + (t.errors !== 0 || t.unknown ? ' · ' + failureSummary(t.errors, t.unknown) : '')
        return <Text color={tone} wrap="wrap">{`${prefix}${t.tool} · ${uiText(language, stats)}`}</Text>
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
  return (
    <Box flexDirection="column">
      {byTool.map((t, i) => {
        // Volume is a count, not a verdict. One failure must not turn
        // hundreds of successful calls red. Reserve red for the failure count.
        const volume = colorless ? lineGaugeParts(t.calls / max, barWidth, true).filled : (bar(t.calls, max, barWidth).trimEnd() || (t.calls > 0 ? '▏' : ''))
        const clipped = clipCells(cleanNames[i]!, name, colorless)
        const label = clipped + ' '.repeat(Math.max(0, name - cellWidth(clipped)))
        return (
          <Box flexDirection="row" flexWrap="wrap" columnGap={1} rowGap={0}>
            <Text>{label}</Text>
            <Text color="permission">{volume.padEnd(barWidth)}</Text>
            <Text weight="semibold">{fmtInt(t.calls).padStart(5)}</Text>
            {t.errors !== null && t.errors > 0 ? <Text color="error">{uiText(language, `· ${colorless ? 'x' : '×'} ${fmtInt(t.errors)} failed`)}</Text> : null}
            {t.unknown ? <Text dimColor>{language === 'zh-CN' ? `· ${fmtInt(t.unknown)} 次未知` : `· ${fmtInt(t.unknown)} unknown`}</Text> : t.errors === null ? <Text dimColor>{language === 'zh-CN' ? '· 结果未知' : '· outcomes unknown'}</Text> : null}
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
export function PhaseRibbon({ els, phases, total, columns, compact, language }: {
  language?: Language
  els: Els; phases: Phase[]; total: number; columns: number; colorless?: boolean; compact?: boolean
}): RenderElement {
  const { Box, Text } = els
  if (!phases.length) return <Text dimColor>{tr(language, 'No phases.')}</Text>
  const prefix = compact && columns >= 16 ? tr(language, 'Phases') + ' ' : ''
  const width = rasterColumns(columns - cellWidth(prefix))
  const bands = phases.map(p => {
    const [first, next] = stepColumns(p.start, p.end, total, width)
    return { name: p.name.replace(/\s+/g, ' ').trim(), first, next, start: Math.min(p.start, p.end) }
  }).sort((a, b) => a.start - b.start)
  let line = '', cursor = 0
  for (const [i, band] of bands.entries()) {
    const following = bands[i + 1]
    const tail = following ? '→ ' : compact ? '' : '┤'
    const end = Math.min(band.next, following?.first ?? width)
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
export function Swimlane({ els, surface, lanes, total, columns, colorless, phases, language }: {
  els: Els; surface: RenderSurface; lanes: Lane[]; total: number; columns: number; colorless?: boolean; phases?: Phase[]; language?: Language
}): RenderElement {
  const { Box, Text } = els
  const Raster = rasterOf(els, surface, colorless)
  const shown = lanes.slice(0, 256)
  const phasesLabel = tr(language, 'Phases')
  const labelWidth = Math.min(16, Math.max(0, columns - 2), Math.max(phases?.length ? displayWidth(phasesLabel) : 0, ...shown.map(l => displayWidth(l.label))))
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
        {labelWidth ? <Text dimColor>{label(phasesLabel)}</Text> : null}
        {PhaseRibbon({ els, language, phases, total, columns: width, colorless })}
      </Box> : null}
      {!shown.length ? <Text dimColor>{tr(language, 'No agents.')}</Text> : Raster ? (
        <Box flexDirection="row" gap={gap}>
          {labelWidth ? <Box flexDirection="column">
            {shown.map((l, i) => <Text color={hex(LANE_COLORS[i % LANE_COLORS.length]!)}>{label(l.label)}</Text>)}
          </Box> : null}
          <Raster key="swimlane" {...swimlaneRaster(colored, total, width)} />
        </Box>
      ) : shown.map((l, i) => (
        <Text color={LANE_KEYS[i % LANE_KEYS.length]}>{label(l.label) + ' '.repeat(gap) + laneText(l.segments, total, width)}</Text>
      ))}
      {lanes.length > shown.length ? <Text dimColor>{language === 'zh-CN'
        ? `… 另有 ${fmtInt(lanes.length - shown.length)} 个智能体泳道`
        : `… ${fmtInt(lanes.length - shown.length)} more agent lanes`}</Text> : null}
    </Box>
  )
}

// --- issues and warnings ----------------------------------------------------

export const issueColor = (issue: Issue): ThemeKey => findingSignal(issue).tone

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

export function issueTitle(issue: Issue, index: number, live = true, ascii = false, language?: Language): string {
  return findingSignal(issue, ascii, language).mark + ' ' + issueLabel(issue, index, live)
}

/** A fixed inset keeps wrapped evidence and recommendations under the title. */
export function IssuesList({ els, issues, limit, total = issues.length, summary = false, live = true, emptyText = 'No observed issues.', language, colorless = false }: { els: Els; issues: Issue[]; limit: number; total?: number; summary?: boolean; live?: boolean; emptyText?: string; language?: Language; colorless?: boolean }): RenderElement {
  const { Box, Text } = els
  const shown = issues.slice(0, Math.max(0, limit)).map(issue => localizedIssue(language, issue))
  if (shown.length === 0) return <Text dimColor>{tr(language, emptyText)}</Text>
  return (
    <Box flexDirection="column" gap={summary ? 0 : 1}>
      {shown.map((issue, i) => (
        <Box flexDirection="column">
          <Box flexDirection="row" flexWrap="wrap" columnGap={1} rowGap={0}>
            <Text color={issueColor(issue)} weight="semibold" wrap={summary ? 'truncate-end' : 'wrap'}>{issueTitle(issue, i, live, colorless, language)}</Text>
            {!summary && uniqueSteps(issue.steps).length > 0 ? <Text dimColor>{stepsText(issue.steps, language)}</Text> : null}
          </Box>
          {!summary ? <Box key={`issue-body:${i}`} flexDirection="column" paddingLeft={2}>
            {issue.detail && !issue.title.includes(issue.detail) && ![issue.evidence, issue.why, issue.suggestion].includes(issue.detail)
              ? <Text wrap="wrap">{issue.detail}</Text> : null}
            {issue.evidence ? <Text color="subtle" wrap="wrap">{issue.evidence}</Text> : null}
            {issue.why && issue.why !== issue.suggestion ? <Text wrap="wrap">{issue.why}</Text> : null}
            {issue.suggestion ? <Text wrap="wrap"><Text color="permission" weight="semibold">{tr(language, 'Try') + ': '}</Text>{issue.suggestion}</Text> : null}
          </Box> : null}
        </Box>
      ))}
      {total > shown.length ? <Text dimColor>{language === 'zh-CN' ? `… 另有 ${fmtInt(total - shown.length)} 项` : `… ${fmtInt(total - shown.length)} more`}</Text> : null}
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
export function MdTable({ els, rows, columns, limit, width, language }: { language?: Language; els: Els; rows: Record<string, unknown>[]; columns: readonly string[]; limit: number; width?: number }): RenderElement {
  const { Box, Markdown, Text } = els
  const headers = columns.map(column => tr(language, columnLabel(column)))
  const shown = rows.slice(0, Math.max(0, limit)).map(row => columns.map(key => recordCell(key, row[key])))
  if (shown.length === 0 || columns.length === 0) return <Text dimColor>{tr(language, 'No rows.')}</Text>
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
    <Box key="records" flexDirection="column" gap={0}>
      {shown.map((row, i) => (
        <Box flexDirection="column" marginBottom={i + 1 < shown.length ? 1 : 0}>
          <Text color="permission" weight="semibold" wrap="wrap">{`${i + 1}. ${headers[0]}: ${row[0]}`}</Text>
          <Box flexDirection="row" flexWrap="wrap" columnGap={2} paddingLeft={2}>
            {headers.slice(1).map((header, index) => {
              const value = row[index + 1]!
              const isErr = (columns[index + 1] === 'errors' || columns[index + 1] === 'observed_errors') && value !== '0' && value !== '—'
              const long = displayWidth(value) + displayWidth(header) > Math.min(28, Math.max(1, width) - 4) || !/^[\x20-\x7e—]*$/.test(value)
              return <Box width={long ? '100%' : undefined}><Text wrap="wrap"><Text dimColor>{`${header}: `}</Text><Text color={isErr ? 'error' : undefined}>{value}</Text></Text></Box>
            })}
          </Box>
        </Box>
      ))}
      {more > 0 ? <Text dimColor>{language === 'zh-CN' ? `… 另有 ${fmtInt(more)} 行；打开仪表盘查看完整列表。` : `… ${fmtInt(more)} more; open Dashboard for the full view.`}</Text> : null}
    </Box>
  )
  const numeric = new Set(['steps', 'tokens', 'tool_calls', 'errors', 'observed_errors', 'duration_s', 'cache_pct', 'reads', 'writes', 'step'])
  const lines = [headers, columns.map(k => numeric.has(k) ? '---:' : '---'), ...shown].map(row => `| ${row.map(markdownCell).join(' | ')} |`)
  return (
    <Box flexDirection="column">
      <Markdown text={lines.join('\n')} />
      {more > 0 ? <Text dimColor>{language === 'zh-CN' ? `… 另有 ${fmtInt(more)} 行` : `… ${fmtInt(more)} more`}</Text> : null}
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
