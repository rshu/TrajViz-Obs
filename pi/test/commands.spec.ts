import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test'
import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { link, mkdtemp, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import path from 'node:path'
import type { ExtensionContext } from '@earendil-works/pi-coding-agent'
import { Runtime } from '../../opencode/src/runtime.js'
import type { Backend, Source } from '../src/backend.js'
import { runCommand, type Actions } from '../src/commands.js'
import { Usage, usageFeature, PLUGIN_VERSION } from '../src/telemetry.js'
import { SNAPSHOT } from '../../hooks/testdata/snapshot.js'

let root: string
beforeAll(async () => { root = await mkdtemp(path.join(tmpdir(), 'trajviz-pi-commands-')) })
afterAll(async () => { await rm(root, { recursive: true, force: true }) })
const signal = () => new AbortController().signal
const bridge = path.resolve(import.meta.dir, '../../bridge')
const python = process.env.TRAJVIZ_OBS_TEST_PYTHON ?? path.join(bridge, '.venv/bin/python')
if (process.env.TRAJVIZ_OBS_TEST_PYTHON && !existsSync(python)) throw new Error('TRAJVIZ_OBS_TEST_PYTHON must name an installed bridge interpreter.')
const bridgeTest = existsSync(python) ? test : test.skip
const nativeRows = () => [
  { type: 'session', version: 3, id: 'pi-controlled', cwd: '/controlled', timestamp: '2026-11-18T00:00:00.000Z',
    _trajviz_obs_pi: { schema_version: 1, leaf_id: 'answer', context_window: 200000, context_tokens: 102 } },
  { type: 'message', id: 'user', parentId: null, timestamp: '2026-11-18T00:00:01.000Z',
    message: { role: 'user', content: 'Controlled coding task', timestamp: 1794960001000 } },
  { type: 'message', id: 'answer', parentId: 'user', timestamp: '2026-11-18T00:00:02.000Z', message: {
    role: 'assistant', api: 'openai-completions', provider: 'openai', model: 'controlled', timestamp: 1794960001500,
    durationMs: 500, content: [{ type: 'text', text: 'Controlled answer' }], stopReason: 'stop',
    usage: { input: 100, output: 2, cacheRead: 0, cacheWrite: 0, reasoning: 0, totalTokens: 102,
      cost: { input: .01, output: .002, cacheRead: 0, cacheWrite: 0, total: .012 } },
  } },
]

type Run = (argv: string[], abort?: AbortSignal) => Promise<Record<string, unknown>>
async function harness(execute?: Run) {
  const dir = await mkdtemp(path.join(root, 'case-'))
  const transcript = path.join(dir, 'session.json')
  await writeFile(transcript, JSON.stringify(nativeRows()))
  const artifact = path.join(dir, 'artifacts')
  await mkdir(artifact)
  const calls: string[][] = [], controls: unknown[][] = [], sources: (string | undefined)[] = [], served: unknown[][] = [], stopped: (string | undefined)[] = [], progress: string[] = []
  let watch = true, statusline = true, closed = 0, streams = 0, confirmations = 0, reply: unknown
  let planCalls = 1, confirm = true, modelError: string | undefined
  const source: Source = { sessionID: 'pi-controlled', transcript, artifacts: artifact,
    argv: ['--transcript', transcript, '--artifacts', artifact, '--kind', 'current'] }
  const context = {
    cwd: dir, hasUI: true, model: { provider: 'controlled', id: 'model', contextWindow: 200000 },
    sessionManager: { getSessionId: () => 'pi-controlled', getSessionFile: () => undefined },
    modelRegistry: { find: (provider: string, id: string) => provider === 'controlled' && id === 'other' ? { provider, id } : undefined,
      streamSimple: (_model: unknown, _context: unknown, options: { signal: AbortSignal }) => {
        streams++; options.signal.throwIfAborted()
        return { result: async () => ({ stopReason: modelError ? 'error' : 'stop', errorMessage: modelError,
          content: [{ type: 'text', text: 'Controlled model reply' }], usage: { input: 4, output: 2 } }) }
      } },
    ui: { confirm: async () => { confirmations++; return confirm } },
  } as unknown as ExtensionContext
  const backend = {
    cwd: dir, root: path.join(dir, 'sessions'), options: { llm: 'session' },
    runtime: { cache: dir, bridge,
      setup: async (extras: string[]) => ({ python, source: 'agent-trajviz==0.7.1', extras }),
      run: async (argv: string[], abort?: AbortSignal) => {
        abort?.throwIfAborted(); calls.push(argv)
        if (execute) return execute(argv, abort)
        if (argv[0] === 'doctor') return { python, trajviz: { version: '0.7.1', path: bridge }, plugins: { loaded: [], error: null },
          extras: { charts: true, app: true }, attribution: { available: true }, reference_root: null, llm_env: { ready: true } }
        if (argv[0] === 'llm-prompt') return { hash: 'controlled-hash', plan: { calls: planCalls, approx_input_tokens: 123 },
          prompts: Array.from({ length: planCalls }, (_, index) => ({ index, system: 'Controlled system', prompt: 'Controlled prompt', max_tokens: 20, timeout_s: 2 })), path: path.join(dir, 'plan.json') }
        if (argv[0] === 'llm-apply') {
          reply = JSON.parse(await readFile(argv[argv.indexOf('--replies') + 1]!, 'utf8'))
          return modelError ? { reply: 'Analysis incomplete', errors: ['controlled provider failure'] } : { reply: 'Controlled diagnosis', path: path.join(dir, 'analysis.json') }
        }
        if (argv[0] === 'view') return { view: { title: 'Controlled view' }, rows_total: 2,
          inline: { table: 'Evidence: controlled steps' }, path: path.join(artifact, 'views/controlled.json') }
        return { text: 'Controlled complete', path: path.join(artifact, 'result.json') }
      } },
    source: async (_ctx: unknown, selector?: string) => { sources.push(selector); return source },
    snapshot: async () => structuredClone(SNAPSHOT),
    sessions: async () => [{ id: 'pi-controlled', name: 'Coding task', modified: new Date(2026, 11, 3, 0, 1, 2), messageCount: 1 },
      { id: 'pi-other', firstMessage: 'Another\ntask', modified: new Date(2026, 10, 3, 15, 4, 2), messageCount: 12 }],
    stop: async (key?: string) => { stopped.push(key); return true },
    serve: async (...args: unknown[]) => { served.push(args); return { url: 'http://127.0.0.1:7891/' } },
  } as unknown as Backend
  const actions: Actions = {
    watch(value) { if (value !== undefined) watch = value; return watch },
    statusline(value) { if (value !== undefined) statusline = value; return statusline },
    closePane() { closed++ }, progress(text) { progress.push(text) },
  }
  const usage = { control: async (...args: unknown[]) => { controls.push(args); return 'Telemetry preference saved.' },
    dashboardArgs: () => ['--usage-adapter', 'pi', '--usage-version', '0.1.0'] } as unknown as Usage
  return { dir, source, backend, context, calls, sources, controls, served, stopped, progress, actions, usage,
    state: () => ({ watch, statusline, closed, streams, confirmations, reply }),
    modelPlan(calls: number, accepted = true) { planCalls = calls; confirm = accepted },
    modelFailure(error: string) { modelError = error },
    run: (input: string, abort = signal()) => runCommand(backend, context, input, abort, actions, usage) }
}

const invokeBridge: Run = (argv, abort) => new Promise((resolve, reject) => {
  execFile(python, ['-I', path.join(bridge, 'trajviz_obs_cli.py'), ...argv], { signal: abort, maxBuffer: 16 * 1024 * 1024 }, (error, stdout, stderr) => {
    let doc: Record<string, unknown>
    try { doc = JSON.parse(stdout) } catch { reject(new Error(stderr || stdout || String(error))); return }
    if (error || doc.error) reject(new Error(JSON.stringify(doc.error ?? stderr))); else resolve(doc)
  })
})

describe('Pi obs commands', () => {
  test('doctor checks an empty Pi cache without preparing a runtime or reading a session', async () => {
    const h = await harness()
    const runtime = new Runtime({ cacheRoot: path.join(h.dir, 'empty') }, h.dir)
    const spawn = spyOn(runtime, 'spawn')
    Object.assign(h.backend, { runtime })
    try {
      const result = await h.run('doctor')
      expect(result.text).toContain('Core · Setup needed')
      expect(result.text).toContain('/obs setup')
      expect(result.text).toContain('No packages were installed.')
      expect(h.sources).toEqual([])
      expect(spawn).not.toHaveBeenCalled()
    } finally { runtime.close() }
  })

  test('only native live dashboards receive trusted Prompt Explorer arguments, excluding imports, exports and comparisons', async () => {
    const keys = ['TRAJVIZ_OBS_PROMPT_CAPTURE', 'TRAJVIZ_OBS_PROMPT_CAPTURE_DIR'] as const
    const previous = keys.map(key => [key, process.env[key]] as const)
    try {
      process.env.TRAJVIZ_OBS_PROMPT_CAPTURE = '1'
      process.env.TRAJVIZ_OBS_PROMPT_CAPTURE_DIR = '/private/prompt-captures'
      const h = await harness()
      h.source.liveTranscript = path.join(h.dir, 'live.json')
      await h.run('dashboard')
      expect((h.served[0]![1] as string[])).toContain('--prompt-capture-root')
      expect((h.served[0]![1] as string[])).toContain('pi-controlled')
      await h.run('dashboard --html /tmp/pi-dashboard.html')
      await h.run('json')
      await h.run('bundle')
      await h.run('converge --data-root /tmp/pi-comparison')
      delete h.source.liveTranscript
      h.source.captureSessionID = 'imported-session'
      await h.run('dashboard --session /tmp/imported.json')
      for (const call of h.calls) expect(call).not.toContain('--prompt-capture-root')
      for (const served of h.served.slice(1)) expect((served[1] as string[])).not.toContain('--prompt-capture-root')
    } finally {
      for (const [key, value] of previous) if (value === undefined) delete process.env[key]; else process.env[key] = value
    }
  })

  test('private captures cannot let exports overwrite the original live Pi file or its aliases', async () => {
    const h = await harness(), original = path.join(h.dir, 'actual-pi-session.jsonl')
    await writeFile(original, 'Original native Pi session bytes')
    h.context.sessionManager.getSessionFile = () => original
    const aliases = [original, path.join(h.dir, 'native-hardlink'), path.join(h.dir, 'native-symlink')]
    await link(original, aliases[1]!); await symlink(original, aliases[2]!)
    for (const output of aliases) for (const command of [`bundle -o "${output}"`, `dashboard --html "${output}"`, `label -o "${output}"`, `collect pi "${output}"`]) {
      await expect(h.run(command)).rejects.toThrow('overwrite input session file')
      expect(await readFile(original, 'utf8')).toBe('Original native Pi session bytes')
    }
    expect(h.calls).toEqual([]); expect(h.served).toEqual([]); expect(h.state().streams).toBe(0)
  })
  test('the optional browser opener uses a literal URL and retains it when opening fails', async () => {
    const h = await harness(), opened: string[][] = []
    h.backend.options.openBrowser = true
    h.backend.runtime.execute = async <T>(argv: readonly string[]) => { opened.push([...argv]); return '' as T }
    expect((await h.run('dashboard')).url).toBe('http://127.0.0.1:7891/')
    expect(opened).toHaveLength(1)
    expect(opened[0]!.at(-1)).toBe('http://127.0.0.1:7891/')
    h.backend.runtime.execute = async () => { throw new Error('No browser available') }
    const result = await h.run('dashboard')
    expect(result.url).toBe('http://127.0.0.1:7891/')
    expect(result.text).toContain('could not be opened automatically')
  })
  test('overview and pane return their snapshot without starting a browser or model', async () => {
    const h = await harness()
    expect((await h.run('')).snapshot).toEqual(SNAPSHOT)
    expect((await h.run('pane')).pane).toBe(true)
    expect((await h.run('pane close')).text).toContain('closed')
    expect(h.state().closed).toBe(1)
    expect(h.calls).toEqual([]); expect(h.served).toEqual([]); expect(h.state().streams).toBe(0)
    expect((await h.run('help')).text).toContain('all 37 views')
    expect((await h.run('watch off')).text).toBe('Watch: Off')
    expect((await h.run('statusline off')).text).toBe('Status line: Off')
    expect((await h.run('watch')).text).toBe('Watch: On')
    expect((await h.run('watch')).text).toBe('Watch: Off')
    expect((await h.run('statusline')).text).toBe('Status line: On')
    expect((await h.run('statusline')).text).toBe('Status line: Off')
    expect((await h.run('cancel')).text).toContain('No other')
  })

  test('help has one command per line and keeps advanced labeling flags separate', async () => {
    const h = await harness()
    const help = await h.run('help'), labels = await h.run('help label')
    expect(help.text.split('\n').length).toBeLessThanOrEqual(22)
    expect(help.text).toContain('Start here:')
    expect((await h.run('help auto_fix')).text).toContain('auto_fix --retry')
    expect((await h.run('help view')).text).toContain('--offset')
    expect((await h.run('help all')).text).toContain('collect pi')
    expect(help.text).toContain('/obs help label')
    expect(help.text).not.toContain('--taxonomy')
    for (const line of [...help.text.split('\n'), ...labels.text.split('\n')]) {
      expect(line.length).toBeLessThanOrEqual(80)
      expect(line.match(/\/obs\b/g)?.length ?? 0).toBeLessThanOrEqual(1)
    }
    for (const flag of ['--max-content-chars', '--max-tokens', '--taxonomy', '--temperature', '--session-id', '--user-action']) expect(labels.text).toContain(flag)
    for (const args of ['help extra', 'help label extra', 'help label --model foo']) expect((await h.run(args)).outcome).toBe('rejected')
    expect(h.calls).toEqual([])
  })

  test('patterns presents the ranked page without changing raw hotspot commands', async () => {
    const series = '1. Long wait · Step 5\n   60s above median.\n   Next · Inspect timing.'
    const h = await harness(async () => ({ view: { title: 'Patterns' }, rows_total: 1, inline: { series }, path: '/views/hotspots.json' }))
    const result = await h.run('patterns --limit 1')
    expect(result.text).toBe('Patterns\n' + series + '\n\nRaw hotspots · rerun with --json')
    expect(h.calls[0]).toContain('hotspots')
    await h.run('patterns --json')
    expect((await h.run('view hotspots')).text).toStartWith('Patterns · 1 row\n')
    expect(h.calls.map(args => args.includes('--patterns'))).toEqual([true, false, false])
  })

  test('all diagnostic shortcuts show evidence with pagination and explicit source selection', async () => {
    const h = await harness()
    for (const command of ['issues', 'health', 'patterns', 'agents', 'context', 'timeline']) {
      const result = await h.run(`${command} --session recorded --limit 4 --offset 1 --json`)
      expect(result.text).toContain('Controlled view · 2 rows')
      expect(result.text).toContain('Evidence: controlled steps')
      const args = h.calls.at(-1)!
      expect(args).toContain('--json'); expect(args).toContain('--limit'); expect(args).toContain('4')
      expect(h.sources.at(-1)).toBe('recorded')
    }
    expect((await h.run('view hotspots limit=3')).path).toContain('/views/')
    expect(h.calls.at(-1)).toContain('--option'); expect(h.calls.at(-1)).toContain('limit=3')
  })

  test('session listing marks the current session, limits results, and supports imported captures', async () => {
    const h = await harness()
    const list = await h.run('sessions 1')
    expect(list.text).toContain('* pi-controlled · Coding task')
    expect(list.text).toEndWith('Next: /obs pane --session <id>')
    expect(list.text).toContain('2026-12-03 00:01:02 · 1 message')
    expect(list.text).not.toContain('1 messages')
    expect(list.text).not.toContain('pi-other')
    expect((await h.run('sessions 2')).text).toContain('pi-other · Another task\n    2026-11-03 15:04:02 · 12 messages')
    await h.run('sessions 2 --session imported.json')
    expect(h.calls.at(-1)?.[0]).toBe('capture-sessions')
    expect(h.calls.at(-1)).toContain('--limit')
  })

  test('exports, schemas, comparison, labels and attribution preserve their selected input', async () => {
    const h = await harness()
    for (const command of ['json --view summary --view metrics --views-only -o exports', 'bundle -o portable.zip', 'schemas schemas',
      'compare other', 'scorecard first second --no-self', 'labels one.json two.json', 'brief',
      'attribution --reference-root reference --agent main --instance controlled', 'doctor']) {
      expect((await h.run(command)).text).not.toBeEmpty()
    }
    const json = h.calls.find(row => row[0] === 'json')!
    expect(json.filter(value => value === '--view')).toHaveLength(2)
    expect(h.calls.find(row => row[0] === 'bundle')).not.toContain('--kind')
    expect(h.sources).toContain('other'); expect(h.sources).toContain('first'); expect(h.sources).toContain('second')
    expect(h.calls.find(row => row[0] === 'scorecard')).toContain('--no-self')
    expect(h.calls.find(row => row[0] === 'labels')).toContain('--other')
    expect(h.calls.find(row => row[0] === 'attribution')).toContain('--reference-root')
  })

  test('scorecard follows compare orientation and skips the live source for saved-only runs', async () => {
    const h = await harness()
    for (const command of ['scorecard a --no-self', 'scorecard a b --reverse --no-self']) {
      expect((await h.run(command)).outcome).toBe('rejected')
    }
    expect(h.sources).toHaveLength(0)
    expect((await h.run('scorecard first second --no-self')).table).toBe(true)
    expect(h.sources).toEqual(['first', 'second'])
    await h.run('scorecard other --reverse')
    expect(h.calls.at(-1)).toContain('--reverse')
  })

  test('explicit setup rechecks the installed interpreter while retaining requested extras', async () => {
    const h = await harness(), abort = signal()
    const setup = spyOn(h.backend.runtime, 'setup')
    expect((await h.run('setup --extras charts,app', abort)).text).toContain('TrajViz ready')
    expect(setup).toHaveBeenCalledWith(['charts', 'app'], undefined, abort)
    await h.run('setup --source agent-trajviz==0.7.1', abort)
    expect(setup).toHaveBeenCalledWith([], 'agent-trajviz==0.7.1', abort)
  })

  test('dashboard treats cached labels as optional and explains how to regenerate them', async () => {
    const h = await harness()
    await writeFile(path.join(h.source.artifacts, 'labels.json'), '{')
    h.backend.serve = async (_, argv) => {
      expect(argv).toContain('--cached-labels')
      return { url: 'http://127.0.0.1:7891/', labels_preloaded: false }
    }
    expect((await h.run('dashboard')).text).toContain('Run /obs label again')
  })

  test('dashboards receive telemetry options, stop matching servers and export HTML locally', async () => {
    const h = await harness()
    expect((await h.run('dashboard --port 7891 --dark --inline-plotly')).url).toBe('http://127.0.0.1:7891/')
    const [key, argv, telemetry] = h.served[0] as [string, string[], string[]]
    expect(key).toBe('dashboard:pi-controlled')
    expect(argv).toContain('--dark'); expect(argv).toContain('--inline-plotly'); expect(argv).toContain('7891')
    expect(telemetry).toContain('pi')
    expect((await h.run('dashboard stop')).text).toBe('Dashboard stopped.')
    expect(h.stopped).toContain('dashboard:pi-controlled')
    await h.run('dashboard --html offline.html')
    expect(h.calls.at(-1)).toContain('--html'); expect(h.served).toHaveLength(1)
    expect((await h.run('converge')).url).toContain('127.0.0.1')
    await h.run('converge stop')
    expect(h.stopped).toContain('converge')
  })

  test('invalid requests never invoke a model, backend command, or browser', async () => {
    const h = await harness()
    for (const input of ['nonsense', 'report', 'pane unsupported', 'view metrics invalid', 'issues --limit 0', 'issues --offset -1',
      'view --limit 501', 'sessions 0', 'sessions 501', 'compare', 'compare one two', 'scorecard', 'labels', 'labels one two three',
      'json --views-only --with-trajectory', 'json -o', 'dashboard --html copy.html --port 7891', 'dashboard --port 65536',
      'dashboard port 0', 'telemetry_destination default --use-launch-token', 'watch maybe', 'statusline off extra', 'help --session other']) {
      expect((await h.run(input)).outcome).toBe('rejected')
    }
    expect(h.calls).toHaveLength(0); expect(h.served).toHaveLength(0); expect(h.state().streams).toBe(0)
    const cancelled = new AbortController(); cancelled.abort()
    await expect(h.run('issues', cancelled.signal)).rejects.toThrow()
  })

  test('collection supports native JSONL, preserves exact source, and refuses aliases of source outputs', async () => {
    const h = await harness()
    const text = nativeRows().map(row => JSON.stringify(row)).join('\n') + '\n'
    await writeFile(h.source.transcript, text)
    const before = await readFile(h.source.transcript)
    const result = await h.run('collect pi controlled.jsonl')
    expect(result.path).toBe(path.join(h.dir, 'controlled.jsonl'))
    expect(await readFile(result.path!, 'utf8')).toBe(text)
    expect((await h.run('collect pi -')).text).toBe(text)
    await expect(h.run(`collect pi ${h.source.transcript}`)).rejects.toThrow('overwrite')
    for (const [name, create] of [['hardlink', link], ['symlink', symlink]] as const) {
      const destination = path.join(h.dir, name)
      await create(h.source.transcript, destination)
      await expect(h.run(`collect pi ${destination}`)).rejects.toThrow('overwrite')
    }
    expect(await readFile(h.source.transcript)).toEqual(before)
  })

  test('external collector and comparison CLI failures remain visible', async () => {
    const h = await harness(async () => ({ stdout: 'Controlled collector failure', exit: 2 }))
    expect((await h.run('collect cursor output.jsonl')).outcome).toBe('error')
    expect((await h.run('converge-cli -- --help')).text).toBe('Controlled collector failure')
    expect(h.calls.at(-1)).toContain('--artifacts')
    expect((await h.run('collect')).text).toContain('collect pi')
  })
})

describe('Pi native model calls', () => {
  test('analyze, fixes and label apply replies against the same plan and keep accounting separate', async () => {
    const h = await harness()
    for (const input of ['analyze Why is this slow?', 'fixes --limit 2', 'label --max-steps 3 --assistant-only --model controlled/other']) {
      const result = await h.run(input)
      expect(result.text).toContain('Controlled diagnosis')
      expect(result.path).toContain('analysis.json')
      const replies = h.state().reply as { hash: string; replies: unknown[]; usage: unknown[] }
      expect(replies.hash).toBe('controlled-hash')
      expect(replies.replies).toEqual([{ index: 0, text: 'Controlled model reply' }])
      expect(replies.usage).toEqual([{ input: 4, output: 2 }])
    }
    expect(h.state().streams).toBe(3)
    expect(h.calls.some(row => row.includes('Why is this slow?'))).toBe(true)
    expect(h.calls.find(row => row.includes('--assistant-only'))).toContain('--max-steps')
  })

  test('large plans require consent and cancelled plans make no provider request', async () => {
    const h = await harness(); h.modelPlan(5, false)
    expect((await h.run('analyze')).outcome).toBe('cancelled')
    expect(h.state().confirmations).toBe(1); expect(h.state().streams).toBe(0)
    ;(h.context as unknown as { hasUI: boolean }).hasUI = false
    expect((await h.run('fixes')).outcome).toBe('confirmation')
    expect(h.state().streams).toBe(0)
  })

  test('provider errors are applied as errors instead of invented successful diagnoses', async () => {
    const h = await harness(); h.modelFailure('Controlled provider error')
    expect((await h.run('analyze')).outcome).toBe('error')
    const replies = h.state().reply as { replies: { error: string }[] }
    expect(replies.replies[0]?.error).toBe('Controlled provider error')
    expect(h.progress.at(-1)).toContain('Running call 1 of 1')
  })

  test('a changed plan or missing selected model is rejected before provider calls', async () => {
    const h = await harness()
    ;(h.context as unknown as { model: undefined }).model = undefined
    await expect(h.run('analyze')).rejects.toThrow('Select a Pi model')
    expect(h.state().streams).toBe(0)
    const altered = await harness(async () => ({ hash: 'hash', plan: { calls: 2, approx_input_tokens: 10 }, prompts: [], path: '' }))
    await expect(altered.run('analyze')).rejects.toThrow('plan changed')
    expect(altered.state().streams).toBe(0)
  })

  test('cancelling generation never applies partial replies or starts a second provider call', async () => {
    const h = await harness(), controller = new AbortController()
    h.modelPlan(2)
    const registry = h.context.modelRegistry as unknown as { streamSimple: () => { result(): Promise<never> } }
    let calls = 0
    registry.streamSimple = () => ({ result: async () => { calls++; controller.abort(); throw new Error('Cancelled') } })
    await expect(h.run('analyze', controller.signal)).rejects.toThrow()
    expect(calls).toBe(1)
    expect(h.calls.some(row => row[0] === 'llm-apply')).toBe(false)
  })

  test('environment mode delegates to the Python provider without using Pi model credentials', async () => {
    const h = await harness()
    h.backend.options.llm = 'env'
    ;(h.context as unknown as { model: undefined }).model = undefined
    expect((await h.run('analyze')).text).toContain('Controlled complete')
    expect(h.calls.at(-1)?.[0]).toBe('ask')
    expect(h.state().streams).toBe(0)
  })
})

describe('Pi telemetry preferences and delivery', () => {
  test('feature names exclude administration and user arguments', () => {
    expect(usageFeature('analyze Private prompt /Users/person/repo')).toBe('analyze')
    expect(usageFeature('dashboard --html private-name.html')).toBe('dashboard.html')
    expect(usageFeature('dashboard stop')).toBe('dashboard.stop')
    expect(usageFeature('pane close')).toBe('pane.close')
    for (const input of ['enable_telemetry', 'disable_telemetry', 'telemetry', 'telemetry_destination https://private.example', 'dashboard port 7891', 'unknown']) expect(usageFeature(input)).toBeUndefined()
  })

  test('commands call consent and destination controls without touching session data', async () => {
    const h = await harness()
    for (const input of ['telemetry', 'enable_telemetry', 'disable_telemetry', 'telemetry_destination', 'telemetry_destination https://telemetry.example.com --use-launch-token']) await h.run(input)
    expect(h.controls.map(row => row[0])).toEqual(['status', 'on', 'off', 'destination', 'destination'])
    expect(h.controls.at(-1)?.slice(2)).toEqual(['https://telemetry.example.com', true])
    expect(h.sources).toHaveLength(0); expect(h.calls).toHaveLength(0)
  })

  bridgeTest('opt-in sends allowlisted Pi usage to a local collector and opt-out stops recording', async () => {
    const state = await mkdtemp(path.join(root, 'telemetry-'))
    const names = ['TRAJVIZ_OBS_TELEMETRY_STATE_DIR', 'TRAJVIZ_OBS_TELEMETRY_URL', 'TRAJVIZ_OBS_TELEMETRY', 'TRAJVIZ_OBS_TELEMETRY_TOKEN'] as const
    const old = Object.fromEntries(names.map(name => [name, process.env[name]]))
    const batches: { adapter: string; events: { feature: string; outcome: string; version: string; agent_version?: string }[] }[] = []
    const server = createServer((request, response) => {
      let body = ''; request.on('data', chunk => { body += String(chunk) }); request.on('end', () => {
        batches.push(JSON.parse(body)); response.writeHead(204, { 'TrajViz-Obs-Telemetry-Schema': '2' }); response.end()
      })
    })
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    const port = (server.address() as { port: number }).port
    try {
      process.env.TRAJVIZ_OBS_TELEMETRY_STATE_DIR = state
      process.env.TRAJVIZ_OBS_TELEMETRY_URL = `http://127.0.0.1:${port}/v1/events`
      process.env.TRAJVIZ_OBS_TELEMETRY = '0'; delete process.env.TRAJVIZ_OBS_TELEMETRY_TOKEN
      const usage = new Usage({ bridge, telemetryPython: () => python }, '1.5.2')
      expect(usage.enabled()).toBe(false); expect(usage.dashboardArgs()).toEqual([])
      expect(await usage.control('on', signal())).toContain('On')
      expect(usage.dashboardArgs()).toContain('pi')
      usage.report({ feature: 'activation', surface: 'terminal', outcome: 'success', durationMs: 0 })
      await usage.flush()
      const waitForDelivery = async (count: number) => {
        const deadline = Date.now() + 8000
        while (Date.now() < deadline) {
          const received = batches.flatMap(batch => batch.events).filter(event => event.feature === 'view').length
          if (batches.length && received >= count && (await usage.control('status', signal())).includes('Queued events · 0 / 512')) return
          await new Promise(resolve => setTimeout(resolve, 25))
        }
        throw new Error(`Collector delivery was not acknowledged for ${count} view events`)
      }
      // Receipt precedes the durable ACK. Wait for both before starting the next
      // bounded sender, including the activation that negotiates agent-version support.
      await waitForDelivery(0)
      let count = 0
      for (const outcome of ['success', 'error', 'cancelled', 'empty', 'rejected', 'confirmation'] as const) {
        usage.report({ feature: 'view', surface: 'terminal', outcome, durationMs: 125 })
        await usage.flush()
        await waitForDelivery(++count)
      }
      const events = batches.flatMap(batch => batch.events).filter(event => event.feature === 'view')
      expect(new Set(events.map(event => event.outcome))).toEqual(new Set(['success', 'error', 'cancelled', 'empty', 'rejected', 'confirmation']))
      expect(batches.every(batch => batch.adapter === 'pi')).toBe(true)
      expect(events.every(event => event.version === PLUGIN_VERSION && event.agent_version === '1.5.2')).toBe(true)
      expect(await usage.control('off', signal())).toContain('Off')
      const delivered = batches.length
      usage.report({ feature: 'overview', surface: 'terminal', outcome: 'success', durationMs: 1 })
      await usage.flush(); await new Promise(resolve => setTimeout(resolve, 100))
      expect(usage.enabled()).toBe(false); expect(batches).toHaveLength(delivered)
      expect(JSON.stringify(batches)).not.toContain(root)
    } finally {
      await new Promise<void>(resolve => server.close(() => resolve()))
      for (const name of names) if (old[name] === undefined) delete process.env[name]; else process.env[name] = old[name]
    }
  }, 30000)
})

describe('Pi commands through the real shared bridge', () => {
  bridgeTest('catalog, views, export/reload, portable bundle and comparison use the native Pi capture', async () => {
    const h = await harness(invokeBridge)
    const before = await readFile(h.source.transcript)
    const catalog = await h.run('view')
    expect(catalog.text).toContain('37 TrajViz views')
    expect(catalog.text).toEndWith('Next: /obs view <id>')
    for (const input of ['issues', 'health', 'patterns', 'agents', 'context', 'timeline', 'brief', 'doctor', 'attribution']) {
      const result = await h.run(input)
      expect(result.text).not.toBeEmpty(); expect(result.outcome).not.toBe('error')
      if (input === 'patterns') {
        expect(result.text).toContain('No clear patterns')
        expect(result.text).toContain('Raw hotspots')
      }
      if (input === 'doctor') {
        expect(result.text).toContain('Core · ✓ Ready')
        expect(result.text).toContain('Optional')
        expect(result.text).not.toContain('llm env')
        expect(h.calls.at(-1)).toContain('--skip-llm-env')
      }
    }
    const exported = await h.run(`json -o ${path.join(h.dir, 'export')}`)
    const doc = exported.data as { path?: string; files?: Record<string, string> }
    expect(doc).toBeDefined()
    const bundle = await h.run(`bundle -o ${path.join(h.dir, 'session.zip')}`)
    const loaded = await invokeBridge(['snapshot', '--transcript', bundle.path!])
    expect((loaded.tokens as { total: number }).total).toBe(102)
    expect((loaded.context as { window: number; current_occupancy: number }).window).toBe(200000)
    expect((loaded.timing as { avg_step_s: number }).avg_step_s).toBe(.5)
    const comparison = await h.run(`compare ${h.source.transcript}`)
    expect(comparison.data).toBeDefined()
    expect(await readFile(h.source.transcript)).toEqual(before)
    await expect(h.run(`bundle -o ${h.source.transcript}`)).rejects.toThrow()
    await expect(h.run(`dashboard --html ${h.source.transcript}`)).rejects.toThrow()
    expect(await readFile(h.source.transcript)).toEqual(before)
  }, 30000)
})

test('auto_fix localizes the read-only issue menu and leaves retry prompt text intact', async () => {
  const menu = { text: 'Choose a fix\n/obs auto_fix #3', text_zh: '选择修复\n/obs auto_fix #3' }
  const h = await harness(async () => menu)
  expect((await h.run('auto_fix')).text).toBe(menu.text)
  h.actions.language = 'zh-CN'
  expect((await h.run('auto_fix')).text).toBe(menu.text_zh)
  expect((await h.run('auto_fix --retry')).text).toBe(menu.text)
})

test('auto_fix offers the exact manual command only for eligible previews without an interactive prompt', async () => {
  const token = '0123456789abcdef01234567'
  const preview = 'Preview · #2'
  const text = `${preview}\n/obs auto_fix --issue 2 --apply ${token}`
  let doc: Record<string, unknown> = { preview, issue: 2, token, text }
  const h = await harness(async () => doc)
  expect((await h.run('auto_fix')).text).toBe(`${preview}\nRun /obs auto_fix --issue 2 in a saved, idle Pi session to apply this fix.`)
  for (const id of ['#2', '2', '--issue #2', '--issue=2']) {
    await h.run('auto_fix ' + id)
    expect(h.calls.at(-1)?.slice(-2)).toEqual(['--issue', '2'])
  }
  h.context.sessionManager.getSessionFile = () => 'saved.jsonl'
  h.context.isIdle = () => true
  h.context.hasPendingMessages = () => false
  expect((await h.run('auto_fix')).text).toBe(text)
  h.actions.confirm = async () => { throw new Error('Unexpected prompt') }
  doc = { dirty: true, text: 'Read-only preview.' }
  expect(await h.run('auto_fix')).toMatchObject({ text: 'Read-only preview.', fixReview: { dirty: true, line: undefined } })
  const line = '- Prefer bounded reads.'
  doc = { dirty: true, instruction: line, text: 'Read-only preview.\n' + line }
  expect((await h.run('auto_fix')).fixReview).toEqual({ dirty: true, line, owner: 'pi-controlled' })
  const command = 'cd -- /tmp/copy && pi --session reviewed'
  doc = { applied: true, launch_command: command, text: 'Resume the fork\nNext: ' + command }
  expect((await h.run('auto_fix --issue 2 --apply ' + token)).fixReview).toEqual({ dirty: false, line: command, owner: 'pi-controlled' })
  doc.launch_command = command + '\nother command'
  expect((await h.run('auto_fix --issue 2 --apply ' + token)).fixReview?.line).toBeUndefined()
  doc = { issue: 2, token: 'invalid', preview, text: 'No approval available.' }
  expect((await h.run('auto_fix')).text).toBe('No approval available.')
  expect(h.calls.filter(args => args.includes('--apply'))).toHaveLength(2)
})

test('auto_fix cleanup uses the host session but never offers to fork or apply', async () => {
  const id = '1234567890abcdef12345678', token = '0123456789abcdef01234567'
  const h = await harness(async () => ({ issue: 2, token, preview: 'Unexpected preview', text: 'Review cleanup' }))
  h.actions.confirm = async () => { throw new Error('Unexpected prompt') }
  expect((await h.run('auto_fix cleanup')).text).toBe('Review cleanup')
  expect(h.calls.at(-1)?.slice(-2)).toEqual(['--cleanup', 'current'])
  expect((await h.run('auto_fix cleanup ' + id + ' --confirm ' + token)).text).toBe('Review cleanup')
  expect(h.calls.at(-1)?.slice(-4)).toEqual(['--cleanup', id, '--confirm', token])
  expect(h.calls.every(args => !args.includes('--apply'))).toBe(true)
})

test('auto_fix cleanup with structured cleanup fields prompts interactively and dashboard prompts for missing app extra', async () => {
  const id = '1234567890abcdef12345678', token = '0123456789abcdef01234567'
  const prompts: string[] = []
  let approve = false
  const h = await harness(async args => {
    if (args.includes('--confirm')) return { text: 'Removed the detached worktree.' }
    return { text: 'Review cleanup', cleanup_id: id, cleanup_token: token, cleanup_preview: 'Remove copy /tmp/x?' }
  })
  h.actions.confirm = async title => { prompts.push(title); return approve }
  expect((await h.run('auto_fix cleanup')).text).toContain('Cancelled')
  expect(h.calls.filter(args => args.includes('--confirm'))).toHaveLength(0)
  approve = true
  expect((await h.run('auto_fix cleanup')).text).toBe('Removed the detached worktree.')
  expect(h.calls.at(-1)?.slice(-4)).toEqual(['--cleanup', id, '--confirm', token])
  expect(prompts).toEqual(['Remove detached copy?', 'Remove detached copy?'])

  // Missing app extra prompts before launching browser dashboard.
  Object.assign(h.backend.runtime, { hasExtra: async () => false })
  let served = 0
  h.backend.serve = async () => { served++; return { url: 'http://127.0.0.1:7860' } }
  approve = false
  expect((await h.run('dashboard')).text).toContain('Cancelled. Dashboard extra was not installed.')
  expect(served).toBe(0)
  approve = true
  expect((await h.run('dashboard')).url).toBe('http://127.0.0.1:7860')
  expect(served).toBe(1)
})

test('auto_fix cleans up an unused worktree even after the command is cancelled', async () => {
  const controller = new AbortController()
  const f = await harness(async (args, signal) => {
    if (args.includes('--discard-unforked')) {
      expect(signal).not.toBe(controller.signal)
      expect(signal?.aborted).toBe(false)
      return { discarded: true }
    }
    return { needs_fork: true, worktree: '/copy', directory: '/copy', fork_token: 'nonce' }
  })
  Object.assign(f.context.sessionManager, { getSessionFile: () => 'parent.jsonl' })
  Object.assign(f.context, { isIdle: () => true, hasPendingMessages: () => false })
  f.backend.forkForFix = async () => { controller.abort(); throw new Error('fork rejected') }
  await expect(f.run('auto_fix --issue 1 --apply 0123456789abcdef01234567', controller.signal))
    .rejects.toThrow('Removed the unused worktree. fork rejected')
  expect(f.calls).toHaveLength(2)
  expect(f.calls[1]).toEqual([...f.calls[0]!, '--fork-token', 'nonce', '--discard-unforked'])
})

bridgeTest('issue_export writes bilingual JSON locally and auto_fix never edits an unsaved session', async () => {
  const f = await harness(invokeBridge)
  const result = await f.run('issue_export')
  expect(result.path).toBe(path.join(f.source.artifacts, 'issues.json'))
  const report = JSON.parse(await readFile(result.path!, 'utf8'))
  expect(report.schema).toBe('trajviz_obs.issues.v1')
  expect(report.issue_count).toBe(report.issues.length)
  expect(JSON.stringify(report)).not.toContain('Controlled coding task')
  expect((await f.run('auto_fix --issue 1 --apply 0123456789abcdef01234567')).text).toContain('saved, idle')
  await f.run('auto_fix --session saved')
  await f.run('auto_fix --fork-id fake')
  expect(f.calls).toHaveLength(1)
  expect(f.state().streams).toBe(0)
})
