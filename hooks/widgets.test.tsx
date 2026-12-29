import { expect, test } from 'claude-code/testing'
import type { RenderElement, RenderSurface } from 'claude-code'
import {
  DimLine,
  DataQualityNote,
  HealthChips,
  IssuesList,
  KpiRow,
  MdTable,
  PaneMetrics,
  PaneTrends,
  PhaseRibbon,
  SparklineBlock,
  StackedBlock,
  Swimlane,
  ToolBars,
  WarningsLine,
  cacheEfficiency,
  seriesOf,
  statusColor,
  type Els,
} from './render/widgets'
import { SNAPSHOT } from './testdata/snapshot'
import { PARTIAL_SNAPSHOT, UNKNOWN_SNAPSHOT, ZERO_SNAPSHOT } from './testdata/quality'
import { DEFAULT_COLOR, encodeCells, stackedRaster } from './lib/raster'
import { fmtCompact, fmtInt, fmtPct, fmtSecs, qualitySummary, sumMeasured } from './lib/format'
import { activityRows, cellWidth, contextTone, failureBadge, panePercent, paneTabs, sectionRule, sectionRuleParts, sessionReadings } from '../shared/tui-widgets'

const SURFACES = ['terminal', 'desktop', 'vscode', 'mobile'] as const

test('all seven tabs fit the host hotkeys in English and Chinese', () => {
  for (const language of ['en', 'zh-CN'] as const) {
    for (const width of [32, 37, 40, 44, 48, 52, 55, 56, 72, 76, 86]) {
      for (const chrome of [21, 22, 28]) {
        for (let i = 0; i < 7; i++) {
          const labels = paneTabs(width, i, language, chrome)
          expect(labels).toHaveLength(7)
          expect(cellWidth(labels.join('')) + chrome).toBeLessThanOrEqual(width)
          if (width >= 40) expect(labels[i]).not.toBe('')
          if (width === 56) expect(labels[6]).toBe(language === 'en' ? 'Log' : '时序')
          if (width >= 76) expect(labels[5]).toBe(language === 'en' ? 'Context' : '上下文')
        }
      }
    }
  }
})

test('session readings preserve uncertainty, partial success and the measured verdict', () => {
  expect([null, -1, 0, 0.001, 0.06, 71.2, 78, 99.96, 100].map(panePercent))
    .toEqual(['—', '—', '0%', '<0.1%', '0.1%', '71.2%', '78%', '>99.9%', '100%'])
  expect(sessionReadings(SNAPSHOT)).toMatchObject({ success: '96.4%', toolTone: 'success' })
  expect(sessionReadings(SNAPSHOT).cache).toBeUndefined()
  const cache = { metric: 'cache_efficiency', status: 'good', label: '72.0%', detail: '' }
  expect(sessionReadings({ ...SNAPSHOT, health: [cache] }).cache).toBe('72%')
  expect(sessionReadings({ ...PARTIAL_SNAPSHOT, health: [cache] }).cache).toBeUndefined()
  expect(sessionReadings(PARTIAL_SNAPSHOT).success).toBe('—')
  expect(contextTone(SNAPSHOT, 71.2)).toBe('warning')
  expect(contextTone(SNAPSHOT, 12)).toBeUndefined()
  expect(contextTone({ ...SNAPSHOT, health: [] }, 71.2)).toBeUndefined()
  expect(failureBadge(null)).toBe('')
  expect(failureBadge(0)).toBe('0 failed')
  expect(failureBadge(2, 'zh-CN')).toBe('× 失败 2')
  expect(failureBadge(2, 'en', true)).toBe('x 2 failed')
})

test('activity links preserve the source step and amplitude across width, locale and peak-preserving sampling', () => {
  const steps = Array.from({ length: 1500 }, (_, i) => i)
  const series = {
    tokens: {
      steps, fresh: steps.map(i => i === 1433 ? 99999 : 10), output: steps.map(() => 0),
      cache_read: steps.map(() => 1), cache_write: steps.map(() => 0),
    },
    durations: { steps, seconds: steps.map(i => i === 0 || i === 612 ? 125 : 0), outliers: [] },
    context: SNAPSHOT.series.context,
  }
  for (const language of ['en', 'zh-CN'] as const) {
    for (const width of [24, 32, 37, 40, 53, 56, 80, 120]) {
      for (const ascii of [true, false]) {
        const rows = activityRows({ series }, width, ascii, language)
        if (width >= 37) expect(rows.map(row => row.step)).toEqual([0, 1433])
        for (const row of rows) {
          expect(cellWidth([row.label, row.chart, row.peak].join(' '))).toBe(width)
          expect(row.chart).toContain(ascii ? '#' : '█')
          expect(row.peak).toContain(row.kind === 'time' ? '2m05s' : '100k')
          expect(row.peak).toContain(String(row.step))
        }
      }
    }
  }
})

test('activity separates missing measurements from zeroes and drops incomplete token sums', () => {
  const rows = activityRows(PARTIAL_SNAPSHOT, 56)
  expect(rows.map(row => row.kind)).toEqual(['time'])
  expect(rows[0]!.chart.trim()).toBe('▁  █')
  expect(rows[0]!.step).toBe(2)
  expect(activityRows(UNKNOWN_SNAPSHOT, 56)).toEqual([])
  expect(activityRows(ZERO_SNAPSHOT, 56)).toEqual([])
  expect(activityRows(SNAPSHOT, 12)).toEqual([])
  expect(activityRows(SNAPSHOT, NaN)).toEqual([])
})

test('styled section strokes preserve label width and stay inside a short dock', () => {
  for (const width of [6, 12, 16, 26, 40, 56]) {
    for (const ascii of [true, false]) {
      const parts = sectionRuleParts('用量 · Usage', width, '2 次', ascii)
      const rule = parts.head + parts.label + parts.gap + parts.badge + parts.tail
      expect(rule).toBe(sectionRule('用量 · Usage', width, '2 次', ascii))
      expect(cellWidth(rule)).toBeLessThanOrEqual(width)
      if (width >= 26) expect(parts.badge).toBe('2 次')
    }
  }
})
const USAGE = { startedAt: 0, context: { window: 1_000_000, percent: 24 }, rateLimits: [], cost: { usd: 1.25 } }

/** A Pane instance no plugin hook draws: the test's own `ui.render` hook beneath the plugin draws the probe tree there. */
const pane = (bodyColumns: number) =>
  ({
    plugin: 'trajviz-obs',
    component: 'Pane',
    requestId: 'widgets-probe',
    props: { title: 'Widgets', isFocused: false, bodyColumns, placement: 'dock', scroll: { offset: 0, bodyRows: 40 }, view: {} },
  }) as const

test('reported cost remains visible without a host context measurement', async ($, on) => {
  const usage = { cost: { usd: 1.25 } }
  on('ui.render', { component: 'Pane', requestId: 'widgets-probe' }, ($, e) => {
    const els = $.ui.resolve(e)
    const { Box } = els
    return <Box flexDirection="column">
      {KpiRow({ els, snap: UNKNOWN_SNAPSHOT, usage, columns: 80 })}
      {PaneMetrics({ els, snap: UNKNOWN_SNAPSHOT, usage, columns: 80 })}
    </Box>
  })
  for (const surface of SURFACES) {
    const ui = await $.ui.mount({ ...pane(80), surface })
    expect(await ui.findAll({ type: 'Text', text: '$1.25' })).toHaveLength(2)
    expect(await ui.find({ type: 'Text', text: 'Context' })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: '24%' })).toBeUndefined()
    await ui.unmount()
  }
})

/** Every widget off the fixture snapshot at `columns`, as a card draws them. */
function probe(els: Els, surface: RenderSurface, columns: number): RenderElement {
  const { Box } = els
  const s = SNAPSHOT
  const t = s.series.tokens
  return (
    <Box flexDirection="column">
      {HealthChips({ els, health: s.health })}
      {KpiRow({ els, snap: s, usage: USAGE, columns })}
      {StackedBlock({
        els,
        surface,
        label: 'tokens per step',
        key: 'tokens',
        columns: 40,
        rows: 4,
        stacks: [
          { name: 'fresh', values: t.fresh, color: 0x3b82f6 },
          { name: 'cache', values: t.cache_read, color: 0x10b981 },
          { name: 'out', values: t.output, color: 0xa855f7 },
        ],
      })}
      {SparklineBlock({ els, surface, label: 'step seconds', key: 'durations', values: s.series.durations.seconds, columns: 40, rows: 3, color: 0x3b82f6 })}
      {ToolBars({ els, byTool: s.tools.by_tool, width: columns })}
      {PhaseRibbon({ els, phases: s.phases, total: s.counts.assistant_steps, columns })}
      {Swimlane({ els, surface, lanes: s.swimlane.lanes, total: s.swimlane.total_steps, columns })}
      {IssuesList({ els, issues: s.issues, limit: 2 })}
      {WarningsLine({ els, warnings: s.trajviz.warnings })}
      {MdTable({ els, rows: s.agents, columns: ['label', 'steps', 'tokens'], limit: 1 })}
      {DimLine({ els, text: 'equivalent: /obs pane · /obs dashboard' })}
    </Box>
  )
}

/** A found element's child descriptions (strings left out). */
type Found = { type?: string; text?: string; props?: Record<string, unknown>; children?: unknown[] }
const kids = (n: unknown): Found[] =>
  typeof n === 'object' && n !== null && Array.isArray((n as Found).children)
    ? ((n as Found).children as unknown[]).filter((c): c is Found => typeof c === 'object' && c !== null)
    : []

/** A child Text's string: its string children joined (a child description carries no `text`). */
const textOf = (n: Found): string => (Array.isArray(n.children) ? n.children.filter((c): c is string => typeof c === 'string').join('') : '')

/** The cells a tile Box takes: its widest Text. */
const tileCells = (tile: Found): number => Math.max(0, ...kids(tile).map(t => textOf(t).length))

/** The cells each KPI row (a row Box under the Box keyed `kpis`) takes: its tiles plus three between each pair. */
const kpiRowCells = (kpis: unknown): number[] => kids(kpis).map(row => kids(row).reduce((sum, tile, i) => sum + tileCells(tile) + (i > 0 ? 3 : 0), 0))

/** Visible text below an element, including styled Text spans. */
const treeText = (node: unknown): string => typeof node === 'string' ? node :
  typeof node === 'object' && node !== null && Array.isArray((node as Found).children)
    ? ((node as Found).children as unknown[]).map(treeText).join('') : ''

test('cards and panes use the health cache efficiency rather than a differently weighted input ratio', async ($, on) => {
  let health = [{ metric: 'Cache Efficiency', status: 'good', label: '80.7%', detail: 'Mean cache share across steps' }]
  on('ui.render', { component: 'Pane', requestId: 'widgets-probe' }, ($, e) => {
    const els = $.ui.resolve(e)
    const { Box } = els
    const snap = { ...SNAPSHOT, health }
    return <Box flexDirection="column">
      {HealthChips({ els, health })}
      {KpiRow({ els, snap, columns: 100 })}
      {PaneMetrics({ els, snap, columns: 88 })}
    </Box>
  })
  const measured = await $.ui.mount({ ...pane(100), surface: 'terminal' })
  expect(await measured.findAll({ type: 'Text', text: /^80\.7%$/ })).toHaveLength(2)
  expect(await measured.find({ type: 'Text', text: /^95%$/ })).toBeUndefined()
  await measured.unmount()
  health = [{ metric: 'Cache Efficiency', status: 'unavailable', label: 'N/A', detail: 'No measured efficiency' }]
  const unknown = await $.ui.mount({ ...pane(100), surface: 'terminal' })
  expect(await unknown.findAll({ type: 'Text', text: /^—$/ })).toHaveLength(2)
  expect(await unknown.find({ type: 'Text', text: /^95%$/ })).toBeUndefined()
  await unknown.unmount()
  health = [{ metric: 'Cache Efficiency', status: 'unknown', label: '?', detail: '' }]
  const missing = await $.ui.mount({ ...pane(100), surface: 'terminal' })
  expect(await missing.find({ type: 'Text', text: /^— Cache efficiency$/ })).toBeDefined()
  expect(await missing.findAll({ type: 'Text', text: /^—$/ })).toHaveLength(2)
  await missing.unmount()
  health = [{ metric: 'Tool Success', status: 'bad', label: 'bad', detail: '' }]
  const failed = await $.ui.mount({ ...pane(100), surface: 'terminal' })
  expect((await failed.find({ type: 'Text', text: '× Tool success Needs attention' }))?.props.color).toBe('error')
  await failed.unmount()
  health = []
  const fallback = await $.ui.mount({ ...pane(100), surface: 'terminal' })
  expect(await fallback.findAll({ type: 'Text', text: /^Cache read$/ })).toHaveLength(2)
  expect(await fallback.findAll({ type: 'Text', text: /^95%$/ })).toHaveLength(2)
  await fallback.unmount()
})

test('pane metrics keep fixed columns across pane widths and preserve every primary value', async ($, on) => {
  on('ui.render', { component: 'Pane', requestId: 'widgets-probe' }, ($, e) =>
    PaneMetrics({ els: $.ui.resolve(e), snap: SNAPSHOT, usage: USAGE, columns: e.props.bodyColumns }))
  for (const surface of ['terminal', 'desktop'] as const) for (const columns of [40, 56, 80, 100]) {
    const ui = await $.ui.mount({ ...pane(columns), surface })
    const rows = kids(await ui.find({ key: 'pane-metric-rows' }))
    expect(rows).toHaveLength(4)
    for (const row of rows) {
      expect(kids(row)).toHaveLength(2)
      const widths = kids(row).map(cell => cell.props?.['width'] as number)
      expect(widths).toEqual([Math.floor((columns - 2) / 2), Math.floor((columns - 2) / 2)])
      expect(widths.reduce((sum, n) => sum + n, 2)).toBeLessThanOrEqual(columns)
    }
    expect(rows.flatMap(row => kids(row).map(cell => treeText(kids(cell)[0])))).toEqual(['Steps', 'Tools', 'Tokens', 'Elapsed', 'Agents', 'Cost', 'Context', columns < 76 ? 'Cache' : 'Cache read'])
    for (const value of ['311', '196', '4.8M', '$1.25', '24%', '95%', '2', '52m02s']) expect(await ui.find({ type: 'Text', text: value })).toBeDefined()
    if (columns >= 56) {
      const text = rows.map(treeText).join('\n')
      for (const note of ['7 prompts', columns === 56 ? '✓ 96.4%, 7 fail' : '✓ 96.4%, 7 failed', '/ 1M', '1 comp', 'p95 31s']) expect(text).toContain(note)
    }
    expect(await ui.findAll({ type: 'Raster' })).toHaveLength(0)
    await ui.unmount()
  }
})

test('the 56-column dock pairs long values and attaches health to the correct metric', async ($, on) => {
  const snap = { ...SNAPSHOT, health: [...SNAPSHOT.health, { metric: 'Cache Efficiency', status: 'good', label: '94%', detail: '' }] }
  const usage = { cost: { usd: 1234567.89 } }
  on('ui.render', { component: 'Pane', requestId: 'widgets-probe' }, ($, e) =>
    PaneMetrics({ els: $.ui.resolve(e), snap, usage, columns: e.props.bodyColumns }))
  const ui = await $.ui.mount({ ...pane(56), surface: 'terminal' })
  const rows = kids(await ui.find({ key: 'pane-metric-rows' }))
  expect(rows).toHaveLength(4)
  for (const row of rows) {
    expect(kids(row)).toHaveLength(2)
    for (const cell of kids(row)) {
      expect(kids(cell)[0]?.props?.width).toBe(7)
      expect(treeText(kids(cell)[1]).length).toBeLessThanOrEqual(19)
    }
  }
  const text = rows.map(treeText).join('\n')
  for (const signal of ['Tools196 ✓ 96.4%, 7 fail', 'Cache━━━━━━ ✓ 94%', 'Context━━━━── ! 71.2% / 1M', 'Agents2 · 1 comp', 'Cost$1234567.89']) expect(text).toContain(signal)
  await ui.unmount()
})

test('context and cache occupy a single paired row with equal tracks and one value per gauge even without cost', async ($, on) => {
  const snap = { ...SNAPSHOT, health: [{ metric: 'Cache Efficiency', status: 'good', label: '86.5%', detail: '' }] }
  on('ui.render', { component: 'Pane', requestId: 'widgets-probe' }, ($, e) =>
    PaneMetrics({ els: $.ui.resolve(e), snap, columns: e.props.bodyColumns, colorless: true }))
  for (const columns of [52, 56, 75, 76, 90, 132]) {
    const ui = await $.ui.mount({ ...pane(columns), surface: 'terminal' })
    const rows = kids(await ui.find({ key: 'pane-metric-rows' }))
    const last = kids(rows.at(-1))
    expect(last).toHaveLength(2)
    for (const cell of last) expect(treeText(cell).length + 1).toBeLessThanOrEqual(Number(cell.props?.width))
    const values = rows.map(treeText).join(' ')
    expect(values.match(/71\.2%/g)).toHaveLength(1)
    expect(values.match(/86\.5%/g)).toHaveLength(1)
    const tracks = last.map(cell => treeText(cell).match(/[#-]{5,}/)?.[0])
    expect(tracks[0]).toBeDefined()
    expect(tracks[0]?.length).toBe(tracks[1]?.length)
    await ui.unmount()
  }
})

test('summary and pane show compact elapsed time alongside per-step timing', async ($, on) => {
  const snap = { ...SNAPSHOT, timing: { ...SNAPSHOT.timing, wall_clock_s: 1_225_440, wall_clock_fmt: '14d 4h' } }
  on('ui.render', { component: 'Pane', requestId: 'widgets-probe' }, ($, e) => {
    const els = $.ui.resolve(e)
    const { Box } = els
    return <Box flexDirection="column">
      {KpiRow({ els, snap, columns: 80, summary: true })}
      {PaneMetrics({ els, snap, columns: 80 })}
    </Box>
  })
  const ui = await $.ui.mount({ ...pane(80), surface: 'terminal' })
  expect(await ui.findAll({ type: 'Text', text: /^14d04h$/ })).toHaveLength(2)
  expect(await ui.findAll({ type: 'Text', text: /p95 31s/ })).toHaveLength(2)
  await ui.unmount()
})

test('pane metrics reduce inline rows and wrap large values without inventing cost when absent', async ($, on) => {
  let compact = true
  let usage: typeof USAGE | undefined = USAGE
  on('ui.render', { component: 'Pane', requestId: 'widgets-probe' }, ($, e) =>
    PaneMetrics({ els: $.ui.resolve(e), snap: SNAPSHOT, usage, columns: e.props.bodyColumns, compact }))
  let ui = await $.ui.mount({ ...pane(80), surface: 'terminal' })
  expect(kids(await ui.find({ key: 'pane-metric-rows' }))).toHaveLength(2)
  expect(await ui.find({ type: 'Text', text: /Tokens 4.8M · Cache read 95% · Agents 2 · Elapsed 52m02s/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /^Token split:/ })).toBeUndefined()
  await ui.unmount()
  compact = false
  usage = { ...USAGE, cost: { usd: 1_234_567_890_123_456 } }
  ui = await $.ui.mount({ ...pane(40), surface: 'terminal' })
  const rows = kids(await ui.find({ key: 'pane-metric-rows' }))
  expect(rows).toHaveLength(4)
  for (const row of rows) expect(kids(row).map(k => k.props?.width)).toEqual([19, 19])
  expect(await ui.find({ type: 'Text', text: '$1234567890123456.00' })).toBeDefined()
  await ui.unmount()
  usage = undefined
  ui = await $.ui.mount({ ...pane(56), surface: 'terminal' })
  const cells = kids(await ui.find({ key: 'pane-metric-rows' })).flatMap(kids)
  expect(cells).toHaveLength(7)
  expect(await ui.find({ type: 'Text', text: 'Cost' })).toBeUndefined()
  await ui.unmount()
})

test('pane trends align sparklines with explicit units at narrow and wide widths', async ($, on) => {
  const snap = { ...SNAPSHOT, context: { ...SNAPSHOT.context, window: 1000 }, series: {
    tokens: { steps: [1, 2], fresh: [10, 20], cache_read: [30, 40], cache_write: [0, 0], output: [5, 10] },
    durations: { steps: [1, 2], seconds: [null, 65], outliers: [2] },
    context: { turns: [1, 2], occupancy: [100, 500], compactions: [] },
  } }
  const original = JSON.stringify(snap)
  on('ui.render', { component: 'Pane', requestId: 'widgets-probe' }, ($, e) =>
    PaneTrends({ els: $.ui.resolve(e), snap, columns: e.props.bodyColumns }))
  for (const surface of SURFACES) for (const columns of [40, 56, 80, 100]) {
    const ui = await $.ui.mount({ ...pane(columns), surface })
    const lines = await Promise.all(['tokens', 'durations', 'context'].map(key => ui.find({ key: `trend:${key}` }).then(treeText)))
    expect(lines[0]).toMatch(/^Tokens\/step +[▁▂▃▄▅▆▇█—]+ +max 70$/)
    expect(lines[1]).toMatch(/^Step time +[▁▂▃▄▅▆▇█—]+ +max 1m05s$/)
    expect(lines[2]).toMatch(/^Context est\. +▁+▄+ +max 50%$/)
    expect(new Set(lines.map(line => line.length)).size).toBe(1)
    for (const line of lines) expect(line.length).toBeLessThanOrEqual(columns)
    expect(await ui.find({ type: 'Text', text: 'Trends · earlier → later' })).toBeDefined()
    expect(await ui.findAll({ type: 'Raster' })).toHaveLength(0)
    await ui.unmount()
  }
  expect(JSON.stringify(snap)).toBe(original)
})

test('pane trends distinguish unavailable samples from zero and unknown context windows', async ($, on) => {
  let snap = { ...SNAPSHOT, context: { ...SNAPSHOT.context, window: null }, series: {
    tokens: { steps: [], fresh: [], cache_read: [], cache_write: [], output: [] },
    durations: { steps: [1, 2], seconds: [null, null], outliers: [] },
    context: { turns: [], occupancy: [], compactions: [] },
  } } as typeof SNAPSHOT
  on('ui.render', { component: 'Pane', requestId: 'widgets-probe' }, ($, e) =>
    PaneTrends({ els: $.ui.resolve(e), snap, columns: e.props.bodyColumns }))
  let ui = await $.ui.mount({ ...pane(40), surface: 'terminal' })
  for (const key of ['tokens', 'durations', 'context']) expect(treeText(await ui.find({ key: `trend:${key}` }))).toMatch(/—$/)
  expect(await ui.find({ type: 'Text', text: /max 0/ })).toBeUndefined()
  await ui.unmount()
  snap = { ...snap, series: { ...snap.series, tokens: { steps: [1], fresh: [0], cache_read: [0], cache_write: [0], output: [0] }, context: { turns: [1], occupancy: [500], compactions: [] } } }
  ui = await $.ui.mount({ ...pane(40), surface: 'terminal' })
  expect(treeText(await ui.find({ key: 'trend:tokens' }))).toMatch(/max 0$/)
  expect(treeText(await ui.find({ key: 'trend:context' }))).toMatch(/max 500 tok$/)
  await ui.unmount()
})

test('missing measurements stay unknown while observed zeros remain visible', async ($, on) => {
  expect(fmtInt(null)).toBe('—')
  expect(fmtCompact(null)).toBe('—')
  expect(fmtSecs(null)).toBe('—')
  expect(fmtPct(null)).toBe('—')
  expect(fmtInt(0)).toBe('0')
  expect(sumMeasured([7, null, 0])).toBe(null)
  expect(sumMeasured([0, 0, 0])).toBe(0)
  expect(cacheEfficiency(PARTIAL_SNAPSHOT.tokens)).toBe(null)
  let snap = UNKNOWN_SNAPSHOT
  on('ui.render', { component: 'Pane', requestId: 'widgets-probe' }, ($, e) => {
    const els = $.ui.resolve(e)
    const { Box } = els
    return <Box flexDirection="column">
      {KpiRow({ els, snap, columns: e.props.bodyColumns })}
      {HealthChips({ els, health: snap.health })}
      {DataQualityNote({ els, snap })}
      {PaneTrends({ els, snap, columns: e.props.bodyColumns })}
      {ToolBars({ els, byTool: snap.tools.by_tool, width: e.props.bodyColumns })}
    </Box>
  })
  for (const surface of SURFACES) for (const columns of [32, 80, 120]) {
    const ui = await $.ui.mount({ ...pane(columns), surface })
    expect(await ui.find({ type: 'Text', text: /0 observed failures · 1 unknown outcome/ })).toBeDefined()
    const health = await ui.find({ type: 'Text', text: /— Tool success/ })
    expect(health?.props['dimColor']).toBe(true)
    expect(health?.props['color']).toBeUndefined()
    expect(await ui.find({ type: 'Text', text: /Token total incomplete/ })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: /fields? (?:unavailable|partial|unknown)/ })).toBeUndefined()
    expect(treeText(await ui.find({ key: 'trend:tokens' }))).not.toMatch(/max 0$/)
    await ui.unmount()
  }
  // A stale percentage cannot certify a tool with an outstanding result.
  snap = { ...UNKNOWN_SNAPSHOT, tools: { ...UNKNOWN_SNAPSHOT.tools, success_rate: 100 } }
  const pending = await $.ui.mount({ ...pane(80), surface: 'terminal' })
  expect(await pending.find({ type: 'Text', text: /Tool success — · 0 observed failures/ })).toBeDefined()
  await pending.unmount()
  snap = ZERO_SNAPSHOT
  const ui = await $.ui.mount({ ...pane(80), surface: 'terminal' })
  expect(await ui.find({ type: 'Text', text: '0' })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /Tool success 100% · 0 failed/ })).toBeDefined()
  expect(await ui.find({ key: 'data-quality' })).toBeUndefined()
  expect(qualitySummary({ ...ZERO_SNAPSHOT, data_quality: { ...ZERO_SNAPSHOT.data_quality!, capture_complete: false } })).toBe('! Partial data')
  expect(await ui.find({ type: 'Text', text: /fields unavailable|usage incomplete/ })).toBeUndefined()
  expect(treeText(await ui.find({ key: 'trend:tokens' }))).toMatch(/max 0$/)
  await ui.unmount()
})

test('secondary missing fields use one badge, primary gaps name the affected metrics', () => {
  expect(qualitySummary(ZERO_SNAPSHOT)).toBe('')
  expect(qualitySummary({ ...ZERO_SNAPSHOT, tokens: { ...ZERO_SNAPSHOT.tokens, reasoning: null } })).toBe('! Partial data')
  expect(qualitySummary({ ...ZERO_SNAPSHOT, tools: { ...ZERO_SNAPSHOT.tools, failed: null } })).toBe('! Tool outcomes incomplete')
  expect(qualitySummary(PARTIAL_SNAPSHOT)).toBe('! Token total incomplete · 1 unknown tool outcome')
  const plural = { ...PARTIAL_SNAPSHOT, tools: { ...PARTIAL_SNAPSHOT.tools, unknown: 2 }, data_quality: { ...PARTIAL_SNAPSHOT.data_quality!, fields: { ...PARTIAL_SNAPSHOT.data_quality!.fields, 'tokens.output': { status: 'unavailable' as const }, duration: { status: 'partial' as const }, text: { status: 'unknown' as const } } } }
  expect(qualitySummary(plural)).toBe('! Token total incomplete · 2 unknown tool outcomes')
})

test('stacked charts keep missing component gaps, measured zeros, and actual bucket compositions', () => {
  const color = 0x112233
  const chart = stackedRaster([
    { values: [null, 0, 7], fg: color },
    { values: [null, 0, null], fg: 0x445566 },
  ], 3, 1)
  expect(chart.cells).toBe(encodeCells([
    { cp: 0xb7, fg: DEFAULT_COLOR, bg: DEFAULT_COLOR },
    { cp: 0x2581, fg: DEFAULT_COLOR, bg: DEFAULT_COLOR },
    { cp: 0xb7, fg: DEFAULT_COLOR, bg: DEFAULT_COLOR },
  ]))
  const bucket = stackedRaster([{ values: [10, 0], fg: color }, { values: [0, 10], fg: 0x445566 }], 1, 1)
  expect(bucket.cells).toBe(encodeCells([{ cp: 0x2588, fg: color, bg: DEFAULT_COLOR }]))
})

test('the widgets draw on every surface; Rasters only on the terminal', async ($, on) => {
  on('ui.render', { component: 'Pane', requestId: 'widgets-probe' }, ($, e) => probe($.ui.resolve(e), e.surface, e.props.bodyColumns))

  for (const surface of SURFACES) {
    const ui = await $.ui.mount({ ...pane(100), surface })

    // Health chips take the theme's status colours.
    expect((await ui.find({ type: 'Text', text: /Tool success/ }))?.props['color']).toBe('success')
    expect((await ui.find({ type: 'Text', text: /context/ }))?.props['color']).toBe('warning')

    // The KPI row: a tile is a dim label over its value (wide layout).
    const label = await ui.find({ type: 'Text', text: /Cache read/ })
    expect(label?.text).toBe('Cache read')
    expect(label?.props['dimColor']).toBe(true)
    expect(await ui.find({ type: 'Text', text: /^95%$/ })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: /^311$/ })).toBeDefined()
    // Live context from usage, the snapshot's peak beside it; the cost from usage.
    expect(await ui.find({ type: 'Text', text: /^24%$/ })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: /peak 74\.5%/ })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: /^\$1\.25$/ })).toBeDefined()
    // Every tile row fits the viewport, packed by its measured text width.
    const rows = kpiRowCells(await ui.find({ key: 'kpis' }))
    expect(rows.length).toBe(2)
    for (const w of rows) expect(w).toBeLessThanOrEqual(100)
    expect(kids(await ui.find({ key: 'kpis' })).reduce((n, row) => n + kids(row).length, 0)).toBe(8)

    if (surface === 'terminal') {
      const tokens = await ui.find({ key: 'tokens' })
      expect(tokens?.type).toBe('Raster')
      expect(tokens?.props).toMatchObject({ columns: 40, rows: 4 })
      expect((await ui.find({ key: 'durations' }))?.type).toBe('Raster')
      expect((await ui.find({ key: 'swimlane' }))?.type).toBe('Raster')
      expect(await ui.findAll({ type: 'Raster' })).toHaveLength(3)
    } else {
      expect(await ui.find({ key: 'tokens' })).toBeUndefined()
      expect(await ui.findAll({ type: 'Raster' })).toHaveLength(0)
      // The same series as block-glyph text instead.
      expect((await ui.findAll({ type: 'Text', text: /[▁▂▃▄▅▆▇█—]{20,}/ })).length).toBeGreaterThanOrEqual(2)
      expect(await ui.find({ type: 'Text', text: /^main\s+█/ })).toBeDefined()
    }
    // The stacked block's legend names each segment.
    expect(await ui.find({ type: 'Text', text: /fresh/ })).toBeDefined()

    // Tool bars: a name, a bar and the counts; errors in the error colour.
    expect(await ui.find({ type: 'Text', text: /^Bash/ })).toBeDefined()
    expect((await ui.find({ type: 'Text', text: /× 5 failed/ }))?.props['color']).toBe('error')
    expect(await ui.find({ type: 'Text', text: /^█+/ })).toBeDefined()

    // Phase names retain their positions on the timeline, without reversed colors.
    const ribbon = await ui.find({ key: 'phases' })
    const line = treeText(ribbon)
    expect(line.length).toBe(100)
    expect(line).toMatch(/^explore ─+→ implement ─+→ verify ─+┤$/)
    expect(line.indexOf('implement')).toBe(13)
    expect(line.indexOf('verify')).toBe(74)
    expect(kids(ribbon)[0]?.props?.['backgroundColor']).toBeUndefined()

    // Issues keep their severity and inset even when the full advice wraps.
    expect(await ui.find({ type: 'Text', text: /Edit loop on hooks\/lib\/state\.ts/ })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: /steps 140, 142, 144/ })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: /Edit: hooks\/lib\/state\.ts/ })).toBeDefined()
    expect((await ui.find({ key: 'issue-body:0' }))?.props.paddingLeft).toBe(2)
    const advice = await ui.find({ type: 'Text', text: /^Run the test after each edit/ })
    expect(advice?.props.wrap).toBe('wrap')
    expect(advice?.props.dimColor).not.toBe(true)
    expect(await ui.find({ type: 'Text', text: /^× 2\. claude plugin/ })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: /^✓ Tool success/ })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: /^! context/ })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: /Compaction at 62%/ })).toBeUndefined()

    // Warnings in the warning colour.
    expect((await ui.find({ type: 'Text', text: /skipped sub-agent log/ }))?.props['color']).toBe('warning')

    // A Markdown table to the limit, the rest counted.
    const table = await ui.find({ type: 'Markdown' })
    expect(table?.text).toContain('| Agent | Steps | Tokens |')
    expect(table?.text).toContain('| main | 262 | 4,120,000 |')
    expect(table?.text).not.toContain('Builder check')
    expect(await ui.find({ type: 'Text', text: /1 more/ })).toBeDefined()

    const dim = await ui.find({ type: 'Text', text: /equivalent:/ })
    expect(dim?.text).toBe('equivalent: /obs pane · /obs dashboard')
    expect(dim?.props['dimColor']).toBe(true)

    await ui.unmount()
  }
})

test('seriesOf draws the three series the card and the pane share, in order', async ($, on) => {
  on('ui.render', { component: 'Pane', requestId: 'widgets-probe' }, ($, e) => {
    const els = $.ui.resolve(e)
    return <els.Box flexDirection="column">{seriesOf({ els, surface: e.surface, snap: SNAPSHOT, columns: e.props.bodyColumns })}</els.Box>
  })

  for (const surface of SURFACES) {
    const ui = await $.ui.mount({ ...pane(56), surface })
    // The labels, in order, each the dim line over its series; the markers named from the snapshot.
    const labels = (await ui.findAll({ type: 'Text', text: /^(tokens per step|step seconds|context occupancy)/ })).map(t => t.text)
    expect(labels).toEqual([surface === 'terminal' ? 'tokens per step' : 'tokens per step · total', 'step seconds', 'context occupancy'])
    expect(await ui.find({ type: 'Text', text: 'outliers at steps 97, 233' })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: 'compactions at turns 209' })).toBeDefined()
    if (surface === 'terminal') {
      for (const [name, color] of [['fresh', '#3779db'], ['cache', '#12865d'], ['write', '#c65e28'], ['out', '#9654dd']] as const) {
        expect((await ui.find({ type: 'Text', text: `■ ${name}` }))?.props['color']).toBe(color)
      }
      // Three Rasters at the given columns, keyed as both renderers address them.
      expect((await ui.find({ key: 'tokens' }))?.props).toMatchObject({ columns: 56, rows: 4 })
      expect((await ui.find({ key: 'durations' }))?.props).toMatchObject({ columns: 56, rows: 4 })
      expect((await ui.find({ key: 'context' }))?.props).toMatchObject({ columns: 56, rows: 4 })
      expect(await ui.findAll({ type: 'Raster' })).toHaveLength(3)
    } else {
      // A total line gets no per-segment legend.
      expect(await ui.find({ type: 'Text', text: /^■/ })).toBeUndefined()
      expect(await ui.findAll({ type: 'Raster' })).toHaveLength(0)
      const glyphs = await ui.findAll({ type: 'Text', text: /^[▁▂▃▄▅▆▇█—]{20,}$/ })
      expect(glyphs).toHaveLength(3)
      expect(glyphs.map(g => g.props['color'])).toEqual(['success', 'warning', 'permission'])
    }
    await ui.unmount()
  }
})

test('seriesOf scales context by capacity and keeps token peaks visible even for subpixel components', async ($, on) => {
  const snap = { ...SNAPSHOT, context: { ...SNAPSHOT.context, window: 1000 }, series: { ...SNAPSHOT.series,
    context: { turns: [1], occupancy: [120], compactions: [] },
    tokens: { steps: [1], fresh: [10], cache_read: [20000], cache_write: [19], output: [17] },
  } }
  on('ui.render', { component: 'Pane', requestId: 'widgets-probe' }, ($, e) => {
    const els = $.ui.resolve(e)
    return <els.Box flexDirection="column">{seriesOf({ els, surface: e.surface, snap, columns: 1 })}</els.Box>
  })
  const ui = await $.ui.mount({ ...pane(56), surface: 'terminal' })
  expect((await ui.find({ key: 'context' }))?.props['cells']).toBe(encodeCells([
    ...[0, 1, 2].map(() => ({ cp: 0x20, fg: DEFAULT_COLOR, bg: DEFAULT_COLOR })),
    { cp: 0x2584, fg: 0xc64786, bg: DEFAULT_COLOR },
  ]))
  for (const text of ['Peak 12% of 1k', 'Peak 20k tokens', 'Channel peaks', '10', '20k', '19', '17']) expect(await ui.find({ type: 'Text', text })).toBeDefined()
  await ui.unmount()
  const desktop = await $.ui.mount({ ...pane(56), surface: 'desktop' })
  expect((await desktop.find({ type: 'Text', text: '▁' }))?.props['color']).toBe('permission')
  await desktop.unmount()
})

test('series distinguish a measured zero from missing samples and an unknown context capacity', async ($, on) => {
  const snap = { ...SNAPSHOT, context: { ...SNAPSHOT.context, window: null }, series: {
    tokens: { steps: [1], fresh: [10], cache_read: [null], cache_write: [0], output: [0] },
    durations: { steps: [1], seconds: [0], outliers: [] },
    context: { turns: [1], occupancy: [500], compactions: [] },
  } }
  on('ui.render', { component: 'Pane', requestId: 'widgets-probe' }, ($, e) => {
    const els = $.ui.resolve(e)
    return <els.Box flexDirection="column">{seriesOf({ els, surface: e.surface, snap, columns: 20 })}</els.Box>
  })
  for (const surface of SURFACES) {
    const ui = await $.ui.mount({ ...pane(56), surface })
    for (const text of ['Peak — tokens', 'Peak 0.0s', 'context tokens · relative', 'Peak 500 tokens']) {
      expect(await ui.find({ type: 'Text', text })).toBeDefined()
    }
    await ui.unmount()
  }
})

test('below 72 columns the KPIs separate values from supporting detail', async ($, on) => {
  on('ui.render', { component: 'Pane', requestId: 'widgets-probe' }, ($, e) => probe($.ui.resolve(e), e.surface, e.props.bodyColumns))
  const ui = await $.ui.mount({ ...pane(60), surface: 'terminal' })
  expect((await ui.find({ type: 'Text', text: /Cache read/ }))?.text).toMatch(/^Cache read\s+95%$/)
  expect((await ui.find({ type: 'Text', text: /^113k written$/ }))?.props['dimColor']).toBe(true)
  expect(await ui.findAll({ type: 'Raster' })).toHaveLength(3)
  await ui.unmount()
})

test('wide data uses wrapping records in narrow panes without losing fields or cell text', async ($, on) => {
  const path = '/workspace/a very long directory/component | name/source.ts'
  const rows = [{ file: path, reads: 123, detail: 'first line second line', missing: null }]
  on('ui.render', { component: 'Pane', requestId: 'widgets-probe' }, ($, e) => MdTable({
    els: $.ui.resolve(e), rows, columns: ['file', 'reads', 'detail', 'missing'], limit: 5, width: e.props.bodyColumns,
  }))
  for (const surface of SURFACES) {
    for (const columns of [32, 56, 80]) {
      const ui = await $.ui.mount({ ...pane(columns), surface })
      expect(await ui.find({ type: 'Markdown' })).toBeUndefined()
      expect(await ui.find({ type: 'Text', text: `1. File: ${path}` })).toBeDefined()
      expect(await ui.find({ type: 'Text', text: 'Reads: 123' })).toBeDefined()
      expect((await ui.find({ type: 'Text', text: 'detail: first line second line' }))?.props['wrap']).toBe('wrap')
      expect(await ui.find({ type: 'Text', text: 'missing: —' })).toBeDefined()
      await ui.unmount()
    }
    const wide = await $.ui.mount({ ...pane(200), surface })
    expect((await wide.find({ type: 'Markdown' }))?.text).toContain('component \\| name/source.ts')
    expect(await wide.find({ key: 'records' })).toBeUndefined()
    await wide.unmount()
  }
})

test('table selection accounts for separator width and preserves Unicode and multiline cells', async ($, on) => {
  on('ui.render', { component: 'Pane', requestId: 'widgets-probe' }, ($, e) => {
    const rows = e.props.bodyColumns === 10 ? [{ a: '', b: '' }] : [{ a: '中文路径/界面.ts', b: 'first\nsecond' }]
    return MdTable({ els: $.ui.resolve(e), rows, columns: ['a', 'b'], limit: 5, width: e.props.bodyColumns })
  })
  for (const columns of [10, 32, 200]) {
    const ui = await $.ui.mount({ ...pane(columns), surface: 'terminal' })
    expect(await ui.find({ type: 'Markdown' })).toBeUndefined()
    if (columns === 10) expect(await ui.find({ type: 'Text', text: '1. a: —' })).toBeDefined()
    else {
      expect(await ui.find({ type: 'Text', text: '1. a: 中文路径/界面.ts' })).toBeDefined()
      expect((await ui.find({ type: 'Text', text: 'b: first\nsecond' }))?.props['wrap']).toBe('wrap')
    }
    await ui.unmount()
  }
})

test('expanding Agents keeps labels, formatted values and unknown fields consistent', async ($, on) => {
  on('ui.render', { component: 'Pane', requestId: 'widgets-probe' }, ($, e) => MdTable({
    els: $.ui.resolve(e), rows: SNAPSHOT.agents,
    columns: ['label', 'type', 'steps', 'tokens', 'tool_calls', 'errors', 'duration_s', 'cache_pct'],
    limit: 5, width: e.props.bodyColumns,
  }))
  for (const surface of SURFACES) {
    const dock = await $.ui.mount({ ...pane(56), surface })
    for (const text of ['1. Agent: main', 'Type: —', 'Tokens: 4,120,000', 'Tool calls: 160', 'Duration: 52m02s', 'Cache: 94%']) {
      expect(await dock.find({ type: 'Text', text })).toBeDefined()
    }
    await dock.unmount()
    const wide = await $.ui.mount({ ...pane(140), surface })
    const table = (await wide.find({ type: 'Markdown' }))?.text
    expect(table).toContain('| Agent | Type | Steps | Tokens | Tool calls | Errors | Duration | Cache |')
    expect(table).toContain('| main | — | 262 | 4,120,000 | 160 | 6 | 52m02s | 94% |')
    expect(table).toContain('| Builder check | general-purpose | 49 | 692,330 | 36 | 1 | 6m52s | 91% |')
    await wide.unmount()
  }
})

test('a table must fit the formatted values including thousands separators', async ($, on) => {
  on('ui.render', { component: 'Pane', requestId: 'widgets-probe' }, ($, e) => MdTable({
    els: $.ui.resolve(e), rows: [{ tokens: 4120000 }], columns: ['tokens'], limit: 1, width: e.props.bodyColumns,
  }))
  const dock = await $.ui.mount({ ...pane(12), surface: 'terminal' })
  expect(await dock.find({ type: 'Text', text: '1. Tokens: 4,120,000' })).toBeDefined()
  await dock.unmount()
  const wide = await $.ui.mount({ ...pane(13), surface: 'terminal' })
  expect((await wide.find({ type: 'Markdown' }))?.text).toContain('| 4,120,000 |')
  await wide.unmount()
})

test('narrow diagnostic records use readable numeric units and preserve every field', async ($, on) => {
  on('ui.render', { component: 'Pane', requestId: 'widgets-probe' }, ($, e) => MdTable({
    els: $.ui.resolve(e), rows: [{ label: 'Builder', steps: 1234, tokens: 4120000, tool_calls: 90, duration_s: 95, cache_pct: 94.5, errors: 0 }],
    columns: ['label', 'steps', 'tokens', 'tool_calls', 'duration_s', 'cache_pct', 'errors'], limit: 5, width: e.props.bodyColumns,
  }))
  for (const columns of [24, 32, 56]) {
    const ui = await $.ui.mount({ ...pane(columns), surface: 'terminal' })
    for (const text of ['1. Agent: Builder', 'Steps: 1,234', 'Tokens: 4,120,000', 'Tool calls: 90', 'Duration: 1m35s', 'Cache: 95%', 'Errors: 0']) {
      expect(await ui.find({ type: 'Text', text })).toBeDefined()
    }
    expect(await ui.find({ type: 'Markdown' })).toBeUndefined()
    await ui.unmount()
  }
})

test('the KPI tiles and the phase ribbon fit their columns at every breakpoint', async ($, on) => {
  on('ui.render', { component: 'Pane', requestId: 'widgets-probe' }, ($, e) => probe($.ui.resolve(e), e.surface, e.props.bodyColumns))
  const labels = ['Steps', 'Agents', 'Tokens', 'Cache read', 'Tools', 'Elapsed', 'Cost', 'Context']
  for (const columns of [72, 80, 99, 100, 132, 200]) {
    const ui = await $.ui.mount({ ...pane(columns), surface: 'terminal' })
    const kpis = await ui.find({ key: 'kpis' })
    const rows = kpiRowCells(kpis)
    for (const w of rows) expect(w).toBeLessThanOrEqual(columns)
    // Wide enough for every tile (125 cells plus seven gaps of 3), the tiles are one row; narrower, they wrap,
    // and tightly: a row ends only where the next tile would not have fit.
    expect(rows.length).toBe(columns >= 146 ? 1 : rows.length)
    const rowTiles = kids(kpis).map(row => kids(row).map(tileCells))
    rowTiles.forEach((tiles, i) => {
      const next = rowTiles[i + 1]?.[0]
      if (next !== undefined) expect((rows[i] ?? 0) + 3 + next).toBeGreaterThan(columns)
    })
    // Every tile is drawn once, in order.
    expect(kids(kpis).flatMap(row => kids(row).map(tile => textOf(kids(tile)[0] ?? {})))).toEqual(labels)
    // Use the whole scale when labels fit. Otherwise show a readable sequence.
    const line = treeText(await ui.find({ key: 'phases' }))
    expect(line.length).toBeLessThanOrEqual(columns)
    if (columns === 72) expect(line).toBe('explore → implement → verify')
    else {
      expect(line.length).toBe(columns)
      expect(line).toMatch(/^explore ─*→ implement ─+→ verify ─+┤$/)
    }
    await ui.unmount()
  }
})

test('the phase ribbon leaves blank cells where no phase is, and never exceeds its columns', async ($, on) => {
  on('ui.render', { component: 'Pane', requestId: 'widgets-probe' }, ($, e) => {
    const els = $.ui.resolve(e)
    const { Box } = els
    return (
      <Box flexDirection="column">
        {PhaseRibbon({ els, phases: [{ name: 'plan', start: 10, end: 40 }, { name: 'build', start: 60, end: 100 }], total: 100, columns: 50 })}
      </Box>
    )
  })
  const ui = await $.ui.mount({ ...pane(50), surface: 'desktop' })
  const ribbon = await ui.find({ key: 'phases' })
  const line = treeText(ribbon)
  expect(line.length).toBe(50)
  expect(line.indexOf('plan')).toBe(5)
  expect(line.indexOf('build')).toBe(30)
  expect(line.slice(21, 30)).toBe(' '.repeat(9))
  await ui.unmount()
})

test('the compact phase line leaves names legible at 56 columns, including wide glyphs', async ($, on) => {
  const phases = [{ name: 'verify', start: 50, end: 99 }, { name: '分析', start: 0, end: 49 }]
  on('ui.render', { component: 'Pane', requestId: 'widgets-probe' }, ($, e) => PhaseRibbon({
    els: $.ui.resolve(e), phases, total: 100, columns: e.props.bodyColumns, compact: true,
  }))
  const ui = await $.ui.mount({ ...pane(56), surface: 'terminal' })
  // The plot gets 49 columns after its label. The first phase gets 24 cells,
  // four for its name, three for the separator and seventeen for the line.
  expect(treeText(await ui.find({ key: 'phases' }))).toBe('Phases 分析 ' + '─'.repeat(17) + '→ verify')
  await ui.unmount()
})

test('more phases than cells and more than 256 agents stay inside native render limits', async ($, on) => {
  const phases = Array.from({ length: 600 }, (_, i) => ({ name: `phase ${i}`, start: i, end: i }))
  const lanes = Array.from({ length: 300 }, (_, i) => ({ id: String(i), label: `agent ${i}`, segments: [{ start: 0, end: 599 }] }))
  on('ui.render', { component: 'Pane', requestId: 'widgets-probe' }, ($, e) => {
    const els = $.ui.resolve(e)
    const { Box } = els
    return <Box flexDirection="column">
      {PhaseRibbon({ els, phases, total: 600, columns: e.props.bodyColumns })}
      {Swimlane({ els, surface: e.surface, lanes, total: 600, columns: e.props.bodyColumns })}
      {IssuesList({ els, issues: SNAPSHOT.issues, limit: 1, total: 37 })}
    </Box>
  })
  for (const columns of [1, 5, 80, 512]) {
    const ui = await $.ui.mount({ ...pane(columns), surface: 'terminal' })
    const line = treeText(await ui.find({ key: 'phases' }))
    expect(line.length).toBeLessThanOrEqual(columns)
    if (columns >= 80) expect(line).toMatch(/^… → .* → phase 599$/)
    const raster = await ui.find({ key: 'swimlane' })
    expect(raster?.props['rows']).toBe(256)
    expect(raster?.props['columns']).toBeLessThanOrEqual(columns)
    expect(await ui.find({ type: 'Text', text: '… 44 more agent lanes' })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: '… 36 more' })).toBeDefined()
    await ui.unmount()
  }
})

test('status colours, cache efficiency and the empty cases', async ($, on) => {
  expect(statusColor('ok')).toBe('success')
  expect(statusColor('good')).toBe('success')
  expect(statusColor('warn')).toBe('warning')
  expect(statusColor('bad')).toBe('error')
  expect(statusColor('error')).toBe('error')
  expect(statusColor('unknown')).toBeUndefined()
  expect(Math.round((cacheEfficiency(SNAPSHOT.tokens) ?? 0) * 10) / 10).toBe(95.1)
  expect(cacheEfficiency({ ...SNAPSHOT.tokens, input: 0, cache_read: 0, cache_write: 0 })).toBe(null)

  on('ui.render', { component: 'Pane', requestId: 'widgets-probe' }, ($, e) => {
    const els = $.ui.resolve(e)
    const { Box } = els
    return (
      <Box flexDirection="column">
        {WarningsLine({ els, warnings: [] })}
        {IssuesList({ els, issues: [], limit: 3 })}
        {ToolBars({ els, byTool: [], width: 40 })}
        {MdTable({ els, rows: [], columns: ['a'], limit: 5 })}
      </Box>
    )
  })
  const ui = await $.ui.mount({ ...pane(80), surface: 'desktop' })
  expect(await ui.findAll({ type: 'Text', text: /warning/i })).toHaveLength(0)
  expect(await ui.find({ type: 'Text', text: 'No observed issues.' })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /No tool calls/ })).toBeDefined()
  expect(await ui.find({ type: 'Markdown' })).toBeUndefined()
  expect(await ui.find({ type: 'Text', text: /No rows/ })).toBeDefined()
  await ui.unmount()
})
