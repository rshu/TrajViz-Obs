import { afterEach, beforeEach, expect, test } from 'bun:test'
import { SNAPSHOT } from '../../hooks/testdata/snapshot.js'
import { execute, refreshLive, rpc, update } from '../src/rune/transport.js'

const origin = { id: 'ses_main', directory: '/project', serverId: 'local' }
const runID = '5f37d8f7-6f7e-4254-935f-44d9af37b7be'
const phase = { sessionID: origin.id, runID }
const request = { ...phase, args: 'label --max-steps 5', model: { providerID: 'test', id: 'small' } }
const plan = { text: 'Plan', confirmation: { id: 'plan', title: 'Analyze?', message: 'Five calls' } }
const finished = (result: object) => ({ state: 'finished', result })
const native = Object.getOwnPropertyDescriptor(globalThis, 'task')
beforeEach(() => { Object.defineProperty(globalThis, 'task', { configurable: true, value: { wait: async () => {} } }) })
afterEach(() => {
  if (native) Object.defineProperty(globalThis, 'task', native)
  else Reflect.deleteProperty(globalThis, 'task')
})

function host(...responses: unknown[]) {
  const calls: [string, object, boolean][] = [], prompts: string[][] = [], progress: string[] = []
  const controller = new AbortController()
  const listeners = new Set<(event: object) => void>()
  const actions = { current: true, approve: () => true }
  const job = {
    origin, runID, signal: controller.signal, forking: false, current: () => actions.current,
    confirm: async (title: string, message: string, label: string) => { prompts.push([title, message, label]); return actions.approve() },
    progress: (line: string) => progress.push(line),
  }
  const server = {
    OnEvent: () => ({ Connect(fn: (event: object) => void) {
      listeners.add(fn)
      return { Disconnect: () => listeners.delete(fn) }
    } }),
    async RpcAsync(id: string, method: string, input: object, scope: object) {
      expect(id).toBe('trajviz-obs')
      expect(scope).toEqual({ server: origin.serverId, directory: origin.directory, timeout: method === 'snapshot' ? 300 : 60 })
      calls.push([method, input, job.forking])
      if (method === 'cancel') return { ok: true, json: { output: { cancelled: true } } }
      const result = await responses.shift()
      if (result instanceof Error) throw result
      if (result === 'unavailable') return { ok: false, json: { type: 'rpc.unavailable', message: 'Not loaded' } }
      return { ok: true, json: { output: result } }
    },
  } as unknown as Parameters<typeof execute>[0]
  const run = (args = request.args) => execute(server, job, { ...request, args })
  return { calls, prompts, progress, actions, controller, job, server, run, listeners, methods: () => calls.map(c => c[0]) }
}

test('live refresh uses one uncached snapshot read and scopes progress to its server, workspace and run', async () => {
  const h = host(SNAPSHOT)
  const result = refreshLive(h.server, h.job)
  const event = { type: 'rpc.trajviz-obs.progress', serverId: origin.serverId, directory: origin.directory }
  const data = { runID, text: 'Reading history' }
  for (const fire of h.listeners) {
    fire({ ...event, data, serverId: 'another' })
    fire({ ...event, data, directory: '/another' })
    fire({ ...event, data: { ...data, runID: 'unrelated' } })
    fire({ ...event, data: { data } })
    fire({ ...event, data: { runID, text: 'Preparing snapshot' } })
  }
  expect((await result).snapshot).toEqual(SNAPSHOT)
  h.controller.abort()
  expect(h.progress).toEqual(['Reading history', 'Preparing snapshot'])
  expect(h.listeners.size).toBe(0)
  expect(h.calls).toEqual([['snapshot', { sessionID: origin.id, progressID: runID }, false]])
})

test('cancelling a live read releases the pane before the reply and cancels only that snapshot', async () => {
  let finish!: (response: object) => void
  const h = host(new Promise(resolve => { finish = resolve }))
  const result = refreshLive(h.server, h.job)
  h.controller.abort()
  await expect(result).rejects.toThrow()
  expect(h.listeners.size).toBe(0)
  expect(h.methods()).toEqual(['snapshot', 'cancel'])
  expect(h.calls[1]![1]).toEqual({ runID })
  finish({ empty: true })
})

test.each(['planning', 'approval', 'declined'])('Rune discards the paid plan on session change or refusal · %s', async when => {
  const h = host({ accepted: true }, finished(plan))
  h.actions.approve = () => { h.actions.current = when !== 'approval'; return when !== 'declined' }
  const result = h.run()
  if (when === 'planning') h.actions.current = false
  expect((await result).text).toContain('No model call')
  expect(h.prompts).toHaveLength(when === 'planning' ? 0 : 1)
  expect(h.methods()).toEqual(['start', 'poll', 'cancel'])
  expect(h.calls[2]![1]).toEqual({ runID })
})

test('Rune polls the approved phase on the same run and relays progress', async () => {
  const h = host({ accepted: true }, finished(plan), { accepted: true }, { state: 'pending', progress: 'Label 2/5' }, finished({ text: 'Done' }))
  expect(await h.run()).toEqual({ text: 'Done' })
  expect(h.prompts).toEqual([['Analyze?', 'Five calls', 'Run']])
  expect(h.progress).toEqual(['Label 2/5'])
  expect(h.calls[2]![1]).toEqual({ ...request, confirmationID: 'plan' })
  expect(h.calls[4]![1]).toEqual({ ...phase, confirmationID: 'plan' })
  h.controller.abort()
  expect(h.methods()).toEqual(['start', 'poll', 'start', 'poll', 'poll'])
})

test('Rune cancels expired jobs and ignores responses arriving after abort', async () => {
  const expired = host({ accepted: true }, { state: 'expired' })
  await expect(expired.run()).rejects.toThrow('expired')
  expect(expired.methods()).toEqual(['start', 'poll', 'cancel'])
  const h = host({ accepted: true }, finished(plan))
  const result = h.run()
  h.controller.abort()
  await expect(result).rejects.toThrow()
  expect(h.methods()).toEqual(['start', 'cancel'])
  expect(h.prompts).toHaveLength(0)
})

test('Rune retries only explicit registration delays and never replays an uncertain write', async () => {
  const h = host('unavailable', { accepted: true }, new Error('Lost acknowledgement'))
  await expect(rpc(h.server, origin, 'start', request)).resolves.toEqual({ accepted: true })
  await expect(rpc(h.server, origin, 'start', request)).rejects.toThrow('Lost acknowledgement')
  expect(h.methods()).toEqual(['start', 'start', 'start'])
  const absent = host(...Array(7).fill('unavailable'))
  await expect(rpc(absent.server, origin, 'start', request)).rejects.toThrow('Not loaded')
  expect(absent.calls).toHaveLength(7)
})

test('Rune only enables native forking during the matching approved apply phase', async () => {
  const data = { issue: 3, token: 'a'.repeat(24), preview: 'Append one line' }
  const preview = { text: 'Preview', sessionID: origin.id, data }
  const args = 'auto_fix --issue 3'
  const h = host({}, finished(preview), {}, finished({ text: 'Applied' }))
  expect((await h.run(args)).text).toBe('Applied')
  expect(h.prompts).toEqual([['Apply fix?', data.preview, 'Apply fix']])
  expect(h.calls[2]).toEqual(['start', { ...request, args: args + ' --apply ' + data.token, confirmationID: 'apply' }, true])
  expect(h.calls[3]).toEqual(['poll', { ...phase, confirmationID: 'apply' }, true])
  expect(h.job.forking).toBe(false)
  for (const patch of [{ sessionID: 'ses_other' }, { data: { ...data, dirty: true } }, { data: { ...data, issue: 4 } }]) {
    const other = host({}, finished({ ...preview, ...patch }))
    await other.run(args)
    expect(other.prompts).toHaveLength(0)
    expect(other.methods()).toEqual(['start', 'poll'])
  }
  const retry = host({ text: 'Original prompt' })
  expect((await retry.run('auto_fix --retry')).text).toBe('Original prompt')
  expect(retry.methods()).toEqual(['run'])
})

const sourcePath = '/plugins/obs'
const local = { id: 'trajviz-obs', source: { type: 'local', path: sourcePath } }
function context(h: ReturnType<typeof host>, data: object[], active = {}) {
  const server = { ...h.server, RequestAsync: async (_: string, path: string) => ({ ok: true, json: { data: path === '/api/plugin' ? data : active } }) }
  return { GetService: (key: string) => key === 'Server' ? server : undefined } as unknown as Parameters<typeof update>[0]
}

test('Rune local updates bind the verified path and token and never write after --check or a stale approval', async () => {
  const plan = { state: 'available', text: 'Version 2', plan: { token: crypto.randomUUID(), steps: ['Build'],
    root: '/plugins', branch: 'main', remote: 'origin', current: 'a', available: 'b', currentVersion: '1', availableVersion: '2' } }
  for (const mode of ['check', 'stale', 'apply']) {
    const status = { version: '1', loadedAt: 0 }
    const h = host(plan, mode === 'check' ? status : { accepted: true }, { state: 'pending', progress: 'Building' },
      finished({ state: 'updated', text: 'Updated' }), status)
    h.actions.approve = () => { h.actions.current = mode !== 'stale'; return true }
    const text = await update(context(h, [local]), h.job, mode === 'check')
    expect(h.prompts).toHaveLength(mode === 'check' ? 0 : 1)
    if (mode !== 'apply') expect(h.methods()).toEqual(mode === 'check' ? ['localUpdateCheck', 'localUpdateStatus'] : ['localUpdateCheck'])
    else {
      expect(text).toContain('Updated')
      expect(h.calls[1]).toEqual(['localUpdateStart', { sourcePath, token: plan.plan.token, runID }, false])
      expect(h.calls[3]).toEqual(['localUpdatePoll', { sourcePath, runID }, false])
      expect(h.progress).toEqual([expect.stringContaining('Updating'), 'Building'])
    }
  }
})

test('Rune refuses ambiguous or active installs and delegates package administration to the host', async () => {
  const h = host({ state: 'available', plan: {} })
  await expect(update(context(h, [local, local]), h.job, false)).rejects.toThrow('Cannot verify')
  const pkg = { id: local.id, source: { type: 'package', version: '1.2.3' } }
  expect(await update(context(h, [pkg]), h.job, false)).toContain('Settings')
  await expect(update(context(h, [local], { ses_a: 'busy' }), h.job, false)).rejects.toThrow('Finish active')
  expect(h.prompts).toHaveLength(0)
  expect(h.methods()).toEqual(['localUpdateCheck'])
})
