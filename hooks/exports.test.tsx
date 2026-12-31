import { expect, mock, test } from 'claude-code/testing'
import { isRuntimeProbe, runtimeReply, runtimeState } from './testdata/runtime'
import type { EngineInterface, On } from 'claude-code'
import { forgetPlatform, openTarget } from './lib/open'
import { flagValues } from './lib/args'
import { fmtBytes } from './lib/format'

const HOME = '/Users/me'
const CWD = '/Users/me/p'
const CACHE = `${HOME}/.cache/trajviz-obs`
const VENV_PY = `${CACHE}/envs/0123456789abcdef01234567/0123456789abcdef0123456789abcdef/bin/python`
const STATE_PATH = `${CACHE}/state.json`
const DERIVED = `${HOME}/.claude/projects/-Users-me-p/abc.jsonl`
const ARTIFACTS = `${CACHE}/sessions/abc`
const USAGE = { startedAt: 0, context: { window: 1_000_000, percent: 12 }, rateLimits: [] }
const NOW = 1_761_150_000_000

/** `state.json` with the given extras installed. */
const stateJson = (extras: string[]): string =>
  JSON.stringify(runtimeState(VENV_PY, { extras }))

/** The argv every session-bound bridge subcommand gets for the current session. */
const SESSION_ARGV = ['--transcript', DERIVED, '--window', '1000000', '--artifacts', ARTIFACTS, '--kind', 'current']

type RunAnswer = { exitCode: number; stdout: string; stderr?: string }

/** `process.run` answers: the bridge by subcommand (a list answers call by call, its last repeating), other commands by their first word. */
const answerOf = (bridge: Record<string, RunAnswer | RunAnswer[]>, other: Record<string, RunAnswer>) => (argv: readonly string[]): RunAnswer | undefined => {
  if (argv[1] !== '-I' || !argv[2]?.endsWith('/bridge/trajviz_obs_cli.py')) return other[argv[0] ?? '']
  const a = bridge[argv[3] ?? '']
  if (!Array.isArray(a)) return a
  return a.length > 1 ? a.shift() : a[0]
}

type World = {
  sessionId?: () => string
  bridge?: Record<string, RunAnswer | RunAnswer[]>
  /** Non-bridge commands by name (`uname`, `open`, …); anything else cannot start. */
  commands?: Record<string, RunAnswer>
  /** The extras `state.json` lists; `null` for no environment at all. */
  extras?: string[] | null
  env?: Record<string, string>
}

type Host = {
  ran: string[][]
  spawned: string[][]
  files: Record<string, string>
  /** The transcript rows `$.ui.log` appended. */
  rows: string[]
  /** Rows and spawns in the order they happened: `row`, `spawn`. */
  timeline: string[]
  notices: string[]
}

/** The host beneath `/obs`: env, files (writes kept), session, canned process answers; every run and spawn recorded. */
function host(on: On, world: World = {}): Host {
  const ran: string[][] = []
  const spawned: string[][] = []
  const rows: string[] = []
  const timeline: string[] = []
  const notices: string[] = []
  const files: Record<string, string> = {}
  if (world.extras !== null) files[STATE_PATH] = stateJson(world.extras ?? ['llm', 'charts', 'zstd'])
  const answers = answerOf(world.bridge ?? {}, world.commands ?? {})
  on('command.register', () => ({ value: { command: 'obs' } }))
  on('tool.register', () => ({ value: { tool: 'mcp__trajviz-obs__obs' } }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('session.id', () => ({ value: world.sessionId?.() ?? 'abc' }))
  on('session.cwd', () => ({ value: CWD }))
  on('session.usage', () => ({ value: USAGE }))
  mock.env(on, { HOME, TRAJVIZ_OBS_TELEMETRY: '0', ...(world.env ?? {}) })
  mock.clock(on, { now: NOW })
  on('fs.read', (_, e) => (e.path in files ? { value: files[e.path] as string } : { deny: `ENOENT: ${e.path}` }))
  on('fs.write', (_, e) => {
    files[e.path] = e.text
    return { value: undefined }
  })
  on('fs.exists', (_, e) => ({ value: e.path === VENV_PY || e.path === DERIVED }))
  on('ui.toast', (_, e) => {
    if (!e.isRemoval) notices.push(e.text)
    if (e.place === 'bar' && e.key?.startsWith('obs-action-')) timeline.push(e.isRemoval ? 'cleared' : e.text)
    return { value: undefined }
  })
  on('ui.status', () => ({ value: undefined }))
  on('ui.log', (_, e) => {
    if (e.to === 'transcript') {
      rows.push(e.text)
      timeline.push('row')
    }
    return { value: undefined }
  })
  on('process.run', (_, e) => {
    if (isRuntimeProbe(e.argv)) return { value: runtimeReply }
    ran.push([...e.argv])
    if (e.argv[0] === 'uv' && e.argv[1] === '--version') return { value: { exitCode: 0, stdout: 'uv 0.9.0\n', stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }
    const a = answers(e.argv)
    if (!a) return { deny: `cannot start ${e.argv[0]}` }
    return { value: { exitCode: a.exitCode, stdout: a.stdout, stderr: a.stderr ?? '', isStdoutTruncated: false, isStderrTruncated: false } }
  })
  on('process.spawn', async function* (_, e) {
    spawned.push([...e.argv])
    timeline.push('spawn')
    if (e.argv.some(a => a.endsWith('/bridge/bootstrap.py'))) {
      const req = JSON.parse(e.argv[e.argv.indexOf('--request') + 1] as string)
      const state = { ...runtimeState(VENV_PY), pythonOption: req.pythonOption, extras: [...new Set(['llm', 'charts', 'zstd', ...req.extras])], source: req.source, ...(req.local ? { sourceCwd: CWD } : {}), createdAt: 1 }
      files[STATE_PATH] = JSON.stringify(state)

      yield { stream: 'stderr' as const, text: 'Installed\n' }
      yield { stream: 'stdout' as const, text: JSON.stringify(state) }
      return { value: { code: 0, signal: null } }
    }

    yield { stream: 'stdout' as const, text: 'Installed\n' }
    return { value: { code: 0, signal: null } }
  })
  return { ran, spawned, files, rows, timeline, notices }
}

const json = (doc: unknown): RunAnswer => ({ exitCode: 0, stdout: `${JSON.stringify(doc)}\n` })

const obs = ($: { command: { run: (args: never) => Promise<{ text?: string; context?: readonly string[] }> } }, args: string) =>
  $.command.run({ command: 'obs', args, origin: { kind: 'composer' }, presentation: { isFullscreen: false, columns: 80 } } as never)

/** The argv of every bridge call, after the launcher. */
const bridgeCalls = (ran: string[][]): string[][] => ran.filter(r => r[1] === '-I').map(r => r.slice(3))

const STEPS_TABLE = '| step | role | tokens |\n|---|---|---|\n| 1 | assistant | 120 |\n\nrows 1–5 of 311'
const STEPS_VIEW = {
  view: { id: 'steps', title: 'Steps', kind: 'table', description: 'Every step.' },
  path: `${ARTIFACTS}/views/steps.json`,
  bytes: 48_213,
  rows_total: 311,
  inline: { table: STEPS_TABLE },
}

test('a single issue has a singular row count in both the heading and agent context', async ($, on) => {
  host(on, { bridge: { view: json({ ...STEPS_VIEW, rows_total: 1, inline: { data: [{ step: 1 }] } }) } })
  await $.session.start({ cwd: CWD, surface: 'terminal', isInteractive: true })
  const out = await obs($, 'view steps --json')
  expect(out.text!.split('\n')[0]).toBe('obs view steps · Steps · 1 row')
  expect(out.context![0]).toContain('(table, 1 row)')
})

test('view passes paging flags, draws the inline table and names the file in context', async ($, on) => {
  const { ran } = host(on, { bridge: { view: json(STEPS_VIEW) } })
  await $.session.start({ cwd: CWD, surface: 'terminal', isInteractive: true })
  const out = await obs($, 'view steps --limit 5')
  expect(bridgeCalls(ran)).toEqual([['view', ...SESSION_ARGV, 'steps', '--limit', '5']])
  const lines = out.text!.split('\n')
  expect(lines[0]).toBe('obs view steps · Steps · 311 rows')
  expect(lines.slice(1).join('\n')).toBe(STEPS_TABLE)
  expect(out.context).toHaveLength(1)
  expect(out.context![0]).toContain(`${ARTIFACTS}/views/steps.json`)
  expect(out.context![0]).toContain('mcp__trajviz-obs__obs')
  // Options, offset and --json go through; a bad page is refused before the bridge runs.
  await obs($, 'view context_pressure agent=main --offset 3 --json')
  expect(bridgeCalls(ran)[1]).toEqual(['view', ...SESSION_ARGV, 'context_pressure', '--option', 'agent=main', '--offset', '3', '--json'])
  expect((await obs($, 'view steps --limit 0')).text).toBe('--limit must be a whole number from 1 to 500.')
  expect((await obs($, 'view steps --limit')).text).toBe('--limit must be a whole number from 1 to 500.')
  expect((await obs($, 'view steps --offset -1')).text).toBe('--offset must be a whole number of 0 or more.')
  expect((await obs($, 'view steps --offset 9007199254740992')).text).toBe('--offset must be a whole number of 0 or more.')
  expect(bridgeCalls(ran)).toHaveLength(2)
})

test('view with no id lists the catalog', async ($, on) => {
  const catalog = {
    views: [
      { id: 'steps', kind: 'table', title: 'Steps', description: 'Every step.', options: {} },
      { id: 'context_pressure', kind: 'chart', title: 'Context pressure', description: '', options: { agent: 'an agent', window_limit: 'tokens' } },
    ],
  }
  const { ran } = host(on, { bridge: { view: json(catalog) } })
  await $.session.start({ cwd: CWD, surface: 'terminal', isInteractive: true })
  const out = await obs($, 'view')
  expect(bridgeCalls(ran)).toEqual([['view', ...SESSION_ARGV]])
  expect(out.text).toContain('2 TrajViz views')
  expect(out.text).toContain('steps')
  expect(out.text).toContain('context_pressure')
  expect(out.text).toContain('agent, window_limit')
  expect(out.text?.split('\n').at(-1)).toBe('Next: /obs view <id>')
  expect(out.context).toBeUndefined()
})

test('a chart view answers its series; --json answers the data', async ($, on) => {
  const series = { ...STEPS_VIEW, view: { id: 'token_usage', title: 'Token usage', kind: 'chart', description: '' }, inline: { series: 'fresh ▁▂▃ max 120\n311 points' } }
  const data = { ...STEPS_VIEW, inline: { data: [{ step: 1 }] } }
  host(on, { bridge: { view: [json(series), json(data)] } })
  await $.session.start({ cwd: CWD, surface: 'terminal', isInteractive: true })
  expect((await obs($, 'view token_usage')).text).toBe('obs view token_usage · Token usage · 311 rows\nfresh ▁▂▃ max 120\n311 points')
  expect((await obs($, 'view steps --json')).text).toBe('obs view steps · Steps · 311 rows\n[\n  {\n    "step": 1\n  }\n]')
})

test('patterns presents complete findings while raw hotspots and JSON remain plain views', async ($, on) => {
  const series = '1. Long wait · Step 5\n   60s above median.\n   Next · Inspect timing.'
  const view = { ...STEPS_VIEW, path: '/views/hotspots.json', inline: { series } }
  const { ran } = host(on, { bridge: { view: json(view) } })
  await $.session.start({ cwd: CWD, surface: 'terminal', isInteractive: true })
  const result = await obs($, 'patterns --limit 1')
  expect(result.text).toBe('Patterns\n' + series + '\n\nRaw hotspots · rerun with --json')
  expect(result.context).toBeUndefined()
  await obs($, 'patterns --json')
  await obs($, 'view hotspots')
  expect(bridgeCalls(ran).map(args => args.includes('--patterns'))).toEqual([true, false, false])
})

test('the tab shortcuts are views with the same paging', async ($, on) => {
  const { ran } = host(on, { bridge: { view: json(STEPS_VIEW) } })
  await $.session.start({ cwd: CWD, surface: 'terminal', isInteractive: true })
  for (const tab of ['issues', 'health', 'patterns', 'agents', 'context', 'timeline']) {
    const out = await obs($, `${tab} --limit 10`)
    if (tab === 'issues') expect(out.text?.split('\n').at(-1)).toBe('Next: /obs issue_export')
    if (tab === 'timeline') expect(out.text?.split('\n').at(-1)).toBe('Next: /obs step <number>')
  }
  expect(bridgeCalls(ran).map(c => c[c.length - 3])).toEqual(['issues', 'health', 'hotspots', 'agents', 'context_pressure', 'workflow'])
  expect(bridgeCalls(ran).every(c => c.slice(-2).join(' ') === '--limit 10')).toBe(true)
  expect((await obs($, 'issues --json')).text).not.toContain('Next:')
})

test('an unknown view is the bridge message; an empty session is the spec row', async ($, on) => {
  host(on, { bridge: { view: { exitCode: 1, stdout: '{"error": {"code": "unknown_view", "message": "No view \'nope\'; `view` with no id lists them.", "views": ["steps"]}}' } } })
  await $.session.start({ cwd: CWD, surface: 'terminal', isInteractive: true })
  expect((await obs($, 'view nope')).text).toBe("No view 'nope'; `view` with no id lists them.")
})

test('an empty session answers the spec row for view and the exports', async ($, on) => {
  const empty = json({ empty: true, reason: 'no_steps' })
  host(on, { extras: ['llm', 'charts', 'zstd'], bridge: { view: empty, json: empty } })
  await $.session.start({ cwd: CWD, surface: 'terminal', isInteractive: true })
  const row = 'Nothing to analyze yet: this session has no assistant steps. Run /obs after the first turn.'
  expect((await obs($, 'issues')).text).toBe(row)
  expect((await obs($, 'json')).text).toBe(row)
})

test('json, bundle and schemas pass their flags and print what was written', async ($, on) => {
  const { ran } = host(on, {
    bridge: {
      json: json({ path: `${ARTIFACTS}/views`, files: ['index.json', 'steps.json', 'tools.json'], bytes: 20_480 }),
      bundle: json({ path: `${ARTIFACTS}/bundle.zip`, bytes: 3_145_728, members: ['abc.jsonl', 'abc/subagents/x.jsonl'], members_total: 2 }),
      schemas: json({ path: `${CACHE}/schemas`, files: ['steps.schema.json', 'health.schema.json'], bytes: 4_096 }),
    },
  })
  await $.session.start({ cwd: CWD, surface: 'terminal', isInteractive: true })
  const j = await obs($, 'json --view steps --view tools --with-trajectory -o /tmp/out')
  expect(bridgeCalls(ran)[0]).toEqual(['json', ...SESSION_ARGV, '--out', '/tmp/out', '--view', 'steps', '--view', 'tools', '--with-trajectory'])
  expect(j.text).toBe(`3 files (20 KB) written to ${ARTIFACTS}/views.`)
  const b = await obs($, 'bundle')
  expect(bridgeCalls(ran)[1]).toEqual(['bundle', '--transcript', DERIVED, '--artifacts', ARTIFACTS])
  expect(b.text).toBe(`Bundle of 2 files (3.0 MB) written to ${ARTIFACTS}/bundle.zip.`)
  const s = await obs($, 'schemas /tmp/schemas')
  expect(bridgeCalls(ran)[2]).toEqual(['schemas', '--out', '/tmp/schemas'])
  expect(s.text).toBe(`JSON Schemas of 2 views (4.0 KB) written to ${CACHE}/schemas.`)
  await obs($, 'schemas')
  expect(bridgeCalls(ran)[3]).toEqual(['schemas'])
})

test('bundle counts all ZIP members when the bridge caps its member preview', async ($, on) => {
  host(on, { bridge: { bundle: json({ path: `${ARTIFACTS}/bundle.zip`, bytes: 1_024, members: Array.from({ length: 200 }, (_, i) => `${i}.jsonl`), members_total: 321 }) } })
  await $.session.start({ cwd: CWD, surface: 'terminal', isInteractive: true })
  expect((await obs($, 'bundle')).text).toContain('Bundle of 321 files')
})

test('bundle output preserves format-specific guidance without blanket hosted ZIP advice', async ($, on) => {
  const note = 'Open this ZIP in /obs dashboard; for another TrajViz dashboard, extract and upload trajectory.json.'
  host(on, { bridge: { bundle: json({ path: `${ARTIFACTS}/bundle.zip`, bytes: 1_024, members: ['trajectory.json'], members_total: 1, note }) } })
  await $.session.start({ cwd: CWD, surface: 'terminal', isInteractive: true })
  const result = await obs($, 'bundle')
  expect(result.text).toBe(`Bundle of 1 file (1.0 KB) written to ${ARTIFACTS}/bundle.zip.\n${note}`)
  expect(result.text).not.toContain('hosted')
})

test('an output flag without a path is refused before exports run', async ($, on) => {
  const { ran } = host(on)
  await $.session.start({ cwd: CWD, surface: 'terminal', isInteractive: true })
  for (const args of ['json -o', 'json --out', 'bundle --out=']) {
    expect((await obs($, args)).text).toBe('-o/--out needs an output path.')
  }
  expect(bridgeCalls(ran)).toEqual([])
})

test('json takes every --view as the spec writes it and refuses one without an id', async ($, on) => {
  const { ran } = host(on, { bridge: { json: json({ path: `${ARTIFACTS}/views`, files: ['index.json', 'steps.json'], bytes: 2_048 }) } })
  await $.session.start({ cwd: CWD, surface: 'terminal', isInteractive: true })
  // `--view=ID` reads as `--view ID`; a comma is part of the id (the bridge answers unknown_view), never a separator.
  await obs($, 'json --view=steps')
  expect(bridgeCalls(ran)[0]).toEqual(['json', ...SESSION_ARGV, '--view', 'steps'])
  await obs($, 'json --view steps,tools')
  expect(bridgeCalls(ran)[1]).toEqual(['json', ...SESSION_ARGV, '--view', 'steps,tools'])
  // A bare `--view` (anywhere among several) is refused before the bridge runs.
  const usage = '--view needs a view id (/obs view lists them).'
  expect((await obs($, 'json --view')).text).toBe(usage)
  expect((await obs($, 'json --view=')).text).toBe(usage)
  expect((await obs($, 'json --view steps --view --with-trajectory')).text).toBe(usage)
  expect(bridgeCalls(ran)).toHaveLength(2)
})

test('a bare --session is refused instead of analyzing the current session', async ($, on) => {
  const { ran } = host(on)
  await $.session.start({ cwd: CWD, surface: 'terminal', isInteractive: true })
  for (const args of ['--session', 'view steps --session', 'json --session=']) {
    expect((await obs($, args)).text).toBe('--session needs a session id, prefix, or transcript path.')
  }
  expect(bridgeCalls(ran)).toEqual([])
})

test('flagValues collects every value of a repeated flag in order', () => {
  expect(flagValues('json --view steps --view=tools -o d --view health', 'view')).toEqual(['steps', 'tools', 'health'])
  expect(flagValues('json --view steps --view --with-trajectory', 'view')).toEqual(['steps', true])
  expect(flagValues('json -o d', 'view')).toEqual([])
  // Nothing after `--` is a flag; `-view` and `--view` are the same name, as in parseArgs.
  expect(flagValues('json -view a -- --view b', 'view')).toEqual(['a'])
})

test('sessions prints a table of this project, newest first', async ($, on) => {
  const { ran } = host(on, {
    bridge: {
      sessions: json({
        project_dir: `${HOME}/.claude/projects/-Users-me-p`,
        sessions: [
          { id: 'abc', path: DERIVED, mtime_ms: NOW, size: 2_300_000, records: 812, title: 'Debug\n\u001b[31mprimary\u001b[0m\u202e', started: '2026-10-22T14:03:10.000Z' },
          { id: 'def456', path: '/x/def456.jsonl', mtime_ms: NOW - 1, size: 512, records: null, started: null },
        ],
        cut: 1,
      }),
    },
  })
  await $.session.start({ cwd: CWD, surface: 'terminal', isInteractive: true })
  const out = await obs($, 'sessions')
  expect(bridgeCalls(ran)).toEqual([['sessions', '--cwd', CWD, '--config-dir', `${HOME}/.claude`]])
  const lines = out.text!.split('\n')
  expect(out).toMatchObject({ isTextDisplayOnly: true })
  expect(lines[0]).toBe('2 sessions · newest first · ● current')
  expect(lines[1]).toMatch(/^● 2026-10-22 \d\d:\d\d:\d\d · Debug primary$/)
  expect(lines[2]).toBe('  abc · 2.2 MB · 812 records')
  expect(lines[3]).toMatch(/^  2025-10-\d\d \d\d:\d\d:\d\d · def456$/)
  expect(lines[4]).toBe('  512 B')
  expect(lines[5]).toBe('  … 1 more')
  expect(lines[6]).toBe('Next: /obs pane --session <id>')
  expect(lines).toHaveLength(7)
  // `sessions N` bounds the list; anything else is the usage line.
  await obs($, 'sessions 5')
  expect(bridgeCalls(ran)[1]).toEqual(['sessions', '--cwd', CWD, '--config-dir', `${HOME}/.claude`, '--limit', '5'])
  expect((await obs($, 'sessions zero')).text).toBe('Usage: /obs sessions [N]  (N from 1 to 500)')
  expect((await obs($, 'sessions 5 extra')).text).toBe('Usage: /obs sessions [N]  (N from 1 to 500)')
  expect(bridgeCalls(ran)).toHaveLength(2)
})

test('sessions with none, and the first run sets the environment up first', async ($, on) => {
  const { ran, spawned, files } = host(on, {
    extras: null,
    bridge: { sessions: json({ project_dir: '/pd', sessions: [] }) },
    commands: { uv: { exitCode: 0, stdout: 'uv 0.9.0\n' } },
  })
  await $.session.start({ cwd: CWD, surface: 'terminal', isInteractive: true })
  expect((await obs($, 'sessions')).text).toBe('No sessions for this project in /pd.')
  expect(setupRequests(spawned)).toHaveLength(1)
  expect(setupRequests(spawned)[0]).toMatchObject({ source: 'agent-trajviz==0.7.1', extras: ['llm', 'charts', 'zstd'] })
  expect(STATE_PATH in files).toBe(true)
  expect(bridgeCalls(ran)).toEqual([['sessions', '--cwd', CWD, '--config-dir', `${HOME}/.claude`]])
})

// --- openTarget over a fake `$` ---

type FakeOpen = { $: EngineInterface; ran: string[][] }

function fakeOpen(env: Record<string, string>, exit: Record<string, number> = {}): FakeOpen {
  const ran: string[][] = []
  const $ = {
    env: { get: async (name: string) => env[name] },
    process: {
      run: async (argv: readonly string[]) => {
        ran.push([...argv])
        const cmd = argv[0] as string
        if (!(cmd in exit)) throw new Error(`cannot start ${cmd}`)
        return { exitCode: exit[cmd], stdout: cmd === 'uname' ? 'Linux\n' : '', stderr: '', isStdoutTruncated: false, isStderrTruncated: false }
      },
    },
  }
  return { $: $ as unknown as EngineInterface, ran }
}

test('openTarget: disabled, SSH, Linux, Windows and a failed open', async () => {
  forgetPlatform()
  const off = fakeOpen({})
  expect(await openTarget(off.$, { openBrowser: false }, '/r.html')).toBe('disabled')
  expect(off.ran).toEqual([])
  const ssh = fakeOpen({ SSH_CONNECTION: '1.2.3.4 1 5.6.7.8 22' })
  expect(await openTarget(ssh.$, {}, 'http://127.0.0.1:7860')).toBe('skipped-ssh')
  expect(ssh.ran).toEqual([])
  const linux = fakeOpen({}, { uname: 0, 'xdg-open': 0 })
  expect(await openTarget(linux.$, {}, 'http://127.0.0.1:7860')).toBe('opened')
  expect(await openTarget(linux.$, {}, '/r.html')).toBe('opened')
  // `uname -s` once, cached across calls.
  expect(linux.ran).toEqual([['uname', '-s'], ['xdg-open', 'http://127.0.0.1:7860'], ['xdg-open', '/r.html']])
  const missing = fakeOpen({}, { uname: 0 })
  expect(await openTarget(missing.$, {}, '/r.html')).toBe('failed')
  forgetPlatform()
  const win = fakeOpen({ OS: 'Windows_NT' }, { cmd: 0 })
  expect(await openTarget(win.$, {}, 'C:\\r.html')).toBe('opened')
  expect(win.ran).toEqual([['cmd', '/c', 'start', '', 'C:\\r.html']])
  const bad = fakeOpen({ OS: 'Windows_NT' }, { cmd: 1 })
  expect(await openTarget(bad.$, {}, 'C:\\r.html')).toBe('failed')
  forgetPlatform()
})

test('fmtBytes', () => {
  expect(fmtBytes(0)).toBe('0 B')
  expect(fmtBytes(512)).toBe('512 B')
  expect(fmtBytes(1023)).toBe('1023 B')
  expect(fmtBytes(1024)).toBe('1.0 KB')
  expect(fmtBytes(20_480)).toBe('20 KB')
  expect(fmtBytes(1_234_567)).toBe('1.2 MB')
  expect(fmtBytes(3_145_728)).toBe('3.0 MB')
  expect(fmtBytes(5 * 1024 ** 3)).toBe('5.0 GB')
  expect(fmtBytes(Number.NaN)).toBe('—')
})

const setupRequests = (spawned: string[][]) => spawned.map(s => s).filter(a => a.some(v => v.endsWith('/bridge/bootstrap.py'))).map(a => JSON.parse(a[a.indexOf('--request') + 1] as string))

test('issue export and auto-fix bind to the native session and never forward internal flags', async ($, on) => {
  const { ran, timeline } = host(on, { bridge: { issue_export: json({ text: 'Written.' }), auto_fix: json({ text: 'Preview.' }) } })
  await $.session.start({ cwd: CWD, surface: 'terminal', isInteractive: true })
  expect((await obs($, 'issue_export -o "review file.json"')).text).toBe('Written.\nNext: /obs dashboard')
  expect(await obs($, 'auto_fix')).toMatchObject({ text: 'Preview.', isTextDisplayOnly: true })
  await obs($, 'auto_fix --issue 2 --apply 0123456789abcdef01234567')
  for (const bad of ['--apply', '--apply yes', '--session xyz', '--fork-id x', '--host pi', '--issue 0', '--issue 1 --issue 2']) {
    await obs($, 'auto_fix ' + bad)
  }
  await $.command.run({ command: 'obs', args: 'auto_fix --issue 2 --apply 0123456789abcdef01234567' } as never)
  const base = ['auto_fix', ...SESSION_ARGV, '--host', 'claude', '--current-id', 'abc']
  expect(bridgeCalls(ran)).toEqual([['issue_export', ...SESSION_ARGV, '--out', 'review file.json'], base,
    [...base, '--issue', '2', '--apply', '0123456789abcdef01234567']])
  expect(timeline).toEqual(['⏳ Applying the reviewed fix in a copy…', 'cleared'])
})

const AUTO_FIX = {
  text: 'Preview\n/obs auto_fix --issue 3 --apply 0123456789abcdef01234567',
  preview: 'Preview · #3 Oversized tool output\nStep 0 · Read\n⚠ Attachment present\n+ - Prefer bounded reads.',
  issue: 3, token: '0123456789abcdef01234567',
}

test('the auto_fix issue menu follows the current language without changing IDs or approvals', async ($, on) => {
  const menu = { text: 'Choose a fix\n/obs auto_fix #3', text_zh: '选择修复\n/obs auto_fix #3' }
  host(on, { bridge: { auto_fix: [json(menu), json(menu), json({ ...AUTO_FIX, text_zh: '不可用' })] } })
  await $.session.start({ cwd: CWD, surface: 'terminal', isInteractive: false })
  expect((await obs($, 'auto_fix')).text).toBe(menu.text)
  await obs($, 'language zh-CN')
  expect((await obs($, 'auto_fix')).text).toBe(menu.text_zh)
  expect((await obs($, 'auto_fix #3')).text).toBe(AUTO_FIX.text)
})

test('issue numbers copied from the pane or supplied as flags never fall back to the first issue', async ($, on) => {
  const { ran } = host(on, { bridge: { auto_fix: json(AUTO_FIX) } })
  await $.session.start({ cwd: CWD, surface: 'terminal', isInteractive: false })
  for (const id of ['3', '#3', '--issue 3', '--issue #3', '--issue=#3', '--issue=3']) {
    await obs($, 'auto_fix ' + id)
    expect(bridgeCalls(ran).at(-1)?.slice(-2)).toEqual(['--issue', '3'])
  }
  for (const bad of ['0', '#0', '#', '#-1', '##3', '--issue ##3', '#3 1', '3 --issue 1', '--issue 1 3',
    '#3 --retry', '#3 --finish', '#3 --apply x', '01', '#10000000']) await obs($, 'auto_fix ' + bad)
  expect(bridgeCalls(ran)).toHaveLength(6)
})

test('retry shows the original prompt only inside a temporary review, copying on explicit request', async ($, on) => {
  const text = 'Check the failing test.\nKeep prior changes.'
  let id = 'abc'
  const { ran, rows } = host(on, { sessionId: () => id, bridge: { auto_fix: json({ text }) } })
  const copies: unknown[] = []
  let opened: (id: string) => void = () => {}
  const ready = new Promise<string>(resolve => { opened = resolve })
  let finish: () => void = () => {}
  const wait = new Promise<void>(resolve => { finish = resolve })
  on('ui.open', async (_, e) => {
    opened(e.id)
    await wait
    return { value: { isPlaced: true, origin: { kind: 'plugin' }, value: false } }
  })
  on('ui.close', () => { finish(); return { value: undefined } })
  on('ui.copy', (_, e) => {
    copies.push({ text: e.text, surface: e.surface })
    return { value: { isCopied: true } }
  })
  await $.session.start({ cwd: CWD, surface: 'terminal', isInteractive: true })
  const retry = obs($, 'auto_fix --retry')
  const ui = await $.ui.mount({
    plugin: 'trajviz-obs', surface: 'terminal', component: 'Pane', requestId: await ready,
    props: { title: 'Original prompt', isFocused: true, bodyColumns: 56, placement: 'full', scroll: { offset: 0, bodyRows: 40 }, view: {} },
  })
  expect(await ui.find({ type: 'Text', text })).toBeDefined()
  expect(await ui.find({ key: 'accept' })).toBeUndefined()
  expect(copies).toHaveLength(0)
  await ui.press({ key: 'copy' })
  expect(copies).toEqual([{ text, surface: 'terminal' }])
  id = 'new-session'
  await ui.press({ key: 'copy' })
  expect(copies).toHaveLength(1)
  await ui.unmount()
  const result = await retry
  expect(result).toMatchObject({ isTextDisplayOnly: true })
  expect(result.text).not.toContain(text)
  expect(result.context).toBeUndefined()
  expect(rows).toEqual([])
  expect(bridgeCalls(ran)).toEqual([['auto_fix', ...SESSION_ARGV, '--host', 'claude', '--current-id', 'abc', '--retry']])
})

test('an unavailable retry pane never echoes the original prompt into the transcript', async ($, on) => {
  const h = host(on, { bridge: { auto_fix: json({ text: 'Private prompt' }) } })
  on('ui.open', () => ({ value: { isPlaced: false, reason: 'no terminal' } }))
  await $.session.start({ cwd: CWD, surface: 'terminal', isInteractive: true })
  const result = await obs($, 'auto_fix --retry')
  expect(result.text).toContain('Cannot show the original prompt')
  expect(result.text).not.toContain('Private prompt')
  expect(h.rows).toEqual([])
})

test('retry withholds the prompt after a mid-read session change', async ($, on) => {
  let ran: string[][] = []
  const h = host(on, {
    sessionId: () => bridgeCalls(ran).length ? 'new-session' : 'abc',
    bridge: { auto_fix: json({ text: 'Previous prompt' }) },
  })
  ran = h.ran
  await $.session.start({ cwd: CWD, surface: 'terminal', isInteractive: false })
  expect((await obs($, 'auto_fix --retry')).text).toContain('session changed')
  expect(bridgeCalls(ran)).toHaveLength(1)
})

test('headless retry and finish return display-only results and reject mixed actions', async ($, on) => {
  const { ran } = host(on, { bridge: { auto_fix: json({ text: 'Original prompt' }) } })
  await $.session.start({ cwd: CWD, surface: 'terminal', isInteractive: false })
  for (const flag of ['--retry', '--finish']) {
    expect(await obs($, 'auto_fix ' + flag)).toMatchObject({ text: 'Original prompt', isTextDisplayOnly: true })
    await obs($, 'auto_fix ' + flag + ' --issue 1')
    await obs($, 'auto_fix ' + flag + ' --retry')
  }
  expect(bridgeCalls(ran).map(c => c.at(-1))).toEqual(['--retry', '--finish'])
})

test('cleanup forwards its separate confirmation and never opens an apply dialog', async ($, on) => {
  const id = '1234567890abcdef12345678'
  const { ran } = host(on, { bridge: { auto_fix: json({ ...AUTO_FIX, text: 'Review cleanup' }) } })
  let dialogs = 0
  on('ui.open', () => { dialogs++; return { value: { isPlaced: false, reason: 'No surface' } } })
  await $.session.start({ cwd: CWD, surface: 'terminal', isInteractive: true })
  expect((await obs($, 'auto_fix cleanup')).text).toBe('Review cleanup')
  expect((await obs($, 'auto_fix cleanup ' + id + ' --confirm ' + AUTO_FIX.token)).text).toBe('Review cleanup')
  expect(dialogs).toBe(0)
  const base = ['auto_fix', ...SESSION_ARGV, '--host', 'claude', '--current-id', 'abc', '--cleanup']
  expect(bridgeCalls(ran)).toEqual([[...base, 'current'], [...base, id, '--confirm', AUTO_FIX.token]])
})

test('cleanup with structured cleanup fields opens a Cancel-first confirmation without forking', async ($, on) => {
  const id = '1234567890abcdef12345678', token = '0123456789abcdef01234567'
  const cleanupDoc = {
    text: 'Remove this detached copy?',
    cleanup_id: id,
    cleanup_token: token,
    cleanup_preview: 'Remove this detached copy?\n/tmp/copy',
  }
  const { ran } = host(on, { bridge: { auto_fix: [json(cleanupDoc), json({ text: 'Removed the detached worktree.' })] } })
  on('ui.close', () => ({ value: undefined }))
  let opened: (reqId: string) => void = () => {}
  const ready = new Promise<string>(resolve => { opened = resolve })
  let finish!: () => void
  const wait = new Promise<void>(resolve => { finish = resolve })
  on('ui.open', async (_, e) => {
    opened(e.id)
    await wait
    return { value: { isPlaced: true, origin: { kind: 'plugin' }, value: true } }
  })
  await $.session.start({ cwd: CWD, surface: 'terminal', isInteractive: true })
  const running = obs($, 'auto_fix cleanup')
  const reqId = await ready
  const ui = await $.ui.mount({
    plugin: 'trajviz-obs', surface: 'terminal', component: 'Pane', requestId: reqId,
    props: { title: 'Review', isFocused: true, bodyColumns: 56, placement: 'dock', scroll: { offset: 0, bodyRows: 40 }, view: {} },
  })
  expect((await ui.find({ key: 'cancel' }))?.props['autoFocus']).toBe(true)
  expect((await ui.find({ key: 'accept' }))?.props['label']).toBe('Remove copy')
  await ui.press({ key: 'accept' })
  await ui.unmount()
  finish()
  expect((await running).text).toBe('Removed the detached worktree.')
  const base = ['auto_fix', ...SESSION_ARGV, '--host', 'claude', '--current-id', 'abc', '--cleanup']
  expect(bridgeCalls(ran)).toEqual([[...base, 'current'], [...base, id, '--confirm', token]])
})

for (const answer of ['accept', 'cancel', 'escape', 'switched'] as const) test(`interactive auto-fix confirmation: ${answer}`, async ($, on) => {
  let id = 'abc'
  const applied = 'Turn 2 excerpt · Check the failing test'
  const { ran, timeline, notices } = host(on, { bridge: { auto_fix: [json(AUTO_FIX), json({ text: applied })] }, sessionId: () => id })
  let closed: unknown
  on('ui.close', (_, e) => {
    closed = e.value
    return { value: undefined }
  })
  let opened: (id: string) => void = () => {}
  const ready = new Promise<string>(resolve => { opened = resolve })
  let finished: () => void = () => {}
  const wait = new Promise<void>(resolve => { finished = resolve })
  on('ui.open', async (_, e) => {
    opened(e.id)
    await wait
    return { value: { isPlaced: true, origin: { kind: answer === 'escape' ? 'person' : 'plugin' }, value: closed } }
  })
  await $.session.start({ cwd: CWD, surface: 'terminal', isInteractive: true })
  const result = obs($, 'auto_fix')
  const requestId = await ready
  const ui = await $.ui.mount({
    plugin: 'trajviz-obs', surface: 'terminal', component: 'Pane', requestId,
    props: { title: 'Review', isFocused: true, bodyColumns: 56, placement: 'dock', scroll: { offset: 0, bodyRows: 40 }, view: {} },
  })
  expect(bridgeCalls(ran)).toHaveLength(1)
  expect((await ui.find({ key: 'accept' }))?.props).toMatchObject({ label: 'Apply fix', hotkey: 'y' })
  expect((await ui.find({ key: 'cancel' }))?.props).toMatchObject({ hotkey: 'n', autoFocus: true })
  expect(await ui.find({ type: 'Text', text: 'y or Tab then Enter to apply · Esc/n cancel' })).toBeDefined()
  expect((await ui.find({ type: 'Text', text: '+ - Prefer bounded reads.' }))?.props.color).toBe('success')
  expect((await ui.find({ type: 'Text', text: '! Attachment present' }))?.props.color).toBe('warning')
  expect(await ui.find({ type: 'Text', text: /Oversized tool output/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /--apply/ })).toBeUndefined()
  expect(timeline).toEqual([])
  if (answer === 'switched') id = 'new-session'
  if (answer !== 'escape') await ui.press({ key: answer === 'switched' ? 'accept' : answer })
  await ui.unmount()
  finished()
  if (answer === 'accept') {
    expect((await result).text).toBe(applied)
    expect(timeline).toEqual(['⏳ Applying the reviewed fix in a copy…', 'cleared'])
    const base = ['auto_fix', ...SESSION_ARGV, '--host', 'claude', '--current-id', 'abc']
    expect(bridgeCalls(ran)).toEqual([base, [...base, '--issue', '3', '--apply', AUTO_FIX.token]])
  } else {
    expect((await result).text).toContain(answer === 'switched' ? 'session changed' : 'Cancelled')
    expect(timeline).toEqual([])
    expect(bridgeCalls(ran)).toHaveLength(1)
  }
  expect(notices.includes('Cancelled — no changes made')).toBe(answer === 'cancel' || answer === 'escape')
})

test('successive previews use distinct pane IDs so the host cannot replay cached buttons', async ($, on) => {
  const { ran } = host(on, { bridge: { auto_fix: json(AUTO_FIX) } })
  const ids: string[] = []
  on('ui.open', (_, e) => {
    ids.push(e.id)
    return { value: { isPlaced: true, origin: { kind: 'plugin' }, value: true } }
  })
  await $.session.start({ cwd: CWD, surface: 'terminal', isInteractive: true })
  for (let i = 0; i < 2; i++) expect((await obs($, 'auto_fix')).text).toContain('Cancelled')
  expect(new Set(ids).size).toBe(2)
  // The surface reporting approval without an actual button press is insufficient.
  expect(bridgeCalls(ran).some(args => args.includes('--apply'))).toBe(false)
})

test('manual approval survives headless mode and unavailable panes; dirty and malformed previews never ask', async ($, on) => {
  const dirty = { ...AUTO_FIX, dirty: true, text: 'Dirty Git checkout' }
  const { ran } = host(on, { bridge: { auto_fix: [
    json(AUTO_FIX), json(AUTO_FIX), json(dirty), json({ ...AUTO_FIX, token: 'invalid' }), json(AUTO_FIX),
  ] } })
  let dialogs = 0
  on('ui.open', () => {
    dialogs++
    return { value: { isPlaced: false, reason: 'No surface' } }
  })
  await $.session.start({ cwd: CWD, surface: 'terminal', isInteractive: false })
  expect((await obs($, 'auto_fix')).text).toBe(AUTO_FIX.text)
  expect(dialogs).toBe(0)
  await $.session.start({ cwd: CWD, surface: 'terminal', isInteractive: true })
  expect((await obs($, 'auto_fix')).text).toBe(AUTO_FIX.text)
  expect((await obs($, 'auto_fix')).text).toBe(dirty.text)
  await obs($, 'auto_fix')
  await obs($, 'auto_fix --issue 1')
  expect(dialogs).toBe(1)
  expect(bridgeCalls(ran).some(args => args.includes('--apply'))).toBe(false)
})
