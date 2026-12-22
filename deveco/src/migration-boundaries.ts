/** The host chooses which completed foreground delegations constitute migration phases. */
import { realpath } from 'node:fs/promises'
import { z } from 'zod'
import { record } from './collect'
import type { HostClient, HostHooks, HostResponse, HostToolContext } from './host'
import type { Phase } from './migration-checkpoint'

const agent = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,79}$/)
export const automatic = z.object({
  preflight: agent.optional(), implementation: agent.optional(), review: agent.optional()
}).strict().refine(mapping => {
  const agents = Object.values(mapping).filter(Boolean)
  return agents.length > 0 && new Set(agents).size === agents.length
}, 'Map at least one phase, and use a distinct agent for each phase')

const id = z.string().regex(/^[A-Za-z0-9_-]{1,256}$/)
const task = z.object({ tool: z.literal('task'), sessionID: id, callID: id })
const delegation = z.object({
  subagent_type: agent, run_in_background: z.literal(false).optional(), background: z.literal(false).optional()
})
const ok = <T>(r: HostResponse<T>) => r.error === undefined && (!r.response || r.response.ok) ? r.data : undefined

function identity(metadata: Record<string, unknown>, key: 'parentSession' | 'session') {
  const a = metadata[key + 'Id'], b = metadata[key + 'ID']
  if (a !== undefined && b !== undefined && a !== b) return
  return id.safeParse(a ?? b).data
}

async function finished(client: HostClient, root: string, parent: string, child: string,
  role: string, start: number, signal: AbortSignal) {
  const options = (session: string) => ({
    path: { id: session }, query: { directory: root }, signal, throwOnError: true
  })
  const [p, c] = await Promise.all([client.session.get(options(parent)), client.session.get(options(child))])
  const source = ok(p), session = ok(c)
  if (source?.id !== parent || session?.id !== child || session.parentID !== parent ||
      session.fork || session.forkedFrom || session.forkedFromID) return false
  for (const info of [source, session]) {
    if (typeof info.directory !== 'string' || await realpath(info.directory) !== root) return false
  }
  const rows = ok(await client.session.messages({ ...options(child), query: { directory: root, limit: 1 } }))
  const last = record(record(rows?.at(-1)).info)
  const completed = record(last.time).completed
  return last.sessionID === child && last.role === 'assistant' && last.agent === role &&
    last.finish === 'stop' && !last.error && typeof completed === 'number' &&
    completed >= start && completed <= Date.now()
}

type Summary = {
  phase: Phase, status: string, issues: readonly string[], target_api: number | null,
  precheck: 'not_run' | { reason: string, uncovered: number },
  tests: 'not_run' | { status: string }
}

// Only host-derived fields enter the next parent request. The full receipt reference
// lives in the native task metadata, outside the sub-agent's free-form answer.
function feedback(value: Summary) {
  const facts = [value.status, ...value.issues]
  if (value.target_api) facts.push('target API ' + value.target_api)
  if (value.precheck !== 'not_run') {
    facts.push(value.precheck.reason)
    if (value.precheck.uncovered) facts.push(value.precheck.uncovered + ' paths uncovered')
  }
  if (value.tests !== 'not_run') facts.push('tests ' + value.tests.status)
  return '[Migration check · ' + value.phase + '] ' + facts.join(', ') + '. Final approval pending.'
}

export function boundaries(client: HostClient, root: string, mapping: z.infer<typeof automatic>,
  check: (phase: Phase, ctx: HostToolContext) => Promise<Summary>): HostHooks {
  const roles = new Map(Object.entries(mapping).map(([phase, name]) => [name, phase as Phase]))
  const active = new Map<string, { start: number, role: string, phase: Phase }>()
  const lifetime = new AbortController()
  return {
    async 'tool.execute.before'(input, output) {
      if (lifetime.signal.aborted) return
      const call = task.safeParse(input).data
      if (!call) return
      const key = call.sessionID + '/' + call.callID
      active.delete(key)
      const args = delegation.safeParse(output.args).data
      const phase = args && roles.get(args.subagent_type)
      if (!args || !phase) return
      // A cancelled task may never emit an after hook.
      if (active.size >= 256) active.delete(active.keys().next().value!)
      active.set(key, { start: Date.now(), role: args.subagent_type, phase })
    },
    async 'tool.execute.after'(input, output) {
      const call = task.safeParse(input).data
      if (!call) return
      const key = call.sessionID + '/' + call.callID
      const match = active.get(key)
      active.delete(key)
      if (!match || delegation.safeParse(input.args).data?.subagent_type !== match.role ||
          typeof output.output !== 'string' || output.error) return
      const meta = record(output.metadata)
      const child = identity(meta, 'session')
      if (!child || child === call.sessionID || identity(meta, 'parentSession') !== call.sessionID ||
          meta.cancelled || meta.error || meta.background) return
      try {
        const signal = AbortSignal.any([lifetime.signal, AbortSignal.timeout(5000)])
        if (!await finished(client, root, call.sessionID, child, match.role, match.start, signal)) return
        signal.throwIfAborted()
        const receipt = await check(match.phase, { ...call, directory: root, abort: lifetime.signal })
        output.metadata = { ...meta, trajvizMigration: receipt }
        output.output += '\n\n' + feedback(receipt)
      } catch {
        // Do not replace a legitimate task result with a hook error or a stale pass.
        if (!lifetime.signal.aborted) {
          output.metadata = { ...meta, trajvizMigration: {
            phase: match.phase, status: 'incomplete', final_gate: 'pending', issues: ['verification_unavailable']
          } }
          output.output += '\n\n[Migration check · ' + match.phase + '] Verification unavailable. Final approval pending.'
        }
      }
    },
    async dispose() {
      lifetime.abort()
      active.clear()
    }
  }
}
