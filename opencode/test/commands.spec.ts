import { describe, expect, test } from 'bun:test'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import type { Backend, SourceRef } from '../src/backend.js'
import { commandUsageOutcome } from '../src/telemetry.js'
import { runCommand } from '../src/commands.js'
import { pageArguments, parseExtras, validateArguments } from '../src/command-args.js'
import type { Options } from '../src/runtime.js'
import { HELP_TOPICS, argvValue, parseArgs, quoteOption, valueArgv } from '../src/shared/args.js'
import { commandResultText } from '../src/shared/language.js'

function fixture(responses: Record<string, unknown> = {}, options: Options = {}) {
  const calls: { argv: string[]; timeout?: number }[] = []
  const served: { kind: string; argv: string[] }[] = []
  const stopped: unknown[][] = []
  const selections: string[] = []
  const promptSources: string[] = []
  const source = (selector?: string): SourceRef => ({ sessionID: selector ?? 'ses_current',
    transcript: `/tmp/controlled project/${selector ?? 'ses_current'}.json`, artifacts: '/tmp/controlled obs/artifacts',
    argv: ['--transcript', `/tmp/controlled project/${selector ?? 'ses_current'}.json`, '--artifacts', '/tmp/controlled obs/artifacts', '--window', '200000'] })
  const backend = {
    root: '/tmp/controlled obs/sessions', options, ctx: { app: { version: '2.5.1' }, location: { directory: '/tmp/controlled project' } },
    runtime: { cache: '/tmp/controlled obs', async run<T>(argv: string[], _signal: AbortSignal, timeout?: number): Promise<T> {
      calls.push({ argv, timeout })
      return (responses[argv[0]!] ?? { path: '/tmp/output.json', bytes: 10, text: 'Bridge result' }) as T
    } },
    async session(_id: string, selector?: string, _signal?: AbortSignal, captureSessionID?: string) {
      selections.push(selector ?? 'ses_current')
      const selected = source(selector)
      return captureSessionID === undefined ? selected : { ...selected, captureSessionID, argv: [...selected.argv, ...valueArgv('session-id', captureSessionID)] }
    },
    async resolve(_id: string, selector?: string) { return { sessionID: selector ?? 'ses_current' } },
    async snapshot() { return { schema_version: 1, empty: true as const, reason: 'No assistant steps', transcript: {} } },
    async sessions() { return [{ id: 'ses_current', title: 'Controlled session' }] },
    async promptSource(selected: SourceRef) { promptSources.push(selected.sessionID); return `${selected.artifacts}/prompt-live/native.json` },
    async serve(kind: string, argv: string[]) { served.push({ kind, argv }); return { url: 'http://127.0.0.1:7860/', preloaded: true } },
    async stop(...args: unknown[]) { stopped.push(args); return true },
  } as unknown as Backend
  const execute = (args: string) => runCommand(backend, { sessionID: 'ses_current', args, runID: 'run_test' }, new AbortController().signal)
  return { backend, calls, served, stopped, selections, promptSources, execute }
}

describe('OpenCode obs command contract', () => {
  test('only read-only auto_fix advice changes language, never approvals or retry prompts', async () => {
    const menu = { text: 'Choose a fix\n/obs auto_fix #3', text_zh: '选择修复\n/obs auto_fix #3' }
    const { execute } = fixture({ auto_fix: menu })
    const result = await execute('auto_fix')
    expect(commandResultText('zh-CN', 'auto_fix', result.text, result.data)).toBe(menu.text_zh)
    expect(commandResultText('en', 'auto_fix', result.text, result.data)).toBe(menu.text)
    expect(commandResultText('zh-CN', 'auto_fix', result.text, { ...menu, preview: 'For approval' })).toBe(menu.text)
    expect(commandResultText('zh-CN', 'auto_fix', result.text, { ...menu, text_zh: '\x1b[31m' })).toBe(menu.text)
    expect(commandResultText('zh-CN', 'view', result.text, result.data)).toBe(menu.text)
    const retry = await execute('auto_fix --retry')
    expect(commandResultText('zh-CN', 'auto_fix', retry.text, retry.data)).toBe(menu.text)
  })

  test('only a requesting terminal widens a validated non-JSON view window', async () => {
    const { backend, calls, execute } = fixture({ view: {view: {title:'Tools'}, path:'tools.json', rows_total:1, inline:{table:'row'}} })
    const run = (args: string) => runCommand(backend, { args, sessionID:'sid', runID:'id', prefetchView:true }, new AbortController().signal)
    await run('view tool_usage --limit 2 --offset 7')
    expect(calls.at(-1)?.argv.slice(-5)).toEqual(['tool_usage', '--limit', '500', '--offset', '7'])
    await run('issues --limit 2 --json')
    expect(calls.at(-1)?.argv.slice(-4)).toEqual(['issues', '--limit', '2', '--json'])
    await execute('timeline --limit 3')
    expect(calls.at(-1)?.argv.slice(-3)).toEqual(['workflow', '--limit', '3'])
    await run('timeline --limit 501')
    expect(calls).toHaveLength(3)
  })

  test('step lookup honors selections and invalid action combinations never reach the bridge', async () => {
    const { execute, calls, selections } = fixture({ step: { text: 'Full command' } })
    expect((await execute('step 0 --session other')).text).toBe('Full command')
    expect(selections).toEqual(['other'])
    expect(calls[0]?.argv.slice(-2)).toEqual(['--step', '0'])
    for (const args of ['step', 'step -1', 'step 1.2', 'step 1 2', 'analyze --new --once', 'auto_fix --retry --issue 1',
      'auto_fix --finish --retry', 'auto_fix --finish --session other', 'auto_fix --retry=no']) {
      expect(validateArguments(args)).toBeDefined()
    }
    expect(calls).toHaveLength(1)
  })

  test('1.x exposes the capture path to the sidebar and terminal only', async () => {
    const { backend, execute } = fixture()
    Object.assign(backend, { resolve: async () => ({ sessionID: 'file-hash', path: '/tmp/session.json' }) })
    expect((await execute('pane --session /tmp/session.json')).path).toBeUndefined()
    Object.assign(backend, { isV1: true })
    expect(await execute('pane --session /tmp/session.json')).toMatchObject({ sessionID: 'file-hash', path: '/tmp/session.json' })
    expect((await execute('overview --session /tmp/session.json')).path).toBeUndefined()
    for (const surface of ['terminal', 'desktop'] as const) {
      const result = await runCommand(backend, { args: 'overview --session /tmp/session.json', surface,
        sessionID: 'ses_current', runID: 'sample' }, new AbortController().signal)
      expect(result.path).toBe(surface === 'terminal' ? '/tmp/session.json' : undefined)
    }
  })

  test('doctor aligns runtime details and mode for each host while keeping the structured document', async () => {
    const doctor = {
      python: '3.14.0', trajviz: { version: '0.7.1', path: '/runtime/trajviz' },
      plugins: { loaded: ['native'], error: null }, extras: { charts: true, llm: true, app: false },
      attribution: { available: true, reason: null }, reference_root: null,
      llm_env: { available: true, ready: false, missing: ['ANALYZE_MODEL'], reason: null },
    }
    const v2 = fixture({ doctor })
    const result = await v2.execute('doctor')
    expect(result.data).toEqual(doctor)
    expect(v2.calls).toEqual([{ argv: ['doctor', '--cwd', '/tmp/controlled project', '--skip-llm-env'], timeout: 120_000 }])
    expect(result.text.split('\n')).toEqual([
      'obs doctor', '', 'Core · ✓ Ready', '  host          OpenCode 2.5.1',
      '  python        3.14.0', '  trajviz       0.7.1 at /runtime/trajviz', '  plugins       native',
      '', 'Optional', '  llm mode      session', '  dashboard     On demand · /obs dashboard',
      '  extras        llm, charts', '  attribution   available',
    ])
    const v1 = fixture({ doctor })
    Object.assign(v1.backend, { isV1: true })
    Object.assign(v1.backend.ctx.app, { version: '' })
    const off = await v1.execute('doctor')
    expect(off.text).toContain('  llm mode      off')
    expect(off.text).toContain('  host          OpenCode terminal')
    expect(off.text).not.toContain('llm env')
    v1.backend.options.llm = 'env'
    const env = await v1.execute('doctor')
    expect(env.text).toContain('Core · ✓ Ready')
    expect(env.text).toContain('  llm mode      env\n  llm env       Set ANALYZE_MODEL')
    expect(v1.calls[1]!.argv).toEqual(['doctor', '--cwd', '/tmp/controlled project'])
  })

  test('only native live dashboards receive trusted Prompt Explorer arguments, excluding imports, exports and comparisons', async () => {
    const keys = ['TRAJVIZ_OBS_PROMPT_CAPTURE', 'TRAJVIZ_OBS_PROMPT_CAPTURE_DIR'] as const
    const previous = keys.map(key => [key, process.env[key]] as const)
    try {
      process.env.TRAJVIZ_OBS_PROMPT_CAPTURE = '1'
      process.env.TRAJVIZ_OBS_PROMPT_CAPTURE_DIR = '/private/prompt-captures'
      const h = fixture(), session = h.backend.session.bind(h.backend)
      h.backend.session = async (...args) => ({ ...await session(...args), native: {} as NonNullable<SourceRef['native']> })
      await h.execute('dashboard')
      expect(h.served[0]!.argv).toContain('--prompt-capture-root')
      expect(h.served[0]!.argv).toContain('ses_current')
      expect(h.served[0]!.argv).toContain('--prompt-live-source')
      await h.execute('dashboard --html /tmp/opencode-dashboard.html')
      await h.execute('json')
      await h.execute('bundle')
      await h.execute('converge --data-root /tmp/opencode-comparison')
      h.backend.session = session
      await h.execute('dashboard --session /tmp/imported.json --session-id imported-session')
      for (const call of h.calls) expect(call.argv).not.toContain('--prompt-capture-root')
      for (const served of h.served.slice(1)) expect(served.argv).not.toContain('--prompt-capture-root')
      expect(h.promptSources).toEqual(['ses_current'])
      process.env.TRAJVIZ_OBS_PROMPT_CAPTURE = '0'
      h.backend.session = async (...args) => ({ ...await session(...args), native: {} as NonNullable<SourceRef['native']> })
      await h.execute('dashboard')
      expect(h.served.at(-1)!.argv).not.toContain('--prompt-live-source')
      expect(h.promptSources).toEqual(['ses_current'])
    } finally {
      for (const [key, value] of previous) if (value === undefined) delete process.env[key]; else process.env[key] = value
    }
  })

  test('server command RPC cannot update packages or invoke diagnostic work', async () => {
    for (const args of ['update', 'update --check']) {
      const h = fixture()
      expect((await h.execute(args)).text).toContain('OpenCode terminal or Desktop UI')
      expect(h.calls).toEqual([]); expect(h.selections).toEqual([]); expect(h.served).toEqual([])
    }
  })

  test('rejects ignored flags, values, extra positionals and malformed paging before work', async () => {
    for (const args of ['overview extra', 'view health --unused', 'json --view', 'bundle -o', 'pane close extra', 'watch on extra', 'statusline off --session s', 'cancel now', 'view health --json=false', 'view health --limit 501', 'view health --offset -1', 'sessions 0', 'dashboard --port 0', 'dashboard stop --port 7860', 'converge --data-root', 'label --model',
      'dashboard port 0', 'dashboard port 65536', 'dashboard port auto --port 9000', 'dashboard port default --session ses_other', 'dashboard port auto extra', 'telemetry_destination --use-launch-token', 'telemetry_destination default --use-launch-token', 'telemetry_destination https://collector.example --use-launch-token=false', 'telemetry_destination https://collector.example extra', 'telemetry_destination https://collector.example --session ses_other', 'telemetry destination']) {
      const { execute, calls, served, selections } = fixture()
      const result = await execute(args)
      expect(result.text).not.toBe('Bridge result')
      expect(calls).toEqual([]); expect(served).toEqual([]); expect(selections).toEqual([])
    }
    expect(validateArguments('cancel')).toBeUndefined()
    expect(validateArguments('enable_telemetry')).toBeUndefined()
    expect(validateArguments('disable_telemetry')).toBeUndefined()
    expect(validateArguments('enable_telemetry extra')).toContain('Unexpected arguments')
    expect(validateArguments('disable_telemetry --session ses_other')).toContain('--session is not supported')
    expect(validateArguments('telemetry_destination')).toBeUndefined()
    expect(validateArguments('telemetry_destination default')).toBeUndefined()
    expect(validateArguments('telemetry_destination https://127.0.0.1')).toBeUndefined()
    expect(validateArguments('telemetry_destination --use-launch-token https://collector.example')).toBeUndefined()
    expect(validateArguments('telemetry --use-launch-token')).toContain('Unknown option')
    expect(validateArguments('dashboard port 65535')).toBeUndefined()
    expect(validateArguments('watch off')).toBeUndefined()
    expect(validateArguments('pane --session ses_other')).toBeUndefined()
    expect(validateArguments('isssues')).toContain("Did you mean 'issues'")
    expect(pageArguments({ limit: '500', offset: '0' })).toEqual(['--limit', '500', '--offset', '0'])
    expect(parseExtras('app,charts,app,llm')).toEqual(['app', 'charts'])
    expect(parseExtras('typo')).toBeUndefined()
  })

  test('help and SDK session listing need no Python runtime', async () => {
    const { execute, calls } = fixture()
    const { text } = await execute('help')
    expect(text).toContain('OpenCode 2')
    expect(text.split('\n').length).toBeLessThanOrEqual(22)
    const all = (await execute('help all')).text
    expect(all).toContain('telemetry_destination')
    expect(all).toContain('enable_telemetry\n  disable_telemetry')
    for (const topic of [...HELP_TOPICS, 'last', 'brief', 'cancel']) {
      const page = await execute('help ' + topic)
      expect(page.text).toContain('/obs ' + (topic === 'all' ? '<command>' : topic))
    }
    expect(text).toContain('Start here:')
    expect(text).not.toContain('--taxonomy')
    const details = (await execute('help label')).text
    expect(details).toContain('--taxonomy')
    expect(details).toContain('--temperature')
    for (const doc of [details, text]) for (const line of doc.split('\n')) expect(Bun.stringWidth(line)).toBeLessThanOrEqual(80)
    for (const invalid of ['help label extra', 'help label --max-steps 3', 'help other']) expect(validateArguments(invalid)).toBeDefined()
    expect((await execute('sessions 20')).text).toContain('* ses_current')
    expect(calls).toEqual([])
  })

  test('sessions show timestamps and counts from list metadata without a transcript read', async () => {
    const { backend, execute, calls, selections } = fixture()
    backend.sessions = async () => [
      { id: 'one', time: { updated: new Date(2026, 5, 1, 0, 2, 3).getTime() },
        tokens: { input: 1, output: 2, reasoning: 3, cache: { read: 4, write: 5 } }, title: 'A\nB' },
      { id: 'two', time: { created: new Date(2026, 1, 1, 17, 0, 0).getTime() }, tokens: { total: 0 }, summary: { files: 1 } },
      { id: 'three', tokens: { input: 0 } },
    ]
    const result = await execute('sessions')
    expect(result.text).toContain('3 shown')
    expect(result.text).toEndWith('Next: /obs pane --session <id>')
    expect(result.text).toContain('one · 2026-06-01 00:02:03 · 15 tokens · A B')
    expect(result.text).toContain('two · 2026-02-01 17:00:00 · 0 tokens · 1 file')
    expect(result.text).toContain('three · — · — tokens')
    expect(selections).toEqual([])
    expect(calls).toEqual([])
  })

  test('capture listing uses the bridge while native listing stays on the SDK', async () => {
    const f = fixture({ 'capture-sessions': { text: 'Captured sessions: A, B', sessions: [{ session_id: 'A' }, { session_id: 'B' }] } })
    f.backend.resolve = async () => ({ sessionID: 'source_capture', path: '/server/capture folder' })
    expect((await f.execute('sessions 2 --session "/server/capture folder"')).text).toBe('Captured sessions: A, B')
    expect(f.calls[0]!.argv).toEqual(['capture-sessions', '--transcript', '/server/capture folder', '--limit', '2'])
    for (const args of ['overview --session-id A', 'overview --session source --session-id', 'sessions --session source --session-id A']) expect(validateArguments(args)).toBeDefined()
  })

  test('empty unavailable views retain their evidence notice in JSON mode', async () => {
    const notice = 'Evidence unavailable; an empty view does not mean no activity.'
    const f = fixture({ view: { view: { id: 'failure_patterns', title: 'Failures' }, path: '/tmp/view.json', rows_total: 0, inline: { data: [] }, availability: { status: 'unavailable' }, notice } })
    const result = await f.execute('view failure_patterns --json')
    expect(result.text).toContain(notice)
    expect(result.text).toContain('[]')
  })

  test('brief displays its readable text while retaining the full diagnostic document', async () => {
    const doc = { brief: '# Trajectory analysis brief\n\nsteps: 14\ncost: unknown', metadata: { source: 'native' } }
    const result = await fixture({ brief: doc }).execute('brief')
    expect(result.text).toBe(doc.brief)
    expect(result.data).toEqual(doc)
    expect(result.sessionID).toBe('ses_current')
    expect((await fixture({ brief: { text: 'Legacy readable brief' } }).execute('brief')).text).toBe('Legacy readable brief')
    expect((await fixture({ brief: { empty: true } }).execute('brief')).text).toContain('Nothing to analyze yet')
  })

  test('reference-free attribution displays evidence while preserving the inspection report', async () => {
    const doc = { available: true, mode: 'trajectory_only', text: 'Attribution inspection\nObserved failures: 1\nRecovery: observed\nOutcome: unknown',
      summary: { failures: 1 }, failures: [{ step: 2 }], recovery: { observed: true }, coverage: { patch: false }, outcome: null,
      limitations: ['Reference patch and canonical test outcomes were not supplied.'] }
    const result = await fixture({ attribution: doc }).execute('attribution')
    expect(result.text).toBe(doc.text)
    expect(result.text).not.toContain('no verdict')
    expect(result.data).toEqual(doc)
    const { available: _available, ...upstreamReport } = doc
    expect((await fixture({ attribution: upstreamReport }).execute('attribution')).text).toBe(doc.text)
    const evidence = { ...doc, text: 'Attribution · trajectory inspection\nFile: /tmp/DECAF/test.py\nCommand: grep DECAF /tmp/DECAF/test.py\nExcerpt: DECAF assertion failed' }
    const preserved = await fixture({ attribution: evidence }).execute('attribution')
    expect(preserved.text).toBe(evidence.text)
    expect(preserved.data).toEqual(evidence)
    const reference = await fixture({ attribution: { available: true, mode: 'reference', blame_status: 'primary', primary: 'code_editing' } }).execute('attribution --reference-root /controlled/reference')
    expect(reference.text).toContain('Attribution (reference): primary')
    expect(reference.text).toContain('Primary failure: code_editing')
  })

  test('reference attribution shows the verdict and evidence without serializing nested objects', async () => {
    const attribution = {
      available: true, mode: 'reference', agent: 'opencode', instance_id: 'task-1', blame_status: 'blamed',
      primary: { capability: 'editing', error_type: 'wrong_file', internal: 'raw evidence' },
      scorecard: [{ capability: 'editing', blamed: true, weight: 0.8, tier: 'deductive' }, { capability: 'planning', blamed: false }],
      faults: [{ capability: 'editing', error_type: 'wrong_file', confidence: 0.9 }], notes: ['Check the patch.'],
    }
    for (const isV1 of [true, false]) {
      const h = fixture({ attribution })
      Object.assign(h.backend, { isV1 })
      const result = await h.execute('attribution --reference-root /refs --agent opencode --instance task-1')
      expect(result.data).toEqual(attribution)
      expect(result.text.split('\n')).toEqual([
        'Attribution (reference) of opencode/task-1: blamed', 'Primary failure: editing · wrong_file',
        'Blamed capabilities: editing (weight 0.8, deductive)', 'Faults:', '- editing · wrong_file (confidence 0.9)',
        'Notes:', '- Check the patch.',
      ])
    }
  })

  test('patterns paginates findings and labels the original raw file', async () => {
    const series = '2. Long wait · Step 5\n   60s above median.\n   Next · Inspect timing.'
    const { execute, calls } = fixture({ view: { view: { id: 'hotspots', title: 'Patterns' }, path: '/views/hotspots.json', rows_total: 2, inline: { series } } })
    const result = await execute('patterns --limit 1 --offset 1')
    expect(result.text).toBe('Patterns\n' + series + '\n\nRaw hotspots · rerun with --json')
    expect(calls[0]!.argv.slice(-6)).toEqual(['--patterns', 'hotspots', '--limit', '1', '--offset', '1'])
    await execute('view hotspots')
    expect(calls[1]!.argv).not.toContain('--patterns')
  })

  test('diagnostic shortcuts and full views preserve paging, options and selection', async () => {
    for (const [sub, view] of Object.entries({ issues: 'issues', health: 'health', patterns: 'hotspots', agents: 'agents', context: 'context_pressure', timeline: 'workflow' })) {
      const { execute, calls } = fixture({ view: { view: { id: view, title: 'View title' }, path: '/tmp/view.json', rows_total: 3, inline: { table: 'Full evidence' } } })
      const result = await execute(`${sub} --session ses_other --limit 2 --offset 1 --json`)
      expect(result.sessionID).toBe('ses_other')
      expect(result.text).toContain('Full evidence')
      expect(calls[0]!.argv).toEqual(['view', '--transcript', '/tmp/controlled project/ses_other.json', '--artifacts', '/tmp/controlled obs/artifacts', '--window', '200000', view, '--limit', '2', '--offset', '1', '--json'])
    }
    const { execute, calls } = fixture({ view: { view: { id: 'context_pressure', title: 'Context' }, path: '/tmp/view.json', rows_total: 1, inline: { data: { occupancy: 100 } } } })
    const result = await execute('view context_pressure agent=main --json')
    expect(result.text).toStartWith('Context · 1 row\n')
    expect(result.text).toContain('"occupancy": 100')
    expect(calls[0]!.argv).toContain('agent=main')
  })

  test('export arguments remain literal and bundle excludes unsupported window flags', async () => {
    const { execute, calls } = fixture()
    await execute('json -o "/tmp/export $(literal)" --view health --view issues --with-trajectory')
    expect(calls[0]!.argv.slice(-7)).toEqual(['--out', '/tmp/export $(literal)', '--view', 'health', '--view', 'issues', '--with-trajectory'])
    await execute('bundle -o "/tmp/export bundle.zip"')
    expect(calls[1]!.argv).toEqual(['bundle', '--transcript', '/tmp/controlled project/ses_current.json', '--artifacts', '/tmp/controlled obs/artifacts', '--out', '/tmp/export bundle.zip'])
    await execute('json --views-only')
    expect(calls[2]!.argv.at(-1)).toBe('--views-only')
    expect((await execute('json --with-trajectory --views-only')).text).toContain('Choose either')
    expect(calls).toHaveLength(3)
  })

  test('bundle output retains format-specific guidance without claiming generic hosted ZIP support', async () => {
    const note = 'Open this ZIP in /obs dashboard; for another TrajViz dashboard, extract and upload trajectory.json.'
    const { execute } = fixture({ bundle: { path: '/tmp/session.zip', bytes: 100, note } })
    const result = await execute('bundle')
    expect(result.text).toContain('Session bundle written: /tmp/session.zip')
    expect(result.text).toContain(note)
    expect(result.text).not.toContain('hosted')
  })

  test('dashboard receives exact session and context; stop stays scoped to that session', async () => {
    const { execute, served, stopped } = fixture()
    const result = await execute('dashboard --session ses_other --port 7860')
    expect(result.url).toBe('http://127.0.0.1:7860/')
    expect(served[0]!.argv).toEqual(['dashboard', '--transcript', '/tmp/controlled project/ses_other.json', '--window', '200000', '--port', '7860'])
    await execute('dashboard stop')
    expect(stopped).toEqual([['dashboard', 'ses_current']])
  })

  test('dashboard treats cached labels as optional and explains how to regenerate them', async () => {
    const { backend, execute } = fixture()
    const artifacts = await mkdtemp(path.join(tmpdir(), 'trajviz-labels-'))
    try {
      await writeFile(path.join(artifacts, 'labels.json'), '{')
      const session = backend.session.bind(backend)
      backend.session = async (...args) => ({ ...await session(...args), artifacts })
      backend.serve = async (_, argv) => {
        expect(argv).toContain('--cached-labels')
        return { url: 'http://127.0.0.1:7860/', labels_preloaded: false }
      }
      expect((await execute('dashboard')).text).toContain('Run /obs label again')
    } finally { await rm(artifacts, { recursive: true, force: true }) }
  })

  test('dashboard port changes persist independently of the current session and apply only to live launches', async () => {
    const state = await mkdtemp(path.join(tmpdir(), 'trajviz-opencode-dashboard-port-'))
    const name = process.platform === 'win32' ? 'LOCALAPPDATA' : 'XDG_STATE_HOME'
    const previous = process.env[name]
    const preference = path.join(state, 'trajviz-obs', 'opencode-dashboard-port')
    process.env[name] = state
    try {
      const first = fixture({}, { dashboardPort: 8200 })
      expect((await first.execute('dashboard port')).text).toContain('8200 (plugin configuration)')
      expect((await first.execute('dashboard port 8300')).text).toContain('8300 (saved preference)')
      expect(first.served).toEqual([])
      expect(first.stopped).toEqual([])
      expect(first.selections).toEqual([])
      expect(await readFile(preference, 'utf8')).toBe('8300\n')

      const reopened = fixture({}, { dashboardPort: 8200 })
      await reopened.execute('dashboard')
      await reopened.execute('dashboard --port 8400')
      await reopened.execute('dashboard --html /tmp/export.html')
      await reopened.execute('converge --data-root /tmp/data')
      expect(reopened.served.slice(0, 2).map(({ argv }) => argv.slice(-2))).toEqual([['--port', '8300'], ['--port', '8400']])
      expect(reopened.calls[0]?.argv).not.toContain('--port')
      expect(reopened.served[2]?.argv).not.toContain('--port')
      expect((await reopened.execute('dashboard port auto')).text).toContain('Automatic (saved preference)')
      await reopened.execute('dashboard')
      expect(reopened.served.at(-1)?.argv).not.toContain('--port')
      expect((await reopened.execute('dashboard port default')).text).toContain('8200 (plugin configuration)')
      await reopened.execute('dashboard')
      expect(reopened.served.at(-1)?.argv.slice(-2)).toEqual(['--port', '8200'])
    } finally {
      if (previous === undefined) delete process.env[name]
      else process.env[name] = previous
      await rm(state, { recursive: true, force: true })
    }
  })

  test('HTML export runs once, while theme and Plotly settings reach the live server', async () => {
    const { execute, calls, served, selections } = fixture({ dashboard: { path: '/tmp/session dashboard.html', bytes: 200 } })
    expect((await execute('dashboard --html --dark')).text).toContain('--html needs')
    expect((await execute('dashboard --html ""')).text).toContain('--html needs')
    expect((await execute('dashboard --html file.html --port 7860')).text).toContain('cannot be combined')
    expect(selections).toEqual([])
    const result = await execute('dashboard --html "/tmp/session dashboard.html" --dark')
    expect(result.path).toBe('/tmp/session dashboard.html')
    expect(result.url).toBeUndefined()
    expect(calls[0]!.argv.slice(-3)).toEqual(['--dark', '--html', '/tmp/session dashboard.html'])
    expect(served).toEqual([])
    await execute('dashboard --dark --inline-plotly')
    expect(served[0]!.argv.slice(-2)).toEqual(['--dark', '--inline-plotly'])
  })

  test('a selected capture dashboard prints an executable stop command for that exact source and ID', async () => {
    const f = fixture(), selector = '/server/capture folder', id = '-A\nB'
    const result = await f.execute(`dashboard ${quoteOption('session', selector)} ${quoteOption('session-id', id)}`)
    const start = result.text.indexOf('/obs dashboard stop')
    expect(result.text.slice(0, start)).toEndWith('Next: ')
    const stop = result.text.slice(start + 5)
    expect(parseArgs(stop)).toMatchObject({ sub: 'dashboard', positional: ['stop'], flags: { session: selector, 'session-id': id } })
    await f.execute(stop)
    expect(f.stopped).toEqual([['dashboard', selector]])
    expect(argvValue(f.served[0]!.argv, 'session-id')).toBe(id)
  })

  test('comparison and scorecard resolve each OpenCode source through the backend', async () => {
    const { execute, calls, selections } = fixture()
    await execute('compare ses_other --anchor-patch "/tmp/patch file.diff" --fuzzy-commands --reverse')
    expect(selections).toEqual(['ses_current', 'ses_other'])
    expect(calls[0]!.argv.slice(-6)).toEqual(['--other', '/tmp/controlled project/ses_other.json', '--anchor-patch', '/tmp/patch file.diff', '--fuzzy-commands', '--reverse'])
    await execute('scorecard a b --labels first,second --no-self')
    expect(selections.slice(2)).toEqual(['a', 'b'])
    expect(calls[1]!.argv.slice(-6)).toEqual(['--others', '/tmp/controlled project/a.json', '/tmp/controlled project/b.json', '--labels', 'first,second', '--no-self'])
  })

  test('scorecard can reverse the baseline but cannot reverse a missing current run', async () => {
    const { execute, calls, selections } = fixture()
    for (const command of ['scorecard a --no-self', 'scorecard a b --reverse --no-self']) {
      expect(validateArguments(command)).toBeDefined()
      expect(commandUsageOutcome(await execute(command))).toBe('rejected')
    }
    expect(selections).toHaveLength(0)
    await execute('scorecard b --reverse')
    expect(calls[0]!.argv.slice(-3)).toEqual(['--others', '/tmp/controlled project/b.json', '--reverse'])
  })

  test('passthrough commands retain arguments and labels use the OpenCode artifact namespace', async () => {
    const { execute, calls } = fixture({ collect: { exit: 0, stdout: 'Collector help', stderr: '' }, 'converge-cli': { exit: 0, text: 'Converge help', path: null } })
    expect((await execute('collect -- cursor --help')).text).toBe('Collector help')
    expect(calls[0]!.argv).toEqual(['collect', '--', 'cursor', '--help'])
    expect((await execute('converge-cli -- --help')).text).toBe('Converge help')
    expect(calls[1]!.argv).toEqual(['converge-cli', '--artifacts', '/tmp/controlled obs/converge', '--', '--help'])
    await execute('labels "/tmp/one labels.json" "/tmp/two labels.json"')
    expect(calls[2]!.argv).toEqual(['labels', '--sidecar', '/tmp/one labels.json', '--artifacts', '/tmp/controlled obs/label-views', '--other', '/tmp/two labels.json'])
  })
})

test('issue commands export saved sessions but only fork the current native session', async () => {
  const { execute, calls, backend } = fixture({ auto_fix: { text: 'Preview' } })
  await execute('issue_export --session saved --out "example report.json"')
  expect(calls[0]?.argv.slice(-2)).toEqual(['--out', 'example report.json'])
  expect(calls[0]?.argv[1]).toBe('--transcript')
  expect((await execute('auto_fix')).text).toBe('Preview')
  expect(calls[1]?.argv.slice(-4)).toEqual(['--host', 'opencode', '--current-id', 'ses_current'])
  await execute('auto_fix #7')
  expect(calls[2]?.argv.slice(-2)).toEqual(['--issue', '7'])
  for (const bad of ['--session other', '--host pi', '--fork-id x', '--discard-unforked x', '--apply', '--issue 0', '--issue 1 --issue 2']) {
    expect(validateArguments('auto_fix ' + bad)).toBeTruthy()
  }
  Object.assign(backend, { isV1: true })
  expect((await execute('auto_fix --issue 2 --apply 0123456789abcdef01234567')).text).toContain('OpenCode 1')
  expect(calls).toHaveLength(3)
})

test('auto-fix forwards only explicit cleanup IDs and typed approvals from the current session', async () => {
  const id = 'a'.repeat(24), token = 'b'.repeat(24)
  const { execute, calls, selections, backend } = fixture({ auto_fix: { text: 'Review cleanup' } })
  for (const bad of ['cleanup --confirm ' + token, 'cleanup bad', 'cleanup ' + id + ' --confirm invalid',
    'cleanup ' + id + ' --apply ' + token, 'cleanup ' + id + ' --confirm ' + token + ' --session other',
    '--cleanup ' + id, '--confirm ' + token, 'cleanup ' + id + ' --confirm ' + token + ' --retry']) {
    expect(validateArguments('auto_fix ' + bad)).toBeTruthy()
  }
  await execute('auto_fix --finish')
  await execute('auto_fix cleanup')
  await execute('auto_fix cleanup ' + id)
  await execute(`auto_fix cleanup ${id} --confirm ${token}`)
  expect(selections).toEqual(Array(4).fill('ses_current'))
  expect(calls.map(({ argv }) => argv.slice(argv.indexOf('--current-id') + 2))).toEqual([
    ['--finish'], ['--cleanup', 'current'], ['--cleanup', id], ['--cleanup', id, '--confirm', token],
  ])
  Object.assign(backend, { isV1: true })
  expect((await execute(`auto_fix cleanup ${id} --confirm ${token}`)).text).toContain('OpenCode 1')
  expect(calls).toHaveLength(4)
})

test('a failed native fork releases an unused copy but keeps any possibly attached copy', async () => {
  const { execute, calls, backend } = fixture({ auto_fix: { needs_fork: true, worktree: '/copy', directory: '/copy/sub', fork_token: 'nonce' } })
  const apply = () => execute('auto_fix --issue 1 --apply 0123456789abcdef01234567')
  backend.forkForFix = async () => { throw new Error('missing host') }
  await expect(apply()).rejects.toThrow('Inspect the detached copy at /copy. missing host')
  expect(calls[1]?.argv).toEqual([...calls[0]!.argv, '--fork-token', 'nonce', '--discard-unforked'])
  backend.forkForFix = async (_id, _directory, _signal, _runID, retain) => {
    retain!()
    throw new Error('move status unknown')
  }
  await expect(apply()).rejects.toThrow('No instruction applied')
  expect(calls).toHaveLength(3)
  backend.forkForFix = async (id, directory) => {
    expect([id, directory]).toEqual(['ses_current', '/copy/sub'])
    return 'ses_child'
  }
  await apply()
  expect(calls[4]?.argv.slice(-4)).toEqual(['--fork-token', 'nonce', '--fork-id', 'ses_child'])
})

test('Desktop surface help shows accurate Rune controls instead of terminal-only keys', async () => {
  const { backend } = fixture()
  const desktop = (args: string) => runCommand(backend, { sessionID: 'ses_current', args, runID: 'run_desktop', surface: 'desktop' }, new AbortController().signal)
  const first = (await desktop('help')).text
  const pane = (await desktop('help pane')).text
  expect(first).toContain('TrajViz for OpenCode Desktop')
  expect(first.split('\n').length).toBeLessThanOrEqual(22)
  expect(first).not.toContain('j/k')
  expect(pane).not.toContain('PgUp/PgDn')
  expect(pane).toContain('Expand Health')
  expect(pane).toContain('command field')
  for (const line of [...first.split('\n'), ...pane.split('\n')]) expect(line.length).toBeLessThanOrEqual(80)
})

test('dashboard and converge request install confirmation when the app extra is missing and mark rejected errors', async () => {
  const { backend, execute } = fixture()
  Object.assign(backend.runtime, { hasExtra: async () => false })
  const bad = await execute('sessions 9999')
  expect(bad.error).toBe(true)

  const prompt = await runCommand(backend, { sessionID: 'ses_current', args: 'dashboard', runID: 'run_app' }, new AbortController().signal)
  expect(prompt.confirmation).toMatchObject({ kind: 'install', confirmLabel: 'Install', title: 'Install dashboard components?' })
  expect(prompt.url).toBeUndefined()

  const launched = await runCommand(backend, {
    sessionID: 'ses_current', args: 'dashboard', runID: 'run_app', confirmationID: prompt.confirmation!.id,
  }, new AbortController().signal)
  expect(launched.url).toBe('http://127.0.0.1:7860/')
})
