import { z } from 'zod'
import { Backend } from './backend.js'
import { runCommand } from './commands.js'
import { notifyDevEcoUpdate } from './update-notice.js'
import { parseArgs } from '../../hooks/lib/args.js'
import { updateNoticeDue, type UpdateNoticeState } from '../../shared/update-notice.js'
import { PromptCapture } from '../../shared/prompt-capture.js'
import { registerPromptCapture } from './prompt-capture.js'
import { record } from './collect.js'
import { RequestCapture } from './request-capture.js'
import { getNativeTraceContext } from './native-request-context.js'
import type { HostHooks, HostPlugin } from './host.js'

const optionsSchema = z.object({
  python: z.string().optional(), trajvizSource: z.string().min(1).optional(),
  cacheRoot: z.string().min(1).optional(), dashboardPort: z.number().int().min(1).max(65535).optional(),
}).strict()

/** Legacy function-based DevEco Code plugin. Loading it performs no model calls. */
const plugin: HostPlugin = async (ctx, rawOptions = {}) => {
  const options = optionsSchema.parse(rawOptions)
  const backend = new Backend(ctx.client, ctx.directory, options)
  const capture = new PromptCapture({ adapter: 'deveco', bridge: backend.runtime.bridge,
    python: () => backend.runtime.telemetryPython() })
  const prompt = registerPromptCapture(capture)
  const requests = new RequestCapture({ directory: ctx.directory, resolveContext: getNativeTraceContext })
  let disposed = false
  let noticeCheck: UpdateNoticeState | undefined
  const noticeLifetime = new AbortController()
  const jobs = new Set<Promise<unknown>>()
  const hooks: HostHooks = {
    ...prompt.hooks,
    async config(config) { await requests.configure(config) },
    async 'chat.headers'(input, output) { await requests.headers(input, output) },
    tool: {
      obs: {
        description: 'Inspect the current DevEco Code session using TrajViz. Read-only diagnostics and a local browser dashboard; no extra model calls. Use command "help" for options.',
        args: { command: z.string().max(8192).optional().describe('overview, dashboard, issues, health, agents, context, timeline, view, brief, json, sessions, doctor, update --check, or help') },
        async execute(args, context) {
          if (disposed) return 'TrajViz Obs is unloading. Restart DevEco Code.'
          const command = typeof args.command === 'string' ? args.command : ''
          const task = runCommand(backend, context.sessionID, command, context.abort)
          jobs.add(task)
          try {
            const text = await task
            const now = Date.now()
            if (!disposed && !context.abort?.aborted && updateNoticeDue(noticeCheck, now) && ['overview', 'dashboard', 'help'].includes(parseArgs(command).sub)) {
              noticeCheck = { checkedAt: now }
              void notifyDevEcoUpdate(ctx.client, ctx.directory, backend.runtime.cache, noticeLifetime.signal).catch(() => {})
            }
            return Buffer.byteLength(text) <= 65536 ? text : text.slice(0, 16000) + '\nOutput preview truncated. Open the local dashboard or use a smaller view limit.'
          } catch (error) {
            return `obs: ${error instanceof Error ? error.message : String(error)}`
          } finally { jobs.delete(task) }
        },
      },
    },
    async event(input) {
      if (disposed) return
      const event = record(input.event)
      const type = typeof event.type === 'string' ? event.type : ''
      if (/^(?:message\.|session\.|tool\.)/.test(type)) backend.changed()
    },
    async dispose() {
      if (disposed) return
      disposed = true
      noticeLifetime.abort()
      await Promise.allSettled([prompt.close(), requests.close(), backend.close()])
      await Promise.allSettled(jobs)
    },
  }
  return hooks
}

export default plugin
