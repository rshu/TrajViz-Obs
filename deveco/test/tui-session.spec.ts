import { afterEach, expect, spyOn, test } from 'bun:test'
import { spawn } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { Runtime } from '../../opencode/src/runtime.js'
import { DEFAULT_SOURCE, ENV_REVISION } from '../../opencode/src/runtime-version.js'
import plugin from '../src/index.js'
import { tui } from '../src/tui.js'
import { terminalClient } from '../src/tui-session.js'

type Api = Parameters<typeof tui>[0]
type Commands = Parameters<Api['keymap']['registerLayer']>[0]['commands']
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

async function fixture() {
  const directory = await mkdtemp(path.join(tmpdir(), 'obs-deveco-tui-'))
  cleanup.push(() => rm(directory, { recursive: true, force: true }))
  fakePython()
  const commands: Commands = [], dialogs: string[] = [], notifications: string[] = []
  const events = new Map<string, () => void>()
  const reads: string[] = []
  const api: Api = {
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
  expect(output).toContain('Steps 12 · Elapsed 4m05s · Context ~5%')
  expect(output).toContain('Tokens — · Tools 2 · 1 failed')
  expect(output).toContain('Top issue at step 0 · Large output')
  expect(output).toContain('Suggestion · Limit the output.')
  expect(output).toEndWith('Next: /obs-dashboard')
  expect(h.notifications.join(' ')).toContain('Installing agent-trajviz')
  expect(h.notifications.join(' ')).not.toContain('secret')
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
  await Bun.sleep(10)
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
  expect(h.dialogs[2]).toContain('Try · Limit the output.')
})
