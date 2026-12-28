import { expect, spyOn, test } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { Runtime } from '../../opencode/src/runtime.js'
import { quoteOption } from '../../hooks/lib/args.js'
import type { Backend } from '../src/backend.js'
import { runCommand } from '../src/commands.js'

function fixture() {
  const calls: Parameters<Backend['inspect']>[] = []
  const backend = {
    inspect: async (...args: Parameters<Backend['inspect']>) => {
      calls.push(args)
      return { text: 'Prompt evidence' }
    },
  } as unknown as Backend
  return { calls, backend }
}

test('patterns returns ranked findings as text with raw hotspots available as JSON', async () => {
  const series = '2. Long wait · Step 5\n   60s above median.\n   Next · Inspect timing.'
  const calls: string[][] = []
  const backend = { inspect: async (_session: string, sub: string, argv: string[]) => {
    calls.push([sub, ...argv])
    return { path: '/views/hotspots.json', rows_total: 2, inline: argv.includes('--patterns') ? { series } : { data: [{ step: 5 }] } }
  } } as unknown as Backend
  const text = await runCommand(backend, 'ses_current', 'patterns --limit 1 --offset 1')
  expect(text).toBe('Patterns\n' + series + '\n\nRaw hotspots · rerun with --json')
  expect(calls[0]).toEqual(['view', 'hotspots', '--limit', '1', '--offset', '1', '--patterns'])
  const raw = await runCommand(backend, 'ses_current', 'patterns --json')
  expect(JSON.parse(raw).inline.data).toEqual([{ step: 5 }])
  expect(calls[1]).toEqual(['view', 'hotspots', '--limit', '25', '--offset', '0', '--json-rows'])
})

test('large views fit whole rows and preserve pagination, notices, and the saved path', async () => {
  const rows = ['界'.repeat(11_000), '界'.repeat(11_000), 'small']
  const backend = { inspect: async () => ({
    view: { id: 'workflow' }, path: '/saved/workflow.json', notice: 'Partial evidence.',
    rows_total: 6, inline: { data: rows }, page: { unit: 'rows', count: rows.length, offset: 3, total: 6 },
  }) } as unknown as Backend
  const text = await runCommand(backend, 'ses_current', 'view workflow --offset 3')
  expect(Buffer.byteLength(text)).toBeLessThanOrEqual(65536)
  expect(JSON.parse(text)).toMatchObject({ inline: { data: [rows[0]] }, page: { offset: 3, count: 1, total: 6 }, notice: 'Partial evidence.' })
  rows[0] = '界'.repeat(22_000)
  const oversized = JSON.parse(await runCommand(backend, 'ses_current', 'timeline'))
  expect(oversized).toMatchObject({ path: '/saved/workflow.json', inline: { data: [] }, page: { count: 0 } })
  expect(oversized.notice).toContain('Partial evidence. A complete row exceeds')
  rows.length = 0
  const end = JSON.parse(await runCommand(backend, 'ses_current', 'view workflow --offset 6'))
  expect(end.notice).toBe('Partial evidence.')
})

test('doctor reports a cold runtime with DevEco-specific setup guidance without installation', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'trajviz-deveco-doctor-'))
  const runtime = new Runtime({ cacheRoot: path.join(dir, 'empty') }, dir)
  const spawn = spyOn(runtime, 'spawn')
  try {
    const text = await runCommand({ runtime } as Backend, '', 'doctor')
    expect(text).toContain('Core · Setup needed')
    expect(text).toContain('Run /obs in the terminal')
    expect(text).toContain('No packages were installed.')
    expect(text).not.toContain('/obs setup')
    expect(spawn).not.toHaveBeenCalled()
  } finally { runtime.close(); await rm(dir, { recursive: true, force: true }) }
})

test('doctor separates optional capabilities from ready local diagnostics and avoids raw JSON', async () => {
  const runtime = { async run(argv: string[]) {
    expect(argv).toEqual(['doctor', '--skip-llm-env'])
    return { python: '3.14', trajviz: { version: '0.7.1', path: '/local' }, plugins: { loaded: [], error: null },
      extras: { llm: true, app: false }, llm_env: { ready: false, missing: ['ANALYZE_API_KEY'] }, attribution: { available: false } }
  } }
  const text = await runCommand({ runtime } as unknown as Backend, '', 'doctor')
  expect(text).toContain('Core · ✓ Ready')
  expect(text).toContain('Optional')
  expect(text).toContain('On demand · /obs-dashboard')
  expect(text).not.toMatch(/API_KEY|llm env|not available|[{}]/)
})

test('help lists one supported diagnostic per line and does not offer labeling or auto-fix', async () => {
  const { backend, calls } = fixture()
  const help = await runCommand(backend, '', 'help')
  expect(help).toContain('Start here:')
  for (const line of help.split('\n')) expect(line.length).toBeLessThanOrEqual(80)
  for (const sub of ['issues', 'health', 'agents', 'context', 'timeline']) expect(help).toContain(`\n  ${sub} `)
  expect(help).not.toContain('auto_fix')
  await expect(runCommand(backend, '', 'help label')).rejects.toThrow('supported DevEco obs commands')
  expect(calls).toEqual([])
})

test('prompt request selection forwards one literal view option with pagination and cancellation', async () => {
  const { backend, calls } = fixture()
  const signal = new AbortController().signal
  expect(await runCommand(backend, 'ses_current', 'view prompt_construction --request-id req-123 --limit 10 --offset 2 --json', signal)).toBe('Prompt evidence')
  expect(calls).toEqual([['ses_current', 'view', [
    'prompt_construction', '--option', 'request_id=req-123', '--limit', '10', '--offset', '2', '--json-rows',
  ], signal]])
})

test.each([
  'request with spaces',
  'quotes "double" and \'single\' with \\backslash',
  'literal; $(no-shell) `no-shell` & | > < = value',
  '-leading-dash',
  'line one\nline two',
])('opaque request ID is preserved as one structured argument: %s', async (id) => {
  const { backend, calls } = fixture()
  await runCommand(backend, 'ses_current', `view prompt_construction ${quoteOption('request-id', id)}`)
  expect(calls[0]![2]).toEqual([
    'prompt_construction', '--option', `request_id=${id}`, '--limit', '25', '--offset', '0', '--json-rows',
  ])
})

test('the prompt view keeps its default selection when no request ID is supplied', async () => {
  const { backend, calls } = fixture()
  await runCommand(backend, 'ses_current', 'view prompt_construction')
  expect(calls[0]![2]).toEqual(['prompt_construction', '--limit', '25', '--offset', '0', '--json-rows'])
})

test('request IDs allow 4096 characters and reject larger values before inspecting a session', async () => {
  const { backend, calls } = fixture()
  await runCommand(backend, 'ses_current', `view prompt_construction --request-id ${'x'.repeat(4096)}`)
  expect(calls[0]![2]![2]).toBe(`request_id=${'x'.repeat(4096)}`)
  await expect(runCommand(backend, 'ses_current', `view prompt_construction --request-id ${'x'.repeat(4097)}`)).rejects.toThrow('up to 4096 characters')
  expect(calls).toHaveLength(1)
})

test.each([
  'view prompt_construction --request-id',
  'view prompt_construction --request-id=""',
  'view prompt_construction --request-id="   "',
])('missing or blank request selectors fail before inspecting: %s', async (input) => {
  const { backend, calls } = fixture()
  await expect(runCommand(backend, 'ses_current', input)).rejects.toThrow('--request-id needs an exact request ID')
  expect(calls).toEqual([])
})

test('NUL is rejected before interpreting any request selector', async () => {
  const { backend, calls } = fixture()
  await expect(runCommand(backend, 'ses_current', 'view prompt_construction --request-id="a\0b"')).rejects.toThrow('contains NUL')
  expect(calls).toEqual([])
})

test.each([
  'view --request-id req',
  'view issues --request-id req',
  'issues --request-id req',
  'overview --request-id req',
  'json --request-id req',
  'dashboard --request-id req',
  'doctor --request-id req',
])('request selection is restricted to the prompt view: %s', async (input) => {
  const { backend, calls } = fixture()
  await expect(runCommand(backend, 'ses_current', input)).rejects.toThrow()
  expect(calls).toEqual([])
})

test('DevEco exports to session artifacts only and cannot trigger a worktree edit', async () => {
  const { backend, calls } = fixture()
  await runCommand(backend, 'ses_current', 'issue_export')
  expect(calls[0]?.slice(0, 3)).toEqual(['ses_current', 'issue_export', []])
  await expect(runCommand(backend, 'ses_current', 'issue_export -o target.json')).rejects.toThrow()
  await expect(runCommand(backend, 'ses_current', 'auto_fix')).rejects.toThrow()
  expect(calls).toHaveLength(1)
})

test('saved session selectors never silently inspect the active session', async () => {
  const { backend, calls } = fixture()
  for (const input of ['issues --session old', 'dashboard --session-id abc', 'overview -- --session old']) {
    await expect(runCommand(backend, 'ses_current', input)).rejects.toThrow(/deveco --session|extra arguments/)
  }
  expect(calls).toEqual([])
  await runCommand(backend, 'ses_current', 'overview')
  expect(calls[0]?.slice(0, 2)).toEqual(['ses_current', 'snapshot'])
})

test('session limits accept decimal integers from 1 to 500 only', async () => {
  const { backend } = fixture()
  for (const input of ['sessions 0', 'sessions 501', 'sessions 0x10', 'sessions 1e2', 'sessions 2.5', 'sessions 1 2']) {
    await expect(runCommand(backend, '', input)).rejects.toThrow('Usage: sessions')
  }
})

test('invalid flags throw a concise error naming the bad flag without dumping HELP', async () => {
  const { backend, calls } = fixture()
  try {
    await runCommand(backend, 'ses_current', 'dashboard --bogus')
    throw new Error('Expected rejection')
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    expect(message).toContain('--bogus')
    expect(message).toContain('--port')
    expect(message).toContain('Run help for usage.')
    expect(message).not.toContain('Agent tool commands')
  }
  expect(calls).toEqual([])
})
