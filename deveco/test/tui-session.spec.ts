import { afterAll, afterEach, beforeAll, expect, spyOn, test } from 'bun:test'
import { spawn } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { Runtime } from '../../opencode/src/runtime.js'
import { DEFAULT_SOURCE, ENV_REVISION, VERSION_PROBE } from '../../opencode/src/runtime-version.js'
import plugin from '../src/index.js'
import type { Backend } from '../src/backend.js'
import { tui } from '../src/tui.js'
import { diagnose, doctor, terminalClient } from '../src/tui-session.js'

type Api = Parameters<typeof tui>[0]
type Commands = Parameters<Api['keymap']['registerLayer']>[0]['commands']
const { TERM } = process.env
beforeAll(() => { process.env.TERM = 'xterm-256color' })
afterAll(() => { if (TERM === undefined) delete process.env.TERM; else process.env.TERM = TERM })
const cleanup: (() => unknown)[] = []
afterEach(async () => { for (const release of cleanup.splice(0).reverse()) await release() })

async function until(done: () => boolean) {
  for (let i = 0; i < 200 && !done(); i++) await Bun.sleep(10)
  expect(done()).toBe(true)
}

// Exercise actual setup-phase parsing and process lifetimes without installing packages.
function fakePython() {
  const child = spyOn(Runtime.prototype, 'spawn').mockImplementation(argv => {
    const output = (document: unknown) => `console.log(${JSON.stringify(JSON.stringify(document))})`
    let script = output({ ok: true })
    if (argv.includes('--request')) {
      script = 'console.error("https://private:secret@example.invalid/path\\nobs-phase: install\\nobs-phase: verify");' +
        output({ python: process.execPath, source: DEFAULT_SOURCE, pythonOption: process.execPath,
          revision: ENV_REVISION, trajviz: '0.7.1', extras: ['llm', 'charts', 'zstd', 'app'] })
    } else if (argv.includes(VERSION_PROBE)) {
      script = 'console.log("0.7.1")' // doctor's version probe
    } else if (argv.includes('doctor')) {
      script = output({ python: '3.13.18', trajviz: { version: '0.7.1', path: '/private/' + 'env/'.repeat(32) },
        plugins: { loaded: [], error: null }, extras: { app: true }, llm_env: { ready: true },
        attribution: { available: false }, reference_root: null })
    } else if (argv.includes('snapshot')) {
      script = output({ counts: { assistant_steps: 12 }, tokens: { total: null }, timing: { wall_clock_s: 245 },
        tools: { calls: 2, failed: 1 }, context: { current_pct: 5, window_source: 'default' },
        patterns: { insights: [{ title: 'Repeated failures', evidence: '\x1b[31mTwo failed calls.', action: 'Check the input.', steps: [0, 2] },
          { title: 'Long wait', evidence: '60s above median.', action: 'Inspect timing.', steps: [5] }] },
        issues: [{ title: 'Large \x1b[31moutput', steps: [0], suggestion: 'Limit the output.' }], text: 'Tool summary' })
    } else if (argv.includes('dashboard')) {
      script = output({ url: 'http://127.0.0.1:43210/' }) + ';setInterval(() => {}, 1000)'
    }
    return spawn(process.execPath, ['-e', script], { stdio: 'pipe', detached: process.platform !== 'win32' })
  })
  cleanup.push(() => child.mockRestore())
}

async function fixture(renderer?: Api['renderer']) {
  const directory = await mkdtemp(path.join(tmpdir(), 'obs-deveco-tui-'))
  cleanup.push(() => rm(directory, { recursive: true, force: true }))
  fakePython()
  const commands: Commands = [], dialogs: string[] = [], notifications: string[] = []
  const events = new Map<string, () => void>()
  const reads: string[] = []
  const api: Api = {
    renderer,
    client: { session: {
      async status() { throw new Error('Unexpected update') },
      async get(query, { signal, throwOnError }) {
        expect(query.directory).toBe(directory)
        expect(signal).toBeInstanceOf(AbortSignal)
        expect(throwOnError).toBe(true)
        reads.push(query.sessionID)
        return { data: { id: query.sessionID, directory } }
      },
      async messages() { return { data: [] } },
    } },
    state: { path: { directory } },
    route: { current: { name: 'session', params: { sessionID: 'ses_fixture' } } },
    event: { on(type, callback) { events.set(type, callback); return () => { events.delete(type) } } },
    keymap: { registerLayer(layer) { commands.push(...layer.commands); return () => { commands.length = 0 } } },
    lifecycle: { onDispose(handler) { cleanup.push(handler) } },
    ui: {
      toast({ message }) { notifications.push(message) },
      dialog: { replace: render => { render() }, clear() {} },
      DialogAlert: ({ message }) => { dialogs.push(message) },
      DialogConfirm: () => { throw new Error('Unexpected confirmation') },
    },
  }
  const options = { cacheRoot: directory, python: process.execPath }
  await tui(api, options)
  return { api, events, dialogs, notifications, reads, directory, options,
    run: (slash: string) => commands.find(c => c.slashName === slash)!.run() }
}

test('native diagnostics show one actionable issue and safe setup phases using only session reads', async () => {
  const h = await fixture()
  h.run('obs')
  await until(() => !!h.dialogs.length)
  const output = h.dialogs[0]!
  expect(h.reads).toEqual(['ses_fixture'])
  expect(output).toMatch(/^── Top issue ─+ Step 0 ──\n! #1 Large output\nNext · Limit the output\./)
  expect(output).toContain('× 1 failed')
  expect(output).toMatch(/Steps +12 +Tools +2\nTokens +— +Elapsed +4m05s/)
  expect(output).toMatch(/Context est\. ━+─+ 5%/)
  expect(output).toEndWith('/obs-help · /obs-dashboard')
  expect(h.notifications.join(' ')).toContain('Installing agent-trajviz')
  expect(h.notifications.join(' ')).not.toContain('secret')
})

test('narrow non-scrolling help keeps every slash command accessible in both languages', async () => {
  const renderer = { width: 28 }
  const h = await fixture(renderer)
  for (const width of [28, 32, 40, 48]) {
    renderer.width = width
    for (const _ of ['en', 'zh-CN']) {
      h.run('obs-help')
      const rows = h.dialogs.at(-1)!.split('\n')
      expect(rows).toHaveLength(12)
      expect(rows.filter(line => Bun.stringWidth(line) > width - 6)).toEqual([])
      expect(rows[0]).toContain('Esc')
      expect(rows.slice(1).map(row => row.split(' ')[0])).toEqual(['/obs', '/obs-issues', '/obs-patterns',
        '/obs-dashboard', '/obs-dashboard-stop', '/obs-doctor', '/obs-cancel', '/obs-update-check',
        '/obs-update', '/obs-language', '/obs-help'])
      h.run('obs-language')
    }
  }
  expect(h.reads).toEqual([])
})

test('short DevEco dialogs fit a 56×24 terminal and pick up terminal resizes', async () => {
  const renderer = { width: 56 }
  const h = await fixture(renderer)
  for (const command of ['obs-help', 'obs', 'obs-issues', 'obs-patterns', 'obs-doctor']) {
    const count = h.dialogs.length
    h.run(command)
    await until(() => h.dialogs.length === count + 1)
    const lines = h.dialogs[count]!.split('\n')
    expect(lines.length).toBeLessThanOrEqual(12)
    expect(lines.filter(line => Bun.stringWidth(line) > 50)).toEqual([])
  }
  expect(h.dialogs[0]!.split('\n').filter(line => line.startsWith('/obs'))).toHaveLength(11)
  expect(h.dialogs[1]).toContain('/obs-dashboard')
  expect(h.dialogs[4]).toContain('attribution')
  expect(h.dialogs[4]).toContain('0.7.1')
  expect(h.dialogs[4]).not.toContain('/private/')
  renderer.width = 132
  h.run('obs-issues')
  await until(() => h.dialogs.length === 6)
  expect(Bun.stringWidth(h.dialogs[5]!.split('\n')[0]!)).toBe(54)
})

const replay = (snapshot: Record<string, unknown>, width: number, action: 'obs' | 'obs-issues' | 'obs-patterns' = 'obs') =>
  diagnose({ inspect: async () => snapshot } as unknown as Backend, 'ses_fixture', action, new AbortController().signal, width)

test('DevEco separates an observed recovery from failed-call totals and preserves unknowns', async () => {
  const snap = {
    counts: { assistant_steps: 4 }, tokens: { total: 64554 }, timing: { wall_clock_s: 8.6 },
    tools: { calls: 5, failed: 1, success_rate: 80 }, context: { current_pct: 1.6 },
    issues: [{ category: 'recovered_error', kind: 'error', title: 'Test failed', steps: [1], suggestion: 'Run again.' }],
  }
  const overview = await replay(snap, 50)
  expect(overview).toContain('✓ Recovery seen · #1 Test failed')
  expect(overview).not.toContain('Run again.')
  expect(overview).toContain('× 1 failed')
  expect(overview).toMatch(/Tokens +65k/)
  expect(overview).toMatch(/Context ━─+ 1\.6%/)
  expect(await replay(snap, 50, 'obs-issues')).toContain('✓ Recovery seen · #1 Step 1')
  const unresolved = await replay({ ...snap, issues: [...snap.issues,
    { title: 'Large output', kind: 'warning', steps: [3], suggestion: 'Read a smaller range.' }] }, 50)
  expect(unresolved).toContain('Step 3')
  expect(unresolved).toContain('Read a smaller range.')
  expect(unresolved).not.toContain('Recovery seen')
  const issues = await replay({ ...snap, issues: [...snap.issues,
    { title: 'Large output', kind: 'warning', steps: [3], suggestion: 'Read a smaller range.' }] }, 50, 'obs-issues')
  expect(issues).toMatch(/! #2 Step 3 · Large output\nNext · Read a smaller range\.\n── Other issues/)
  expect(issues).toContain('✓ Recovery seen · #1 Step 1')
  const missing = await replay({ ...snap, issues: [], context: { current_pct: null },
    tools: { calls: 5, failed: null }, availability: { issues: { status: 'unavailable' } } }, 50)
  expect(missing).toContain('Issues unavailable')
  expect(missing).toContain('Context —')
  expect(missing).toContain('Tool outcomes incomplete')
  expect(missing).not.toContain('0 failed')
  const peak = await replay({ ...snap, context: { current_pct: NaN, peak_pct: 0.025 } }, 50)
  expect(peak).toMatch(/Peak context ━─+ <0\.1%/)
})

test('measured activity fits the dialog without pushing out the recommendation, warnings or dashboard link', async () => {
  const snap = {
    counts: { assistant_steps: 3 }, tokens: { total: 5000 }, timing: { wall_clock_s: 65 },
    tools: { calls: 5, failed: 1, success_rate: 80 }, context: { current_pct: 1.6 },
    issues: [{ kind: 'warning', title: 'Large output', steps: [0], suggestion: 'Read a smaller range.' }],
    series: {
      durations: { steps: [0, 5, 6], seconds: [11, 2, 7] },
      tokens: { steps: [0, 5, 6], fresh: [500, 500, 1500], output: [0, 400, 0], cache_write: [0, 0, 0], cache_read: [0, 0, 2000] },
    },
  }
  const normal = await replay(snap, 50)
  expect(normal).toMatch(/Session .*× 1 failed/)
  expect(normal).toMatch(/Context .+1\.6% +Tool success +80%/)
  expect(normal).toMatch(/Activity .*earlier → later/)
  expect(normal).toContain('max 11s · step 0')
  expect(normal).toContain('max 3.5k · step 6')
  expect(normal.split('\n')).toHaveLength(12)
  const limited = await replay({ ...snap, issues: [{ ...snap.issues[0], title: 'Read '.repeat(15), suggestion: 'Limit '.repeat(15) }],
    tools: { calls: 5, unknown: 2, failed: 1 }, tokens: { total: null } }, 32)
  expect(limited).toContain('Next · Limit')
  expect(limited).toContain('Token total incomplete')
  expect(limited).not.toContain('max 11s')
  expect(limited).toEndWith('/obs-dashboard')
  expect(limited.split('\n').length).toBeLessThanOrEqual(12)
})

test.each([24, 32, 40, 50, 54])('DevEco keeps long findings and navigation in twelve rows at %i cells', async width => {
  const title = '\x1b[31m文件\u202e' + '👩‍💻路径/'.repeat(30)
  const suggestion = '请检查依赖'.repeat(40)
  const snap = {
    counts: { assistant_steps: 100045, issues: 8 }, tokens: { total: null }, timing: { wall_clock_s: 245 },
    tools: { calls: 12009, failed: 5, unknown: 42 }, context: { current_pct: 90.5, window_source: 'default' },
    issues: Array(3).fill({ kind: 'error', title, steps: [0], suggestion }),
    patterns: { insights: [{ title, steps: [0], evidence: title, action: suggestion }] },
  }
  for (const action of ['obs', 'obs-issues', 'obs-patterns'] as const) {
    const result = await replay(snap, width, action)
    const rows = result.split('\n')
    expect(rows.length).toBeLessThanOrEqual(12)
    expect(rows.filter(row => Bun.stringWidth(row) > width)).toEqual([])
    expect(result).not.toMatch(/[\x1b\u202e]/)
    expect(result).toContain('文件')
    expect(result).toContain('请检查')
    expect(result).toEndWith('/obs-dashboard')
    if (action === 'obs' && width >= 40) expect(result).toContain('/obs-issues (8)')
    if (action === 'obs' && width >= 50) expect(result).toContain('/obs-help')
  }
})

test('DevEco keeps detector IDs, measured rates and source cost in the compact session layout', async () => {
  const snap = {
    counts: { assistant_steps: 6 }, tokens: { total: 10240, input: 500, cache_read: 9000, cache_write: 0 },
    engine_usage: { cost: { usd: 0.005, source: 'estimate' } },
    health: [{ metric: 'cache_efficiency', status: 'good', label: '73.0%' }],
    timing: { wall_clock_s: 245 }, tools: { calls: 5, failed: 1, success_rate: 80 }, context: { current_pct: 0.02 },
    issues: [
      { category: 'recovered_error', kind: 'error', title: 'Retry passed', issue_id: 5, steps: [2] },
      { kind: 'error', title: 'Failed run', issue_id: 18, steps: [0] },
    ],
  }
  const overview = await replay(snap, 50)
  expect(overview).toContain('× #18 Failed run')
  expect(overview).toMatch(/<0\.1% +Tool success +80%/)
  expect(overview).toMatch(/Cost +~<\$0\.01 +Cache +73%/)
  expect(overview.split('\n').length).toBeLessThanOrEqual(12)
  const issues = await replay(snap, 50, 'obs-issues')
  expect(issues).toContain('× #18 Step 0')
  expect(issues).toContain('✓ Recovery seen · #5 Step 2')
  const incomplete = await replay({ ...snap, tools: { ...snap.tools, unknown: 2 } }, 50)
  expect(incomplete).not.toContain('80%')
  expect(incomplete).toContain('2 unknown tool outcomes')
  try {
    process.env.TERM = 'dumb'
    const ascii = await replay(snap, 50)
    expect(ascii).toContain('x #18 Failed run')
    expect(ascii).not.toMatch(/[─━×]/)
  } finally { process.env.TERM = 'xterm-256color' }
})

test('native patterns keeps the strongest finding and action visible in the fixed-height dialog', async () => {
  const h = await fixture()
  h.run('obs-patterns')
  await until(() => !!h.dialogs.length)
  expect(h.reads).toEqual(['ses_fixture'])
  expect(h.dialogs[0]).toBe('── Pattern ──────────────────────────────────── 1/2 ──\nRepeated failures\nSteps 0, 2\nTwo failed calls.\n\nNext · Check the input.\n\nAll 2 findings · /obs-dashboard')
})

test('native dashboard follows message events, reuses the existing server, then stops it', async () => {
  const h = await fixture()
  for (let i = 0; i < 2; i++) {
    h.run('obs-dashboard')
    await until(() => h.dialogs.length === i + 1)
    expect(h.dialogs[i]).toContain('http://127.0.0.1:43210/')
  }
  expect(h.notifications.filter(line => line.includes('Installing'))).toHaveLength(1)
  h.events.get('message.updated')!()
  await until(() => h.reads.length === 3)
  h.run('obs-dashboard-stop')
  await until(() => h.dialogs.length === 3)
  expect(h.dialogs[2]).toBe('Dashboard stopped.')
})

test('home, cancellation and changing sessions never display a stale snapshot', async () => {
  const h = await fixture()
  h.api.route.current = { name: 'home' }
  h.run('obs')
  await Bun.sleep(10)
  expect(h.dialogs[0]).toContain('Open a session')
  expect(h.reads).toEqual([])
  h.api.route.current = { name: 'session', params: { sessionID: 'ses_fixture' } }
  h.run('obs')
  h.run('obs-cancel')
  await until(() => h.notifications.includes('Inspection cancelled.'))
  expect(h.notifications.join(' ')).toContain('Cancelling')
  h.run('obs')
  h.api.route.current = { name: 'session', params: { sessionID: 'ses_other' } }
  await until(() => h.reads.length === 2)
  await Bun.sleep(150)
  expect(h.dialogs).toHaveLength(1)
})

test.each([true, false])('agent tool shows setup via metadata when supported (%s), otherwise toast', async metadata => {
  const h = await fixture()
  const client = terminalClient(h.api.client.session, h.directory)
  const toasts: string[] = [], titles: string[] = []
  client.tui = { async showToast({ body }) { toasts.push(body.message) } }
  const hooks = await plugin({ directory: h.directory, client }, h.options)
  cleanup.push(() => hooks.dispose!())
  const text = await hooks.tool!.obs!.execute({ command: 'overview' }, {
    sessionID: 'ses_fixture', abort: new AbortController().signal,
    ...(metadata ? { metadata: (value: Record<string, unknown>) => { titles.push(String(value.title)) } } : {}),
  })
  expect(text).toBe('Tool summary')
  expect((metadata ? titles : toasts).join(' ')).toContain('Installing agent-trajviz')
  expect((metadata ? toasts : titles).join(' ')).not.toContain('Installing agent-trajviz')
  expect([...titles, ...toasts].join(' ')).not.toContain('secret')
})

test('read-only /obs-issues, /obs-doctor (without session or install), and /obs-help work in TUI', async () => {
  const h = await fixture()
  // /obs-help works instantaneously without a session or bridge call.
  h.api.route.current = { name: 'home' }
  h.run('obs-help')
  expect(h.dialogs).toHaveLength(1)
  expect(h.dialogs[0]).toContain('/obs-issues')
  expect(h.dialogs[0]).toContain('/obs-doctor')
  expect(h.reads).toEqual([])
  // /obs-doctor works from home without triggering package installation.
  h.run('obs-doctor')
  await until(() => h.dialogs.length === 2)
  expect(h.dialogs[1]).toContain('Core · Setup needed')
  expect(h.dialogs[1]).toContain('No packages were installed.')
  expect(h.notifications.filter(n => n.includes('Installing'))).toHaveLength(0)
  // /obs-issues displays ranked issues and suggestion for an open session.
  h.api.route.current = { name: 'session', params: { sessionID: 'ses_fixture' } }
  h.run('obs-issues')
  await until(() => h.dialogs.length === 3)
  expect(h.dialogs[2]).toContain('Issues · 1 total')
  expect(h.dialogs[2]).toContain('Large output')
  expect(h.dialogs[2]).toContain('Next · Limit the output.')
})

test('language palette command switches local help and diagnostics without making a chat request', async () => {
  const h = await fixture()
  h.run('obs-language')
  h.run('obs-help')
  expect(h.dialogs[0]).toContain('/obs-language')
  expect(h.dialogs[0]).toContain('打开仪表盘')
  expect(h.reads).toEqual([])
  h.run('obs-cancel')
  expect(h.notifications.at(-1)).toBe('当前没有进行中的检查。')
  h.run('obs')
  h.run('obs-cancel')
  await until(() => h.notifications.includes('已取消检查。'))
  expect(h.dialogs).toHaveLength(1)
  h.run('obs')
  await until(() => h.dialogs.length === 2)
  expect(h.dialogs[1]).toContain('首要问题')
  expect(h.dialogs[1]).toContain('上下文')
  h.run('obs-language')
  h.run('obs-help')
  expect(h.dialogs[2]).toContain('Open dashboard')
})

test('doctor sanitizes untrusted runtime fields and bounds unavailable output to modal width', async () => {
  const { RuntimeUnavailable } = await import('../../opencode/src/runtime.js')
  const dirty = await doctor({
    runtime: {
      run: async () => ({
        python: '3.13\x1b[31m\nInjected',
        trajviz: { version: '0.7.1', path: '/tmp/very-long-path' },
        plugins: { loaded: [], error: 'bad\x1b[2Jplugin\u202eerr' },
        extras: { app: true },
        llm_env: { ready: false, missing: [] },
        attribution: { available: false },
        reference_root: '/ref/\x1b[32m' + 'dir/'.repeat(20),
      }),
    },
  } as unknown as Backend, new AbortController().signal, 40)
  expect(dirty).not.toMatch(/[\x1b\u202e]/)
  for (const line of dirty.split('\n')) expect(Bun.stringWidth(line)).toBeLessThanOrEqual(40)
  const cold = await doctor({
    runtime: { run: async () => { throw new RuntimeUnavailable('missing') } },
  } as unknown as Backend, new AbortController().signal, 36)
  expect(cold).not.toStartWith('obs doctor')
  for (const line of cold.split('\n')) expect(Bun.stringWidth(line)).toBeLessThanOrEqual(36)
})

test('obs-issues uses natural Chinese overflow phrasing matching other hosts', async () => {
  const { SNAPSHOT } = await import('../../hooks/testdata/snapshot.js')
  const snap = structuredClone(SNAPSHOT)
  snap.counts.issues = 9
  const zh = await diagnose({ inspect: async () => snap } as unknown as Backend, 'ses_1', 'obs-issues', new AbortController().signal, 50, 'zh-CN')
  expect(zh).toContain('另有 6 项')
  expect(zh).not.toContain('项其他结果')
})
