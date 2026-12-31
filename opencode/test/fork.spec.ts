import { afterEach, expect, mock, test } from 'bun:test'
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import type { OpenCodeClient } from '@opencode/client'
import type { Plugin } from '@opencode/plugin'
import { Backend } from '../src/backend.js'
import { fixReview, listenForFork } from '../src/fork.js'

test('interactive approval requires a clean, structured preview for this issue and session', () => {
  const input = { sessionID: 'ses_local', runID: 'request', args: 'auto_fix --issue 2' }
  const data = { issue: 2, preview: 'One change', token: 'abcdef'.repeat(4) }
  const result = { sessionID: input.sessionID, text: 'Do not parse this text', data }
  for (const id of ['#2', '2', '--issue #2', '--issue 2', '--issue=2', '--issue=#2']) {
    expect(fixReview({ ...input, args: 'auto_fix ' + id }, result)?.apply.args).toBe('auto_fix --issue 2 --apply ' + data.token)
  }
  for (const bad of ['#1', '--issue 1 --issue 2', '#1 --issue 2', '#1 #2', '-- #1', '#0']) {
    expect(fixReview({ ...input, args: 'auto_fix ' + bad }, result)).toBeUndefined()
  }
  for (const invalid of [{ dirty: true }, { issue: 3 }, { token: '0'.repeat(23) }, { token: data.token + ' --issue 1' }, { preview: '' }]) {
    expect(fixReview(input, { ...result, data: { ...data, ...invalid } })).toBeUndefined()
  }
  expect(fixReview(input, { ...result, sessionID: 'other' })).toBeUndefined()
  for (const args of ['--apply ' + data.token, '--retry', '--finish', 'cleanup', `cleanup ${data.token} --confirm ${data.token}`]) {
    expect(fixReview({ ...input, args: 'auto_fix ' + args }, result)).toBeUndefined()
  }
  expect(fixReview({ ...input, args: 'issue_export' }, result)).toBeUndefined()
})

const cleanup: (() => Promise<void>)[] = []
afterEach(async () => { for (const dispose of cleanup.splice(0)) await dispose() })

type Request = { runID: string; sessionID: string; requestID: string }

async function fixture() {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'obs-fork-')))
  const directory = path.join(root, 'src'), target = path.join(root, 'dst')
  await Promise.all([mkdir(directory), mkdir(target)])
  const parent = { id: 'ses_parent', projectID: 'test', location: { directory }, time: { updated: 1, busy: 0, idle: 0 } }
  const child = { ...parent, id: 'ses_child', fork: { sessionID: parent.id }, time: { created: 0 } }
  const move = mock(async (_: { sessionID: string; directory: string }) => {})
  const session = {
    async get({ sessionID }: { sessionID: string }) {
      if (sessionID === parent.id) return structuredClone(parent)
      return child
    }, move,
  }
  const backend = new Backend({ location: { directory }, session } as unknown as Plugin.Context, {})
  const controller = new AbortController()
  const fork = mock(async () => { child.time.created = Date.now(); return child })
  let emit!: (event: { data: Request }) => void
  const rpc = {
    events: { on(_name: string, handler: typeof emit) { emit = handler; return () => {} } },
    async forked(reply: { requestID: string; forkID?: string }) { backend.acceptFork(reply.requestID, reply.forkID) },
  }
  const client = { rpc: () => rpc, session: { fork } } as unknown as OpenCodeClient
  const stop = listenForFork(client, parent.id, 'run', { location: parent.location, signal: controller.signal }, () => true)
  backend.requestFork = async data => { emit({ data }) }
  cleanup.push(async () => { stop(); await backend.close(); await rm(root, { recursive: true }) })
  const retain = mock(() => {})
  const apply = () => backend.forkForFix(parent.id, target, controller.signal, 'run', retain)
  return { apply, backend, controller, child, parent, directory, target, fork, move, emit, retain }
}

test('only the applying window forks once, and a queued move must reach the worktree', async () => {
  const { apply, backend, child, parent, directory, target, fork, move, emit } = await fixture()
  backend.requestFork = async data => {
    emit({ data: { ...data, runID: 'another' } })
    emit({ data: { ...data, sessionID: 'ses_another' } })
    backend.acceptFork('wrong-request', 'ses_another')
    expect(fork).not.toHaveBeenCalled()
    emit({ data }); emit({ data })
  }
  move.mockImplementation(async ({ sessionID, directory }) => {
    expect(sessionID).toBe(child.id)
    expect(directory).toBe(target)
    setTimeout(() => { child.location = { directory } }, 10)
  })
  expect(await apply()).toBe(child.id)
  expect(child.location.directory).toBe(target)
  expect(parent.location.directory).toBe(directory)
  expect(fork).toHaveBeenCalledTimes(1)
  expect(move).toHaveBeenCalledTimes(1)
})

test('source identity and a distinct worktree are required before any fork', async () => {
  const { apply, backend, controller, parent, directory, target, fork } = await fixture()
  await expect(backend.forkForFix(parent.id, directory, controller.signal, 'run')).rejects.toThrow('separate')
  parent.location = { directory: target }
  await expect(apply()).rejects.toThrow('does not match')
  expect(fork).not.toHaveBeenCalled()
})

test('reject the source, a pre-existing fork, or an unrelated child even with a valid request ID', async () => {
  const { apply, backend, child, parent, move } = await fixture()
  backend.requestFork = async request => { backend.acceptFork(request.requestID, parent.id) }
  await expect(apply()).rejects.toThrow('distinct fork')
  backend.requestFork = async request => { backend.acceptFork(request.requestID, child.id) }
  await expect(apply()).rejects.toThrow('verify')
  child.time.created = Date.now() + 1000
  child.fork.sessionID = 'ses_other'
  await expect(apply()).rejects.toThrow('verify')
  expect(move).not.toHaveBeenCalled()
})

test('a fork failure allows cleanup of the unused worktree', async () => {
  const { apply, fork, retain } = await fixture()
  fork.mockRejectedValueOnce(new Error('fork rejected'))
  await expect(apply()).rejects.toThrow('could not fork')
  expect(retain).not.toHaveBeenCalled()
})

test('an uncertain move protects the worktree even if the reply fails', async () => {
  const { apply, move, retain } = await fixture()
  move.mockRejectedValueOnce(new Error('lost reply'))
  await expect(apply()).rejects.toThrow('lost reply')
  expect(retain).toHaveBeenCalledTimes(1)
})

test('a failed or misdirected move never authorizes editing', async () => {
  const { apply, child, move } = await fixture()
  move.mockImplementation(async () => { child.location = { directory: '/another' } })
  await expect(apply()).rejects.toThrow('could not confirm')
})

test('never apply to a busy session or after the source changed during the move', async () => {
  const { apply, child, parent, fork, move } = await fixture()
  parent.time.busy = 10
  await expect(apply()).rejects.toThrow('busy')
  expect(fork).not.toHaveBeenCalled()
  parent.time.idle = 11
  move.mockImplementation(async ({ directory }) => {
    child.location = { directory }
    parent.time.updated++
  })
  await expect(apply()).rejects.toThrow('original session changed')
})

test('cancellation ignores late replies and OpenCode 1 never uses a 2.x connection', async () => {
  const { apply, backend, child, controller, directory, target, move } = await fixture()
  backend.requestFork = async request => { controller.abort(); backend.acceptFork(request.requestID, child.id) }
  await expect(apply()).rejects.toThrow()
  expect(move).not.toHaveBeenCalled()
  const legacy = new Backend({ app: { version: '1.19.6' }, location: { directory }, async capture() { throw new Error('unexpected') } }, {})
  await expect(legacy.forkForFix('ses_parent', target, AbortSignal.timeout(1000), 'run')).rejects.toThrow('issue_export')
  await legacy.close()
})
