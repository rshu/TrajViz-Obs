import { beforeAll, expect, test } from 'bun:test'
import { build } from 'esbuild'
import { runInNewContext } from 'node:vm'
import { SNAPSHOT } from '../../hooks/testdata/snapshot.js'
import { PARTIAL_SNAPSHOT } from '../../hooks/testdata/quality.js'
import type { ChartHover, PaneDetails } from '../src/rune/pane.js'
import type { Snapshot } from '../src/types.js'

type Shape = { kind: string; from?: number[]; to?: number[]; rect?: number[]; center?: number[]; fill?: string; color?: string }
type Widget = {
  kind: string; key?: string; children?: Widget[]; text?: string; cols?: number; color?: string; variant?: string
  title?: string; label?: string; badge?: string; open?: boolean; wrap?: boolean; selectable?: boolean
  onToggle?(event: { open: boolean }): void
  onPress?(): void
  onPointerDown?(event: { nx: number }): void
  onPointerMove?(event: { nx: number }): void
  onPointerUp?(event: { nx: number }): void
  onHover?(event: { entered: boolean }): void
  shapes?: Shape[]
}
type Options = {
  lang?: 'en' | 'zh-CN'; width: number; errorsOnly: boolean; toggleErrors(): void; live: boolean; busy: boolean; run(command: string): void
  details?: PaneDetails; setDetails(change: PaneDetails): void
  hover?: ChartHover; setHover?(hover?: ChartHover): void
}
let renderPane: (snap: Snapshot, tab: number, options: Options) => Widget[]

// Load the ES2021 window code with a recording UI. No process-wide module mocks
// that could replace the other Desktop host's SDK during the same test run.
beforeAll(async () => {
  const result = await build({ entryPoints: [import.meta.dir + '/../src/rune/pane.ts'], bundle: true,
    write: false, format: 'cjs', target: 'es2021', external: ['@opencode/ui'] })
  const ui = {
    text: (text: string, props: object) => ({ kind: 'text', text, ...props }),
    ...Object.fromEntries(['canvas', 'row', 'col', 'box', 'button', 'collapsible'].map(kind => [kind,
      (props: object, children?: Widget[]) => ({ kind, ...props, children })])),
  }
  const module = { exports: {} as { renderPane: typeof renderPane } }
  runInNewContext(result.outputFiles[0]!.text, { module, require(id: string) {
    if (id !== '@opencode/ui') throw Error('Unexpected window dependency ' + id)
    return ui
  } })
  renderPane = module.exports.renderPane
})

function pane(tab: number, snap = structuredClone(SNAPSHOT), options: Partial<Options> = {}) {
  const commands: string[] = []
  const nodes: Widget[] = []
  function visit(widget: Widget) {
    nodes.push(widget)
    widget.children?.forEach(visit)
  }
  renderPane(snap, tab, { live: true, width: 360, busy: false, errorsOnly: false,
    run(args) { commands.push(args) }, toggleErrors() { commands.push('toggle') }, setDetails() {}, ...options }).forEach(visit)
  return {
    commands, nodes, text: nodes.map(n => n.text).filter(Boolean).join('\n'),
    disclosures: nodes.filter(n => n.kind === 'collapsible'),
    canvas: nodes.filter(n => n.kind === 'canvas'),
    press: (text: string) => nodes.find(n => n.kind === 'button' && n.text === text)!.onPress!(),
  }
}

test('the Rune Patterns pane opens cited steps in the viewed session', () => {
  const snap = structuredClone(SNAPSHOT)
  snap.patterns.insights = [
    { title: 'Repeated searches', evidence: '3 attempts.', action: 'Narrow the search.', steps: [0, 142] },
  ]
  const view = pane(3, snap, { live: false, width: 300 })
  expect(view.text).toContain('1. Repeated searches')
  expect(view.text).toContain('→ Narrow the search.')
  expect(view.text).not.toContain('Tool sequences')
  view.press('Step 0')
  view.press('Step 142')
  expect(view.commands).toEqual(['step 0', 'step 142'])
})

test('Health counts are readable without hover and opening reveals evidence, including unrated checks', () => {
  const details: PaneDetails = {}
  const options = { width: 210, details, setDetails: (change: PaneDetails) => Object.assign(details, change) }
  const summary = pane(0, SNAPSHOT, options)
  expect(summary.disclosures[0]).toMatchObject({ title: 'Health', open: false })
  expect(summary.text).toContain('! 2 warnings')
  expect(summary.text).toContain('✓ 2 good')
  expect(summary.text).not.toContain(SNAPSHOT.health[0]!.detail)
  summary.disclosures[0]!.onToggle!({ open: true })
  const full = pane(0, SNAPSHOT, options)
  expect(full.text).toContain('Tool success 96.4% · ✓ Good')
  expect(full.text).toContain('Context 71.2%')
  const stale = pane(0, { ...SNAPSHOT, tools: { ...SNAPSHOT.tools, unknown: 1 } }, options)
  expect(stale.text).toContain('Tool success · — Unavailable')
  expect(stale.text).not.toContain('96.4% success')
  expect(full.text).toContain(SNAPSHOT.health[0]!.detail)
  const partial = pane(0, PARTIAL_SNAPSHOT, options)
  expect(partial.text).toContain('Tool success · — Unavailable')
  expect(partial.text).toContain('One outcome was not recorded')
  expect(partial.text).not.toMatch(/N\/A|✓ Good/)
  partial.disclosures[0]!.onToggle!({ open: false })
  expect(pane(0, PARTIAL_SNAPSHOT, options).text).toContain('— 2 unrated')
  expect(pane(0, { ...SNAPSHOT, health: [] }).disclosures).toHaveLength(0)
})

test('issue titles wrap at narrow widths and only the expanded finding exposes actions', () => {
  const snap = structuredClone(SNAPSHOT)
  const [first, second] = snap.issues
  first!.steps = [0, 0, 3]
  const view = pane(2, snap, { width: 210 })
  expect(view.disclosures[0]!.badge).toBe('2 steps')
  expect(view.nodes.filter(n => n.text === 'Step 0')).toHaveLength(1)
  expect(view.disclosures.map(n => n.open)).toEqual([true, false, false])
  expect(view.disclosures[1]!.label).toContain(second!.title)
  expect(view.nodes.find(n => n.text?.includes(second!.title))).toMatchObject({ wrap: true })
  expect(view.nodes.find(n => n.text === first!.evidence)).toMatchObject({ wrap: true, selectable: true })
  expect(view.text).not.toContain(second!.evidence)
  expect(view.nodes.filter(n => n.text === 'Ask AI')).toHaveLength(1)
  expect(pane(2, snap, { details: { issue: null } }).text).not.toContain('Ask AI')
})

test('parallel calls with the same title have independent actions across count changes', () => {
  const snap = structuredClone(SNAPSHOT)
  const issue = { ...snap.issues[0]!, title: 'Empty searches (2×)', steps: [8], evidence: 'Search', detail: 'a' }
  snap.issues = [issue, { ...issue, detail: 'b', auto_fix_id: 12 }, { ...issue }]
  const details: PaneDetails = {}
  const current = () => pane(2, snap, { details, setDetails: change => Object.assign(details, change) })
  current().disclosures[2]!.onToggle!({ open: true })
  expect(current().disclosures.map(d => d.open)).toEqual([false, false, true])
  current().disclosures[1]!.onToggle!({ open: true })
  snap.issues[1]!.title = 'Empty searches (3×)'
  snap.issues.unshift(snap.issues.pop()!)
  const refreshed = current()
  expect(refreshed.disclosures.map(d => d.open)).toEqual([false, false, true])
  refreshed.press('Preview fix')
  expect(refreshed.commands).toEqual(['auto_fix --issue 12'])
  snap.issues.pop()
  expect(current().disclosures.some(d => d.open)).toBe(false)
})

test.each([
  ['tool_errors', 'Test failure (1×)', 'recovered_error', 'Test failure (1×)'],
  ['system_error', 'System error: Read (4×)', 'system_error', 'Frequent system errors: Read (5×)'],
])('Watch keeps %s details open as the diagnosis changes', (category, title, updatedCategory, updatedTitle) => {
  const snap = structuredClone(SNAPSHOT)
  const finding = { ...snap.issues[0]!, category, title }
  snap.issues = [snap.issues[1]!, finding]
  const details: PaneDetails = {}
  const current = () => pane(2, snap, { details, setDetails: change => Object.assign(details, change) })
  current().disclosures[1]!.onToggle!({ open: true })
  Object.assign(finding, { category: updatedCategory, title: updatedTitle, suggestion: 'Updated diagnosis' })
  const refreshed = current()
  expect(refreshed.disclosures.map(d => d.open)).toEqual([false, true])
  expect(refreshed.text).toContain('Updated diagnosis')
})

test('Watch keeps a growing search streak open and uses its new citations and approval ID', () => {
  const snap = structuredClone(SNAPSHOT)
  const streak = {
    ...snap.issues[0]!, kind: 'antipattern', category: 'fruitless', title: 'Fruitless search streaks (1×)',
    steps: [8, 9, 10], detail: '3 wasted steps — steps 8-10 (3)', evidence: 'Grep: src', issue_id: 2, auto_fix_id: 2,
  }
  snap.issues = [snap.issues[1]!, streak]
  const details: PaneDetails = {}
  const current = () => pane(2, snap, { details, setDetails: change => Object.assign(details, change) })
  current().disclosures[1]!.onToggle!({ open: true })
  const updated = { ...streak, steps: [...streak.steps, 11], detail: '4 wasted steps — steps 8-11 (4)',
    issue_id: 1, auto_fix_id: 1 }
  snap.issues = [updated, snap.issues[0]!]
  const refreshed = current()
  expect(refreshed.disclosures.map(d => d.open)).toEqual([true, false])
  expect(refreshed.text).toContain(updated.detail)
  expect(refreshed.text).not.toContain(streak.detail)
  refreshed.press('Step 11')
  refreshed.press('Preview fix')
  expect(refreshed.commands).toEqual(['step 11', 'auto_fix --issue 1'])
})

test.each([
  ['blind_retry', 'Blind retry of failed Read call', '2 of 2 identical attempts failed — src/a',
    '3 of 3 identical attempts failed — src/a'],
  ['redundant_reread', 'Re-read an unchanged file', 'src/a re-read 2× with no write or compaction in between (steps 8, 9)',
    'src/a re-read 3× with no write or compaction in between (steps 8, 9, 11)'],
  ['redundant_reread', 'Re-read an unchanged file',
    'src/' + 'a/'.repeat(220) + ' re-read 2× with no write or compaction in between (steps 8, 9, …',
    'src/' + 'a/'.repeat(220) + ' re-read 3× with no write or compaction in between (steps 8, 9, 11, …'],
])('Watch distinguishes parallel %s findings when their counts and order change', (category, title, before, after) => {
  const snap = structuredClone(SNAPSHOT)
  const finding = { ...snap.issues[0]!, kind: 'antipattern', category, title: title + ' (2×)',
    steps: [8, 9], evidence: 'Read', detail: before }
  snap.issues = [{ ...finding, detail: before.replace('src/a', 'src/b') }, finding]
  const details: PaneDetails = {}
  const current = () => pane(2, snap, { details, setDetails: change => Object.assign(details, change) })
  const initial = current()
  const chosenKey = initial.disclosures[1]!.key
  expect(chosenKey).toMatch(/^obs-issue-[a-z0-9]+-[a-z0-9]+-details$/)
  expect(chosenKey).not.toBe(initial.disclosures[0]!.key)
  initial.disclosures[1]!.onToggle!({ open: true })
  snap.issues = [{ ...finding, title: title + ' (3×)', steps: [8, 9, 11], detail: after }, snap.issues[0]!]
  const refreshed = current()
  expect(refreshed.disclosures.map(d => d.open)).toEqual([true, false])
  expect(refreshed.disclosures[0]!.key).toBe(chosenKey)
  expect(refreshed.text).toContain(after)
  expect(refreshed.text).not.toContain('src/b')
})

test('the Rune overview fits docked and expanded widths, and gives the verdict and top issue priority', () => {
  const snap = structuredClone(SNAPSHOT)
  snap.auto_fix_comparison = { status: 'improved', summary: 'Flagged steps 5 → 2' }
  for (const [width, columns] of [[210, 1], [310, 2], [820, 4]] as const) {
    const view = pane(0, snap, { width })
    expect(view.nodes.find(node => node.cols)?.cols).toBe(columns)
    expect(view.canvas).toHaveLength(3)
    let position = -1
    for (const word of ['Before and after', '✓ Flagged steps', 'Top issue', 'Not reported', 'Tokens per step', 'Step time', 'Context occupancy', 'Notes']) {
      expect(view.text.indexOf(word)).toBeGreaterThan(position)
      position = view.text.indexOf(word)
    }
  }
  snap.engine_usage = { cost: { usd: 0, source: 'provider' } }
  expect(pane(0, snap).text).toContain('$0.00')
})

test('issue buttons use cited steps, the matched approval ID and a read-only analysis command', () => {
  const snap = structuredClone(SNAPSHOT)
  snap.issues = [{ ...snap.issues[0]!, title: '--new title', issue_id: 37, auto_fix_id: 37, steps: [0, 5] }]
  const active = pane(2, snap)
  for (const title of ['Step 0', 'Step 5', 'Preview fix', 'Ask AI', 'Export JSON']) active.press(title)
  expect(active.commands).toEqual(['step 0', 'step 5', 'auto_fix --issue 37',
    expect.stringMatching(/^analyze --once -- Explain issue #37 at step 0 .*"--new title"$/), 'issue_export'])
  for (const view of [pane(0, snap, { live: false }), pane(2, snap, { live: false })]) {
    expect(view.text).not.toMatch(/\[auto-fix\]|Preview fix/)
    expect(view.text).toContain('#37')
  }
})

test('context uses the true window, skips empty prompts, breaks on unknown data, and opens the measured step', () => {
  const snap = structuredClone(SNAPSHOT)
  snap.context.window = 100
  snap.timeline = []
  snap.swimlane = { total_steps: 5, lanes: [] }
  snap.series = { tokens: { steps: [], fresh: [], cache_read: [], cache_write: [], output: [] },
    durations: { steps: [], seconds: [], outliers: [] },
    context: { turns: [0, 2, 3, 4], occupancy: [7, 10, null, 12], compactions: [] } }
  const view = pane(5, snap)
  const chart = view.canvas[0]!
  const dots = chart.shapes!.filter(shape => shape.kind === 'circle')
  expect(dots).toHaveLength(3)
  expect(dots[2]!.center![1]).toBeGreaterThan(54)
  const lines = chart.shapes!.filter(shape => shape.kind === 'line' && shape.from![1] !== shape.to![1])
  expect(lines).toEqual([expect.objectContaining({ from: dots[0]!.center, to: dots[1]!.center })])
  // Click triggers on pointer-up when pointer did not drag; drag is ignored.
  for (const nx of [0, 0.3, 0.5, 1]) {
    chart.onPointerDown!({ nx })
    chart.onPointerUp!({ nx })
  }
  expect(view.commands).toEqual(['step 0', 'step 2', 'step 4'])
  chart.onPointerDown!({ nx: 0.0 })
  chart.onPointerUp!({ nx: 0.3 })
  expect(view.commands).toEqual(['step 0', 'step 2', 'step 4'])
  // Hover updates readout + crosshair and clears on pointer exit.
  let hover: ChartHover | undefined
  const hoveredView = pane(5, snap, { hover, setHover: next => { hover = next } })
  hoveredView.canvas[0]!.onPointerMove!({ nx: 0.45 })
  expect(hover).toEqual({ kind: 'context', index: 2 })
  const withReadout = pane(5, snap, { hover, setHover: next => { hover = next } })
  expect(withReadout.text).toContain('Step 2 · 10% context')
  withReadout.canvas[0]!.onHover!({ entered: false })
  expect(hover).toBeUndefined()
  snap.context.window = null
  expect(pane(5, snap).canvas).toHaveLength(0)
})

test('Export JSON is hidden when there are zero issues and Tool calls shows its color legend', () => {
  const emptySnap = { ...structuredClone(SNAPSHOT), issues: [], counts: { ...SNAPSHOT.counts, issues: 0 } }
  const emptyIssues = pane(2, emptySnap)
  expect(emptyIssues.text).not.toContain('Export JSON')
  const tools = pane(1, structuredClone(SNAPSHOT))
  expect(tools.text).toContain('Succeeded')
  expect(tools.text).toContain('Failed')
  expect(tools.text).toContain('Unknown')
})

test('tool bars allocate separate widths to failures and unknowns, and ranking actions open the full view', () => {
  const snap = structuredClone(SNAPSHOT)
  snap.tools.by_tool = [{ tool: 'read', calls: 10, errors: 2, unknown: 3 }]
  const tools = pane(1, snap)
  expect(tools.canvas[0]!.shapes!.map(shape => [shape.fill, shape.rect![2]])).toEqual([
    ['status-success', 50], ['status-danger', 20], ['icon-weak', 30],
  ])
  tools.press('Full ranking')
  expect(tools.commands).toEqual(['view tool_usage'])
  const agents = pane(4, snap)
  agents.press('Full activity')
  expect(agents.commands).toEqual(['view agent_swimlane'])
  expect(pane(3, snap).text).not.toContain('cluster_label')
})

test('timeline preserves real step IDs and separates the error filter from preview text', () => {
  const snap = structuredClone(SNAPSHOT)
  const first = snap.timeline[0]!
  first.errors = 1
  first.preview = '#9999 misleading preview'
  first.turn = 1
  const all = pane(6, snap)
  all.press('Errors only')
  all.press('Full timeline')
  expect(all.commands).toEqual(['toggle', 'timeline'])
  const errors = pane(6, snap, { errorsOnly: true })
  expect(errors.text).toContain('── Turn 1 ──')
  for (const n of errors.nodes) if (n.kind === 'col' && n.onPress) n.onPress()
  expect(errors.commands).toContain('step ' + first.step)
  expect(errors.commands).not.toContain('step 9999')
})

test('Rune opens the first unresolved finding, links its own source step and preserves action IDs', () => {
  const snap = structuredClone(SNAPSHOT)
  Object.assign(snap.issues[0]!, { kind: 'error', category: 'recovered_error', issue_id: 7 })
  Object.assign(snap.issues[1]!, {
    kind: 'antipattern', category: 'bash_read', title: 'Shell read', title_zh: '命令行读取',
    issue_id: 18, auto_fix_id: 18, steps: [0, 1], suggestion_zh: '请按行读取。',
  })
  const main = pane(0, snap)
  expect(main.text).toContain('! #18 [auto-fix] Shell read')
  expect(main.text).not.toContain('#7 ')
  expect(main.nodes.find(n => n.text === 'Step 0')?.variant).toBe('primary')
  main.press('Step 0')
  main.press('Preview fix')
  main.press('Ask AI')
  expect(main.commands).toEqual(['step 0', 'auto_fix --issue 18', expect.stringContaining('Explain issue #18 at step 0')])
  const issues = pane(2, snap, { lang: 'zh-CN', live: false })
  expect(issues.disclosures.map(item => item.open)).toEqual([false, true, false])
  expect(issues.nodes.find(n => n.text?.startsWith('✓ 已恢复 #7'))?.color).toBe('status-success')
  expect(issues.text).toContain('! #18 命令行读取')
  expect(issues.text).toContain('请按行读取。')
  expect(issues.text).not.toContain('预览修复')
  issues.press('步骤 0')
  expect(issues.commands).toEqual(['step 0'])
})

test('Rune keeps session totals neutral, labels failed calls and distinguishes activity', () => {
  const view = pane(0)
  const order = ['Session', '196', '× 7 failed · 96.4% success', 'Activity', 'Tokens per step']
  let last = -1
  for (const text of order) {
    const node = view.nodes.findIndex(n => n.text === text)
    expect(node).toBeGreaterThan(last)
    last = node
  }
  expect(view.nodes.find(n => n.text === '196')?.color).toBe('text-strong')
  expect(view.nodes.find(n => n.text?.includes('7 failed'))?.color).toBe('status-danger-strong')
})

test('Rune localizes chart hover values without changing their source step', () => {
  const snap = structuredClone(SNAPSHOT)
  snap.context.window = 100
  snap.swimlane = { total_steps: 1, lanes: [] }
  snap.series.context = { turns: [0], occupancy: [15], compactions: [0] }
  const chart = pane(5, snap, { lang: 'zh-CN', hover: { kind: 'context', index: 0 } })
  expect(chart.text).toContain('步骤 0 · 上下文 15% · 1 次压缩')
  chart.canvas[0]!.onPointerUp!({ nx: 0 })
  expect(chart.commands).toEqual(['step 0'])
})
