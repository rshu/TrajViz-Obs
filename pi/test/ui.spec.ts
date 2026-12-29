import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import type { Theme, ThemeColor } from '@earendil-works/pi-coding-agent'
import { compositeTuiLine, stripTerminalSequences, visibleWidth } from '@earendil-works/pi-tui'
import { SNAPSHOT } from '../../hooks/testdata/snapshot.js'
import { fixPreviewLines, FramedComponent, ObsPane, TABS, renderOverview, sparkline, type PaneActions, type PaneState } from '../src/ui.js'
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
      const result = harness({ snapshot: snap }).pane.render(90).join('\n')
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
    const { pane } = harness({ snapshot: snap })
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
    actions.step = n => calls.push(n)
    const result = plain(pane.render(56))
    expect(result).toContain('1. Repeated searches')
    expect(result).toContain('→ Narrow the search.')
    expect(result).toContain('Steps 0, 7, 18 · g Go to step')
    expect(result.match(/g Go to step/g)).toHaveLength(1)
    expect(result).not.toContain('Tool sequences')
    for (const key of ['g', '0', '\r']) pane.handleInput(key)
    expect(calls).toEqual([0])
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
      const result = plain(harness({ tab }, 200).pane.render(100))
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
    expect(result).toContain('Steps 311')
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
    const overview = plain(harness({ snapshot: snap }, 200).pane.render(100))
    expect(overview).toContain('Tokens —')
    expect(overview).toContain('Elapsed —')
    expect(overview).toContain('Token total incomplete')
    expect(overview).toContain('3 unknown tool outcomes')
    expect(overview).toMatch(/—[▁_]/)
    const context = plain(harness({ snapshot: snap, tab: 5 }, 200).pane.render(100))
    expect(context).toContain('input: —')
    expect(context).toContain('output: 0')
    expect(context).toContain('0 compactions')
    expect(context).toContain('— of — tokens')
    const tools = plain(harness({ snapshot: snap, tab: 1 }, 200).pane.render(100))
    expect(tools).toContain('— observed failures · 3 unknown outcomes')
    expect(tools).not.toContain('0 failed')
  })

  test('resumed sessions distinguish observed failures and peak usage from unavailable live metrics', () => {
    const snap = snapshot()
    Object.assign(snap.tools, { success_rate: null, failed: 1, unknown: 1 })
    snap.health = ['tool_success', 'errors'].map(metric => ({ metric, label: '?', status: 'unknown', detail: '' }))
    Object.assign(snap.context, { current_pct: null, current_occupancy: null, peak_pct: 17, peak_occupancy: 170_000, window: 1_000_000 })
    const { pane, state } = harness({ snapshot: snap }, 100)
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
    expect(failed).toContain('Steps 311')
    expect(plain(renderOverview(undefined, 80, theme))).toContain('Waiting for session activity')
  })

  test('dashboard URL stays visible inside the pane and untrusted control sequences are removed', () => {
    const result = plain(harness({ dashboardUrl: 'http://127.0.0.1:7891/' }).pane.render(80))
    expect(result).toContain('Dashboard: http://127.0.0.1:7891/')
    expect(plain(harness({ watchPaused: true }).pane.render(100))).toContain('0 Live · Saved session')
    const unsafe = harness({ dashboardUrl: 'http://127.0.0.1:7891/\x1b]52;c;c2VjcmV0\x07' }).pane.render(80).join('\n')
    expect(unsafe).not.toContain('52;c;')
    for (const width of [1, 2, 12, 32, 80]) for (const line of harness({ dashboardUrl: 'http://127.0.0.1:7891/' }, 16).pane.render(width)) expect(visibleWidth(line)).toBeLessThanOrEqual(width)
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

  test('theme colors distinguish headings, measured health and problems', () => {
    const snap = snapshot()
    snap.health = [
      { metric: 'working', status: 'ok', label: 'good', detail: 'observed' },
      { metric: 'attention', status: 'warning', label: 'check', detail: 'observed' },
      { metric: 'failure', status: 'error', label: 'failed', detail: 'observed' },
    ]
    const result = harness({ snapshot: snap }, 150).pane.render(100).join('\n')
    expect(result).toContain('\x1b[32m✓ Working:')
    expect(result).toContain('\x1b[33m! Attention:')
    expect(result).toContain('\x1b[31m× Failure:')
    expect(result).toContain('\x1b[34m── Top issues ')
  })

  test('native model-pricing estimates are marked while provider costs retain exact zeroes', () => {
    const snap = snapshot()
    snap.engine_usage = { cost: { usd: 0, source: 'estimate' } }
    expect(plain(renderOverview(snap, 100, theme))).toContain('Cost ~$0.00')
    expect(plain(harness({ snapshot: snap }, 100).pane.render(100))).toContain('Cost ~$0.00')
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
    expect(calls).toEqual(['refresh', 'dashboard', 'watch', 'close'])
    expect(state.watch).toBe(false)
    expect(plain(pane.render(80))).toContain('Watch: Off')
  })

  test('f expands independently from z focus mode without losing the selected tab and x closes it', () => {
    const { pane, state, calls } = harness({ tab: 2 }, 18)
    const before = plain(pane.render(72))
    expect(before).toContain('▸ 3 Issues')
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
      const result = plain(harness({ snapshot: snap }, 200).pane.render(100))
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
    expect(plain(harness({ snapshot: snap, tab: 1 }, 100).pane.render(80))).toMatch(/Read · 1 call\n/)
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
    expect(plain(pane.render(70))).toContain('Steps 311')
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
    const overview = plain(harness({ tab: 0 }, 24).pane.render(80))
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
    // Wave C: Agents omits 0 failed on clean agents, Overview distinguishes issue count from Tab 3, 40-col header retains x Close.
    const agentsPlain = plain(h.pane.render(72))
    expect(agentsPlain).not.toMatch(/\b0 failed\b/)
    h.pane.handleInput('1')
    const ov72 = plain(h.pane.render(72))
    expect(ov72).toContain('2 issues · 3 All')
    const ov40 = plain(h.pane.render(40))
    expect(ov40).toContain('x Close')
  })

  test('Ratatui callout boxes align on every row, FramedComponent embeds title, and overflowing bodies render a scrollbar', () => {
    const prevTerm = process.env.TERM
    process.env.TERM = 'xterm-256color'
    try {
      const snap = snapshot()
      for (const tab of [0, 2]) {
        const h = harness({ tab, snapshot: snap }, 28)
        const lines = h.pane.render(80).map(line => stripTerminalSequences(line))
        const boxLines = lines.filter(line => /^[╭│╰]/.test(line))
        expect(boxLines.length).toBeGreaterThanOrEqual(3)
        for (const line of boxLines) expect(visibleWidth(line)).toBe(80)
      }
      // Overflowing viewport renders the vertical scrollbar track/thumb on the right edge without exceeding columns.
      const short = harness({ tab: 0, snapshot: snap }, 14)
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
