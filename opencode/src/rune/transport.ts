import type { CommandResult, JobPoll, RunInput } from '../rpc.js'
import type { LocalUpdatePoll, LocalUpdateResult } from '../shared/local-update.js'
import { record } from '../collect.js'
import { cleanupReview, fixReview } from '../fix-review.js'
import { parseArgs } from '../shared/args.js'
import { clean, display, localQuestion, localSummary } from '../update-review.js'
import { privateRetry } from '../tui-model.js'
import type { ReviewOptions } from './dialogs.js'

export type Origin = Pick<Session, 'id' | 'directory' | 'serverId'>
export const keyFor = (s: Origin) => JSON.stringify([s.serverId, s.directory, s.id])

export async function rpc<T>(server: ServerService, origin: Origin, method: string, input: object, signal?: AbortSignal): Promise<T> {
  // A first command can precede plugin registration. Only retry an explicit
  // unavailable reply, never a lost acknowledgement of a mutating request.
  for (let attempt = 0; ; attempt++) {
    signal?.throwIfAborted()
    const res = await server.RpcAsync<{ output?: T; message?: string; type?: string }>('trajviz-obs', method, input,
      { server: origin.serverId, directory: origin.directory, timeout: method === 'snapshot' ? 300 : 60 })
    signal?.throwIfAborted()
    if (res.ok && res.json?.output !== undefined) return res.json.output
    if (res.json?.type !== 'rpc.unavailable' || attempt >= 6) {
      throw new Error(res.json?.message || res.error || 'OpenCode could not reach the TrajViz Obs server. Check the plugin and reload it.')
    }
    await task.wait(0.25 * (attempt + 1))
  }
}

export type Job = {
  origin: Origin
  runID: string
  signal: AbortSignal
  mutating?: boolean
  awaitingConfirm?: boolean
  current(): boolean
  progress(text: string): void
  confirm(title: string, message: string, label: string, opts?: ReviewOptions): Promise<boolean>
  forking: boolean
}

async function approve(job: Job, title: string, body: string, label: string, opts?: ReviewOptions) {
  const current = () => !job.signal.aborted && job.current()
  if (!current()) return false
  job.awaitingConfirm = true
  try {
    return (opts ? await job.confirm(title, body, label, opts) : await job.confirm(title, body, label)) && current()
  } finally {
    job.awaitingConfirm = false
  }
}

// Watch can refresh hundreds of times in one session. Read the snapshot
// directly so these requests never consume the server's retained command IDs.
export async function refreshLive(server: ServerService, job: Job): Promise<CommandResult> {
  const { origin, runID, signal } = job
  signal.throwIfAborted()
  const type = 'rpc.trajviz-obs.progress'
  const listener = server.OnEvent<unknown>(type, { server: origin.serverId }).Connect(event => {
    if (event.type !== type || event.serverId !== origin.serverId ||
        (event.directory && event.directory !== origin.directory) || signal.aborted || !job.current()) return
    const payload = record(event.data)
    const { runID: id, text } = payload.runID == null ? record(payload.data) : payload
    if (id === runID && typeof text === 'string') job.progress(display(text))
  })
  // RpcAsync doesn't accept an AbortSignal. Release the pane immediately
  // even when the connection drops before the server acknowledges cancel.
  let cancel!: () => void
  const stopped = new Promise<never>((_, reject) => {
    cancel = () => {
      reject(signal.reason)
      void rpc(server, origin, 'cancel', { runID }).catch(() => {})
    }
    signal.addEventListener('abort', cancel, { once: true })
  })
  try {
    const read = rpc<NonNullable<CommandResult['snapshot']>>(server, origin, 'snapshot',
      { sessionID: origin.id, progressID: runID }, signal)
    return { text: '', snapshot: await Promise.race([read, stopped]) }
  } finally {
    listener.Disconnect()
    signal.removeEventListener('abort', cancel)
  }
}

export async function execute(server: ServerService, job: Job, input: RunInput): Promise<CommandResult> {
  const { origin, runID, signal } = job
  const call = <T>(method: string, payload: object) => rpc<T>(server, origin, method, payload, signal)
  const cancel = () => { void rpc(server, origin, 'cancel', { runID }).catch(() => {}) }
  const dispatch = async (request: RunInput): Promise<CommandResult> => {
    const { sub, flags } = parseArgs(request.args)
    job.forking = sub === 'auto_fix' && !!flags.apply
    await call('start', request)
    for (let attempt = 0; ; attempt++) {
      const poll = await call<JobPoll>('poll', { sessionID: origin.id, runID,
        ...(request.confirmationID ? { confirmationID: request.confirmationID } : {}) })
      if (poll.state === 'finished') return poll.result
      if (poll.state === 'expired') throw new Error('The result expired or OpenCode restarted. Run the command again.')
      if (poll.progress) job.progress(poll.progress)
      await task.wait(attempt < 4 ? 0.12 : 0.65)
    }
  }
  signal.addEventListener('abort', cancel, { once: true })
  try {
    // Retry text is private. It must never enter the server's poll cache.
    if (privateRetry(input.args)) return await call<CommandResult>('run', input)
    const first = await dispatch(input)
    const fix = fixReview(input, first)
    if (fix) {
      if (await approve(job, fix.question.title, fix.question.message, 'Apply fix')) return await dispatch(fix.apply)
      return { text: 'Cancelled. No fix was applied.' }
    }
    const cleanup = cleanupReview(input, first)
    if (cleanup) {
      if (await approve(job, cleanup.question.title, cleanup.question.message, 'Remove copy', { danger: true })) {
        return await dispatch(cleanup.remove)
      }
      return { text: 'Cancelled. Detached copy was not removed.' }
    }
    if (!first.confirmation) return first
    const { title, message, id, kind, confirmLabel } = first.confirmation
    const label = confirmLabel ?? (kind === 'install' ? 'Install' : kind === 'cleanup' ? 'Remove copy' : 'Run')
    if (await approve(job, title, message, label, kind === 'cleanup' ? { danger: true } : undefined)) {
      return await dispatch({ ...input, confirmationID: id })
    }
    if (!signal.aborted) cancel()
    return {
      text: kind === 'install' ? 'Cancelled. Dashboard extra was not installed.'
        : kind === 'cleanup' ? 'Cancelled. Detached copy was not removed.'
          : 'Cancelled. No model call was made.',
    }
  } catch (error) {
    if (!signal.aborted) cancel()
    throw error
  } finally {
    signal.removeEventListener('abort', cancel)
    job.forking = false
  }
}

type Installed = { id: string; source: { type: string; path?: string; version?: string } }
export async function update(ctx: WindowContext, job: Job, check: boolean): Promise<string> {
  const { origin, signal, runID } = job
  const server = ctx.GetService('Server')
  const options = { directory: origin.directory, server: origin.serverId }
  const sourceOf = async () => {
    const installed = await server.RequestAsync<{ data: Installed[] }>('GET', '/api/plugin', undefined, options)
    signal.throwIfAborted()
    const entries = installed.json?.data?.filter(row => row.id === 'trajviz-obs')
    if (!installed.ok || entries?.length !== 1) throw new Error('Cannot verify this plugin installation. Check Settings → Extensions → Plugins.')
    return entries[0]!.source
  }
  const idle = async () => {
    const active = await server.RequestAsync<{ data: Record<string, unknown> }>('GET', '/api/session/active', undefined, options)
    signal.throwIfAborted()
    if (!active.ok || !active.json?.data) throw new Error('Cannot verify whether this server is idle.')
    if (Object.keys(active.json.data).length) throw new Error('Finish active tasks on this server before updating.')
  }
  const summary = async (result: LocalUpdateResult) => {
    let status: { version: string; loadedAt: number } | undefined
    try { status = await rpc(server, origin, 'localUpdateStatus', {}, signal) }
    catch { signal.throwIfAborted() }
    return localSummary(result, status).text + (result.state === 'updated' ? '\nApprove the updated GUI if prompted.' : '')
  }
  const source = await sourceOf()
  // Only bundled extensions may call Plugins.CheckUpdatesAsync and UpdateAsync.
  if (source.type === 'package') {
    const version = source.version ? ' · ' + clean(source.version) : ''
    return 'OpenCode package' + version + '\nCheck and update this package in Settings → Extensions → Plugins or run /obs update in the terminal.'
  }
  if (source.type !== 'local' || !source.path) throw new Error('This installation is managed outside OpenCode.')
  const sourcePath = source.path
  const reviewed = await rpc<LocalUpdateResult>(server, origin, 'localUpdateCheck', { sourcePath }, signal)
  if (check || reviewed.state !== 'available') return summary(reviewed)
  const plan = reviewed.plan
  if (!plan) throw new Error('No local update plan was returned. Run /obs update --check again.')
  await idle()
  const question = localQuestion(plan, clean(origin.serverId), origin.directory)
  if (!await approve(job, question.title, question.message, 'Update')) return 'Cancelled. No changes made.'
  await idle()
  const now = await sourceOf()
  if (now.type !== 'local' || now.path !== sourcePath || !job.current()) throw new Error('The installation changed. Check it again.')
  job.progress('Updating the shared checkout. Wait for the build to finish before restarting…')
  // Acknowledgements can be lost during reload. Never dispatch an apply twice.
  try { await rpc(server, origin, 'localUpdateStart', { sourcePath, token: plan.token, runID }, signal) }
  catch { signal.throwIfAborted() }
  for (;;) {
    await task.wait(0.6)
    const poll = await rpc<LocalUpdatePoll>(server, origin, 'localUpdatePoll', { sourcePath, runID }, signal)
    if (poll.state === 'expired') return 'The update could not be verified. Run /obs update --check before retrying.'
    if (poll.state === 'finished') return summary(poll.result)
    if (poll.progress) job.progress(display(poll.progress))
  }
}
