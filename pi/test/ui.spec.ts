import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import type { Theme, ThemeColor } from '@earendil-works/pi-coding-agent'
import { compositeTuiLine, stripTerminalSequences, visibleWidth } from '@earendil-works/pi-tui'
import { SNAPSHOT } from '../../hooks/testdata/snapshot.js'
import { fixPreviewLines, FramedComponent, ObsPane, paneMargin, TABS, renderOverview, sparkline, type PaneActions, type PaneState } from '../src/ui.js'
import type { Snapshot } from '../src/types.js'

const shades: Partial<Record<ThemeColor, string>> = { accent: '34', muted: '90', warning: '33', error: '31', success: '32', borderMuted: '90', text: '39' }
const theme = { fg: (name: ThemeColor, value: string) => `\x1b[${shades[name] ?? '39'}m${value}\x1b[0m` } as Theme
const plain = (lines: string[]): string => lines.map(stripTerminalSequences).join('\n')
const snapshot = (): Snapshot => structuredClone(SNAPSHOT)
const harness = (initial: Partial<PaneState> = {}, rows = 60) => {
  const state: PaneState = { snapshot: snapshot(), tab: 0, watch: true, ...initial }
  const calls: string[] = []
  const actions: PaneActions = {
    refresh() { calls.push('refresh') }, dashboard() { calls.push('dashboard') },
    toggleWatch() { state.watch = !state.watch; calls.push('watch') }, close() { calls.push('close') },
    changed() { calls.push('changed') }, selectTab(tab) { state.tab = tab; calls.push(`tab:${tab}`) },
  }
  const pane = new ObsPane(() => state, actions, theme, { rows: () => rows })
  return { pane, state, calls, actions }
}

const expanded = (initial: Partial<PaneState> = {}, rows = 60) => {
  const h = harness(initial, rows)
  h.pane.handleInput('f')
  return h
}

describe('Pi diagnostics presentation', () => {
  const { TERM, NO_COLOR } = process.env
  beforeAll(() => { process.env.TERM = 'xterm-256color'; delete process.env.NO_COLOR })
  afterAll(() => {
    if (TERM === undefined) delete process.env.TERM; else process.env.TERM = TERM
    if (NO_COLOR === undefined) delete process.env.NO_COLOR; else process.env.NO_COLOR = NO_COLOR
  })
  test('monochrome rendering keeps the status glyphs without the color sequences', () => {
    const snap = snapshot()
    snap.health = ['good', 'warn', 'bad', 'unknown'].map(status => ({ status, label: '5', metric: status, detail: '' }))
    process.env.NO_COLOR = '1'
    try {
      const result = expanded({ snapshot: snap }).pane.render(90).join('\n')
      expect(result).not.toContain('\x1b')
      for (const line of ['✓ Good: 5', '! Warn: 5', '× Bad: 5', '— Unknown: —']) expect(result).toContain(line)
    } finally { delete process.env.NO_COLOR }
  })

  test('newest first timeline groups turns, filters only known failures and resets scroll', () => {
    const snap = snapshot(), row = snap.timeline[0]!
    snap.timeline = [
      { ...row, turn: 7, role: 'user', category: 'user', tokens: 0, duration_s: 0 },
      { ...row, step: 307, turn: 7, tool_calls: 1, errors: null, unknown_outcomes: 1 },
    ]
    snap.timeline_history = { steps: [{ ...row, step: 14, turn: 2, errors: 1 }], omitted_errors: 0 }
    const { pane } = harness({ snapshot: snap, tab: 6 })
    const all = plain(pane.render(66))
    expect(all).toContain('── Turn 7 ──')
    expect(all.indexOf('#307')).toBeLessThan(all.indexOf('#306'))
    expect(all).toContain('#306 user\n')
    pane.handleInput('e')
    const filtered = pane.render(66)
    expect(filtered.join('\n')).toContain('\x1b[31m× #14')
    expect(plain(filtered)).not.toContain('Turn 7')
    expect(plain(filtered)).toContain('── Turn 2 ──')
    pane.handleInput('e')
    expect(plain(pane.render(66))).toBe(all)
    snap.timeline_history.steps = []
    pane.handleInput('e')
    expect(plain(pane.render(66))).toContain('No recorded errors')
  })

  test('timeline jump accepts early steps without switching tabs or submitting on Escape', () => {
    const { pane, actions, state } = harness({ tab: 6 })
    const steps: number[] = []
    actions.step = step => steps.push(step)
    for (const key of ['g', '5', '\x1b', 'g', '0']) pane.handleInput(key)
    expect(plain(pane.render(56))).toContain('Step 0_')
    pane.handleInput('\r')
    expect(state.tab).toBe(6)
    expect(steps).toEqual([0])
  })

  test('issue actions use cited steps, including zero, and disable fixes on saved sessions', () => {
    const snap = snapshot()
    snap.issues[0] = { ...snap.issues[0]!, steps: [0, 15], issue_id: 9, auto_fix_id: 9 }
    const { pane, state, actions } = harness({ snapshot: snap, tab: 2 })
    const requests: unknown[] = []
    actions.inspect = (action, issue, step) => { requests.push([action, issue.auto_fix_id, step]) }
    expect(plain(pane.render(56))).toContain('#9 [auto-fix]')
    expect(plain(pane.render(56))).toContain('a Preview fix')
    for (const key of ['j', 'k', 'e', ']', 'i', '[', 'a']) pane.handleInput(key)
    state.watchPaused = true
    pane.handleInput('a')
    expect(requests).toEqual([['evidence', 9, 0], ['ask', 9, 15], ['fix', 9, undefined]])
    expect(plain(pane.render(56))).not.toContain('a Preview fix')
    expect(plain(pane.render(56))).not.toContain('[auto-fix]')
    state.watchPaused = false
    snap.issues[0]!.issue_id = 4
    expect(plain(pane.render(56))).toContain('#4 Edit loop')
    expect(plain(pane.render(56))).not.toContain('[auto-fix]')
    pane.handleInput('a')
    snap.issues[0]!.issue_id = null
    expect(plain(pane.render(56))).not.toContain('1. Edit loop')
    pane.handleInput('a')
    expect(requests).toHaveLength(3)
    expect(sparkline([12], 1, 100)).not.toEqual(sparkline([100], 1, 100))
    expect(sparkline([12], 1, null)).toContain('unavailable')
  })

  test('watch refresh follows the selected detector if issue IDs change', () => {
    const snap = snapshot()
    const a = { ...snap.issues[0]!, kind: 'antipattern', category: 'bash_read', issue_id: 1, auto_fix_id: 1 }
    const b = { ...a, title: 'Large read (1×)', title_zh: '工具输出过长', category: 'oversized_output', issue_id: 2, auto_fix_id: 2 }
    snap.issues = [a, b]
    const { pane, actions, state } = harness({ snapshot: snap, tab: 2 })
    const requests: unknown[] = []
    actions.inspect = (action, issue) => { requests.push([action, issue.auto_fix_id]) }
    pane.handleInput('j')
    expect(plain(pane.render(56))).toContain('#2 [auto-fix]')
    state.language = 'zh-CN'
    expect(plain(pane.render(56))).toContain('工具输出过长 (1×)')
    pane.handleInput('a')
    snap.issues = [{ ...b, title: 'Large read (2×)', issue_id: 3, auto_fix_id: 3 }, a]
    expect(plain(pane.render(56))).toContain('工具输出过长 (2×)')
    pane.handleInput('a')
    expect(requests).toEqual([['fix', 2], ['fix', 3]])
  })

  test('initial focus and actions prefer the first unrecovered issue without renumbering explicit selections', () => {
    const snap = snapshot()
    const recovered = { ...snap.issues[0]!, category: 'recovered_error', title: 'Recovered action', steps: [2] }
    const active = { ...snap.issues[1]!, title: 'Pending action', steps: [0, 15] }
    snap.issues = [recovered, active]
    const { pane, actions } = harness({ snapshot: snap })
    const requests: unknown[] = []
    actions.inspect = (action, issue, step) => { requests.push([action, snap.issues.indexOf(issue), step]) }
    const text = () => plain(pane.render(80))
    expect(plain(renderOverview(snap, 80, theme))).toContain('Pending action')
    expect(text()).toContain('2. Pending action')
    expect(text()).toContain('[e Step 0]')
    pane.handleInput('e')
    pane.handleInput('f')
    expect(text()).toContain('2. Pending action')
    pane.handleInput('i')
    pane.handleInput('3')
    expect(text()).toContain('j/k Browse · 2/2')
    pane.handleInput(']')
    pane.handleInput('e')
    pane.handleInput('k')
    expect(text()).toContain('j/k Browse · 1/2')
    pane.handleInput('?')
    expect(text()).toContain('Inspect step 2')
    pane.handleInput('?')
    pane.handleInput('i')
    expect(requests).toEqual([['evidence', 1, 0], ['ask', 1, 0], ['evidence', 1, 15], ['ask', 0, 2]])
    expect(snap.issues).toEqual([recovered, active])
    pane.handleInput('1')
    expect(text()).toContain('2. Pending action')
    snap.issues[1]!.category = 'recovered_error'
    expect(text()).toContain('1. Recovered action')
  })

  test('the fix review wraps the proposed line and highlights warnings after sanitizing content', () => {
    const lines = fixPreviewLines('Step 0 · Read\n⚠ Attachment present\n+ - \x1b[31mPrefer bounded reads and narrow queries.\x1b[0m', 32, theme)
    expect(lines.some(line => line.includes('\x1b[33m⚠'))).toBe(true)
    expect(lines.some(line => line.includes('\x1b[32m') && line.includes('+ - Prefer'))).toBe(true)
    expect(lines.join('')).not.toContain('\x1b[31m')
    expect(plain(lines)).toContain('queries.')
    for (const line of lines) expect(visibleWidth(line)).toBeLessThanOrEqual(32)
  })

  test('the widget shows the fork verdict, the pane also shows every delta and next action', () => {
    const title = 'Auto-fix · improved · Oversized tool output'
    const summary = title + '\nFlagged steps 1 → 0 · Tools 8 → 4 · Errors 1 → 0\nLargest output 3k → 1k · Tokens 64k → 41k · Time 38s → 22s\n/obs auto_fix --finish'
    const snap = { ...snapshot(), auto_fix_comparison: { summary } }
    const { pane } = expanded({ snapshot: snap })
    expect(plain(renderOverview(snap, 90, theme))).toContain(title)
    expect(plain(pane.render(90))).toContain(summary)
  })

  test('framed screens cover every terminal cell through Pi’s native compositor', () => {
    for (const width of [1, 2, 4, 6, 12, 32, 80, 140]) for (const rows of [1, 2, 3, 4, 12, 30, 60]) {
      const { pane } = harness({}, Math.max(1, rows - 2))
      const screen = new FramedComponent(pane, theme, () => rows)
      const lines = screen.render(width)
      expect(lines).toHaveLength(rows)
      for (const line of lines) {
        expect(visibleWidth(line)).toBe(width)
        const composite = stripTerminalSequences(compositeTuiLine('CHAT_FRAGMENT'.repeat(width), line, 0, width, width))
        expect(composite).not.toContain('CHAT_FRAGMENT')
        expect(visibleWidth(composite)).toBe(width)
      }
      if (width >= 12) expect(plain(lines)).toContain('Esc close')
    }
    let pressed = '', invalidations = 0
    const frame = new FramedComponent({ render: () => ['content'], handleInput: key => { pressed = key }, invalidate: () => { invalidations++ } }, theme, () => 6)
    frame.handleInput('r'); frame.invalidate()
    expect(pressed).toBe('r')
    expect(invalidations).toBe(1)
    expect(frame.render(0)).toEqual([])
  })

  test('every tab preserves source data and fits terminal columns and rows', () => {
    const snap = snapshot()
    snap.tools.by_tool[0]!.tool = '读取工具🧪'.repeat(15) + '\nmore'
    snap.issues[0]!.title = 'A long issue with 中文🧪 '.repeat(12)
    snap.timeline[0]!.preview = 'e\u0301 👩🏽‍💻 日志 '.repeat(30)
    snap.agents[0]!.label = '代理🧪'.repeat(20)
    const before = JSON.stringify(snap)
    for (const tab of TABS.keys()) for (const width of [1, 2, 4, 10, 18, 32, 48, 60, 80, 120]) for (const height of [1, 2, 3, 4, 12, 24, 60]) {
      const { pane } = harness({ snapshot: snap, tab }, height)
      const lines = pane.render(width)
      expect(lines.length).toBeLessThanOrEqual(height)
      for (const line of lines) {
        expect(visibleWidth(line)).toBeLessThanOrEqual(width)
        expect(line).not.toContain('\n')
        expect(line).not.toContain('\r')
      }
      pane.invalidate()
      expect(pane.render(width)).toEqual(lines)
    }
    expect(JSON.stringify(snap)).toBe(before)
    expect(harness().pane.render(0)).toEqual([])
  })

  test('Patterns shows one action per finding and inspects step zero without changing tabs', () => {
    const snap = snapshot()
    snap.patterns.insights = [
      { title: 'Repeated searches', evidence: '3 attempts.', action: 'Narrow the search.', steps: [0, 7, 18] },
      { title: 'Long wait', evidence: '1m20s.', action: 'Inspect the slow tool.', steps: [18] },
    ]
    const { pane, state, actions } = harness({ snapshot: snap, tab: 3 })
    const calls: number[] = []
    const refsSeen: (number[] | undefined)[] = []
    actions.step = (n, refs) => { calls.push(n); refsSeen.push(refs) }
    const result = plain(pane.render(56))
    expect(result).toContain('1. Repeated searches')
    expect(result).toContain('→ Narrow the search.')
    expect(result).toContain('Steps 0, 7, 18')
    expect(result).toContain('e Step 0  [/] Browse')
    expect(result.match(/g Go to step/g)).toHaveLength(1)
    expect(result).not.toContain('Tool sequences')
    for (const key of ['e', ']', 'e', '\x1b[C', 'e', ']', 'g', '0', '\r']) pane.handleInput(key)
    expect(calls).toEqual([0, 7, 18, 0])
    expect(refsSeen).toEqual([[0, 7, 18], [0, 7, 18], [0, 7, 18], undefined])
    expect(plain(pane.render(56))).toContain('e Step 0')
    expect(state.tab).toBe(3)
  })

  test('Patterns renders ranked spending and readable recovery steps without JSON', () => {
    const snap = snapshot()
    snap.patterns.hotspots = { heaviest: [{ index: 2, tokens_total: 44000 }],
      costliest: [{ index: 3, usd: .2, source: 'estimate' }, { index: 2, usd: 0, source: 'provider' }] }
    snap.patterns.failure_patterns = [{ cluster_label: 'Read failed', steps: [4], recovery_path: ['Grep', 'Read'] }]
    const result = plain(harness({ snapshot: snap, tab: 3 }).pane.render(68))
    expect(result).toContain('Most tokens · #2 44k')
    expect(result).toContain('Highest cost · #3 ~$0.20 · #2 $0.00')
    expect(result).toContain('step 4 · recovery via Grep → Read')
    expect(result).not.toMatch(/cluster.label|recovery.path|tokens_total|\["Grep"/)
  })

  test('seven tabs expose the complete diagnostics navigation', () => {
    const expected = ['Top issues', 'Files', 'Suggestion:', 'Tool sequences', 'Activity by step', 'Window source:', 'Recent steps']
    for (const [tab, heading] of expected.entries()) {
      const result = plain(expanded({ tab }, 200).pane.render(100))
      expect(result).toContain(heading)
      expect(result).toContain(TABS[tab]!)
      expect(result).toContain('r Refresh')
      expect(result).toContain('x Close')
    }
  })

  test('widget remains compact, provides entry points and shows one top issue', () => {
    const lines = renderOverview(snapshot(), 80, theme)
    const result = plain(lines)
    expect(result).toContain('/obs pane')
    expect(result).toContain('/obs dashboard')
    expect(result).toMatch(/Steps +311/)
    expect(result).toContain('Edit loop')
    expect(result).not.toContain('Trends')
    expect(result).not.toContain('claude plugin validate failed')
    expect(lines.length).toBeLessThan(14)
    for (const width of [1, 2, 10, 24, 32, 56, 100]) {
      const frame = renderOverview(snapshot(), width, theme)
      expect(frame.length).toBeLessThanOrEqual(12)
      for (const line of frame) expect(visibleWidth(line)).toBeLessThanOrEqual(width)
    }
    expect(renderOverview(undefined, 0, theme)).toEqual([])
  })

  test('missing and measured zero evidence stay distinct in every relevant view', () => {
    const snap = snapshot()
    snap.tokens = { total: null, input: null, output: 0, reasoning: null, cache_read: null, cache_write: 0 }
    snap.timing.wall_clock_s = null
    snap.timing.p95_step_s = null
    snap.tools = { ...snap.tools, success_rate: null, failed: null, unknown: 3 }
    snap.context = { ...snap.context, current_occupancy: null, current_pct: null, window: null, compaction_count: 0 }
    snap.series.tokens = { steps: [1, 2], fresh: [null, 0], cache_read: [null, 0], cache_write: [null, 0], output: [null, 0] }
    snap.series.durations.seconds = [null, 0]
    const overview = plain(expanded({ snapshot: snap }, 200).pane.render(100))
    expect(overview).toContain('Tokens —')
    expect(overview).toContain('Elapsed —')
    expect(overview).toContain('Token total incomplete')
    expect(overview).toContain('3 unknown tool outcomes')
    expect(overview).toMatch(/—[▁_]/)
    const context = plain(expanded({ snapshot: snap, tab: 5 }, 200).pane.render(100))
    expect(context).toContain('input: —')
    expect(context).toContain('output: 0')
    expect(context).toContain('0 compactions')
    expect(context).toContain('— of — tokens')
    const tools = plain(expanded({ snapshot: snap, tab: 1 }, 200).pane.render(100))
    expect(tools).toContain('— observed failures · 3 unknown outcomes')
    expect(tools).not.toContain('0 failed')
  })

  test('resumed sessions distinguish observed failures and peak usage from unavailable live metrics', () => {
    const snap = snapshot()
    Object.assign(snap.tools, { success_rate: null, failed: 1, unknown: 1 })
    snap.health = ['tool_success', 'errors'].map(metric => ({ metric, label: '?', status: 'unknown', detail: '' }))
    Object.assign(snap.context, { current_pct: null, current_occupancy: null, peak_pct: 17, peak_occupancy: 170_000, window: 1_000_000 })
    const { pane, state } = expanded({ snapshot: snap }, 100)
    const overview = plain(pane.render(52))
    expect(overview.match(/Tool success/g)).toHaveLength(1)
    expect(overview).toContain('× 1 observed failure')
    expect(overview).toContain('1 unknown tool outcome')
    expect(overview).toContain('Peak ctx 17%')
    snap.tools.failed = 0
    expect(plain(pane.render(52))).toContain('— No failures observed')
    state.tab = 5
    const context = plain(pane.render(52))
    expect(context).toContain('Current — · peak 17%')
    expect(context).toContain('Peak 170,000 of 1,000,000 tokens')
  })

  test('empty, loading and failed states offer recovery without losing last snapshot', () => {
    expect(plain(harness({ snapshot: undefined, busy: true }).pane.render(80))).toContain('Analyzing session')
    const setup = plain(harness({ snapshot: undefined, busy: true, setup: 'One-time setup (2/3) · Installing agent-trajviz…' }).pane.render(56))
    expect(setup).toContain('Installing agent-trajviz')
    expect(setup).not.toContain('Press r')
    expect(plain(harness({ snapshot: undefined, busy: false }).pane.render(80))).toContain('Press r')
    expect(plain(harness({ snapshot: { schema_version: 1, empty: true, reason: 'No turns captured yet.', transcript: { path: '/tmp/pi.jsonl' } } }).pane.render(80))).toContain('No turns captured yet.')
    const failed = plain(harness({ error: 'Could not read session' }).pane.render(80))
    expect(failed).toContain('Unable to refresh: Could not read session')
    expect(failed).toContain('Showing the last snapshot')
    expect(failed).toMatch(/Steps +311/)
    expect(plain(renderOverview(undefined, 80, theme))).toContain('Waiting for session activity')
  })

  test('dashboard URL stays visible inside the pane and untrusted control sequences are removed', () => {
    const result = plain(expanded({ dashboardUrl: 'http://127.0.0.1:7891/' }).pane.render(80))
    expect(result).toContain('Dashboard: http://127.0.0.1:7891/')
    expect(plain(expanded({ watchPaused: true }).pane.render(100))).toContain('0 Live · Saved session')
    const unsafe = expanded({ dashboardUrl: 'http://127.0.0.1:7891/\x1b]52;c;c2VjcmV0\x07' }).pane.render(80).join('\n')
    expect(unsafe).not.toContain('52;c;')
    for (const width of [1, 2, 12, 32, 80]) for (const line of expanded({ dashboardUrl: 'http://127.0.0.1:7891/' }, 16).pane.render(width)) expect(visibleWidth(line)).toBeLessThanOrEqual(width)
  })

  test('terminal sequences and controls from source fields never reach output', () => {
    const snap = snapshot()
    const injection = '\x1b[31mINJECTED\x1b[0m\x1b]52;c;c2VjcmV0\x07\x1b[2J\x00\x1bPescape payload\x1b\\'
    snap.issues[0]!.title = injection
    snap.trajviz.warnings = [injection]
    snap.tools.by_tool[0]!.tool = injection
    for (const tab of TABS.keys()) {
      const lines = harness({ snapshot: snap, tab }, 500).pane.render(80)
      const joined = lines.join('\n')
      expect(joined).not.toContain('52;c;')
      expect(joined).not.toContain('\x1b[2J')
      expect(joined).not.toContain('escape payload')
      expect(joined).not.toContain('\x00')
    }
    expect(plain(renderOverview(snap, 80, theme))).toContain('INJECTED')
  })

  test('health and single-citation details avoid repeating the value on the same card', () => {
    const snap = snapshot()
    snap.health = [
      { metric: 'throughput', status: 'warn', label: '37.2 gen tok/s',
        detail: '37.2 gen tok/s — moderate throughput. Based on 4/5 assistant steps with measured output and generation time.' },
      { metric: 'errors', status: 'warn', label: '1', detail: '1 failed tool call' },
    ]
    const { pane, state } = expanded({ snapshot: snap }, 100)
    const summary = plain(pane.render(100))
    expect(summary).toContain('Throughput: 37.2 gen tok/s — moderate throughput · 4/5 steps measured')
    expect(summary).toContain('Errors: 1 failed tool call')
    state.tab = 2
    snap.issues[0] = { ...snap.issues[0]!, steps: [2] }
    const single = plain(pane.render(100))
    expect(single).toContain('[e Step 2]')
    expect(single).not.toContain('Steps: 2')
    snap.issues[0].steps = [2, 7]
    expect(plain(pane.render(100))).toContain('Steps: [2], 7')
  })

  test('tool bars measure the displayed share of all calls even when every tool ties', () => {
    const snap = snapshot()
    snap.tools.calls = 5
    snap.tools.by_tool = snap.tools.by_tool.map(tool => ({ ...tool, calls: 1, errors: 0 }))
    const tab = plain(harness({ snapshot: snap, tab: 1 }, 100).pane.render(100))
    expect(tab.match(/━{5}─{19} 20%/g)).toHaveLength(5)
    expect(tab.match(/5 calls/g)).toHaveLength(1)
  })

  test('the volume track stays neutral to outcome and only the failed count uses the error color', () => {
    const { pane } = harness({ tab: 1 })
    const line = pane.render(56).find(row => row.includes('Bash'))!
    expect(stripTerminalSequences(line)).toMatch(/Bash +━+─+ 44\.9% +88 × 5 failed/)
    expect(line).toContain('\x1b[34m━')
    expect(line).toContain('\x1b[31m × 5 failed')
    expect(line).not.toContain('\x1b[31m━')
  })

  test('session readings, shortcuts and muted theme fallback agree across tabs', () => {
    const { actions, state } = harness()
    const inert = { ...theme, inverse: (value: string) => value } as Theme
    const pane = new ObsPane(() => state, actions, inert, { rows: () => 22 })
    actions.inspect = () => {}
    actions.step = () => {}
    const snap = snapshot()
    state.snapshot = snap
    snap.issues[0] = { ...snap.issues[0]!, issue_id: 7, auto_fix_id: 7 }
    const render = () => plain(pane.render(56))
    expect(render()).toContain('[1 Main]')
    expect(render()).toContain('! #7 Edit loop')
    expect(render()).toContain('[e Step 140]  [i Ask AI]  [a Preview fix]')
    expect(render()).toMatch(/Context .* ! 71\.2% +Tool success +✓ 96\.4%/)
    snap.tools.unknown = 2
    expect(render()).toMatch(/Tool success +—/)
    expect(render()).toContain('2 unknown tool outcomes')
    for (const index of TABS.keys()) {
      pane.handleInput(String(index + 1))
      const frame = render()
      expect(frame).toContain('[d Web] [r Sync] [w Pause] [f Full] [x Close]')
      expect(frame.indexOf('[d Web]')).toBeGreaterThan(frame.indexOf('7 Log'))
    }
    pane.handleInput('1')
    state.watch = false
    expect(render()).toContain('[w Watch]')
    state.watchPaused = true
    actions.live = () => {}
    state.language = 'zh-CN'
    expect(render()).toContain('[0 实时]')
    expect(render()).not.toContain('a 预览修复')
    expect(render()).toContain('t 步骤耗时')
    expect(render()).toContain('u 每步令牌')
    expect(render()).toContain('从早到晚')
  })

  test('agent lanes match zero-based timeline steps and fill the entire final step of each segment', () => {
    const snap = snapshot()
    snap.swimlane = { total_steps: 7, lanes: [
      { id: 'main', label: 'main', segments: [{ start: 0, end: 0 }, { start: 2, end: 6 }] },
      { id: 'user', label: 'user', segments: [{ start: 1, end: 1 }] },
    ] }
    const { pane } = harness({ snapshot: snap, tab: 4 }, 100)
    const wide = plain(pane.render(100))
    expect(wide).toMatch(/main +━{10}·{10}━{50}/)
    expect(wide).toMatch(/user +·{10}━{10}·{50}/)
    expect(wide).toMatch(/Step 0 +Step 6/)
    expect(plain(pane.render(56))).toMatch(/Step 0 +Step 6/)
    snap.swimlane = { total_steps: 1, lanes: [{ id: 'main', label: 'main', segments: [{ start: 0, end: 0 }] }] }
    const one = plain(pane.render(100))
    expect(one).toMatch(/Activity by step .* 1 step /)
    expect(one).toMatch(/main +━{70}/)
    expect(one.match(/Step 0/g)).toHaveLength(1)
  })

  test('56×24 leads with one finding and action, expanding to health and trends on demand', () => {
    const snap = snapshot()
    snap.issues = [{ ...snap.issues[0]!, issue_id: 1, kind: 'error', category: 'recovered_error',
      title: 'Bash: Traceback (most recent call last): (1×)', steps: [0], suggestion: 'Keep the successful approach.' }]
    snap.health = [
      { metric: 'cache_efficiency', status: 'good', label: '73.0%', detail: '' },
      { metric: 'tool_success', status: 'warn', label: '80.0%', detail: '' },
      { metric: 'throughput', status: 'warn', label: '37.2 gen tok/s', detail: '' },
      { metric: 'errors', status: 'warn', label: '1', detail: '' },
    ]
    snap.engine_usage = { cost: { usd: .004, source: 'estimate' } }
    snap.trajviz.warnings = []
    const { pane, actions } = harness({ snapshot: snap, dashboardUrl: 'http://127.0.0.1:7875/' }, 24 - 2 * paneMargin(24) - 2)
    actions.last = () => {}
    actions.inspect = () => {}
    actions.copyUrl = () => {}
    actions.blur = () => {}
    const frame = new FramedComponent(pane, theme, () => 24, 'Esc prompt · x Close', () => true, () => 'TrajViz Obs · Overview')
    const rows = frame.render(56)
    for (const line of rows) expect(visibleWidth(line)).toBe(56)
    const text = plain(rows)
    expect(text).toContain('[1 Main] 2 Tools 3 Issues 4 Pat 5 Agt 6 Ctx 7 Log')
    expect(text).toContain('✓ Recovery seen')
    expect(text).toContain('last): (1×)')
    expect(text).not.toContain('Keep the successful approach')
    expect(text).not.toContain('× #1')
    expect(text).toContain('[e Step 0]')
    expect(text).toContain('[3 Details]')
    expect(text).toMatch(/Cache +✓ 73%/)
    expect(text).toContain('Activity')
    expect(text).toContain('max 3m04s · step 233')
    expect(text).toContain('max 139k · step 209')
    expect(text).toMatch(/Cost +~<\$0.01/)
    expect(text).toMatch(/Session .*× 7 failed/)
    expect(text).toMatch(/Context .+71\.2% +Tool success +! 96\.4%/)
    expect(text).toMatch(/Steps +311 +Tools +196/)
    expect(text).toMatch(/Tokens +4\.8M +Elapsed +52m02s/)
    expect(text).not.toMatch(/http:|Trends|Health|r Refresh|l Last result/)
    expect(text).toContain('[i Ask AI]')
    expect(text).toContain('[d Web] [r Sync] [w Pause] [f Full] [c Copy URL]')
    expect(text).toContain('? Keys')
    pane.handleInput('f')
    const full = plain(frame.render(56))
    expect(full).toContain('! Tool success: 96.4%')
    expect(full).toContain('! Errors: 1')
    expect(full).toMatch(/Tokens\/step .*max /)
    expect(full).toMatch(/Step time .*max /)
    expect(full).toMatch(/Context .*max /)
    expect(full).toContain('l Last result')
    pane.handleInput('f')
    expect(plain(frame.render(56))).toBe(text)
    pane.handleInput('3')
    const details = plain(frame.render(56))
    expect(details).toContain('✓ Recovery seen')
    expect(details).toContain('[e Step 0]')
    expect(details).toContain('Keep the successful approach')
    process.env.TERM = 'dumb'
    try {
      expect(plain(frame.render(56))).toContain('+ Recovery seen')
      expect(plain(renderOverview(snap, 90, theme))).toContain('+ Recovery seen')
    } finally { process.env.TERM = 'xterm-256color' }
  })

  test('overview links open the measured peaks, survive language changes and never replay a stale target', () => {
    const snap = snapshot()
    snap.series.durations = { steps: [0, 3, 17], seconds: [8, 1, null], outliers: [] }
    snap.series.tokens = { steps: [0, 3, 17], fresh: [99, 4, 2], cache_read: [0, 1, 500], cache_write: [0, 0, 0], output: [null, 0, 1] }
    const { pane, actions, state } = harness({ snapshot: snap }, 20)
    const seen: number[] = []
    actions.step = step => seen.push(step)
    const render = () => plain(pane.render(52))
    expect(render()).toMatch(/t Step time .*step 0/)
    expect(render()).toMatch(/u Tokens\/step .*step 17/)
    pane.handleInput('t')
    pane.handleInput('u')
    state.language = 'zh-CN'
    expect(render()).toContain('7 时序')
    expect(render()).toMatch(/u 每步令牌 .*第17步/)
    pane.handleInput('?')
    expect(render()).toContain('查看步骤耗时峰值')
    pane.handleInput('u')
    pane.handleInput('?')
    state.busy = true
    expect(render()).not.toContain('u 每步令牌')
    pane.handleInput('u')
    state.busy = false
    snap.series.durations.seconds = [null, null, null]
    expect(render()).not.toContain('t 步骤耗时')
    pane.handleInput('t')
    snap.series.tokens.fresh[1] = 1200
    expect(render()).toMatch(/u 每步令牌 .*第3步/)
    pane.handleInput('u')
    pane.handleInput('2')
    pane.handleInput('u')
    expect(seen).toEqual([0, 17, 3])
  })

  test('long findings keep the next action within reach and an uncited finding links to Issues', () => {
    const snap = snapshot()
    snap.issues[0]!.title = 'An extremely long issue with 中文 '.repeat(35) + 'final words'
    snap.issues[0]!.suggestion = 'Read this long suggestion carefully '.repeat(25)
    snap.issues[0]!.steps = []
    const { pane, state, actions } = harness({ snapshot: snap }, 20)
    actions.inspect = () => {}
    const result = plain(pane.render(52))
    expect(result).toContain('[3 All issues]')
    expect(result).toContain('…')
    expect(result).not.toContain('final words')
    expect(result).toMatch(/Context .* ! 71\.2%/)
    pane.handleInput('3')
    expect(state.tab).toBe(2)
    expect(plain(harness({ snapshot: snap, tab: 2 }, 200).pane.render(90))).toContain('final words')
  })

  test('inverse highlights one tab and the inspection action with a visible bracket fallback in monochrome', () => {
    const styled = { ...theme, inverse: (label: string) => '\x1b[7m' + label + '\x1b[27m' } as Theme
    const { state, actions } = harness()
    const pane = new ObsPane(() => state, actions, styled, { rows: () => 20 })
    actions.inspect = () => {}
    expect(pane.render(52)[0]).toContain('\x1b[7m 1 Main \x1b[27m')
    expect(pane.render(52).join('\n')).toContain('\x1b[7m e Step 140 \x1b[27m')
    pane.handleInput('2')
    const tabs = pane.render(52)[0]!
    expect(tabs).toContain('\x1b[7m 2 Tools \x1b[27m')
    expect(tabs.match(/\x1b\[7m/g)).toHaveLength(1)
    process.env.NO_COLOR = '1'
    try {
      expect(pane.render(52)[0]).toContain('[2 Tools]')
      expect(pane.render(52)[0]).not.toContain('\x1b')
      pane.handleInput('1')
      expect(pane.render(52).join('\n')).toContain('[e Step 140]')
      expect(pane.render(52).join('\n')).not.toContain('\x1b')
    } finally { delete process.env.NO_COLOR }
  })

  test('the selected citation stays visible in a small viewport and Issues exposes the full title', () => {
    const snap = snapshot()
    const item = snap.issues[0]!
    item.steps = Array.from({ length: 16 }, (_, i) => 1_000_000 + i)
    item.title = 'Repeated edit '.repeat(12) + 'on shipping.py'
    const { pane } = harness({ snapshot: snap, tab: 2 }, 45)
    for (let i = 0; i < 15; i++) pane.handleInput(']')
    const text = plain(pane.render(40))
    expect(text).toContain('[1000015]')
    expect(text.replace(/\s+/g, ' ')).toContain(item.title)
    expect(text).toContain('i Ask AI')
  })

  test('the health gauge replaces only a matching current reading and never hides it in the widget', () => {
    const { pane, state } = expanded()
    const result = plain(pane.render(90))
    expect(result).toContain('! Context: 71.2%')
    expect(result).not.toContain('Context 71.2%')
    expect(plain(renderOverview(state.snapshot, 90, theme))).toContain('Context 71.2%')
  })

  test('tiny nonzero context and token shares never round to zero', () => {
    const snap = snapshot()
    snap.context.current_pct = .02
    snap.tokens.total = 1_000_000
    snap.tokens.output = 10
    snap.tokens.cache_write = 0
    const { pane } = harness({ snapshot: snap })
    expect(plain(pane.render(80))).toMatch(/Context .* ! <0.1%/)
    pane.handleInput('6')
    const text = plain(pane.render(80))
    expect(text).toMatch(/output: 10 +━─+ +<0.1%/)
    expect(text).toMatch(/cache write: 0 +─+ +0%/)
  })

  test('theme colors distinguish headings, measured health and problems', () => {
    const snap = snapshot()
    snap.health = [
      { metric: 'working', status: 'ok', label: 'good', detail: 'observed' },
      { metric: 'attention', status: 'warning', label: 'check', detail: 'observed' },
      { metric: 'failure', status: 'error', label: 'failed', detail: 'observed' },
    ]
    const result = expanded({ snapshot: snap }, 150).pane.render(100).join('\n')
    for (const [icon, label, code] of [['✓', 'Working', 32], ['!', 'Attention', 33], ['×', 'Failure', 31]]) {
      expect(result).toContain(`\x1b[${code}m${icon}\x1b[0m\x1b[39m ${label}: `)
    }
    expect(result).toContain('\x1b[39mTop issues ')
  })

  test('emphasis is reserved for headings, selection, status and values', () => {
    const sample = snapshot()
    const styled = { ...theme, bold: (text: string) => `\x1b[1m${text}\x1b[22m` } as Theme
    const { state, actions } = harness({ snapshot: sample })
    const result = new ObsPane(() => state, actions, styled, { rows: () => 32 }).render(90).join('\n')
    expect(result).toContain('\x1b[1m[1 Overview]')
    expect(result).toContain('\x1b[1mSession ')
    expect(result).toContain('\x1b[1m311\x1b[22m')
    expect(result).toContain('\x1b[1m!\x1b[22m')
    expect(result).toContain('\x1b[39m\x1b[1m1. Edit loop')
    expect(result).not.toContain('\x1b[1mNext:')
    expect(result).not.toContain('\x1b[1m2 Tools')
  })

  test('native model-pricing estimates are marked while provider costs retain exact zeroes', () => {
    const snap = snapshot()
    snap.engine_usage = { cost: { usd: 0, source: 'estimate' } }
    expect(plain(renderOverview(snap, 100, theme))).toContain('Cost ~$0.00')
    expect(plain(expanded({ snapshot: snap }, 100).pane.render(100))).toContain('Cost ~$0.00')
    snap.engine_usage.cost!.source = 'provider'
    const reported = plain(renderOverview(snap, 100, theme))
    expect(reported).toContain('Cost $0.00')
    expect(reported).not.toContain('~$')
    snap.engine_usage.cost!.usd = 1.23
    expect(plain(renderOverview(snap, 100, theme))).toContain('Cost $1.23')
    delete snap.engine_usage.cost
    expect(plain(renderOverview(snap, 100, theme))).not.toContain('Cost $')
  })

  test('sparkline bins preserve spikes, gaps and zeroes with ASCII fallback', () => {
    const original = process.env.TERM
    try {
      process.env.TERM = 'xterm-256color'
      expect(sparkline([null, 0, 10, 0], 4)).toBe('—▁█▁')
      expect(sparkline([0, 0, 100, 0], 2)).toBe('▁█')
      expect(sparkline([null, Number.NaN], 2)).toBe('——')
      expect(sparkline([], 10)).toBe('No samples')
      process.env.TERM = 'dumb'
      expect(sparkline([null, 0, 10], 3)).toBe('—_#')
      expect(harness({ tab: 1 }).pane.render(80).join('\n')).not.toMatch(/[━─]/)
    } finally { if (original === undefined) delete process.env.TERM; else process.env.TERM = original }
  })
})

describe('Pi diagnostics interactions', () => {
  const { TERM, NO_COLOR } = process.env
  beforeAll(() => { process.env.TERM = 'xterm-256color'; delete process.env.NO_COLOR })
  afterAll(() => {
    if (TERM === undefined) delete process.env.TERM; else process.env.TERM = TERM
    if (NO_COLOR === undefined) delete process.env.NO_COLOR; else process.env.NO_COLOR = NO_COLOR
  })
  test('the keys guide owns input and scroll without losing the underlying issue, citation or position', () => {
    const h = harness({ tab: 2, dashboardUrl: 'http://127.0.0.1:7875/' }, 12)
    const used: string[] = []
    Object.assign(h.actions, {
      blur: () => used.push('blur'), last: () => used.push('last'), copyUrl: () => used.push('copy'),
      step: () => used.push('step'), inspect: (_: string, __: unknown, step: number) => used.push('inspect ' + step),
    })
    const screen = new FramedComponent(h.pane, theme, () => 14, () => h.pane.footer)
    const render = () => plain(screen.render(60))
    expect(render()).toContain('? Keys')
    for (const key of ['j', ']', '\x1b[B']) h.pane.handleInput(key)
    const before = render()
    expect(before).toContain('Step 143')
    h.pane.handleInput('?')
    const guide = render()
    expect(guide).toContain('Pane shortcuts')
    expect(guide).toContain('Inspect step 143')
    expect(guide).toContain('? / Esc Back')
    expect(guide).not.toContain('Esc prompt · x Close')
    for (const key of ['1', '7', 'x', 'q', 'w', 'c', 'd', 'e', 'i', 'a', 'l', 'f', 'z', ']', 'g', 'r', '\t', '\r']) h.pane.handleInput(key)
    expect(render()).toBe(guide)
    h.pane.handleInput('\x1b[F')
    expect(render()).toContain('Close pane')
    expect(render()).not.toBe(guide)
    h.pane.handleInput('\x1b')
    expect(render()).toBe(before)
    h.pane.handleInput('e')
    expect(used).toEqual(['inspect 143'])
    expect(h.calls.every(action => action === 'changed')).toBe(true)
    expect(h.state.tab).toBe(2)
  })

  test('the guide reports only available actions and question mark never replaces step input', () => {
    const snap = snapshot()
    Object.assign(snap.issues[0]!, { issue_id: 1, auto_fix_id: 1, steps: [0] })
    const { pane, state, actions } = harness({ snapshot: snap })
    const steps: number[] = []
    Object.assign(actions, {
      inspect() {}, live() {}, view() {}, step: (step: number) => steps.push(step),
    })
    const render = () => plain(pane.render(56))
    pane.handleInput('\x1b[47:63;2u') // Kitty reports shift + slash.
    expect(render()).toContain('Preview fix')
    expect(render()).toContain('Inspect step 0')
    expect(render()).not.toContain('Copy dashboard URL')
    expect(render()).not.toContain('Return to live session')
    state.watchPaused = true
    expect(render()).not.toContain('Preview fix')
    expect(render()).toContain('Return to live session')
    state.busy = true
    expect(render()).not.toMatch(/Inspect step|Ask AI|Return to live session|Open dashboard|Refresh session/)
    state.busy = false
    pane.handleInput('?')
    pane.handleInput('7')
    pane.handleInput('g')
    pane.handleInput('1')
    pane.handleInput('?')
    expect(render()).toContain('Step 1_')
    expect(render()).not.toContain('? Keys')
    pane.handleInput('4')
    pane.handleInput('\r')
    expect(steps).toEqual([14])
    pane.handleInput('e')
    const filtered = render()
    pane.handleInput('?')
    expect(render()).toContain('Show all steps')
    expect(render()).toContain('Go to step')
    expect(render()).not.toContain('Inspect step')
    pane.handleInput('e')
    pane.handleInput('?')
    expect(render()).toBe(filtered)
  })

  test('the guide stays bounded across resizes and ignores keyboard repeats and releases', () => {
    for (const height of [1, 2, 3, 12, 24]) {
      const { pane } = harness({ tab: 3 }, height)
      pane.handleInput('z')
      expect(plain(pane.render(52))).toContain('? Keys')
      pane.handleInput('?')
      for (const width of [56, 8, 1, 24, 90]) {
        const lines = pane.render(width)
        expect(lines.length).toBeLessThanOrEqual(height)
        for (const line of lines) expect(visibleWidth(line)).toBeLessThanOrEqual(width)
        pane.handleInput('\x1b[6~')
      }
      pane.handleInput('\x1b[63;1:2u')
      pane.handleInput('\x1b[63;1:3u')
      expect(pane.footer).toContain('Back')
      pane.handleInput('?')
      expect(plain(pane.render(52))).toContain('? Keys')
    }
  })

  test('number, arrow and Tab keys select tabs and wrap in both directions', () => {
    const { pane, state } = harness()
    for (let i = 1; i <= 7; i++) { pane.handleInput(String(i)); expect(state.tab).toBe(i - 1) }
    pane.handleInput('\x1b[C'); expect(state.tab).toBe(0)
    pane.handleInput('\x1b[D'); expect(state.tab).toBe(6)
    pane.handleInput('\t'); expect(state.tab).toBe(0)
    pane.handleInput('\x1b[Z'); expect(state.tab).toBe(6)
  })

  test('actions are routed once, busy refreshes and key releases are ignored', () => {
    const { pane, calls, state } = harness()
    pane.handleInput('r')
    state.busy = true
    pane.handleInput('r')
    pane.handleInput('d')
    pane.handleInput('w')
    pane.handleInput('\x1b[114;1:3u')
    pane.handleInput('\x1b')
    expect(calls).toEqual(['refresh', 'watch', 'close'])
    expect(state.watch).toBe(false)
    expect(plain(pane.render(80))).toContain('Watch: Off')
  })

  test('tab changes preserve the exact finding, cited step and error filter until switching sessions', () => {
    const snap = snapshot()
    snap.issues[1]!.steps = [4, 7, 15]
    const { pane, state, actions } = harness({ snapshot: snap, tab: 2, watchPaused: true })
    const opened: number[] = []
    actions.inspect = (_, _issue, step) => opened.push(step!)
    for (const key of ['j', '\x1b[C', '7', 'e', '1', '3', 'e']) pane.handleInput(key)
    expect(opened).toEqual([7])
    snap.issues[1]!.steps = [4, 6, 7, 15]
    expect(plain(pane.render(80))).toContain('[e Step 7]')
    pane.handleInput('e')
    pane.handleInput('7')
    expect(plain(pane.render(80))).toContain('e Show all')
    state.watchPaused = false
    expect(plain(pane.render(80))).toContain('e Errors only')
    pane.handleInput('3')
    pane.handleInput('e')
    expect(opened).toEqual([7, 7, snap.issues[0]!.steps[0]!])
  })

  test('contextual keys route to the advertised view and a saved session cannot toggle live watch', () => {
    const snap = snapshot()
    snap.tools.unknown = 1
    const { pane, state, actions, calls } = harness({ snapshot: snap, watchPaused: true })
    const views: string[] = []
    actions.view = view => views.push(view)
    for (const [tab, key, label, view] of [
      ['1', 'q', 'Inspect data quality', 'data_quality'],
      ['2', 'v', 'Full tool ranking', 'tool_usage'],
      ['4', 'q', 'Inspect data quality', 'data_quality'],
      ['5', 'v', 'Inspect agent activity', 'agent_swimlane'],
      ['7', 't', 'Full timeline', 'workflow'],
    ] as const) {
      pane.handleInput(tab)
      pane.handleInput('?')
      const guide = plain(pane.render(56))
      expect(guide).toContain(label)
      expect(guide).not.toContain('Turn off live watch')
      pane.handleInput('?')
      pane.handleInput(key)
      expect(views.at(-1)).toBe(view)
    }
    for (const key of ['1', 'w', 'q']) pane.handleInput(key)
    expect(state.watch).toBe(true)
    expect(calls).not.toContain('close')
    state.busy = true
    pane.handleInput('q')
    expect(views).toHaveLength(6)
  })

  test('f expands independently from z focus mode without losing the selected tab and x closes it', () => {
    const { pane, state, calls } = harness({ tab: 2 }, 18)
    const before = plain(pane.render(72))
    expect(before).toContain('[3 Issues')
    pane.handleInput('f')
    expect(pane.expanded).toBe(true)
    expect(plain(pane.render(72))).toContain('f Restore')
    pane.handleInput('z')
    const focused = plain(pane.render(72))
    expect(focused).toContain('z Show controls')
    expect(focused).not.toContain('1 Overview')
    expect(state.tab).toBe(2)
    pane.handleInput('f')
    expect(pane.expanded).toBe(false)
    expect(plain(pane.render(72))).toContain('z Show controls')
    pane.handleInput('z')
    expect(plain(pane.render(72))).toBe(before)
    pane.handleInput('x')
    expect(calls.at(-1)).toBe('close')
  })

  test('compact elapsed times, 24-hour timestamps and health names use shared conventions', () => {
    const snap = snapshot()
    snap.generated_at = new Date(2026, 9, 10, 0, 4, 5).toISOString()
    snap.timing.wall_clock_fmt = '4m 5s'
    snap.health = [{ metric: 'cache_efficiency', label: '?', detail: 'not measured', status: 'unknown' }]
    for (const [seconds, expected] of [[245, '4m05s'], [3840, '1h04m'], [1224000, '14d04h']] as const) {
      snap.timing.wall_clock_s = seconds
      const result = plain(expanded({ snapshot: snap }, 200).pane.render(100))
      expect(result).toContain(`Elapsed ${expected}`)
      expect(result).toContain('Updated 00:04:05')
      expect(result).toContain('Cache efficiency: —')
      expect(plain(renderOverview(snap, 100, theme))).toContain(`Elapsed ${expected}`)
    }
  })

  test('single observations use singular labels', () => {
    const snap = snapshot()
    Object.assign(snap.counts, { prompts: 1, compactions: 1, assistant_steps: 1, issues: 1 })
    snap.tools.calls = 1
    snap.tools.by_tool = [{ tool: 'Read', calls: 1, errors: 0 }]
    const overview = plain(renderOverview(snap, 100, theme))
    expect(overview).toContain('1 prompt · 1 compaction ·')
    expect(plain(renderOverview(snap, 26, theme))).toContain('1 step · 1 tool')
    expect(plain(harness({ snapshot: snap, tab: 1 }, 100).pane.render(80))).toMatch(/1 call · Tool success.*\nRead .*100% +1\n/)
  })

  test('scrolling reaches all issue evidence and clamps after resize or refresh', () => {
    const { pane, state } = harness({ tab: 2 }, 15)
    const first = plain(pane.render(70))
    pane.handleInput('\x1b[6~')
    const second = plain(pane.render(70))
    expect(second).not.toBe(first)
    pane.handleInput('\x1b[F')
    const bottom = plain(pane.render(70))
    expect(bottom).toContain('Bottlenecks')
    expect(bottom).toContain('4,120 output tokens')
    pane.handleInput('\x1b[6~')
    expect(plain(pane.render(70))).toBe(bottom)
    pane.handleInput('\x1b[H')
    expect(plain(pane.render(70))).toBe(first)
    pane.handleInput('\x1b[5~')
    expect(plain(pane.render(70))).toBe(first)
    pane.handleInput('\x1b[B')
    expect(plain(pane.render(70))).not.toBe(first)
    pane.handleInput('\x1b[A')
    expect(plain(pane.render(70))).toBe(first)
    pane.handleInput('\x1b[F')
    state.snapshot = undefined
    expect(plain(pane.render(70))).toContain('No snapshot yet')
    state.snapshot = snapshot()
    pane.handleInput('1')
    expect(plain(pane.render(70))).toMatch(/Steps +311/)
  })

  test('local tab navigation works when controller does not persist the selected tab', () => {
    const { state, actions } = harness()
    delete actions.selectTab
    const pane = new ObsPane(() => state, actions, theme)
    pane.handleInput('6')
    expect(plain(pane.render(80))).toContain('Window source:')
    expect(state.tab).toBe(0)
  })

  test('refreshing state, Ask AI label, and Updated timestamp stay visible even when scrolled', () => {
    const { pane, state, calls } = harness({ tab: 2, refreshing: true }, 12)
    const rendered = plain(pane.render(80))
    expect(rendered).toContain('⏳ Refreshing session…')
    expect(rendered).toContain('i Ask AI')
    expect(rendered).not.toContain('i AI fixes')
    expect(rendered).toMatch(/↑\/↓ 1–\d+\/\d+ · Updated \d\d:\d\d:\d\d/)
    // Overlapping r presses are ignored while refreshing.
    pane.handleInput('r')
    expect(calls).toEqual([])
    state.refreshing = false
    pane.handleInput('r')
    expect(calls).toEqual(['refresh'])
    const overview = plain(expanded({ tab: 0 }, 24).pane.render(80))
    expect(overview).toContain('i Ask AI')
    expect(overview).not.toContain('i AI fixes')
  })

  test('error icons, Other issues index, embedded views, step jump on Agents, and commandError work cleanly', () => {
    const views: string[] = []
    const steps: number[] = []
    const inspected: string[] = []
    const snap = snapshot()
    snap.issues = [
      { kind: 'error', category: 'tool_errors', title: 'Fatal Bash failure', steps: [4, 7], detail: 'exit 1', why: 'Failed command', evidence: 'bash exit 1' },
      { kind: 'warning', category: 'redundant_reread', title: 'Repeated Read', steps: [9], detail: 're-read', why: 'Duplicate read', evidence: 'Read a.ts' },
    ]
    snap.agents = [
      { id: 'main', label: 'Main', type: null, description: null, steps: 10, tokens: 1000, tool_calls: 5, errors: 0, duration_s: 12, cache_pct: 50, gen_tps: 20 },
      { id: 'child', label: 'Worker', type: 'subagent', description: null, steps: 4, tokens: 500, tool_calls: 2, errors: 1, duration_s: 5, cache_pct: 40, gen_tps: 15, spawned_by_step: 6 },
    ]
    const h = harness({ tab: 2, snapshot: snap, commandError: 'View failed' }, 30)
    h.actions.view = id => views.push(id)
    h.actions.step = n => steps.push(n)
    h.actions.inspect = (kind, _issue, step) => inspected.push(`${kind}:${step}`)
    const issuesText = plain(h.pane.render(80))
    expect(issuesText).toContain('× Command failed: View failed')
    expect(issuesText).toContain('× ')
    expect(issuesText).toContain('Other issues')
    expect(issuesText).toContain('Repeated Read')
    // Move citation to index 1 on Issues tab, switch to Overview, press e -> inspects step 4 (index 0).
    h.pane.handleInput(']')
    h.pane.handleInput('1')
    h.pane.handleInput('e')
    expect(inspected).toEqual(['evidence:4'])
    // Patterns tab h triggers view hotspots; Agents tab s triggers agent_swimlane and g opens step jump.
    h.pane.handleInput('4')
    h.pane.handleInput('h')
    expect(views).toEqual(['hotspots'])
    h.pane.handleInput('5')
    expect(plain(h.pane.render(80))).toContain('Spawned at step #6 · g Go to step')
    h.pane.handleInput('s')
    expect(views).toEqual(['hotspots', 'agent_swimlane'])
    h.pane.handleInput('g')
    h.pane.handleInput('6')
    h.pane.handleInput('\r')
    expect(steps).toEqual([6])
    // Clean agents omit 0 failed. Overview shows the chosen step and more findings.
    const agentsPlain = plain(h.pane.render(72))
    expect(agentsPlain).not.toMatch(/\b0 failed\b/)
    h.pane.handleInput('1')
    const ov72 = plain(h.pane.render(72))
    expect(ov72).toContain('[3 Issues (2)]')
    expect(ov72).toContain('[e Step 4]')
    const ov40 = plain(h.pane.render(40))
    expect(ov40).toContain('[d Web] [r Sync] [w Pause] [f Full]')
    expect(ov40).toContain('? Keys')
  })

  test('the outer frame owns the border and overflowing bodies render a scrollbar', () => {
    const prevTerm = process.env.TERM
    process.env.TERM = 'xterm-256color'
    try {
      const snap = snapshot()
      for (const tab of [0, 2]) {
        const h = harness({ tab, snapshot: snap }, 28)
        const lines = h.pane.render(80).map(line => stripTerminalSequences(line))
        expect(lines.some(line => /^[╭│╰]/.test(line))).toBe(false)
        expect(lines.some(line => line.includes('Edit loop on hooks/lib/state.ts'))).toBe(true)
        for (const line of lines) expect(visibleWidth(line)).toBeLessThanOrEqual(80)
      }
      // Overflowing viewport renders the vertical scrollbar track/thumb on the right edge without exceeding columns.
      const short = harness({ tab: 0, snapshot: snap }, 8)
      const shortLines = short.pane.render(76).map(line => stripTerminalSequences(line))
      expect(shortLines.some(line => /[┃┆]$/.test(line))).toBe(true)
      for (const line of shortLines) expect(visibleWidth(line)).toBeLessThanOrEqual(76)
      // FramedComponent embeds its optional title cleanly inside the top border.
      const framed = new FramedComponent(short.pane, theme, () => 18, 'Esc close', undefined, () => 'TrajViz Obs · Overview')
      const framedLines = framed.render(84).map(line => stripTerminalSequences(line))
      expect(framedLines[0]).toContain('╭── TrajViz Obs · Overview ')
      expect(framedLines[0]).toMatch(/╮$/)
      expect(visibleWidth(framedLines[0]!)).toBe(84)
    } finally {
      if (prevTerm === undefined) delete process.env.TERM; else process.env.TERM = prevTerm
    }
  })

  test('multiline errors wrap cleanly, injected newlines/controls stay sanitized, and TERM=dumb uses pure ASCII', () => {
    const snap = snapshot()
    snap.issues[0]!.title = 'Bad\nTitle\x1b[31mInjected\x1b[0m'
    snap.issues[0]!.evidence = 'Line1\nLine2\x07'
    snap.patterns.failure_patterns[0]!.pattern = 'Pattern\nSplit\x1b[2J'
    snap.agents[0]!.label = 'Main\nAgent'
    snap.timeline[0]!.preview = 'Turn\nOne\r\nTwo'
    const prevTerm = process.env.TERM
    process.env.TERM = 'xterm-256color'
    try {
      for (const tab of [0, 1, 2, 3, 4, 5, 6]) {
        const h = harness({ tab, snapshot: snap, error: 'Bridge failed\nSecond line of failure detail' }, 26)
        const lines = h.pane.render(76)
        for (const raw of lines) {
          expect(raw).not.toContain('\n')
          expect(raw).not.toContain('\x07')
          const clean = stripTerminalSequences(raw)
          expect(visibleWidth(clean)).toBeLessThanOrEqual(76)
          if (/^[╭│╰]/.test(clean)) expect(visibleWidth(clean)).toBe(76)
        }
        const joined = plain(lines)
        expect(joined).toContain('Bridge failed')
        expect(joined).toContain('Second line of failure detail')
      }
      const cmdErr = harness({ tab: 2, snapshot: snap, commandError: 'Action error\nLine 2 detail' }, 26)
      const cmdLines = cmdErr.pane.render(76)
      for (const raw of cmdLines) {
        expect(raw).not.toContain('\n')
        expect(visibleWidth(stripTerminalSequences(raw))).toBeLessThanOrEqual(76)
      }
      expect(plain(cmdLines)).toContain('Action error')
      expect(plain(cmdLines)).toContain('Line 2 detail')
      process.env.TERM = 'dumb'
      const asciiPane = harness({ tab: 0, snapshot: snap }, 14)
      const asciiLines = asciiPane.pane.render(76).map(line => stripTerminalSequences(line))
      for (const line of asciiLines) {
        expect(line).not.toMatch(/[╭╮╰╯│─━┃┆]/)
        expect(visibleWidth(line)).toBeLessThanOrEqual(76)
      }
    } finally {
      if (prevTerm === undefined) delete process.env.TERM; else process.env.TERM = prevTerm
    }
  })
})

test('Chinese headings and shortcuts fit every view at narrow and wide terminal sizes', () => {
  const snap = snapshot()
  snap.issues = [{ ...snap.issues[0]!, title_zh: '重复读取文件', category: 'redundant_reread', suggestion_zh: '先检查文件是否改变。', issue_id: 4, auto_fix_id: 4 }]
  const { pane, state } = harness({ snapshot: snap, language: 'zh-CN' }, 24)
  const source = JSON.stringify(snap)
  const text = plain(pane.render(56))
  expect(text).toContain('重复读取文件')
  expect(text).toContain('先检查文件是否改变。')
  for (const width of [24, 40, 56, 72, 96]) {
    for (let tab = 1; tab <= 7; tab++) {
      pane.handleInput(String(tab))
      for (const guide of [false, true]) {
        if (guide) pane.handleInput('?')
        const frame = pane.render(width)
        expect(frame.length).toBeLessThanOrEqual(24)
        for (const line of frame) expect(visibleWidth(line)).toBeLessThanOrEqual(width)
        expect(plain(frame)).toMatch(/[一-龥]/u)
        if (guide) pane.handleInput('?')
      }
    }
  }
  state.language = 'en'
  pane.handleInput('1')
  expect(plain(pane.render(56))).toContain(snap.issues[0]!.title.slice(0, 8))
  expect(JSON.stringify(snap)).toBe(source)
})

test('Chinese phase badges stay verbatim, Kitty bracket CSI u cycles citations, and clipped frame titles keep padding', () => {
  const prevTerm = process.env.TERM
  process.env.TERM = 'xterm-256color'
  try {
    const snap = snapshot()
    snap.phases = [{ name: 'Read tools & files', start: 0, end: 10 }]
    snap.issues[0] = { ...snap.issues[0]!, steps: [2, 8, 15] }
    const { pane } = expanded({ snapshot: snap, language: 'zh-CN' }, 20)
    const rendered = plain(pane.render(90))
    expect(rendered).toContain('阶段 Read tools & files')
    expect(rendered).not.toContain('次读取')
    // Kitty CSI u sequences for '[' (91) and ']' (93) cycle cited steps on Issues tab.
    pane.handleInput('3')
    expect(plain(pane.render(80))).toContain('[e 步骤 2]')
    pane.handleInput('\x1b[93u')
    expect(plain(pane.render(80))).toContain('[e 步骤 8]')
    pane.handleInput('\x1b[91u')
    expect(plain(pane.render(80))).toContain('[e 步骤 2]')
    // Clipped FramedComponent title retains a trailing space before the border rule.
    const framed = new FramedComponent(pane, theme, () => 12, 'Esc close', undefined, () => 'TrajViz Obs · Very Long Session Title For Narrow Width')
    const top = stripTerminalSequences(framed.render(32)[0]!)
    expect(visibleWidth(top)).toBe(32)
    expect(top).toMatch(/… ──╮$/)
  } finally {
    if (prevTerm === undefined) delete process.env.TERM; else process.env.TERM = prevTerm
  }
})

test('duplicate issue steps cycle cleanly without getting stuck and Earlier findings avoids stray blank lines', () => {
  const snap = snapshot()
  snap.issues[0] = { ...snap.issues[0]!, steps: [6, 23, 97, 97, 115] }
  const { pane } = expanded({ snapshot: snap }, 24)
  pane.handleInput('3')
  expect(plain(pane.render(80))).toContain('[6], 23, 97, 115')
  pane.handleInput(']')
  expect(plain(pane.render(80))).toContain('e Step 23')
  pane.handleInput(']')
  expect(plain(pane.render(80))).toContain('e Step 97')
  pane.handleInput(']')
  expect(plain(pane.render(80))).toContain('e Step 115')
  // Errors-only timeline keeps no stray empty line between Earlier findings and the following Turn rule.
  snap.timeline_history = { steps: [{ ...snap.timeline[0]!, step: 5, turn: 2, errors: 1 }], omitted_errors: 0 }
  pane.handleInput('7')
  pane.handleInput('e')
  const lines = pane.render(80).map(l => stripTerminalSequences(l).trim())
  const earlierIdx = lines.findIndex(l => l.includes('Earlier findings'))
  expect(earlierIdx).toBeGreaterThan(-1)
  expect(lines[earlierIdx + 1]).toContain('Turn 2')
})
