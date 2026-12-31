import type { Message as DesktopMessage } from '@opencode-ai/sdk'
import type { AssistantMessage, Message, OpencodeClient, Part, Session, ToolPart } from '@opencode-ai/sdk/v2'
import { realpath } from 'node:fs/promises'
import path from 'node:path'
import { record, validateSource, type NativeSource } from '../collect.js'

type SessionInfo = Pick<Session, 'id' | 'parentID' | 'workspaceID' | 'projectID' | 'directory' | 'version' | 'model'>
type Row = { info: Message | DesktopMessage; parts: Part[] }
type TaskReferences = Map<string, Record<string, unknown>[]>
// Both 1.x SDKs return the same records, but have different request builders.
// Keep the connection, directory and authentication provided by the host.
type ReadResult<T> = Promise<{ data?: T; response: Response }>
type History = {
  project(): Promise<string | undefined>
  worktree?(projectID: string): Promise<string | undefined>
  get(id: string): ReadResult<SessionInfo>
  page(id: string, limit: number, before?: string): ReadResult<Row[]>
}
const validID = (value: unknown): value is string => typeof value === 'string' && /^[\w-]{1,256}$/.test(value)
const canonical = (directory: string) => realpath(directory).catch(() => path.resolve(directory))

// Keep the error message without copying the HTTP response body or headers into exports.
function failure(error: NonNullable<AssistantMessage['error']>) {
  const message = error.data?.message
  return { type: error.name, message: typeof message === 'string' && message ? message : error.name }
}

function tool(part: ToolPart, children: TaskReferences) {
  const state = part.state
  const clock = 'time' in state ? state.time : undefined
  const metadata = { ...('metadata' in state ? state.metadata : {}) }
  // Preserve the 1.x reference as sessionId. The bridge treats sessionID as
  // a spawn link, so publish it only after the host confirms the parent.
  if (['task', 'subagent', 'agent'].includes(part.tool.toLowerCase())) {
    const { sessionId, sessionID, parentSessionId } = metadata
    const id = sessionId ?? sessionID
    delete metadata.sessionID
    if (sessionId === undefined && sessionID !== undefined) metadata.sessionId = sessionID
    if (validID(id) && (sessionId === undefined || sessionID === undefined || sessionId === sessionID)
      && (parentSessionId === undefined || parentSessionId === part.sessionID)) {
      const calls = children.get(id) ?? []
      calls.push(metadata)
      children.set(id, calls)
    }
  }
  return { ...part, name: part.tool, state: { ...state, metadata },
    time: { ran: clock?.start, completed: clock && 'end' in clock ? clock.end : undefined } }
}

export const DESKTOP_RESULT = 'Display only this latest result verbatim. Do not repeat earlier results or use tools.\n\n'
const OLD_DESKTOP_RESULT = 'Display only the following result verbatim, without using tools.\n\n'

/** Map the legacy info/parts records onto the bridge's flat message schema.
 * Clocks are already milliseconds. The five token components are disjoint. */
function messages(rows: Row[], children: TaskReferences) {
  const compactions = new Map<string, string>()
  return rows.map(({ info, parts }): Record<string, unknown> => {
    if (info.role === 'user') {
      const marker = parts.find(p => p.type === 'compaction')
      if (marker) compactions.set(info.id, marker.auto ? 'auto' : 'manual')
      const text = parts.flatMap(p => {
        if (p.type === 'text' && !p.ignored && !p.synthetic) return [p.text]
        if (p.type === 'file') return ['[Attached ' + (p.filename || p.mime) + ']']
        if (p.type === 'subtask') return [p.prompt]
        return []
      }).join('\n')
      // Inspecting a session twice isn't a repeated task prompt. Require Obs's
      // generated companion part, and keep the billed assistant turn intact.
      const inspection = /^\/obs(?:\s|$)/.test(text) && parts.some(p => p.type === 'text' && p.synthetic &&
        (p.text.startsWith(DESKTOP_RESULT) || p.text.startsWith(OLD_DESKTOP_RESULT)))
      const synthetic = marker || inspection || parts.length > 0 && parts.every(p => p.type === 'text' && (p.synthetic || p.ignored))
      return { ...info, type: synthetic ? 'synthetic' : 'user', text, content: parts,
        model: { ...info.model, id: info.model?.modelID } }
    }
    const reason = info.summary && compactions.get(info.parentID)
    const model = { id: info.modelID, providerID: info.providerID, variant: 'variant' in info ? info.variant : undefined }
    const error = info.error && failure(info.error)
    const content = parts.map(p => {
      if (p.type === 'tool') return tool(p, children)
      if (p.type === 'retry') return { ...p, error: failure(p.error) }
      return p
    })
    const message = { ...info, model, error, content }
    if (!reason) return { ...message, type: 'assistant' }
    // Only a successful, finished summary actually resets the context.
    const summary = parts.flatMap(p => p.type === 'text' ? [p.text.trim()] : []).filter(Boolean).join('\n\n')
    return { ...message, type: 'compaction', reason, summary,
      status: error ? 'failed' : info.finish ? 'completed' : 'running' }
  })
}

export function captureSession(client: Pick<OpencodeClient, 'project' | 'session'>, sessionID: string, directory: string, signal?: AbortSignal) {
  const options = { signal, throwOnError: false }
  return readHistory({
    project: async () => (await client.project.current({ directory }, options)).data?.id,
    get: id => client.session.get({ directory, sessionID: id }, options),
    page: (id, limit, before) => client.session.messages({ directory, sessionID: id, limit, before }, options),
  }, sessionID, directory, signal)
}

export async function readHistory(history: History, sessionID: string, directory: string, signal?: AbortSignal): Promise<NativeSource> {
  if (!validID(sessionID) || !directory || directory.includes('\0')) throw new Error('Invalid OpenCode session selection.')
  signal?.throwIfAborted()
  const projectID = await history.project()
  signal?.throwIfAborted()
  if (!projectID) throw new Error('Could not verify the current OpenCode project.')
  const root = await canonical(directory)
  // A reference in another branch may be encountered before the actual spawn.
  // Bound host lookups independently of the sessions accepted into the tree.
  const sessions = new Map<string, SessionInfo | null>()
  const seen = new Set<string>()
  let bytes = 0
  const account = (value: unknown) => {
    bytes += Buffer.byteLength(JSON.stringify(value))
    if (bytes > 32 * 1024 * 1024) throw new Error('OpenCode session family exceeds 32 MiB.')
  }
  async function read(id: string, parent?: SessionInfo, depth = 0): Promise<(NativeSource & {host_version: string}) | undefined> {
    signal?.throwIfAborted()
    if (seen.has(id)) return
    if (depth > 32) throw new Error('OpenCode session nesting exceeds the supported depth.')
    let session = sessions.get(id)
    if (session === null) return
    if (session === undefined) {
      if (sessions.size >= 64) throw new Error('OpenCode session family exceeds 64 sessions.')
      const result = await history.get(id)
      signal?.throwIfAborted()
      if (parent && result.response?.status === 404) {
        sessions.set(id, null)
        return
      }
      session = result.data
      if (!session || session.id !== id) throw new Error('OpenCode did not return the requested session.')
      account(session)
      sessions.set(id, session)
    }
    const raw = record(session)
    if (parent && (session.parentID !== parent.id || session.workspaceID !== parent.workspaceID ||
      raw.fork || raw.forkedFrom || raw.forkedFromID)) return
    if (!session.directory || path.relative(root, await canonical(session.directory))) {
      if (parent) return
      throw new Error('OpenCode session belongs to another project or directory.')
    }
    if (session.projectID !== (parent?.projectID ?? projectID)) {
      if (parent) return
      // Desktop 1 can report "global" for a Git session created in the terminal.
      // Require an independent, exact worktree match before reading any messages.
      const worktree = projectID === 'global' && validID(session.projectID)
        ? await history.worktree?.(session.projectID) : undefined
      signal?.throwIfAborted()
      if (!worktree || !path.isAbsolute(worktree) || path.relative(root, await realpath(worktree))) {
        throw new Error('OpenCode session belongs to another project or directory.')
      }
    }
    seen.add(id)
    // Pages arrive newest first, with each page internally in chronological order.
    const pages: Row[][] = [], ids = new Set<string>(), cursors = new Set<string>()
    let before: string | undefined
    do {
      signal?.throwIfAborted()
      const page = await history.page(id, 200, before)
      signal?.throwIfAborted()
      if (parent && page.response?.status === 404) {
        sessions.set(id, null)
        return
      }
      if (!Array.isArray(page.data)) throw new Error('OpenCode did not return the requested message history.')
      account(page.data)
      for (const row of page.data) {
        const info = row?.info
        if (!validID(info?.id) || ids.has(info.id) || info.sessionID !== id || !['assistant', 'user'].includes(info.role)
          || !Array.isArray(row.parts) || row.parts.some(p => !p || p.sessionID !== id || p.messageID !== info.id)) {
          throw new Error('Invalid or inconsistent OpenCode message history.')
        }
        ids.add(info.id)
        if (ids.size > 200_000) throw new Error('OpenCode session exceeds 200,000 messages.')
      }
      pages.push(page.data)
      before = page.response.headers.get('X-Next-Cursor') || undefined
      if (before && (cursors.has(before) || !page.data.length)) throw new Error('OpenCode returned an invalid message cursor.')
      if (before) cursors.add(before)
    } while (before)
    const references: TaskReferences = new Map()
    const records = messages(pages.reverse().flat(), references)
    const children: NativeSource[] = []
    for (const [childID, calls] of references) {
      const child = await read(childID, session, depth + 1)
      if (!child) continue
      children.push(child)
      for (const metadata of calls) metadata.sessionID = childID
    }
    const model = session.model ?? records.findLast(m => m.type === 'assistant' || m.type === 'user')?.model
    return { source_format: 'opencode_v2', schema_version: 1, host_version: session.version,
      directory: session.directory, session: { ...session, location: { directory: session.directory }, model }, messages: records, children }
  }
  const source = await read(sessionID)
  signal?.throwIfAborted()
  // Missing children still need the warning normally inferred by the bridge.
  const warnings = [...sessions].flatMap(([id, info]) => info ? [] : [`Subagent ${id} was referenced but its messages were unavailable.`])
  return validateSource(warnings.length ? { ...source, warnings } : source)
}
