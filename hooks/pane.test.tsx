import { expect, mock, test, type Engine, type MockClock } from 'claude-code/testing'
import { isRuntimeProbe, runtimeReply, runtimeState } from './testdata/runtime'
import type { On, PaneOpenArgs, RenderSurface, UiOpenResult } from 'claude-code'
import { parseArgs } from './lib/args'
import { localizedPageLabel } from '../shared/language'
import { formatTables } from '../shared/terminal-tables'
import { SNAPSHOT } from './testdata/snapshot'
import { PARTIAL_SNAPSHOT } from './testdata/quality'
import { adjacentTab, paneShortcut, PANE_USAGE_TIMEOUT_MS } from './render/pane'

const HOME = '/Users/me'
const CWD = '/Users/me/p'
const CACHE = `${HOME}/.cache/trajviz-obs`
const VENV_PY = `${CACHE}/envs/0123456789abcdef01234567/0123456789abcdef0123456789abcdef/bin/python`
const STATE_PATH = `${CACHE}/state.json`
const STATE_JSON = JSON.stringify(runtimeState(VENV_PY))
const DERIVED = `${HOME}/.claude/projects/-Users-me-p/abc.jsonl`
const USAGE = { startedAt: 0, context: { window: 1_000_000, percent: 24 }, rateLimits: [], cost: { usd: 1.25 } }
const BREAKDOWN = {
  ...USAGE,
  context: {
    ...USAGE.context,
    breakdown: {
      categories: [
        { name: 'System prompt', tokens: 12_000, color: 'promptBorder', isDeferred: false, kind: 'used' },
        { name: 'MCP tools', tokens: 262, color: 'inactive', isDeferred: false, kind: 'used' },
        { name: 'Messages', tokens: 227_738, color: 'inactive', isDeferred: false, kind: 'used' },
        { name: 'Free space', tokens: 760_000, color: 'permission', isDeferred: false, kind: 'free' },
      ],
      totalTokens: 240_000,
      maxTokens: 1_000_000,
      rawMaxTokens: 1_000_000,
      autocompactSource: 'default',
      percentage: 24,
      gridRows: [],
      model: 'claude-sonnet-4-5',
      memoryFiles: [],
      mcpTools: [],
      agents: [],
      isAutoCompactEnabled: true,
    },
  },
}
const NOW = 1_761_150_000_000

/** A second snapshot, told from the fixture by its step count. */
const SECOND = { ...SNAPSHOT, counts: { ...SNAPSHOT.counts, assistant_steps: 350 } }
const ACTIONABLE = {
  ...SNAPSHOT,
  issues: [{ ...SNAPSHOT.issues[0]!, steps: [0, 142], suggestion: 'Narrow the next read.', issue_id: 3, auto_fix_id: 3 }, ...SNAPSHOT.issues.slice(1)],
}

type RunAnswer = { exitCode: number; stdout: string }
const json = (doc: unknown): RunAnswer => ({ exitCode: 0, stdout: `${JSON.stringify(doc)}\n` })

type Host = {
  clock: MockClock
  runs: string[]
  opens: PaneOpenArgs[]
  closes: string[]
  feedback: string[]
  notices: string[]
  actions: string[]
  statuses: (string | undefined)[]
  snapshots: number
  usageArgs: unknown[]
  bridgeCalls: string[][]
  responses: Record<string, unknown>
  cold?: boolean
  onOpen?: () => Promise<void>
  onSnapshot?: () => Promise<void>
  usageBlock: { wait: Promise<void>; started: () => void } | null
}

/**
 * The host beneath `/obs` and its pane: env, files, session, usage (the
 * breakdown when asked), the bridge's `snapshot` answers in order (the last
 * one repeats), and the engine's pane calls recorded.
 */
function host(on: On, snapshots: unknown[], placed: UiOpenResult = { isPlaced: true }): Host {
  const clock = mock.clock(on, { now: NOW })
  const h: Host = { clock, runs: [], opens: [], closes: [], feedback: [], notices: [], actions: [], statuses: [], snapshots: 0, usageArgs: [], bridgeCalls: [], responses: {}, usageBlock: null }
  on('command.register', () => ({ value: { command: 'obs' } }))
  on('tool.register', () => ({ value: { tool: 'mcp__trajviz-obs__obs' } }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('session.id', () => ({ value: 'abc' }))
  on('session.cwd', () => ({ value: CWD }))
  on('session.usage', async (_, e) => {
    h.usageArgs.push(e)
    const block = h.usageBlock
    h.usageBlock = null
    if (block) { block.started(); await block.wait }
    return { value: e?.breakdown ? BREAKDOWN : USAGE }
  })
  mock.env(on, { HOME, TRAJVIZ_OBS_TELEMETRY: '0' })
  on('fs.read', (_, e) => (e.path === STATE_PATH && !h.cold ? { value: STATE_JSON } : { deny: `ENOENT: ${e.path}` }))
  on('fs.exists', (_, e) => ({ value: e.path === VENV_PY || e.path === DERIVED }))
  on('ui.toast', (_, e) => {
    if (!e.isRemoval) h.notices.push(e.text)
    if (e.key === 'obs-refresh' && e.place === 'bar') h.feedback.push(e.text)
    if (e.key?.startsWith('obs-action-') && e.place === 'bar') h.actions.push(e.isRemoval ? 'cleared' : e.text)
    return { value: undefined }
  })
  on('ui.status', (_, e) => { h.statuses.push(e.text); return { value: undefined } })
  on('ui.open', async (_, e) => {
    h.opens.push(e)
    await h.onOpen?.()
    return { value: placed }
  })
  on('ui.close', (_, e) => {
    h.closes.push(e.id)
    return { value: undefined }
  })
  on('process.run', async (_, e) => {
    if (e.argv[0] === 'uv' && e.argv[1] === '--version') return { value: { ...runtimeReply, stdout: 'uv 0.9.0' } }
    if (isRuntimeProbe(e.argv)) return { value: runtimeReply }
    h.bridgeCalls.push(e.argv.slice(3))
    if (e.argv[3] === 'resolve') return { value: { exitCode: 0, stdout: JSON.stringify({ path: '/outside/my run.jsonl', session_id: 'other', kind: 'file' }), stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }
    const extra = h.responses[e.argv[3]!]
    if (extra) return { value: { ...json(extra), stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }
    if (e.argv[3] !== 'snapshot') return { deny: `cannot start ${e.argv[0]}` }
    await h.onSnapshot?.()
    const a = json(snapshots[Math.min(h.snapshots++, snapshots.length - 1)])
    return { value: { exitCode: a.exitCode, stdout: a.stdout, stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }
  })
  // Match native re-entry: a plugin's queued command cannot reach its own
  // command.run handler. Actions must dispatch directly and print the result.
  on('command.run', (_, e) => {
    if (e.origin.kind === 'plugin') throw new Error('native command.run re-entry')
    return { text: 'unexpected command.run fallback' }
  })
  on('ui.log', (_, e) => {
    if (e.to === 'transcript' && e.text.startsWith('/obs ')) h.runs.push(e.text.split('\n')[0]!.slice(5))
    return { value: undefined }
  })
  return h
}

type Presentation = { isFullscreen: boolean; columns: number }
const MAIN: Presentation = { isFullscreen: false, columns: 80 }
const WIDE: Presentation = { isFullscreen: true, columns: 160 }

const obs = ($: { command: { run: (args: never) => Promise<{ text?: string }> } }, args = '', presentation: Presentation = MAIN): Promise<string> =>
  $.command.run({ command: 'obs', args, origin: { kind: 'composer' }, presentation } as never).then(r => r.text ?? '')

/** The pane as a surface mounts it, `bodyColumns` wide. */
const pane = (surface: RenderSurface, bodyColumns: number, placement: 'dock' | 'inline' | 'full' = 'dock', bodyRows = 40) =>
  ({
    plugin: 'trajviz-obs',
    surface,
    component: 'Pane',
    requestId: 'obs',
    props: { title: 'obs', isFocused: true, bodyColumns, placement, scroll: { offset: 0, bodyRows }, view: {} },
  }) as const

const TABS = ['Overview', 'Tools', 'Issues', 'Patterns', 'Agents', 'Context', 'Timeline']
// The Claude host flattens nested Text nodes and drops their keys. Count only
// composed fill + track rows, excluding their individual spans and separators.
const GAUGE = /^━+─+ *$/

function gate() {
  let start: () => void = () => {}
  let release: () => void = () => {}
  const started = new Promise<void>(resolve => { start = resolve })
  const wait = new Promise<void>(resolve => { release = resolve })
  return { started, release, block: () => { start(); return wait } }
}

test('the first drawing precedes ui.open completion, then follows only real setup phases and the snapshot', async ($, on) => {
  const h = host(on, [SNAPSHOT])
  const mounting = gate(), snapshot = gate()
  const phases = ['wait', 'create', 'install', 'verify'].map(marker => ({ marker, ...gate() }))
  h.cold = true
  h.onOpen = mounting.block
  h.onSnapshot = snapshot.block
  let installers = 0
  on('process.spawn', async function* (_, e) {
    expect(e.argv.some(arg => arg.endsWith('bridge/bootstrap.py'))).toBe(true)
    installers++
    for (const phase of phases) {
      yield { stream: 'stderr' as const, text: 'obs-pha' }
      yield { stream: 'stderr' as const, text: `se: ${phase.marker}\nPrivate installer output\n` }
      await phase.block()
    }
    h.cold = false
    yield { stream: 'stdout' as const, text: STATE_JSON }
    return { value: { code: 0, signal: null } }
  })
  await $.session.start({ cwd: CWD, surface: 'terminal', isInteractive: true })
  const result = obs($)
  await mounting.started
  const ui = await $.ui.mount(pane('terminal', 56))
  expect(await ui.find({ type: 'Text', text: /Opening session/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /Esc to return to prompt/ })).toBeDefined()
  expect(await ui.find({ key: 'close' })).toBeDefined()
  expect(await ui.find({ key: 'refresh' })).toBeUndefined()
  expect(h.usageArgs).toHaveLength(0)
  mounting.release()
  const labels = [/Waiting for another session/, /Creating Python environment/, /Installing agent-trajviz/, /Verifying the runtime/]
  for (const [index, phase] of phases.entries()) {
    await phase.started
    await h.clock.settle()
    expect(await ui.find({ type: 'Text', text: labels[index] })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: /Private installer|No snapshot yet/ })).toBeUndefined()
    if (index === 1) expect(await obs($)).toBe('')
    phase.release()
  }
  await snapshot.started
  expect(await ui.find({ type: 'Text', text: /Analyzing steps/ })).toBeDefined()
  snapshot.release()
  expect(await result).toBe('')
  expect(installers).toBe(1)
  expect(h.snapshots).toBe(1)
  expect(await ui.find({ key: 'refresh' })).toBeDefined()
  expect(await ui.find({ key: 'pane-metrics' })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /Analyzing steps|Opening session/ })).toBeUndefined()
  await ui.unmount()
})

test('dismissing a cold pane never reopens it or prints a late result', async ($, on) => {
  const h = host(on, [{ empty: true, reason: 'no_steps', transcript: { path: DERIVED } }])
  const snapshot = gate()
  h.onSnapshot = snapshot.block
  await $.session.start({ cwd: CWD, surface: 'terminal', isInteractive: true })
  const result = obs($)
  await snapshot.started
  const ui = await $.ui.mount(pane('terminal', 56))
  await ui.press({ key: 'close' })
  await ui.unmount()
  snapshot.release()
  expect(await result).toBe('')
  expect(h.opens).toHaveLength(1)
  expect(h.closes).toEqual(['obs'])
  expect(h.runs).toEqual([])
})

test('failed first load explains the next action and can be retried in place', async ($, on) => {
  const h = host(on, [{ error: { code: 'not_found', message: 'no transcript' } }, SNAPSHOT])
  await $.session.start({ cwd: CWD, surface: 'terminal', isInteractive: true })
  expect(await obs($)).toContain('No transcript')
  const ui = await $.ui.mount(pane('terminal', 56))
  expect(await ui.find({ type: 'Text', text: /Send one prompt/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /No snapshot yet/ })).toBeUndefined()
  await ui.press({ key: 'refresh' })
  expect(await ui.find({ key: 'pane-metrics' })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /Send one prompt/ })).toBeUndefined()
  expect(h.snapshots).toBe(2)
  await ui.unmount()
})

test('a warm refresh keeps previous metrics visible and removes the redundant refresh action', async ($, on) => {
  const h = host(on, [SNAPSHOT, SECOND])
  await $.session.start({ cwd: CWD, surface: 'terminal', isInteractive: true })
  await obs($)
  const ui = await $.ui.mount(pane('terminal', 56))
  const snapshot = gate()
  h.onSnapshot = snapshot.block
  const refreshing = ui.press({ key: 'refresh' })
  await snapshot.started
  expect(await ui.find({ type: 'Text', text: /Analyzing steps/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: '311' })).toBeDefined()
  expect(await ui.find({ key: 'refresh' })).toBeUndefined()
  snapshot.release()
  await refreshing
  expect(await ui.find({ type: 'Text', text: '350' })).toBeDefined()
  expect(await ui.find({ key: 'refresh' })).toBeDefined()
  await ui.unmount()
})

/** The next usage RPC stays pending until the test releases it. */
function blockUsage(h: Host): { started: Promise<void>; release: () => void } {
  let started: () => void = () => {}
  let release: () => void = () => {}
  const entered = new Promise<void>(resolve => { started = resolve })
  const wait = new Promise<void>(resolve => { release = resolve })
  h.usageBlock = { wait, started }
  return { started: entered, release }
}

test('pending live usage falls back to the captured figures without leaving a blank pane', async ($, on) => {
  const h = host(on, [SNAPSHOT])
  await $.session.start({ cwd: CWD, surface: 'terminal', isInteractive: true })
  await obs($)
  const blocked = blockUsage(h)
  let drawn = false
  const mounting = $.ui.mount(pane('terminal', 56)).then(ui => { drawn = true; return ui })
  await blocked.started
  await h.clock.advance(PANE_USAGE_TIMEOUT_MS - 1)
  expect(drawn).toBe(false)
  await h.clock.advance(1)
  const wasDrawn = drawn
  blocked.release()
  const ui = await mounting
  expect(wasDrawn).toBe(true)
  expect(await ui.find({ key: 'refresh' })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /^24%$/ })).toBeDefined()
  await ui.unmount()
})

test('a delayed Context breakdown keeps controls and captured usage available', async ($, on) => {
  const h = host(on, [SNAPSHOT])
  await $.session.start({ cwd: CWD, surface: 'terminal', isInteractive: true })
  await obs($)
  const before = await $.ui.mount(pane('terminal', 56))
  await before.press({ key: 'tab:6' })
  await before.unmount()
  const blocked = blockUsage(h)
  const mounting = $.ui.mount(pane('terminal', 56))
  await blocked.started
  await h.clock.advance(PANE_USAGE_TIMEOUT_MS)
  const ui = await mounting
  expect(await ui.find({ key: 'tab:6' })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /Claude Code context · 24%/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /Breakdown unavailable/ })).toBeDefined()
  blocked.release()
  await ui.unmount()
})

test('a failed pane drawing offers retry and close without reading the broken state again', async ($, on) => {
  const h = host(on, [SNAPSHOT])
  let broken = true
  let latestReads = 0
  on('state.get', { plugin: 'trajviz-obs', key: 'latest' }, (_, e, next) => {
    latestReads++
    if (broken) return { deny: 'transient pane state read failure' }
    return next(e)
  })
  const ui = await $.ui.mount(pane('terminal', 56))
  expect(await ui.find({ type: 'Text', text: /Unable to draw the obs pane/ })).toBeDefined()
  expect(await ui.find({ key: 'retry' })).toBeDefined()
  expect(latestReads).toBe(1)
  broken = false
  await ui.press({ key: 'retry' })
  expect(await ui.find({ key: 'refresh' })).toBeDefined()
  expect(await ui.find({ key: 'retry' })).toBeUndefined()
  await ui.unmount()
  broken = true
  const failed = await $.ui.mount(pane('terminal', 56))
  await failed.press({ key: 'close' })
  expect(h.closes).toEqual(['obs'])
  await failed.unmount()
})

test('terminal output escape sequences in snapshot text do not invalidate a pane', async ($, on) => {
  const marked = {
    ...SNAPSHOT,
    tools: { ...SNAPSHOT.tools, by_tool: SNAPSHOT.tools.by_tool.map((tool, i) => i === 0 ? { ...tool, tool: '\u0000Bash' } : tool) },
    issues: SNAPSHOT.issues.map((issue, i) => i === 0 ? { ...issue, title: '\u001b[31mObserved failure\u001b[0m', evidence: 'tool output\u0000after nul' } : issue),
    patterns: { ...SNAPSHOT.patterns, repeated_searches: [{ query: 'search\u001b[31m output\u001b[0m', count: 3 }] },
    agents: SNAPSHOT.agents.map((agent, i) => i === 0 ? { ...agent, label: 'Agent diagnostic\u0007' } : agent),
    context: { ...SNAPSHOT.context, window_source: 'engine\u001b[31m' },
    timeline: SNAPSHOT.timeline.map((step, i) => i === 0 ? { ...step, preview: '\u001b]0;terminal title\u0007Timeline diagnostic text\u001b[32m\u0000\rprogress\u001b[0m' } : step),
  }
  host(on, [marked])
  await $.session.start({ cwd: CWD, surface: 'terminal', isInteractive: true })
  await obs($)
  for (const surface of ['terminal', 'desktop'] as const) {
    const ui = await $.ui.mount(pane(surface, 56))
    await ui.press({ key: 'tab:1' })
    expect(await ui.find({ key: 'refresh' })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: /Observed failure/ })).toBeDefined()
    await ui.press({ key: 'tab:3' })
    expect(await ui.find({ type: 'Text', text: /tool output.*after nul/ })).toBeDefined()
    await ui.press({ key: 'tab:7' })
    expect(await ui.find({ type: 'Text', text: /Timeline diagnostic text/ })).toBeDefined()
    for (let tab = 1; tab <= 7; tab++) {
      await ui.press({ key: `tab:${tab}` })
      expect((await ui.find({ key: `tab:${tab}` }))?.props['variant']).toBe('primary')
      expect(await ui.find({ key: 'refresh' })).toBeDefined()
      expect(await ui.find({ key: 'retry' })).toBeUndefined()
    }
    await ui.unmount()
  }
})

test('docked pane keys wrap around without taking confirmation focus or overriding other navigation', () => {
  const pane = { component: 'Pane', requestId: 'obs' } as const
  expect(paneShortcut({ ...pane, key: 'tab' }, undefined)).toBe('next')
  expect(paneShortcut({ ...pane, key: 'tab', shift: true }, 'issues')).toBe('previous')
  expect(adjacentTab(1, 'previous')).toBe(7)
  expect(adjacentTab(7, 'next')).toBe(1)
  expect(paneShortcut({ ...pane, key: 'escape' }, 'review')).toBe('cancel')
  expect(paneShortcut({ ...pane, key: 'escape' }, 'detail')).toBe('back')
  expect(paneShortcut({ ...pane, key: 'tab' }, 'review')).toBeUndefined()
  expect(paneShortcut({ ...pane, key: 'j' }, 'issues')).toBeUndefined()
  expect(paneShortcut({ ...pane, key: 'j' }, 'detail')).toBe('pane:scrollDown')
  expect(paneShortcut({ ...pane, key: 'k' }, undefined)).toBe('pane:scrollUp')
  expect(paneShortcut({ ...pane, key: 'tab', shift: true }, 'issues', true)).toBe('stay')
  expect(paneShortcut({ ...pane, key: 'j' }, 'issues', true)).toBe('pane:scrollDown')
  expect(paneShortcut({ ...pane, key: 'escape' }, 'detail', true)).toBe('hideKeys')
  expect(paneShortcut({ ...pane, key: 'escape' }, 'review', true)).toBe('cancel')
  expect(paneShortcut({ ...pane, key: 'escape', ctrl: true }, undefined, true)).toBeUndefined()
  expect(paneShortcut({ ...pane, key: 'k', ctrl: true }, undefined)).toBeUndefined()
  expect(paneShortcut({ ...pane, key: 'tab', meta: true }, undefined)).toBeUndefined()
  for (let n = 1; n <= 7; n++) {
    const digit = { ...pane, key: String(n) }
    expect(paneShortcut(digit, 'issues', false, true)).toBe(n)
    expect(paneShortcut(digit, undefined)).toBeUndefined()
    expect(paneShortcut(digit, 'review', false, true)).toBeUndefined()
    expect(paneShortcut(digit, undefined, true, true)).toBeUndefined()
    expect(paneShortcut({ ...digit, ctrl: true }, undefined, false, true)).toBeUndefined()
  }
})

test('the expanded terminal and desktop show the complete snapshot with all seven tabs', async ($, on) => {
  host(on, [SNAPSHOT])
  await $.session.start({ cwd: CWD, surface: 'terminal', isInteractive: true })
  await obs($)

  for (const surface of ['terminal', 'desktop'] as const) {
    const ui = await $.ui.mount(pane(surface, 80, surface === 'terminal' ? 'full' : 'dock'))
    // The tab bar: seven plain Buttons with hotkeys 1–7, the open one primary.
    for (const [i, label] of TABS.entries()) {
      const tab = await ui.find({ key: `tab:${i + 1}` })
      expect(tab?.type).toBe('Button')
      expect(tab?.props).toMatchObject({ label: i === 0 ? '▸ Overview' : label, hotkey: String(i + 1), plain: true })
    }
    expect((await ui.find({ key: 'tab:1' }))?.props['variant']).toBe('primary')
    expect((await ui.find({ key: 'tab:3' }))?.props['dimColor']).toBe(true)
    // The action row.
    expect((await ui.find({ key: 'refresh' }))?.props).toMatchObject({ hotkey: 'r' })
    expect((await ui.find({ key: 'watch' }))?.props).toMatchObject({ hotkey: 'w', label: 'Watch: On' })
    expect((await ui.find({ key: 'dashboard' }))?.props).toMatchObject({ hotkey: 'd' })
    // The expanded view includes the aligned metrics, trends and phase history.
    expect(await ui.find({ type: 'Text', text: /Tool success 96\.4%/ })).toBeUndefined()
    expect(await ui.find({ type: 'Text', text: /✓ 96\.4%, 7 failed/ })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: /^311$/ })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: /^24%$/ })).toBeDefined()
    expect(await ui.find({ key: 'pane-metrics' })).toBeDefined()
    expect(await ui.findAll({ type: 'Text', text: GAUGE })).toHaveLength(2)
    expect(await ui.find({ type: 'Text', text: 'Cache read' })).toBeDefined()
    expect(await ui.findAll({ type: 'Text', text: '95%' })).toHaveLength(1)
    expect(await ui.find({ type: 'Text', text: /^Phases .*explore .*→ implement .*→ verify/ })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: /Edit loop on hooks\/lib\/state\.ts/ })).toBeDefined()
    expect((await ui.find({ type: 'Text', text: /skipped sub-agent log/ }))?.props['color']).toBe('warning')
    for (const key of ['tokens', 'durations', 'context']) expect(await ui.find({ key: `trend:${key}` })).toBeDefined()
    expect(await ui.findAll({ type: 'Raster' })).toHaveLength(0)
    // The footer exposes freshness and watch state without repeating the metrics above.
    const footer = surface === 'terminal' ? /^Updated \d\d:\d\d:\d\d · Esc restore$/ : /^Updated \d\d:\d\d:\d\d · \/obs help$/
    expect(await ui.find({ type: 'Text', text: footer })).toBeDefined()
    expect(!!await ui.find({ key: 'show-keys' })).toBe(surface === 'terminal')
    await ui.unmount()
  }
})

test('the focused keyboard guide replaces pane actions and preserves the selected issue and review', async ($, on) => {
  const h = host(on, [ACTIONABLE])
  await $.session.start({ cwd: CWD, surface: 'terminal', isInteractive: true })
  await obs($)
  const ui = await $.ui.mount(pane('terminal', 40))
  expect((await ui.find({ key: 'show-keys' }))?.props.hotkey).toBe('?')
  const usageReads = h.usageArgs.length
  await ui.press({ key: 'show-keys' })
  expect(h.usageArgs).toHaveLength(usageReads)
  expect((await ui.find({ key: 'hide-keys' }))?.props.hotkey).toBe('?')
  expect(await ui.findAll({ type: 'Button' })).toHaveLength(1)
  expect(await ui.find({ type: 'Text', text: /^a +Preview #3/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /^e +Step 0/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /Scroll down/ })).toBeDefined()
  await ui.press({ key: 'hide-keys' })
  await ui.press({ key: 'tab:3' })
  await ui.press({ key: 'issue-next' })
  await ui.press({ key: 'show-keys' })
  expect(await ui.find({ type: 'Text', text: /^e +Step 139/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /previous issue/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /Preview/ })).toBeUndefined()
  await ui.press({ key: 'hide-keys' })
  expect((await ui.find({ key: 'tab:3' }))?.props.variant).toBe('primary')
  expect((await ui.find({ key: 'evidence' }))?.props.label).toBe('Step 139')
  await ui.press({ key: 'ask-ai' })
  expect(await ui.find({ key: 'show-keys' })).toBeUndefined()
  expect((await ui.find({ key: 'cancel' }))?.props.autoFocus).toBe(true)
  await ui.press({ key: 'cancel' })
  expect(h.bridgeCalls.map(c => c[0])).toEqual(['snapshot'])
  await ui.unmount()
})

test('full-screen and pinned keyboard guides omit unavailable actions and reset on blur', async ($, on) => {
  host(on, [{ ...ACTIONABLE, transcript: { ...ACTIONABLE.transcript, session_id: 'other', path: '/outside/my run.jsonl' } }])
  await $.session.start({ cwd: CWD, surface: 'terminal', isInteractive: true })
  await obs($, 'pane --session other')
  const event = pane('terminal', 56)
  const ui = await $.ui.mount({ ...event, props: { ...event.props, placement: 'full' } })
  await ui.press({ key: 'show-keys' })
  expect((await ui.find({ key: 'hide-keys' }))?.props.label).toBe('Back')
  expect(await ui.find({ type: 'Text', text: /^0 +Return to live/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /Esc|Tab|watch|Preview|Scroll down/ })).toBeUndefined()
  await ui.redraw({ ...event.props, isFocused: false })
  expect(await ui.find({ key: 'show-keys' })).toBeUndefined()
  expect(await ui.find({ key: 'hide-keys' })).toBeUndefined()
  await ui.redraw(event.props)
  expect(await ui.find({ key: 'unpin' })).toBeDefined()
  await ui.unmount()
})

/** Opens tab `n` as a hotkey does (a press on a mounted pane) and mounts the pane afresh on it. */
async function openTab($: Engine, n: number, bodyColumns = 80) {
  const before = await $.ui.mount(pane('terminal', bodyColumns))
  expect(await before.press({ key: `tab:${n}` })).toEqual({ element: `tab:${n}` })
  await before.unmount()
  const ui = await $.ui.mount(pane('terminal', bodyColumns))
  expect((await ui.find({ key: `tab:${n}` }))?.props['variant']).toBe('primary')
  return ui
}

test('Patterns opens only the cited steps in order and returns to the same pane', async ($, on) => {
  const patterns = { ...SNAPSHOT.patterns, insights: [
    { title: 'Repeated searches', evidence: '3 attempts for the same query.', action: 'Narrow the search.', steps: [0, 142] },
  ] }
  const h = host(on, [{ ...SNAPSHOT, patterns }])
  h.responses.step = { text: 'Search evidence' }
  await $.session.start({ cwd: CWD, surface: 'terminal', isInteractive: true })
  await obs($)
  const ui = await openTab($, 4, 56)
  expect(await ui.find({ type: 'Text', text: '1. Repeated searches' })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: '→ Narrow the search.' })).toBeDefined()
  expect((await ui.find({ key: 'pattern:0:0' }))?.props.hotkey).toBe('e')
  await ui.press({ key: 'pattern:0:0' })
  await h.clock.settle()
  expect(await ui.find({ type: 'Text', text: 'Search evidence' })).toBeDefined()
  expect((await ui.find({ key: 'step-next' }))?.props.label).toBe('Step 142')
  await ui.press({ key: 'step-next' })
  await h.clock.settle()
  expect((await ui.find({ key: 'step-prev' }))?.props.label).toBe('Step 0')
  expect(await ui.find({ key: 'step-next' })).toBeUndefined()
  expect((await ui.find({ key: 'back' }))?.props.label).toBe('Patterns')
  await ui.press({ key: 'back' })
  expect((await ui.find({ key: 'pattern:0:142' }))?.props.hotkey).toBe('e')
  await ui.press({ key: 'citation-prev' })
  expect((await ui.find({ key: 'pattern:0:0' }))?.props.hotkey).toBe('e')
  await ui.press({ key: 'citation-prev' })
  expect((await ui.find({ key: 'pattern:0:142' }))?.props.hotkey).toBe('e')
  await ui.unmount()
})

test('Patterns shows commands, recovery and growth without detector syntax or raw fields', async ($, on) => {
  const patterns = {
    ...SNAPSHOT.patterns,
    tool_selection: [{ step: 0, command: 'cat src/index.ts', pattern: '^cat\\s+["\']?[/\\a-zA-Z]' }],
    failure_patterns: [{ cluster_label: 'Read: missing', steps: [2], count: 1, recovery_path: ['ToolSearch', 'Read'] }],
    error_clusters: { reliable: true, clusters: [
      { tool: 'Read', pattern: 'missing', steps: [2], count: 1 },
      { tool: 'Read', pattern: 'missing', steps: [9], count: 1 },
    ] },
    failure_chains: { metrics: {}, chains: [{ start: 2, end: 4, steps: [2, 4] }] },
    phase_regressions: [{ from_phase: 'report', to_phase: 'understand', step_idx: 4, span_fraction: 0.1429 }],
    repeated_searches: [{ signature: 'internal-signature', display: 'router', count: 3, steps: [0, 5, 9] }],
    hotspots: { top_growth: [{ index: 0, growth: 2850 }], lowest_cache_read: [{ index: 1, cache_ratio: 0 }],
      heaviest: [{ index: 5, tokens_total: 10100 }], costliest: [{ index: 3, usd: .2 }, { index: 5, usd: .0036 }, { index: 6, usd: 0 }] },
  }
  host(on, [{ ...SNAPSHOT, patterns }])
  await $.session.start({ cwd: CWD, surface: 'terminal', isInteractive: true })
  await obs($)
  for (const columns of [32, 56, 140]) {
    const ui = await openTab($, 4, columns)
    const output = (await ui.findAll({ type: 'Text' })).map(t => t.text).join('\n')
    expect(output).toContain('Step 0 · cat src/index.ts · try Read')
    expect(output).toContain('step 2 · recovery via ToolSearch → Read')
    expect(output).toContain('step 9')
    expect(output.match(/Read: missing/g)).toHaveLength(2)
    expect(output).toContain('steps 2, 4')
    expect(output).toContain('Step 4 · report → understand · 14.3% of steps')
    expect(output).toContain('router · 3× · steps 0, 5, 9')
    expect(output).toContain('Most tokens · #5 10k')
    expect(output).toContain('Highest cost · #3 $0.20 · #5 $0.0036 · #6 $0.00')
    expect(output).toContain('Context growth · #0 +2.9k')
    expect(output).toContain('Lowest cache read · #1 0%')
    expect(output).not.toMatch(/\^cat|cluster.label|recovery.path|group:|step.idx|span.fraction|internal-signature|\["ToolSearch"/i)
    expect(await ui.findAll({ type: 'Markdown' })).toHaveLength(0)
    await ui.unmount()
  }
})

test('partial captured evidence remains explicit across compact pane tabs', async ($, on) => {
  const original = JSON.stringify(PARTIAL_SNAPSHOT)
  host(on, [PARTIAL_SNAPSHOT])
  await $.session.start({ cwd: CWD, surface: 'terminal', isInteractive: true })
  await obs($, 'pane --session /saved/partial.json')
  for (const columns of [32, 56, 80]) {
    let ui = await openTab($, 1, columns)
    expect(await ui.find({ type: 'Text', text: /Token total incomplete/ })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: /fields? (?:unavailable|partial|unknown)/ })).toBeUndefined()
    expect((await ui.find({ type: 'Text', text: /— Tool success/ }))?.props['color']).toBeUndefined()
    await ui.unmount()
    ui = await openTab($, 2, columns)
    expect(await ui.find({ type: 'Text', text: /0 observed failures · 1 unknown outcome/ })).toBeDefined()
    await ui.unmount()
    ui = await openTab($, 4, columns)
    expect(await ui.find({ type: 'Text', text: /Patterns unavailable: required evidence was not recorded/ })).toBeDefined()
    await ui.unmount()
    ui = await openTab($, 5, columns)
    expect(await ui.find({ type: 'Text', text: /Activity by step/ })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: /Unknown outcomes/ })).toBeDefined()
    await ui.unmount()
    ui = await openTab($, 7, columns)
    expect(await ui.find({ type: 'Text', text: /1 tool \(1 unknown\)/ })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: /— tok/ })).toBeDefined()
    await ui.unmount()
  }
  expect(JSON.stringify(PARTIAL_SNAPSHOT)).toBe(original)
})

test('Timeline prioritizes recent steps, highlights failures and limits previews to one line', async ($, on) => {
  const timeline = Array.from({ length: 30 }, (_, step) => ({
    ...SNAPSHOT.timeline[0]!, step, category: 'tool_error', tool_calls: 3, errors: 1, tokens: 6100,
    duration_s: 1.2, preview: 'Failed command\n  with a very long preview ' + 'x'.repeat(160),
  }))
  host(on, [{ ...SNAPSHOT, timeline }])
  await $.session.start({ cwd: CWD, surface: 'terminal', isInteractive: true })
  await obs($)
  for (const width of [32, 56, 80]) {
    const ui = await openTab($, 7, width)
    const headers = await ui.findAll({ type: 'Text', text: /^(?:[×—] )?#/ })
    expect(headers).toHaveLength(20)
    expect(headers[0]!.text).toContain('#29 assistant')
    expect(await ui.find({ type: 'Text', text: /^× #0 / })).toBeUndefined()
    expect((await ui.find({ type: 'Text', text: /^× #29 assistant .*3 tools \(1 failed\) · 1\.2s · 6\.1k tok/ }))?.props).toMatchObject({ color: 'error', wrap: 'truncate-end' })
    expect((await ui.find({ type: 'Text', text: /^  Failed command with a very long preview/ }))?.props['wrap']).toBe('truncate-end')
    expect((await ui.find({ key: 'earlier' }))?.props.hotkey).toBe('o')
    await ui.press({ key: 'earlier' })
    expect((await ui.find({ key: 'newer' }))?.props.hotkey).toBe('n')
    expect(await ui.find({ type: 'Text', text: /^× #0 / })).toBeDefined()
    await ui.press({ key: 'newer' })
    expect(await ui.find({ type: 'Text', text: /^× #0 / })).toBeUndefined()
    await ui.unmount()
  }
})

test('Timeline filters earlier failures and preserves the filter when returning from a step', async ($, on) => {
  const row = SNAPSHOT.timeline[0]!
  const timeline = [
    { ...row, turn: 7, role: 'user', category: 'user', tokens: 0, duration_s: 0 },
    { ...row, turn: 7, step: 307, category: 'tool_calls', tool_calls: 1, errors: null, unknown_outcomes: 1 },
  ]
  const earlier = { ...row, step: 0, turn: 1, errors: 1 }
  const h = host(on, [{ ...SNAPSHOT, timeline, timeline_history: { steps: [earlier], omitted_errors: 0 } }])
  h.responses.step = { text: 'Earlier failure' }
  await $.session.start({ cwd: CWD, surface: 'terminal', isInteractive: true })
  await obs($)
  const ui = await openTab($, 7)
  expect(await ui.find({ type: 'Text', text: '── Turn 7 ──' })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: '#306 user' })).toBeDefined()
  expect((await ui.find({ key: 'timeline-filter' }))?.props.hotkey).toBe('e')
  await ui.press({ key: 'timeline-filter' })
  expect(await ui.find({ type: 'Text', text: '── Turn 7 ──' })).toBeUndefined()
  expect(await ui.findAll({ type: 'Text', text: /^(?:[×—] )?#/ })).toHaveLength(1)
  expect(await ui.find({ type: 'Text', text: '── Turn 1 ──' })).toBeDefined()
  await ui.press({ key: 'timeline:0' })
  await h.clock.settle()
  expect(await ui.find({ type: 'Text', text: 'Earlier failure' })).toBeDefined()
  await ui.press({ key: 'back' })
  expect(await ui.findAll({ type: 'Text', text: /^(?:[×—] )?#/ })).toHaveLength(1)
  await ui.press({ key: 'timeline-filter' })
  expect(await ui.findAll({ type: 'Text', text: /^(?:[×—] )?#/ })).toHaveLength(3)
  await ui.unmount()
})

test('the hotkeys switch tabs, and each tab draws its own rows', async ($, on) => {
  host(on, [SNAPSHOT])
  await $.session.start({ cwd: CWD, surface: 'terminal', isInteractive: true })
  await obs($)

  // Issues: every issue with its steps, evidence and why, and the bottlenecks; no KPIs.
  let ui = await openTab($, 3)
  expect((await ui.find({ key: 'tab:1' }))?.props['dimColor']).toBe(true)
  expect(await ui.findAll({ type: 'Text', text: /^[!×] \d\. / })).toHaveLength(3)
  expect(await ui.find({ type: 'Text', text: /steps 140, 142, 144/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /Edit: hooks\/lib\/state\.ts/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /same file was edited 6 times/ })).toBeDefined()
  expect((await ui.find({ type: 'Text', text: /^× 2\. claude plugin validate failed/ }))?.props.weight).toBe('regular')
  expect((await ui.find({ type: 'Text', text: /^× $/ }))?.props.color).toBe('error')
  expect(await ui.find({ type: 'Text', text: /Step 231  3m04s/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /^311$/ })).toBeUndefined()
  expect(await ui.findAll({ type: 'Raster' })).toHaveLength(0)
  await ui.unmount()

  // Tools: the totals, the bars and the files.
  ui = await openTab($, 2)
  expect(await ui.find({ type: 'Text', text: /^196 calls · Tool success 96\.4% · 7 failed$/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /^Bash/ })).toBeDefined()
  expect((await ui.find({ type: 'Text', text: /× 5 failed/ }))?.props['color']).toBe('error')
  expect((await ui.find({ type: 'Markdown' }))?.text).toContain('| hooks/lib/state.ts | 4 | 7 |')
  await ui.unmount()

  // Patterns: readable summaries work in a narrow dock and keep distinct failures.
  ui = await openTab($, 4)
  expect(await ui.find({ type: 'Text', text: 'Read → Edit → Bash · 23×' })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /Bash: validate refused/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /Bash: Found 1 error/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /hooks\/lib\/state.ts · 6 edits/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /Step 208 · 62% full/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /^Hotspots$/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /^Failure chains$/ })).toBeUndefined()
  await ui.unmount()

  // Agents: the table and the swimlane.
  ui = await openTab($, 5)
  expect(await ui.find({ type: 'Text', text: /Agent: Builder check/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /^Type: general-purpose$/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /^Steps: 49$/ })).toBeDefined()
  expect((await ui.find({ key: 'swimlane' }))?.type).toBe('Raster')
  await ui.unmount()

  // Context: TrajViz's numbers and series beside the engine's own breakdown.
  ui = await openTab($, 6)
  for (const text of ['Context window', '1M (engine)', 'Current', '712k', 'Peak', '745k', 'Remaining', '288k', '1 compaction · largest drop 402k']) {
    expect(await ui.find({ type: 'Text', text })).toBeDefined()
  }
  expect(await ui.find({ type: 'Text', text: /compactions at turns 209/ })).toBeDefined()
  expect((await ui.find({ key: 'context' }))?.type).toBe('Raster')
  // The gauge belongs to the recorded series. Live usage has its own heading.
  expect(await ui.find({ type: 'Text', text: /^ 71\.2%$/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /^Claude Code context · 24% of 1M$/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /^System prompt\s+12k$/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /<0\.1%$/ })).toBeDefined()
  expect((await ui.find({ type: 'Text', text: /^Free space\s+760k$/ }))?.props['dimColor']).toBe(true)
  await ui.unmount()

  // Timeline: one summary and an optional preview per step.
  ui = await openTab($, 7)
  expect(await ui.find({ type: 'Markdown' })).toBeUndefined()
  expect(await ui.find({ type: 'Text', text: '#311 assistant · tool · 1 tool · 3.2s · 410 tok' })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /Agent:|Tool calls:|Duration:/ })).toBeUndefined()
  expect(await ui.find({ type: 'Text', text: /Bash: claude plugin test \./ })).toBeDefined()
  await ui.unmount()

  // Back to the overview.
  ui = await openTab($, 1)
  expect(await ui.find({ type: 'Text', text: /^311$/ })).toBeDefined()
  await ui.unmount()
})

test('unavailable health metrics remain unavailable rather than becoming good', async ($, on) => {
  host(on, [{ ...SNAPSHOT, health: [{ metric: 'throughput', status: 'good', label: 'N/A', detail: 'No timing data' }] }])
  await $.session.start({ cwd: CWD, surface: 'terminal', isInteractive: true })
  await obs($)
  const ui = await $.ui.mount(pane('terminal', 80, 'full'))
  expect(await ui.find({ type: 'Text', text: '— throughput' })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: '● throughput good' })).toBeUndefined()
  await ui.unmount()
})

test('a narrow expanded overview keeps readable metrics and trends with a route to detailed charts', async ($, on) => {
  host(on, [SNAPSHOT])
  await $.session.start({ cwd: CWD, surface: 'terminal', isInteractive: true })
  await obs($)
  const ui = await $.ui.mount(pane('terminal', 40, 'full'))
  expect(await ui.find({ key: 'pane-metrics' })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /^95%$/ })).toBeDefined()
  const drag = await ui.find({ type: 'Text', text: /Open Dashboard for detailed charts/ })
  expect(drag?.text).toBe('Open Dashboard for detailed charts.')
  expect(drag?.props['dimColor']).toBe(true)
  expect(await ui.findAll({ type: 'Raster' })).toHaveLength(0)
  expect(await ui.find({ key: 'phases' })).toBeUndefined()
  expect(await ui.find({ key: 'pane-trends' })).toBeDefined()
  // The tabs still switch.
  expect((await ui.find({ key: 'tab:3' }))?.props['hotkey']).toBe('3')
  await ui.unmount()
})

test('the overview shows the auto-fix verdict inside a resumed worktree', async ($, on) => {
  const lines = ['✓ Auto-fix improved · Oversized tool output', 'Flagged steps 1 → 0 · Tools 3 → 2 · Errors 1 → 0',
    'Largest output 3k → 1k · Tokens 64k → 41k · Time 38s → 22s', 'Review the change with /obs auto_fix --finish']
  const summary = lines.join('\n')
  host(on, [{ ...SNAPSHOT, auto_fix_comparison: { summary, status: 'improved' } }])
  await $.session.start({ cwd: CWD, surface: 'terminal', isInteractive: true })
  await obs($)
  const ui = await $.ui.mount(pane('terminal', 56))
  expect((await ui.find({ type: 'Text', text: lines[0]! }))?.props['color']).toBe('success')
  for (const text of lines.slice(1)) expect(await ui.find({ type: 'Text', text })).toBeDefined()
  await ui.unmount()
})

test('the dock leads with one framed finding, a native step button and a compact session summary', async ($, on) => {
  host(on, [SNAPSHOT])
  await $.session.start({ cwd: CWD, surface: 'terminal', isInteractive: true })
  await obs($)
  const ui = await $.ui.mount(pane('terminal', 56))
  const frames = (await ui.findAll({ type: 'Box' })).filter(box => box.props.borderStyle)
  expect(frames).toHaveLength(1)
  expect((await ui.find({ key: 'top-issues' }))?.props).toMatchObject({ borderStyle: 'round', borderColor: 'warning' })
  expect(await ui.find({ type: 'Text', text: '3 issues' })).toBeDefined()
  expect((await ui.find({ type: 'Text', text: /^! 1\. Edit loop/ }))?.props.weight).toBe('bold')
  expect(await ui.find({ key: 'issue:1' })).toBeUndefined()
  const primary = await ui.find({ key: 'overview-step' })
  expect(primary?.props).toMatchObject({ variant: 'primary', label: 'Inspect step 140', hotkey: 'e' })
  expect(primary?.props.plain).not.toBe(true) // Claude Code supplies the button brackets.
  expect((await ui.find({ type: 'Text', text: /e Step 140/ }))?.props).toMatchObject({ weight: 'bold', inverse: true })
  expect((await ui.find({ key: 'show-keys' }))?.props).toMatchObject({ label: 'Keys', hotkey: '?' })
  const texts = (await ui.findAll({ type: 'Text' })).map(item => item.text)
  const next = texts.findIndex(text => text?.startsWith('Run the test after each edit'))
  expect(texts).toContain('Live · Build the obs plugin')
  expect(next).toBeGreaterThan(texts.indexOf('Live · Build the obs plugin'))
  expect(next).toBeLessThan(texts.indexOf('311'))
  for (const value of ['311', '4.8M', '52m02s', '~$1.25', '24%']) {
    expect((await ui.find({ type: 'Text', text: value }))?.props.weight).toBe('bold')
  }
  expect(await ui.findAll({ type: 'Text', text: GAUGE })).toHaveLength(1)
  expect(await ui.find({ key: 'pane-trends' })).toBeUndefined()
  expect(await ui.find({ type: 'Text', text: /^Phases |^95%$/ })).toBeUndefined()
  expect(await ui.findAll({ type: 'Raster' })).toHaveLength(0)
  await ui.press({ key: 'show-keys' })
  expect(await ui.find({ type: 'Text', text: /^e +Inspect step 140/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /^f +Expand pane/ })).toBeDefined()
  await ui.press({ key: 'hide-keys' })
  await ui.press({ key: 'tab:3' })
  expect(await ui.find({ type: 'Text', text: /Run the test after each edit/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /steps 140, 142, 144/ })).toBeDefined()
  await ui.unmount()
})

test('the dock inspects activity peaks in place and returns to Overview without losing the session', async ($, on) => {
  const series = {
    ...SNAPSHOT.series,
    durations: { steps: [0, 302], seconds: [3.1, 1.2], outliers: [] },
    tokens: { steps: [0, 302], fresh: [0, 120], cache_read: [50, 140], cache_write: [0, 0], output: [12, 41] },
  }
  const insights = [{ title: 'Large response', evidence: 'Load rose in this turn.', action: 'Review it.', steps: [302] }]
  const h = host(on, [{ ...ACTIONABLE, series, patterns: { ...SNAPSHOT.patterns, insights } }])
  h.responses.step = { text: 'Measured peak evidence' }
  await $.session.start({ cwd: CWD, surface: 'terminal', isInteractive: true })
  await obs($)
  const ui = await $.ui.mount(pane('terminal', 56, 'dock', 24))
  for (const [key, hotkey, step] of [['peak:time', 't', '0'], ['peak:tokens', 'u', '302']] as const) {
    expect((await ui.find({ key }))?.props.hotkey).toBe(hotkey)
    await ui.press({ key })
    await h.clock.settle()
    expect(h.bridgeCalls.at(-1)?.at(-1)).toBe(step)
    expect(await ui.find({ type: 'Text', text: 'Measured peak evidence' })).toBeDefined()
    expect((await ui.find({ key: 'back' }))?.props.label).toBe('Overview')
    await ui.press({ key: 'back' })
    expect((await ui.find({ key: 'tab:1' }))?.props.variant).toBe('primary')
  }
  await ui.press({ key: 'activity-pattern' })
  expect((await ui.find({ key: 'tab:4' }))?.props.variant).toBe('primary')
  await ui.press({ key: 'tab:1' })
  await ui.redraw(pane('terminal', 40, 'inline', 12).props)
  expect(await ui.find({ key: 'activity' })).toBeUndefined()
  expect(await ui.find({ key: 'overview-step' })).toBeDefined()
  expect(h.snapshots).toBe(1)
  await ui.unmount()
})

test('the dock keeps a known failure visible when another tool is still running', async ($, on) => {
  const tools = { ...SNAPSHOT.tools, calls: 2, failed: 1, unknown: 1, success_rate: null }
  host(on, [{ ...SNAPSHOT, tools }])
  await $.session.start({ cwd: CWD, surface: 'terminal', isInteractive: true })
  await obs($)
  const ui = await $.ui.mount(pane('terminal', 56))
  expect((await ui.find({ type: 'Text', text: '× 1 failed' }))?.props.color).toBe('error')
  expect(await ui.find({ type: 'Text', text: '2' })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /1 unknown tool outcome/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /96%|96\.4%/ })).toBeUndefined()
  await ui.unmount()
})

test('an entirely recovered session keeps its evidence and a distinct success signal', async ($, on) => {
  const first = { ...ACTIONABLE.issues[0]!, kind: 'error', category: 'recovered_error', title: 'Test failed once' }
  host(on, [{ ...SNAPSHOT, issues: [first] }])
  await $.session.start({ cwd: CWD, surface: 'terminal', isInteractive: true })
  await obs($)
  for (const width of [40, 56, 84]) {
    const ui = await $.ui.mount(pane('terminal', width))
    expect((await ui.find({ type: 'Text', text: /^✓ Recovery seen .*Test failed once/ }))?.props.weight).toBe('bold')
    expect((await ui.find({ type: 'Text', text: /^✓ Recovery seen $/ }))?.props.color).toBe('success')
    expect(await ui.find({ type: 'Text', text: /Verify the result before retrying/ })).toBeDefined()
    expect((await ui.find({ key: 'overview-step' }))?.props.label).toBe(width < 52 ? 'Step 0' : 'Inspect step 0')
    expect((await ui.find({ key: 'overview-ai' }))?.props.hotkey).toBe('i')
    expect((await ui.find({ key: 'preview' }))?.props.hotkey).toBe('a')
    await ui.unmount()
  }
  const ui = await openTab($, 3)
  expect(await ui.find({ type: 'Text', text: /^✓ Recovery seen .*Test failed once/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /Narrow the next read/ })).toBeDefined()
  await ui.unmount()
})

test('the dock and Issues skip recovered findings on entry without changing export IDs or citations', async ($, on) => {
  const recovered = { ...SNAPSHOT.issues[1]!, category: 'recovered_error', issue_id: 1 }
  const h = host(on, [{ ...SNAPSHOT, issues: [recovered, ACTIONABLE.issues[0]!] }])
  h.responses.step = { text: 'Evidence from step zero' }
  await $.session.start({ cwd: CWD, surface: 'terminal', isInteractive: true })
  await obs($)
  const ui = await $.ui.mount(pane('terminal', 56))
  expect(await ui.find({ key: 'issue:0' })).toBeUndefined()
  expect((await ui.find({ key: 'issue:1' }))?.props.label).toBe('! #3 Edit loop on hooks/lib/state.ts')
  expect(await ui.find({ type: 'Text', text: 'Narrow the next read.' })).toBeDefined()
  expect((await ui.find({ key: 'preview' }))?.props.label).toBe('Preview #3')
  await ui.press({ key: 'tab:3' })
  expect((await ui.find({ key: 'evidence' }))?.props.label).toBe('Step 0')
  expect(await ui.find({ type: 'Text', text: /^! #3 \[auto-fix\] Edit loop/ })).toBeDefined()
  await ui.press({ key: 'issue-prev' })
  expect((await ui.find({ key: 'evidence' }))?.props.label).toBe('Step 139')
  await ui.press({ key: 'tab:1' })
  await ui.press({ key: 'overview-step' })
  await h.clock.settle()
  expect(h.bridgeCalls.filter(c => c[0] === 'step').map(c => c.at(-1))).toEqual(['0'])
  expect(await ui.find({ type: 'Text', text: 'Evidence from step zero' })).toBeDefined()
  expect((await ui.find({ key: 'back' }))?.props.label).toBe('Overview')
  await ui.press({ key: 'back' })
  expect((await ui.find({ key: 'overview-step' }))?.props.label).toBe('Inspect step 0')
  await ui.press({ key: 'tab:3' })
  expect((await ui.find({ key: 'evidence' }))?.props.label).toBe('Step 139')
  await ui.unmount()
})

test('expanded Overview follows the dock priority when the first saved finding recovered', async ($, on) => {
  const recovered = { ...SNAPSHOT.issues[1]!, category: 'recovered_error', issue_id: 1 }
  const active = ACTIONABLE.issues[0]!
  const h = host(on, [{ ...SNAPSHOT, issues: [recovered, active] }])
  h.responses.step = { text: 'The active finding' }
  await $.session.start({ cwd: CWD, surface: 'terminal', isInteractive: true })
  await obs($)
  const ui = await $.ui.mount(pane('terminal', 80, 'full'))
  expect((await ui.find({ key: 'overview-step' }))?.props.label).toBe('Step 0')
  expect((await ui.find({ key: 'preview' }))?.props.label).toBe('Preview #3')
  expect(await ui.find({ type: 'Text', text: /Narrow the next read/ })).toBeDefined()
  await ui.press({ key: 'overview-step' })
  await h.clock.settle()
  expect(h.bridgeCalls.at(-1)?.at(-1)).toBe('0')
  await ui.press({ key: 'back' })
  expect((await ui.find({ key: 'overview-step' }))?.props.label).toBe('Step 0')
  await ui.unmount()
})

test('a finding without a cited step opens its own issue instead of borrowing another citation', async ($, on) => {
  const issue = { ...SNAPSHOT.issues[0]!, steps: [] }
  const h = host(on, [{ ...SNAPSHOT, issues: [issue, SNAPSHOT.issues[1]!] }])
  await $.session.start({ cwd: CWD, surface: 'terminal', isInteractive: true })
  await obs($)
  const ui = await $.ui.mount(pane('terminal', 40))
  expect((await ui.find({ key: 'overview-step' }))?.props).toMatchObject({ hotkey: 'e', label: 'View issue' })
  await ui.press({ key: 'overview-step' })
  expect((await ui.find({ key: 'tab:3' }))?.props.variant).toBe('primary')
  expect(await ui.find({ type: 'Text', text: issue.evidence! })).toBeDefined()
  expect(await ui.find({ key: 'evidence' })).toBeUndefined()
  expect(h.bridgeCalls.map(c => c[0])).toEqual(['snapshot'])
  await ui.unmount()
})

test('unknown cache efficiency is omitted in the dock and shown once after expansion', async ($, on) => {
  const cache = { metric: 'Cache Efficiency', status: 'unavailable', label: 'N/A', detail: 'Cache usage missing' }
  host(on, [{ ...PARTIAL_SNAPSHOT, health: [...PARTIAL_SNAPSHOT.health, cache] }])
  await $.session.start({ cwd: CWD, surface: 'terminal', isInteractive: true })
  await obs($)
  const ui = await $.ui.mount(pane('terminal', 56))
  expect(await ui.find({ type: 'Text', text: /Cache/ })).toBeUndefined()
  await ui.redraw(pane('terminal', 56, 'full').props)
  expect(await ui.findAll({ type: 'Text', text: /Cache/ })).toHaveLength(1)
  expect(await ui.find({ type: 'Text', text: /^Cache$/ })).toBeDefined()
  expect(await ui.findAll({ type: 'Text', text: GAUGE })).toHaveLength(1)
  await ui.unmount()
})

test('a short inline pane shows one unframed finding and expands to the full breakdown', async ($, on) => {
  host(on, [SNAPSHOT])
  await $.session.start({ cwd: CWD, surface: 'terminal', isInteractive: true })
  await obs($)
  const ui = await $.ui.mount(pane('terminal', 100, 'inline', 14))
  expect(await ui.find({ key: 'pane-metrics' })).toBeDefined()
  expect(await ui.find({ key: 'pane-trends' })).toBeUndefined()
  expect(await ui.findAll({ type: 'Text', text: GAUGE })).toHaveLength(1)
  expect(await ui.findAll({ type: 'Raster' })).toHaveLength(0)
  expect((await ui.find({ key: 'top-issues' }))?.props.borderStyle).toBeUndefined()
  expect(await ui.findAll({ type: 'Text', text: /^[!×] \d\. / })).toHaveLength(1)
  for (const text of ['196', '✓ 96.4%', '× 7 failed']) expect(await ui.find({ type: 'Text', text })).toBeDefined()
  expect((await ui.find({ key: 'dashboard' }))?.props.variant).toBe('secondary')
  await ui.redraw(pane('terminal', 100, 'inline', 32).props)
  expect(await ui.findAll({ type: 'Text', text: GAUGE })).toHaveLength(2)
  expect(await ui.find({ key: 'pane-trends' })).toBeDefined()
  expect(await ui.find({ key: 'issue:1' })).toBeDefined()
  await ui.unmount()
})

test('a resized inline overview keeps its top issue and route to evidence above the data notes', async ($, on) => {
  host(on, [{ ...PARTIAL_SNAPSHOT, issues: SNAPSHOT.issues, counts: { ...PARTIAL_SNAPSHOT.counts, issues: SNAPSHOT.counts.issues } }])
  await $.session.start({ cwd: CWD, surface: 'terminal', isInteractive: true })
  await obs($)
  const ui = await $.ui.mount(pane('terminal', 88, 'inline', 9))
  expect(await ui.find({ type: 'Text', text: /^! 1\. Edit loop/ })).toBeDefined()
  expect((await ui.find({ type: 'Text', text: /^Run the test after each edit/ }))?.props.wrap).toBe('truncate-end')
  expect((await ui.find({ key: 'overview-step' }))?.props.hotkey).toBe('e')
  expect(await ui.find({ type: 'Text', text: /Token total incomplete/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /^Overview$/ })).toBeUndefined()
  expect(await ui.find({ type: 'Text', text: /^Updated / })).toBeDefined()
  expect(await ui.find({ key: 'pane-trends' })).toBeUndefined()
  await ui.press({ key: 'tab:3' })
  expect((await ui.find({ key: 'tab:3' }))?.props.label).toBe('▸ Issues (3)')
  await ui.unmount()
})

test('the action keys refresh, toggle watch, and run dashboard', async ($, on) => {
  const h = host(on, [SNAPSHOT, SECOND])
  await $.session.start({ cwd: CWD, surface: 'terminal', isInteractive: true })
  await obs($)
  expect(h.snapshots).toBe(1)

  let ui = await $.ui.mount(pane('terminal', 80))
  expect(await ui.find({ type: 'Text', text: /^311$/ })).toBeDefined()
  // `r`: one more snapshot through the bridge, stored as the latest, no `/obs` row.
  await ui.press({ key: 'refresh' })
  expect(h.snapshots).toBe(2)
  expect(h.feedback).toEqual(['⏳ Refreshing session…', 'Session refreshed.'])
  expect(h.runs).toEqual([])
  await ui.unmount()
  ui = await $.ui.mount(pane('terminal', 80))
  expect(await ui.find({ type: 'Text', text: /^350$/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /^311$/ })).toBeUndefined()
  // `w`: watch off, then on again.
  await ui.press({ key: 'watch' })
  await ui.unmount()
  ui = await $.ui.mount(pane('terminal', 80))
  expect((await ui.find({ key: 'watch' }))?.props['label']).toBe('Watch: Off')
  expect(await ui.find({ type: 'Text', text: /^Updated \d\d:\d\d:\d\d · Esc to return to prompt$/ })).toBeDefined()
  await ui.press({ key: 'watch' })
  await ui.unmount()
  ui = await $.ui.mount(pane('terminal', 80))
  expect((await ui.find({ key: 'watch' }))?.props['label']).toBe('Watch: On')
  // `d` opens the full interactive dashboard.
  await ui.press({ key: 'dashboard' })
  expect(h.runs).toEqual(['dashboard'])
  expect((await ui.find({ key: 'close' }))?.props['hotkey']).toBe('x')
  await ui.press({ key: 'close' })
  expect(h.closes).toEqual(['obs'])
  await ui.unmount()
  // The refresh's snapshot took id 2: the next `/obs` is 3.
  expect(await obs($, 'overview')).toMatch(/^obs snapshot 3 · /)
})

test('f expands and restores the focused live pane without taking a new snapshot', async ($, on) => {
  const h = host(on, [SNAPSHOT])
  await $.session.start({ cwd: CWD, surface: 'terminal', isInteractive: true })
  await obs($, 'pane', WIDE)
  const event = pane('terminal', 56)
  const dock = await $.ui.mount(event)
  await dock.press({ key: 'tab:7' })
  expect((await dock.find({ key: 'expand' }))?.props).toMatchObject({ hotkey: 'f', label: 'Expand' })
  await dock.press({ key: 'expand' })
  await dock.unmount()
  const full = await $.ui.mount({ ...event, props: { ...event.props, placement: 'full', bodyColumns: 140 } })
  expect((await full.find({ key: 'expand' }))?.props).toMatchObject({ hotkey: 'f', label: 'Restore' })
  expect((await full.find({ key: 'tab:7' }))?.props['variant']).toBe('primary')
  await full.press({ key: 'expand' })
  await full.unmount()
  expect(h.opens[1]).toEqual({ id: 'obs', title: 'obs', focus: true, placement: 'full' })
  expect(h.opens[2]).toEqual(h.opens[0])
  expect(h.snapshots).toBe(1)
})

test('a running dashboard is named beside its key', async ($, on) => {
  const copies: string[] = []
  const h = host(on, [ACTIONABLE])
  h.responses.step = { text: 'Step 0\nEvidence' }
  on('ui.copy', (_, e) => { copies.push(e.text); return { value: { isCopied: true } } })
  on('state.get', { plugin: 'trajviz-obs', key: 'dashboards' }, () => ({
    value: { value: { insight: { url: 'http://127.0.0.1:7860', port: 7860 }, converge: null }, version: 1 },
  }))
  await $.session.start({ cwd: CWD, surface: 'terminal', isInteractive: true })
  await obs($)
  const ui = await $.ui.mount(pane('terminal', 80))
  expect((await ui.find({ type: 'Text', text: /Dashboard:/ }))?.text).toBe('Dashboard: http://127.0.0.1:7860')
  expect((await ui.find({ key: 'copy-url' }))?.props.hotkey).toBe('c')
  await ui.press({ key: 'copy-url' })
  await ui.press({ key: 'tab:3' })
  await ui.press({ key: 'evidence' })
  await h.clock.settle()
  expect(await ui.find({ key: 'copy-url' })).toBeUndefined()
  expect((await ui.find({ key: 'copy-result' }))?.props.hotkey).toBe('c')
  await ui.press({ key: 'copy-result' })
  expect(copies).toEqual(['http://127.0.0.1:7860', 'Step 0\nEvidence'])
  await ui.unmount()
})

test('the pane without a snapshot says so, and with an empty one', async ($, on) => {
  const h = host(on, [{ schema_version: 1, empty: true, reason: 'no_steps', transcript: { path: DERIVED } }])
  await $.session.start({ cwd: CWD, surface: 'desktop', isInteractive: true })
  let ui = await $.ui.mount(pane('desktop', 80))
  expect((await ui.find({ type: 'Text', text: /No snapshot yet/ }))?.text).toBe('No snapshot yet: press r or run /obs.')
  expect((await ui.find({ key: 'refresh' }))?.props['hotkey']).toBe('r')
  expect(await ui.find({ key: 'tab:3' })).toBeDefined()
  await ui.press({ key: 'dashboard' })
  expect(h.runs).toEqual(['dashboard'])
  expect((await ui.find({ key: 'close' }))?.props['hotkey']).toBe('x')
  await ui.press({ key: 'close' })
  expect(h.closes).toEqual(['obs'])
  await ui.unmount()

  // An empty result is stored too, so the pane replaces any preceding data.
  expect(await obs($, 'pane')).toBe('obs pane opened.\nNothing to analyze yet: this session has no assistant steps. Run /obs after the first turn.')
  expect(h.snapshots).toBe(1)
  ui = await $.ui.mount(pane('desktop', 80))
  expect(await ui.find({ type: 'Text', text: /Nothing to analyze yet/ })).toBeDefined()
  await ui.unmount()
})

test('an empty latest snapshot draws the empty row', async ($, on) => {
  host(on, [SNAPSHOT])
  on('state.get', { plugin: 'trajviz-obs', key: 'latest' }, () => ({
    value: { value: { schema_version: 1, empty: true, reason: 'no_steps', transcript: { path: DERIVED } }, version: 1 },
  }))
  await $.session.start({ cwd: CWD, surface: 'terminal', isInteractive: true })
  const ui = await $.ui.mount(pane('terminal', 80))
  expect((await ui.find({ type: 'Text', text: /Nothing to analyze yet/ }))?.text).toBe('Nothing to analyze yet: this session has no assistant steps. Run /obs after the first turn.')
  expect(await ui.find({ type: 'Text', text: /computed in/ })).toBeUndefined()
  await ui.unmount()
})

test('empty and not-yet-loaded saved-session panes keep dashboard actions on the selection', async ($, on) => {
  const h = host(on, [SNAPSHOT])
  const path = '/outside/my run.jsonl'
  let snapshot: unknown = null
  on('state.get', { plugin: 'trajviz-obs', key: 'savedPane' }, () => ({ value: { value: { path, label: 'other', snap: snapshot }, version: 1 } }) as never)
  await $.session.start({ cwd: CWD, surface: 'terminal', isInteractive: true })
  for (const value of [null, { schema_version: 1, empty: true, reason: 'no_steps', transcript: { path } }]) {
    snapshot = value
    const ui = await $.ui.mount(pane('terminal', 80))
    await ui.press({ key: 'dashboard' })
    await ui.unmount()
  }
  expect(h.runs.map(args => parseArgs(args).flags['session'])).toEqual([path, path])
})

test('/obs pane opens with focus, inline on the main screen; pane close closes', async ($, on) => {
  const h = host(on, [SNAPSHOT])
  await $.session.start({ cwd: CWD, surface: 'terminal', isInteractive: true })

  // On the main screen: inline, 14 rows, focused; with no snapshot yet one is taken.
  expect(await obs($, 'pane')).toBe('obs pane opened.')
  expect(h.opens).toEqual([{ id: 'obs', title: 'obs', focus: true, rows: 14 }])
  expect(h.snapshots).toBe(1)
  // Fullscreen: docked at 56 columns; the snapshot is kept.
  expect(await obs($, 'pane', WIDE)).toBe('obs pane opened.')
  expect(h.opens[1]).toEqual({ id: 'obs', title: 'obs', focus: true, columns: 56 })
  expect(h.snapshots).toBe(1)

  expect(await obs($, 'pane close')).toBe('obs pane closed.')
  expect(h.closes).toEqual(['obs'])
})

test('the default dock fits one tab line and one action line and explains how to take focus', async ($, on) => {
  host(on, [SNAPSHOT])
  await $.session.start({ cwd: CWD, surface: 'terminal', isInteractive: true })
  await obs($)
  await obs($, 'watch off')
  for (const width of [40, 48, 56, 72, 80]) {
    const request = pane('terminal', width)
    const ui = await $.ui.mount({ ...request, props: { ...request.props, placement: 'full', isFocused: false } })
    expect(await ui.find({ type: 'Text', text: /Ctrl\+X Tab, then 3 for evidence/ })).toBeDefined()
    for (const keys of [TABS.map((_, i) => `tab:${i + 1}`), ['dashboard', 'refresh', 'watch', 'expand', 'close']]) {
      let cells = keys.length - 1
      for (const key of keys) {
        const button = await ui.find({ key })
        expect(button?.props.plain).toBe(true)
        cells += String(button!.props.label).length + 3 // plain hotkey prefix, e.g. "1: "
      }
      expect(cells).toBeLessThanOrEqual(width)
    }
    await ui.unmount()
  }
})

test('only the expanded overview offers a preview for a secondary finding and still asks before applying', async ($, on) => {
  const h = host(on, [{ ...ACTIONABLE, issues: [ACTIONABLE.issues[1]!, ACTIONABLE.issues[0]!] }])
  h.responses.auto_fix = { text: 'Preview', preview: '+ - Prefer bounded reads.', issue: 3, token: '0123456789abcdef01234567' }
  await $.session.start({ cwd: CWD, surface: 'terminal', isInteractive: true })
  await obs($)
  const ui = await $.ui.mount(pane('terminal', 56, 'dock', 23))
  expect(await ui.find({ key: 'preview' })).toBeUndefined()
  await ui.redraw(pane('terminal', 56, 'full').props)
  expect(await ui.find({ key: 'pane-trends' })).toBeDefined()
  expect((await ui.find({ key: 'preview' }))?.props).toMatchObject({ hotkey: 'a', label: 'Preview #3' })
  await ui.press({ key: 'preview' })
  await h.clock.settle()
  expect((await ui.find({ key: 'tab:3' }))?.props.variant).toBe('primary')
  expect((await ui.find({ key: 'cancel' }))?.props.autoFocus).toBe(true)
  expect((await ui.find({ key: 'accept' }))?.props.autoFocus).not.toBe(true)
  expect(await ui.find({ type: 'Text', text: '+ - Prefer bounded reads.' })).toBeDefined()
  await ui.press({ key: 'cancel' })
  expect(h.bridgeCalls.map(call => call[0])).toEqual(['snapshot', 'auto_fix'])
  expect(h.bridgeCalls.at(-1)?.slice(-2)).toEqual(['--issue', '3'])
  expect(await ui.find({ type: 'Text', text: /^! #3 / })).toBeDefined()
  await ui.unmount()
})

test('refresh keeps the selected detector and preview sends its new export ID', async ($, on) => {
  const a = { ...ACTIONABLE.issues[0]!, kind: 'antipattern', category: 'bash_read', issue_id: 1, auto_fix_id: 1 }
  const b = { ...a, title: 'Long output (1×)', category: 'oversized_output', issue_id: 2, auto_fix_id: 2 }
  const inserted = { ...SNAPSHOT.issues[2]!, issue_id: 1 }
  const h = host(on, [{ ...ACTIONABLE, issues: [a, b] }, { ...ACTIONABLE, issues: [
    inserted, { ...a, issue_id: 2, auto_fix_id: 2 }, { ...b, title: 'Long output (2×)', issue_id: 3, auto_fix_id: 3 },
  ] }])
  h.responses.auto_fix = { text: 'Preview', preview: '+ - Keep output small.', issue: 3, token: '0123456789abcdef01234567' }
  await $.session.start({ cwd: CWD, surface: 'terminal', isInteractive: true })
  await obs($)
  const ui = await $.ui.mount(pane('terminal', 56))
  await ui.press({ key: 'tab:3' })
  await ui.press({ key: 'issue-next' })
  await ui.press({ key: 'refresh' })
  await ui.press({ key: 'auto-fix' })
  await h.clock.settle()
  expect(h.bridgeCalls.at(-1)?.slice(-2)).toEqual(['--issue', '3'])
  await ui.press({ key: 'cancel' })
  await ui.unmount()
})

test('select a finding and walk its citations beyond the recent timeline without logging the command', async ($, on) => {
  const h = host(on, [ACTIONABLE])
  const command = 'Bash: echo ' + 'long-argument-'.repeat(20) + 'end'
  h.responses.step = { text: command }
  await $.session.start({ cwd: CWD, surface: 'terminal', isInteractive: true })
  await obs($)
  const ui = await $.ui.mount(pane('terminal', 56))
  await ui.press({ key: 'issue:0' })
  expect(await ui.find({ type: 'Text', text: /^! #3 \[auto-fix\] Edit loop/ })).toBeDefined()
  expect((await ui.find({ key: 'auto-fix' }))?.props).toMatchObject({ hotkey: 'a', label: 'Preview fix' })
  expect(await ui.find({ type: 'Text', text: 'Try: Narrow the next read.' })).toBeDefined()
  expect((await ui.find({ key: 'issue-next' }))?.props.hotkey).toBe('j')
  await ui.press({ key: 'issue-next' })
  expect(await ui.find({ key: 'auto-fix' })).toBeUndefined()
  expect((await ui.find({ key: 'evidence' }))?.props.label).toBe('Step 139')
  await ui.press({ key: 'issue-prev' })
  expect((await ui.find({ key: 'evidence' }))?.props).toMatchObject({ hotkey: 'e', label: 'Step 0' })
  await ui.press({ key: 'evidence' })
  await h.clock.settle()
  expect((await ui.find({ key: 'tab:3' }))?.props.variant).toBe('primary')
  expect(await ui.find({ type: 'Text', text: command })).toBeDefined()
  expect(await ui.find({ key: 'step-prev' })).toBeUndefined()
  await ui.press({ key: 'step-next' })
  await h.clock.settle()
  await ui.press({ key: 'step-prev' })
  await h.clock.settle()
  await ui.press({ key: 'back' })
  expect((await ui.find({ key: 'tab:3' }))?.props.variant).toBe('primary')
  await ui.press({ key: 'tab:7' })
  await ui.press({ key: 'earlier' })
  await h.clock.settle()
  await ui.press({ key: 'step-prev' })
  await h.clock.settle()
  await ui.press({ key: 'back' })
  await ui.press({ key: 'latest' })
  await h.clock.settle()
  expect(await ui.find({ key: 'step-next' })).toBeUndefined()
  expect(h.bridgeCalls.filter(c => c[0] === 'step').map(c => c.at(-1))).toEqual(['0', '142', '0', '305', '304', '311'])
  expect(h.runs).toEqual([])
  await ui.unmount()
})

test('each tab keeps its cursor when inspecting a different step or cancelling an Overview action', async ($, on) => {
  const h = host(on, [ACTIONABLE])
  h.responses.step = { text: 'Evidence' }
  await $.session.start({ cwd: CWD, surface: 'terminal', isInteractive: true })
  await obs($)
  const ui = await $.ui.mount(pane('terminal', 56))
  await ui.press({ key: 'tab:3' })
  await ui.press({ key: 'issue-next' })
  expect((await ui.find({ key: 'citation-next' }))?.props.hotkey).toBe(']')
  await ui.press({ key: 'citation-next' })
  await ui.press({ key: 'tab:7' })
  await ui.press({ key: 'timeline-filter' })
  await ui.press({ key: 'tab:3' })
  expect((await ui.find({ key: 'evidence' }))?.props.label).toBe('Step 143')
  await ui.press({ key: 'evidence' })
  await h.clock.settle()
  expect(h.bridgeCalls.at(-1)?.at(-1)).toBe('143')
  await ui.press({ key: 'back' })
  await ui.press({ key: 'bottleneck:0' })
  await h.clock.settle()
  await ui.press({ key: 'back' })
  expect((await ui.find({ key: 'evidence' }))?.props.label).toBe('Step 143')
  await ui.press({ key: 'tab:1' })
  await ui.press({ key: 'overview-ai' })
  await ui.press({ key: 'cancel' })
  expect((await ui.find({ key: 'tab:1' }))?.props.variant).toBe('primary')
  await ui.press({ key: 'tab:3' })
  expect((await ui.find({ key: 'evidence' }))?.props.label).toBe('Step 143')
  await ui.press({ key: 'tab:7' })
  expect((await ui.find({ key: 'timeline-filter' }))?.props.label).toBe('Show all')
  expect(h.bridgeCalls.some(c => c[0] === 'analyze')).toBe(false)
  await ui.unmount()
})

test('saved full Timeline follows clipped page sizes in both directions and keeps the capture selector', async ($, on) => {
  const path = '/outside/my run.jsonl'
  const saved = { ...ACTIONABLE, transcript: { ...ACTIONABLE.transcript, path, kind: 'other', session_id: 'other', capture_session_id: 'A' } }
  const h = host(on, [saved])
  await $.session.start({ cwd: CWD, surface: 'terminal', isInteractive: true })
  await obs($, 'pane --session "/outside/my run.jsonl" --session-id A')
  const ui = await $.ui.mount(pane('terminal', 56))
  const load = async (key: string, offset: number, count: number, id = 'workflow') => {
    h.responses.view = { view: { id, title: 'Full view', kind: 'table', description: '' },
      path: '/tmp/rows.json', bytes: 100, rows_total: 1500, inline: { table: 'Table rows' },
      page: { unit: 'rows', offset, count, total: 1500 } }
    await ui.press({ key })
    await h.clock.settle()
    const call = h.bridgeCalls.at(-1)!
    expect(call[0]).toBe('view')
    expect(call).toContain(id)
    expect(call).toContain(path)
    expect(call[call.indexOf('--session-id') + 1]).toBe('A')
    expect(call.includes('--offset') ? Number(call[call.indexOf('--offset') + 1]) : 0).toBe(offset)
    expect(await ui.find({ type: 'Text', text: `Rows ${offset + 1}–${offset + count} of 1500` })).toBeDefined()
  }
  await ui.press({ key: 'tab:7' })
  await load('full-timeline', 0, 13)
  await load('page-next', 13, 12)
  await load('page-next', 25, 25)
  await load('page-prev', 13, 12)
  await load('page-prev', 0, 13)
  expect((await ui.find({ key: 'back' }))?.props.hotkey).toBe('b')
  await ui.press({ key: 'back' })
  await ui.press({ key: 'tab:2' })
  await load('tool-ranking', 0, 25, 'tool_usage')
  await ui.press({ key: 'back' })
  expect((await ui.find({ key: 'tab:2' }))?.props.variant).toBe('primary')
  expect(h.runs).toEqual([])
  await ui.unmount()
})

test('a saved capture is marked pinned, keeps its ID on step lookup and has one-key return to live', async ($, on) => {
  const path = '/outside/my run.jsonl'
  const saved = { ...ACTIONABLE, transcript: { ...ACTIONABLE.transcript, path, kind: 'other', session_id: 'other', capture_session_id: 'A' } }
  const h = host(on, [saved, SNAPSHOT])
  h.responses.step = { text: 'Step in A' }
  await $.session.start({ cwd: CWD, surface: 'terminal', isInteractive: true })
  await obs($, 'pane --session "/outside/my run.jsonl" --session-id A')
  const ui = await $.ui.mount(pane('terminal', 56))
  expect(await ui.find({ type: 'Text', text: /Pinned · A · manual refresh/ })).toBeDefined()
  expect(await ui.find({ key: 'watch' })).toBeUndefined()
  expect(await ui.find({ key: 'preview' })).toBeUndefined()
  await ui.press({ key: 'tab:6' })
  expect(await ui.find({ type: 'Text', text: /Saved session · Only recorded context/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /\/context|Claude Code context|System prompt/ })).toBeUndefined()
  await ui.press({ key: 'tab:3' })
  expect(await ui.find({ key: 'auto-fix' })).toBeUndefined()
  await ui.press({ key: 'evidence' })
  await h.clock.settle()
  expect(await ui.find({ type: 'Text', text: 'Step in A' })).toBeDefined()
  const call = h.bridgeCalls.at(-1)!
  expect(call).toContain(path)
  expect(call).not.toContain('--window')
  expect(call[call.indexOf('--session-id') + 1]).toBe('A')
  expect((await ui.find({ key: 'unpin' }))?.props.hotkey).toBe('0')
  await ui.press({ key: 'unpin' })
  expect(h.bridgeCalls.at(-1)?.slice(-2)).toEqual(['--kind', 'current'])
  expect(await ui.find({ key: 'watch' })).toBeDefined()
  expect((await ui.find({ key: 'tab:1' }))?.props.variant).toBe('primary')
  expect(await ui.find({ type: 'Text', text: /Pinned/ })).toBeUndefined()
  await ui.unmount()
})

test('a small saved prompt does not round down to an empty context', async ($, on) => {
  const snap = { ...SNAPSHOT, context: { ...SNAPSHOT.context, current_occupancy: 5, peak_occupancy: 5,
    window: 200_000, current_pct: 0, peak_pct: 0 }, series: { ...SNAPSHOT.series, context: { turns: [1], occupancy: [5], compactions: [] } } }
  host(on, [snap])
  await $.session.start({ cwd: CWD, surface: 'terminal', isInteractive: true })
  await obs($, 'pane --session /saved/small.json')
  const ui = await $.ui.mount(pane('terminal', 56))
  expect(await ui.find({ type: 'Text', text: /^<0\.1%$/ })).toBeDefined()
  await ui.press({ key: 'tab:6' })
  // A sub-pixel history still exposes the capacity, current fill and peak.
  for (const text of ['200k (engine)', '5', ' <0.1%', '5 (<0.1%)']) {
    expect(await ui.find({ type: 'Text', text })).toBeDefined()
  }
  expect(await ui.find({ key: 'context' })).toBeUndefined()
  await ui.unmount()
})

test('a dirty preview offers copying the instruction only, without an approval', async ($, on) => {
  const h = host(on, [ACTIONABLE])
  const instruction = '- Prefer bounded reads.'
  const copies: string[] = []
  h.responses.auto_fix = { text: 'Read-only preview\n+ ' + instruction, instruction, dirty: true }
  on('ui.copy', (_, e) => {
    copies.push(e.text)
    return { value: { isCopied: true } }
  })
  await $.session.start({ cwd: CWD, surface: 'terminal', isInteractive: true })
  await obs($)
  const ui = await $.ui.mount(pane('terminal', 56))
  await ui.press({ key: 'tab:3' })
  await ui.press({ key: 'auto-fix' })
  await h.clock.settle()
  expect(await ui.find({ key: 'accept' })).toBeUndefined()
  expect((await ui.find({ type: 'Text', text: '+ ' + instruction }))?.props.color).toBe('success')
  expect(copies).toHaveLength(0)
  await ui.press({ key: 'copy-instruction' })
  expect(copies).toEqual([instruction])
  expect(h.bridgeCalls.map(c => c[0])).toEqual(['snapshot', 'auto_fix'])
  await ui.unmount()
})

test('canceling issue actions never sends a model call or applies the preview', async ($, on) => {
  const h = host(on, [ACTIONABLE])
  h.responses.auto_fix = { text: 'Preview', preview: 'Working copy preview\n+ - Prefer bounded reads.', issue: 3, token: '0123456789abcdef01234567' }
  await $.session.start({ cwd: CWD, surface: 'terminal', isInteractive: true })
  await obs($)
  const ui = await $.ui.mount(pane('terminal', 56))
  await ui.press({ key: 'tab:3' })
  await ui.press({ key: 'ask-ai' })
  expect(h.bridgeCalls.map(c => c[0])).toEqual(['snapshot'])
  await ui.press({ key: 'cancel' })
  await ui.press({ key: 'auto-fix' })
  await h.clock.settle()
  expect(h.bridgeCalls.map(c => c[0])).toEqual(['snapshot', 'auto_fix'])
  expect(h.bridgeCalls.at(-1)?.slice(-2)).toEqual(['--issue', '3'])
  expect(h.opens).toHaveLength(1)
  expect((await ui.find({ key: 'cancel' }))?.props.autoFocus).toBe(true)
  expect((await ui.find({ type: 'Text', text: '+ - Prefer bounded reads.' }))?.props.color).toBe('success')
  await ui.press({ key: 'cancel' })
  expect(await ui.find({ key: 'auto-fix' })).toBeDefined()
  expect(h.notices.filter(text => text === 'Cancelled — no changes made')).toHaveLength(2)
  expect(h.bridgeCalls).toHaveLength(2)
  await ui.unmount()
})

for (const action of ['ask-ai', 'auto-fix'] as const) test(`${action} in the pane requires a fresh, matching human confirmation`, { options: { llm: 'env' } }, async ($, on) => {
  const title = 'Read --session stolen --new'
  const h = host(on, [{ ...ACTIONABLE, issues: [{ ...ACTIONABLE.issues[0]!, title }] }])
  const token = '0123456789abcdef01234567'
  h.responses['llm-prompt'] = { feature: 'analyze', plan: { calls: 1, approx_input_tokens: 20 } }
  h.responses.ask = { reply: 'Use bounded reads.', history_path: null }
  h.responses.auto_fix = { text: 'Preview', preview: 'Working copy preview', issue: 3, token }
  await $.session.start({ cwd: CWD, surface: 'terminal', isInteractive: true })
  await obs($)
  const ui = await $.ui.mount(pane('terminal', 56))
  await ui.press({ key: 'tab:3' })
  await ui.press({ key: action })
  await h.clock.settle()
  expect(h.opens).toHaveLength(1)
  expect(await ui.find({ type: 'Text', text: /0123456789abcdef01234567/ })).toBeUndefined()
  expect(h.bridgeCalls.map(c => c[0])).toEqual(action === 'auto-fix' ? ['snapshot', 'auto_fix'] : ['snapshot'])
  expect(await ui.find({ key: 'copy-result' })).toBeUndefined()
  expect((await ui.find({ key: 'accept' }))?.props.autoFocus).not.toBe(true)
  expect((await ui.find({ key: 'accept' }))?.props.label).toBe(action === 'auto-fix' ? 'Apply fix' : 'Ask AI')
  h.responses.auto_fix = { text: 'Worktree prepared.' }
  await ui.press({ key: 'accept' })
  await h.clock.settle()
  const last = h.bridgeCalls.at(-1)!
  if (action === 'ask-ai') {
    expect(last[0]).toBe('ask')
    expect(last).toContain('--once')
    expect(last).not.toContain('--new')
    expect(last).toContain(DERIVED)
    expect(last[last.indexOf('--question') + 1]).toContain(title)
    expect(await ui.find({ type: 'Text', text: /Use bounded reads/ })).toBeDefined()
  } else {
    expect(last.slice(-4)).toEqual(['--issue', '3', '--apply', token])
    expect(h.actions).toEqual(['⏳ Applying the reviewed fix in a copy…', 'cleared'])
    expect(await ui.find({ type: 'Text', text: /Worktree prepared/ })).toBeDefined()
  }
  await ui.unmount()
})

test('/obs pane --session refreshes an existing pane and its refresh keeps the selected path', async ($, on) => {
  const h = host(on, [SNAPSHOT, { ...SECOND, transcript: { ...SECOND.transcript, path: '/outside/my run.jsonl', session_id: 'other', kind: 'other' } }])
  await $.session.start({ cwd: CWD, surface: 'terminal', isInteractive: true })
  await obs($)
  expect(await obs($, 'pane --session "/outside/my run.jsonl"')).toBe('obs pane opened.')
  expect(h.snapshots).toBe(2)
  expect(h.bridgeCalls.filter(c => c[0] === 'resolve').map(c => c.slice(-2))).toEqual([['--session', '/outside/my run.jsonl']])
  const ui = await $.ui.mount(pane('terminal', 80))
  expect(await ui.find({ type: 'Text', text: /^350$/ })).toBeDefined()
  await ui.press({ key: 'dashboard' })
  expect(h.runs.map(args => parseArgs(args))).toEqual([
    { sub: 'dashboard', positional: [], flags: { session: '/outside/my run.jsonl' }, passthrough: [] },
  ])
  await ui.press({ key: 'refresh' })
  await ui.unmount()
  expect(h.bridgeCalls.filter(c => c[0] === 'resolve').map(c => c.slice(-2))).toEqual([['--session', '/outside/my run.jsonl'], ['--session', '/outside/my run.jsonl']])
})

test('a saved overview and issues result keep live pane content and refresh scoped to live', async ($, on) => {
  const saved = { ...SECOND, transcript: { ...SECOND.transcript, path: '/outside/my run.jsonl', session_id: 'other' } }
  const h = host(on, [SNAPSHOT, saved, SNAPSHOT])
  h.responses.view = { text: 'Saved issues', view: { kind: 'table', id: 'issues' }, inline: { data: [] } }
  await $.session.start({ cwd: CWD, surface: 'terminal', isInteractive: true })
  await obs($)
  const ui = await $.ui.mount(pane('terminal', 56))
  await obs($, 'issues --session other')
  expect(h.bridgeCalls.at(-1)).toContain('/outside/my run.jsonl')
  expect(await obs($, 'overview --session other')).toContain('Saved session · other')
  expect(await ui.find({ key: 'watch' })).toBeDefined()
  expect(await ui.find({ key: 'unpin' })).toBeUndefined()
  expect(await ui.find({ type: 'Text', text: /^311$/ })).toBeDefined()
  await ui.press({ key: 'refresh' })
  expect(h.bridgeCalls.at(-1)?.slice(-2)).toEqual(['--kind', 'current'])
  await ui.unmount()
})

test('a saved pane stays pinned during a live command and close restores the live snapshot', async ($, on) => {
  const saved = { ...SECOND, transcript: { ...SECOND.transcript, path: '/outside/my run.jsonl', session_id: 'other' } }
  const h = host(on, [saved, SNAPSHOT])
  await $.session.start({ cwd: CWD, surface: 'terminal', isInteractive: true })
  await obs($, 'pane --session other')
  await obs($, 'overview')
  const ui = await $.ui.mount(pane('terminal', 56))
  expect(await ui.find({ type: 'Text', text: /^350$/ })).toBeDefined()
  expect(await ui.find({ key: 'unpin' })).toBeDefined()
  await ui.press({ key: 'close' })
  await obs($, 'pane')
  expect(h.snapshots).toBe(2)
  expect(await ui.find({ key: 'unpin' })).toBeUndefined()
  expect(await ui.find({ type: 'Text', text: /^311$/ })).toBeDefined()
  await ui.unmount()
})

test('closing a saved pane during first capture drops the late selection', async ($, on) => {
  const h = host(on, [SECOND, SNAPSHOT])
  const snapshot = gate()
  h.onSnapshot = snapshot.block
  await $.session.start({ cwd: CWD, surface: 'terminal', isInteractive: true })
  const pending = obs($, 'pane --session other')
  await snapshot.started
  expect(await obs($, 'pane close')).toBe('obs pane closed.')
  snapshot.release()
  await pending
  const ui = await $.ui.mount(pane('terminal', 56))
  expect(await ui.find({ key: 'unpin' })).toBeUndefined()
  expect(await ui.find({ type: 'Text', text: /No snapshot yet/ })).toBeDefined()
  await ui.unmount()
})

test('bare /obs opens a pane without a transcript row in inline and fullscreen layouts', async ($, on) => {
  const h = host(on, [SNAPSHOT, SECOND])
  await $.session.start({ cwd: CWD, surface: 'terminal', isInteractive: true })
  for (const presentation of [MAIN, { isFullscreen: true, columns: 115 }]) {
    const result = await $.command.run({ command: 'obs', args: '  ', origin: { kind: 'composer' }, presentation } as never)
    expect(result.text).toBeUndefined()
    expect(result.context).toBeUndefined()
  }
  expect(h.opens).toEqual([{ id: 'obs', title: 'obs', focus: true, rows: 14 }, { id: 'obs', title: 'obs', focus: true, columns: 56 }])
  expect(h.snapshots).toBe(2)
  const ui = await $.ui.mount(pane('terminal', 56))
  expect(await ui.find({ type: 'Text', text: /^350$/ })).toBeDefined()
  await ui.unmount()
  expect(await obs($, 'overview', WIDE)).toMatch(/^obs snapshot 3 · /)
  expect(h.opens).toHaveLength(2)
})

test('bare /obs returns the pane to the current session after a saved selection', async ($, on) => {
  const saved = { ...SECOND, transcript: { ...SECOND.transcript, path: '/outside/my run.jsonl', session_id: 'other', kind: 'other' } }
  const h = host(on, [saved, SNAPSHOT])
  await $.session.start({ cwd: CWD, surface: 'terminal', isInteractive: true })
  await obs($, 'pane --session "/outside/my run.jsonl"')
  expect(await obs($, '', WIDE)).toBe('')
  expect(h.snapshots).toBe(2)
  expect(h.bridgeCalls.filter(c => c[0] === 'snapshot').map(c => c.slice(-2))).toEqual([['--kind', 'other'], ['--kind', 'current']])
  const ui = await $.ui.mount(pane('terminal', 56))
  expect(await ui.find({ type: 'Text', text: /^311$/ })).toBeDefined()
  await ui.unmount()
})

test('bare /obs falls back to the overview if the interactive host cannot place its pane', async ($, on) => {
  const h = host(on, [SNAPSHOT], { isPlaced: false, reason: 'no-surface: none attached' })
  await $.session.start({ cwd: CWD, surface: 'terminal', isInteractive: true })
  expect(await obs($, '', WIDE)).toMatch(/^obs snapshot 1 · /)
  expect(h.snapshots).toBe(1)
})

test('bare headless /obs prints an overview without opening a pane', async ($, on) => {
  const h = host(on, [SNAPSHOT])
  await $.session.start({ cwd: CWD, surface: 'terminal', isInteractive: false })
  expect(await obs($)).toMatch(/^obs snapshot 1 · /)
  expect(h.opens).toHaveLength(0)
})

test('an open the surface cannot place is said in the row', async ($, on) => {
  host(on, [SNAPSHOT], { isPlaced: false, reason: 'no-surface: none attached' })
  await $.session.start({ cwd: CWD, surface: 'terminal', isInteractive: true })
  expect(await obs($, 'pane')).toBe('obs pane is open but not drawn: no-surface: none attached')
})

test('live watch refreshes preserve open AI answers and timeline filters while blocking stale fix apply', { options: { llm: 'env' } }, async ($, on) => {
  const updated = { ...ACTIONABLE, generated_at: '2026-11-18T00:05:00.000Z', transcript: { ...ACTIONABLE.transcript, sha256: 'updated-sha' } }
  const h = host(on, [ACTIONABLE, updated, { ...updated, generated_at: '2026-11-18T00:06:00.000Z', transcript: { ...updated.transcript, sha256: 'updated-sha-2' } }])
  h.responses['llm-prompt'] = { feature: 'analyze', plan: { calls: 1, approx_input_tokens: 20 } }
  h.responses.ask = { reply: 'Keep reading this paid answer.', history_path: null }
  h.responses.auto_fix = { text: 'Preview', preview: 'Working copy preview', issue: 3, token: '0123456789abcdef01234567' }
  await $.session.start({ cwd: CWD, surface: 'terminal', isInteractive: true })
  await obs($)
  const ui = await $.ui.mount(pane('terminal', 56))
  await ui.press({ key: 'tab:3' })
  await ui.press({ key: 'ask-ai' })
  await ui.press({ key: 'accept' })
  await h.clock.settle()
  expect(await ui.find({ type: 'Text', text: /Keep reading this paid answer/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /Esc back/ })).toBeDefined()
  // Refreshing the same session updates latest without wiping the open AI answer.
  await ui.press({ key: 'refresh' })
  expect(await ui.find({ type: 'Text', text: /Keep reading this paid answer/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /Session updated while reading/ })).toBeDefined()
  await ui.press({ key: 'back' })
  expect(await ui.find({ key: 'ask-ai' })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /Keep reading this paid answer/ })).toBeUndefined()
  // Timeline errors-only filter also survives a live refresh of the same session.
  await ui.press({ key: 'tab:7' })
  await ui.press({ key: 'timeline-filter' })
  expect((await ui.find({ key: 'timeline-filter' }))?.props.label).toBe('Show all')
  await ui.press({ key: 'refresh' })
  expect((await ui.find({ key: 'timeline-filter' }))?.props.label).toBe('Show all')
  await ui.unmount()
})

test('a changed snapshot invalidates an outstanding Ask AI confirmation before a model call', async ($, on) => {
  const updated = { ...ACTIONABLE, transcript: { ...ACTIONABLE.transcript, sha256: 'changed' } }
  const h = host(on, [ACTIONABLE, updated])
  await $.session.start({ cwd: CWD, surface: 'terminal', isInteractive: true })
  await obs($)
  const ui = await $.ui.mount(pane('terminal', 56))
  await ui.press({ key: 'overview-ai' })
  await ui.press({ key: 'refresh' })
  await ui.press({ key: 'accept' })
  await h.clock.settle()
  expect(await ui.find({ type: 'Text', text: /Review the latest finding/ })).toBeDefined()
  expect(h.bridgeCalls.map(c => c[0])).toEqual(['snapshot', 'snapshot'])
  await ui.unmount()
})

test('watch refresh during a fix review warns and rejects applying the stale preview', async ($, on) => {
  const updated = { ...ACTIONABLE, generated_at: '2026-11-18T00:05:00.000Z', transcript: { ...ACTIONABLE.transcript, sha256: 'updated-sha' } }
  const h = host(on, [ACTIONABLE, updated])
  h.responses.auto_fix = { text: 'Preview', preview: 'Working copy preview', issue: 3, token: '0123456789abcdef01234567' }
  await $.session.start({ cwd: CWD, surface: 'terminal', isInteractive: true })
  await obs($)
  const ui = await $.ui.mount(pane('terminal', 56))
  await ui.press({ key: 'tab:3' })
  await ui.press({ key: 'auto-fix' })
  await h.clock.settle()
  expect(await ui.find({ key: 'accept' })).toBeDefined()
  await ui.press({ key: 'refresh' })
  expect(await ui.find({ type: 'Text', text: /Session updated while reviewing/ })).toBeDefined()
  await ui.press({ key: 'accept' })
  await h.clock.settle()
  expect(await ui.find({ type: 'Text', text: /Preview the fix again/ })).toBeDefined()
  expect(h.bridgeCalls.some(call => call.includes('--apply'))).toBe(false)
  await ui.unmount()
})

test('overview e/i shortcuts, embedded views, narrow tabs, and 56-col tool success work cleanly', async ($, on) => {
  const heavy = {
    ...ACTIONABLE,
    tools: { ...ACTIONABLE.tools, calls: 1200, failed: 12, success_rate: 99, unknown: 0 },
    patterns: {
      ...ACTIONABLE.patterns,
      insights: [{ title: 'Retry loop', evidence: '3 retries', action: 'Check input', steps: [1] }],
    },
    availability: { ...ACTIONABLE.availability, hotspots: { status: 'observed' as const }, token_usage: { status: 'partial' as const, fields: {} } },
  }
  const h = host(on, [heavy])
  h.responses.view = { view: { id: 'hotspots', title: 'Hotspots', kind: 'table', description: '' }, path: '/tmp/hotspots.json', bytes: 100, rows_total: 1, inline: { table: 'View output payload' } }
  await $.session.start({ cwd: CWD, surface: 'terminal', isInteractive: true })
  await obs($)
  // Narrow (<56 cols) tabs use aligned single-letter initials (O/T/I/P/A/C/L).
  const narrow = await $.ui.mount(pane('terminal', 48))
  expect((await narrow.find({ key: 'tab:2' }))?.props.label).toBe('T')
  expect((await narrow.find({ key: 'tab:7' }))?.props.label).toBe('L')
  await narrow.press({ key: 'tab:2' })
  expect((await narrow.find({ key: 'tab:1' }))?.props.label).toBe('O')
  await narrow.press({ key: 'tab:1' })
  await narrow.unmount()
  // 56-col dock retains Tool success percentage even with 1.2k calls and 12 failures.
  const ui = await $.ui.mount({ ...pane('terminal', 56), props: { ...pane('terminal', 56).props, scroll: { offset: 0, bodyRows: 24 } } })
  expect(await ui.find({ type: 'Text', text: /99%/ })).toBeDefined()
  // Pressing i from Overview switches to Tab 3 and renders the AI confirmation.
  expect((await ui.find({ key: 'overview-step' }))?.props.hotkey).toBe('e')
  expect((await ui.find({ key: 'overview-ai' }))?.props.hotkey).toBe('i')
  await ui.press({ key: 'overview-ai' })
  await h.clock.settle()
  expect((await ui.find({ key: 'tab:3' }))?.props.variant).toBe('primary')
  expect(await ui.find({ key: 'accept' })).toBeDefined()
  await ui.press({ key: 'cancel' })
  // Patterns Hotspots action opens in-place view detail and returns cleanly on Back.
  await ui.press({ key: 'tab:4' })
  const hotspotsBtn = await ui.find({ key: 'pattern-action:1:hotspots' })
  expect(hotspotsBtn?.props.hotkey).toBe('h')
  await ui.press({ key: 'pattern-action:1:hotspots' })
  await h.clock.settle()
  expect(await ui.find({ type: 'Text', text: /View output payload/ })).toBeDefined()
  await ui.press({ key: 'back' })
  expect(await ui.find({ key: 'pattern-action:1:hotspots' })).toBeDefined()
  await ui.unmount()
})

test('result page captions translate the range and empty states only', () => {
  expect(localizedPageLabel('zh-CN', 'Rows 26–50 of 1500')).toBe('第 26–50 行 · 共 1500 行')
  expect(localizedPageLabel('zh-CN', 'Lines 1–4 of 4')).toBe('第 1–4 行 · 共 4 行')
  expect(localizedPageLabel('zh-CN', 'Findings 1–2 of 3')).toBe('第 1–2 项 · 共 3 项')
  expect(localizedPageLabel('zh-CN', 'No findings')).toBe('未发现问题')
  expect(localizedPageLabel('zh-CN', 'No rows at this offset · 7 total')).toBe('本页无数据 · 共 7 行')
  expect(localizedPageLabel('zh-CN', 'echo No rows')).toBe('echo No rows')
  expect(localizedPageLabel('en', 'Rows 1–2 of 3')).toBe('Rows 1–2 of 3')
})

test('language switches an open pane and help without rereading the session or rewriting evidence', async ($, on) => {
  const row = { ...ACTIONABLE.issues[0]!, category: 'edit_thrash', title_zh: '反复修改同一文件', suggestion_zh: '先验证一次修改。', evidence: 'echo Tools' }
  const h = host(on, [{ ...ACTIONABLE, issues: [row] }])
  await $.session.start({ cwd: CWD, surface: 'terminal', isInteractive: true })
  expect(await obs($, 'language')).toContain('English')
  await obs($)
  const ui = await $.ui.mount(pane('terminal', 56))
  const calls = h.bridgeCalls.length
  expect(await obs($, 'language zh-CN')).toContain('简体中文')
  expect(await obs($, 'language invalid')).toContain('用法')
  expect(await obs($, 'help')).toContain('快速开始')
  expect(await obs($, 'help auto_fix')).toContain('--issue')
  await ui.redraw(pane('terminal', 56).props)
  expect((await ui.find({ key: 'tab:1' }))?.props.label).toContain('概览')
  expect((await ui.find({ key: 'overview-step' }))?.props.label).toContain('步骤 0')
  expect((await ui.find({ key: 'issue:0' }))?.props.label).toContain('#3 反复修改同一文件')
  expect(await ui.find({ type: 'Text', text: '先验证一次修改。' })).toBeDefined()
  await ui.press({ key: 'tab:3' })
  expect((await ui.find({ key: 'auto-fix' }))?.props.label).toBe('预览修复')
  expect(await ui.find({ type: 'Text', text: 'echo Tools' })).toBeDefined()
  await ui.press({ key: 'ask-ai' })
  expect(await ui.find({ type: 'Text', text: /确认 · Esc\/n 取消/ })).toBeDefined()
  expect((await ui.find({ key: 'cancel' }))?.props.autoFocus).toBe(true)
  await ui.press({ key: 'cancel' })
  await ui.press({ key: 'tab:6' })
  for (const text of ['上下文窗口', '1M (引擎报告)', '当前', '峰值', '剩余']) {
    expect(await ui.find({ type: 'Text', text })).toBeDefined()
  }
  await ui.press({ key: 'tab:3' })
  await obs($, 'lang en')
  await ui.redraw(pane('terminal', 56).props)
  expect((await ui.find({ key: 'auto-fix' }))?.props.label).toBe('Preview fix')
  expect(await obs($, 'help')).toContain('Start here:')
  expect(h.bridgeCalls.length).toBe(calls)
  await ui.unmount()
})

test('language redraws the status line immediately, inline panes keep actions above body, and Chinese Patterns keep severity colors', async ($, on) => {
  const patterns = {
    ...SNAPSHOT.patterns,
    insights: [{ title: 'Tool failure cluster', evidence: '3 failures.', action: 'Fix command.', steps: [0] }],
    insights_zh: [{ title: '工具失败聚集', evidence: '3 次失败。', action: '先检查命令。', steps: [0] }],
  }
  const h = host(on, [{ ...ACTIONABLE, patterns }])
  await $.session.start({ cwd: CWD, surface: 'terminal', isInteractive: true })
  await obs($)
  await obs($, 'statusline on')
  const before = h.statuses.length
  expect(await obs($, 'language zh-CN')).toContain('简体中文')
  expect(h.statuses.length).toBeGreaterThan(before)
  expect(h.statuses.at(-1)).toMatch(/[一-龥]/u)
  // Inline pane keeps actions before the tab body so tall tabs never push controls below the 14-row fold.
  const ui = await $.ui.mount(pane('terminal', 80, 'inline', 14))
  await ui.press({ key: 'tab:4' })
  const title = await ui.find({ type: 'Text', text: /工具失败聚集/ })
  expect(title?.props.color).toBe('error')
  const allButtons = await ui.findAll({ type: 'Button' })
  const keys = allButtons.map(b => b.key)
  expect(keys.indexOf('dashboard')).toBeLessThan(keys.indexOf('pattern:0:0'))
  await ui.unmount()
})

test('duplicate issue steps deduplicate for citation cycling, Chinese step lists cap cleanly, and workflow tables left-align text columns', async ($, on) => {
  const table = formatTables('| Step | Activity | Duration | Tokens |\n|---|---|---|---|\n| 0 | User | — | — |\n| 29 | Task | 13s | 85k |', 60)
  expect(table).toContain('0     User             —       —')
  expect(table).toContain('29    Task           13s     85k')
  const dup = {
    ...ACTIONABLE.issues[0]!,
    issue_id: 4, auto_fix_id: 4,
    steps: [6, 23, 97, 97, 115, 120, 148, 183],
  }
  host(on, [{ ...ACTIONABLE, issues: [dup] }])
  await $.session.start({ cwd: CWD, surface: 'terminal', isInteractive: true })
  await obs($, 'language zh-CN')
  await obs($)
  const ui = await $.ui.mount(pane('terminal', 80))
  await ui.press({ key: 'tab:3' })
  // Chinese step list deduplicates 97 and caps at 6 + +1 instead of dumping every step.
  expect(await ui.find({ type: 'Text', text: '步骤 6, 23, 97, 115, 120, 148 +1' })).toBeDefined()
  // Cycling ']' must advance past 97 to 115 rather than looping at 97.
  await ui.press({ key: 'citation-next' })
  expect((await ui.find({ key: 'evidence' }))?.props.label).toBe('步骤 23')
  await ui.press({ key: 'citation-next' })
  expect((await ui.find({ key: 'evidence' }))?.props.label).toBe('步骤 97')
  await ui.press({ key: 'citation-next' })
  expect((await ui.find({ key: 'evidence' }))?.props.label).toBe('步骤 115')
  await ui.unmount()
})

test('Claude Code binds Data quality to v instead of host-reserved q, tail-elides long file paths, and keeps origin tab on step drill-down', async ($, on) => {
  const longPath = '/Users/example/Documents/GitHub/TrajViz-Obs/bridge/trajviz_obs/issue_commands.py'
  const snap = {
    ...PARTIAL_SNAPSHOT,
    availability: { ...PARTIAL_SNAPSHOT.availability, file_interactions: { status: 'available' as const, basis: 'source_records' as const } },
    files: { ...SNAPSHOT.files, top: [{ file: longPath, reads: 8, writes: 0 }] },
    agents: [SNAPSHOT.agents[0]!, { ...SNAPSHOT.agents[1]!, spawned_by_step: 6 }],
  }
  const h = host(on, [snap])
  h.responses.step = { text: 'Step 6 · Spawn', step: 6, inline: { data: {} } }
  await $.session.start({ cwd: CWD, surface: 'terminal', isInteractive: true })
  await obs($)
  const ui = await $.ui.mount(pane('terminal', 80, 'full', 34))
  // Overview Partial data / Data quality must bind 'v', never 'q' (host fullscreen quit).
  const dqOverview = await ui.find({ key: 'data-quality' })
  expect(dqOverview?.props.hotkey).toBe('v')
  // Tab 2 tail-elides long absolute paths so rows stay scannable as a compact table.
  await ui.press({ key: 'tab:2' })
  expect((await ui.find({ type: 'Markdown' }))?.text).toContain('.../TrajViz-Obs/bridge/trajviz_obs/issue_commands.py')
  // Tab 4 Patterns Data quality also binds 'v', never 'q'.
  await ui.press({ key: 'tab:4' })
  const dqPattern = await ui.find({ key: 'pattern-action:0:data_quality' })
  if (dqPattern) expect(dqPattern.props.hotkey).toBe('v')
  const allButtons = await ui.findAll({ type: 'Button' })
  expect(allButtons.some(b => b.props.hotkey === 'q')).toBe(false)
  // Step drill-down from Tab 5 keeps Tab 5 highlighted instead of jumping to Tab 7.
  await ui.press({ key: 'tab:5' })
  await ui.press({ key: 'spawn:agent-7b2e:6' })
  expect((await ui.find({ key: 'tab:5' }))?.props.variant).toBe('primary')
  expect((await ui.find({ key: 'tab:7' }))?.props.variant).not.toBe('primary')
  await ui.unmount()
})

test('Claude Code binds t/u peak jumps in fullscreen Overview and falls back to adjacent [/] on single-step issues', async ($, on) => {
  const singleIssue = { ...ACTIONABLE.issues[0]!, steps: [4] }
  const snap = { ...ACTIONABLE, counts: { ...ACTIONABLE.counts, records: 10 }, issues: [singleIssue] }
  const h = host(on, [snap])
  h.responses.step = { text: 'Step evidence' }
  await $.session.start({ cwd: CWD, surface: 'terminal', isInteractive: true })
  await obs($)
  const ui = await $.ui.mount(pane('terminal', 80, 'full', 34))
  // Fullscreen Overview binds t (Step time) and u (Tokens/step) peak buttons.
  const timeBtn = await ui.find({ key: 'peak:time' })
  const tokBtn = await ui.find({ key: 'peak:tokens' })
  expect(timeBtn?.props.hotkey).toBe('t')
  expect(tokBtn?.props.hotkey).toBe('u')
  // Opening a single-step issue on Tab 3 exposes adjacent [ Step 3 / ] Step 5 navigation.
  await ui.press({ key: 'tab:3' })
  await ui.press({ key: 'evidence' })
  await h.clock.settle()
  expect((await ui.find({ key: 'step-prev' }))?.props.label).toBe('Step 3')
  expect((await ui.find({ key: 'step-next' }))?.props.label).toBe('Step 5')
  await ui.unmount()
})
