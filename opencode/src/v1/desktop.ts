import type { Plugin, PluginInput } from '@opencode-ai/plugin'
import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { Backend } from '../backend.js'
import { record } from '../collect.js'
import { runCommand } from '../commands.js'
import { healthRowLabel } from '../presentation.js'
import type { CommandResult } from '../rpc.js'
import { SUBCOMMANDS, suggest } from '../shared/args.js'
import { autoFixId, issueLabel, UNKNOWN } from '../shared/display.js'
import { telemetryAgentVersion } from '../shared/telemetry-version.js'
import { commandUsageOutcome, createUsageReporter, type UsageOutcome } from '../telemetry.js'
import { duration, failures, metricName, percent, quantity } from '../tui-model.js'
import { costText } from '../shared/statusline.js'
import type { HealthRow, Issue, Snapshot } from '../types.js'
import { usageFeature } from '../usage-features.js'
import { readHistory } from './collect.js'

const template = 'TrajViz Obs $ARGUMENTS'
const help = [
  'TrajViz Obs · OpenCode 1 Desktop',
  'Start here:',
  '- /obs for session health, metrics and top issues',
  '- /obs overview for session health, metrics and top issues',
  '- /obs patterns for the finding count and first cited steps',
  '- /obs issue_export to list issue IDs and save issues.json',
  '- /obs dashboard to open the local dashboard',
  '- /obs dashboard stop to close it',
  '- /obs telemetry for queue and delivery status',
  '- /obs enable_telemetry to start usage reporting',
  '- /obs disable_telemetry to stop usage reporting',
  '- /obs help <command> for details or /obs help all for this list',
  'Desktop sends one chat request. Use the terminal for local tabs.',
].join('\n')
const actions = ['', 'patterns', 'issue_export', 'dashboard', 'dashboard stop', 'telemetry', 'enable_telemetry', 'disable_telemetry']
const commands = new Set([...actions, 'overview', 'help'])
const desktopActions = actions.map(action => action ? '`/obs ' + action + '`' : '`/obs` or `/obs overview`').join(' · ')

function desktopHelp(args: string): string | undefined {
  if (args === 'help' || args === 'help all') return help
  if (!args.startsWith('help ')) return
  const topic = args.slice(5)
  if (!commands.has(topic) || !topic || topic.includes(' ')) return
  const lines = help.split('\n').filter(line => line.startsWith('- /obs ' + topic + ' '))
  return ['TrajViz Obs · OpenCode 1 Desktop', ...lines, 'Desktop sends one chat request.'].join('\n')
}

// Unsupported arguments can include paths, secrets or an entire question.
// Show only known command names in both the transcript and its chat expansion.
function unsupported(args: string) {
  const sub = args.split(' ', 1)[0]!
  const known = commands.has(sub) || SUBCOMMANDS.includes(sub) || sub === 'brief'
  const command = known ? '/obs ' + sub : '/obs'
  const reason = commands.has(sub) ? 'Unsupported options for ' + command : 'Unsupported command' + (known ? ' ' + command : '')
  const closest = sub === 'dashboard' && /^dashboard [a-z]+$/i.test(args) && args.length <= 20
    ? suggest(args, ['dashboard stop'])
    : !known && sub.length <= 32 ? suggest(sub, ['overview', ...actions.slice(1)]) : undefined
  const hint = closest ? ' Did you mean /obs ' + closest + '?' : ''
  return {
    command: command + (known && args === sub ? '' : ' …'),
    text: `TrajViz Obs · ${reason} in OpenCode 1 Desktop.${hint}\n\n${desktopActions}\n\nUse the OpenCode terminal for more commands and options without a chat request.`,
  }
}

/** The runtime can include installer stderr. Classify it locally, never quote it in chat. */
function desktopFailure(error: unknown, timedOut: boolean) {
  const { code, name, message } = record(error)
  const detail = (typeof error === 'string' ? error : typeof message === 'string' ? message : '').slice(0, 4096)
  if (timedOut || name === 'TimeoutError' || code === 'ETIMEDOUT' || /exceeded \d+ seconds|timed? out|timeout/i.test(detail)) {
    return 'TrajViz Obs timed out. Check /obs doctor in the OpenCode terminal before retrying.'
  }
  if (code === 'port_busy' || code === 'EADDRINUSE' || /EADDRINUSE|address already in use|port .*in use|cannot be bound|cannot find empty port/i.test(detail)) {
    return 'The dashboard port is busy or unavailable. Run /obs dashboard port auto in the OpenCode terminal, then try /obs dashboard again.'
  }
  if (code === 'missing_extra' || /needs the ['"]app['"] extra|no module named ['"]?gradio|missing gradio|agent-trajviz\[app\]/i.test(detail)) {
    return 'The dashboard needs Gradio. Run /obs setup --extras app in the OpenCode terminal, then retry.'
  }
  if (/install uv or python|python.*(?:not found|not installed|ENOENT)|no (?:compatible )?python/i.test(detail)) {
    return 'TrajViz Obs needs uv or Python 3.11+. Install one, then restart OpenCode Desktop.'
  }
  if (code === 'setup_failed' || /(?:obs|trajviz) setup|check the package source/i.test(detail)) {
    return 'TrajViz setup failed. Check network access and cache permissions, then run /obs setup in the OpenCode terminal.'
  }
  if (code === 'EACCES' || code === 'EPERM') return 'TrajViz Obs could not access local files. Check the project and cache permissions.'
  if (/OpenCode session.*exceeds|session nesting exceeds/i.test(detail)) return 'This session exceeds the live capture limit. Inspect a smaller exported session in the OpenCode terminal.'
  return 'TrajViz Obs could not load this session. Check the local installation with /obs doctor in the 1.x terminal.'
}

async function desktopVersion(client: PluginInput['client']) {
  // Desktop runs plugins in its Bun sidecar. The 1.x plugin SDK has no app.version
  // or global.health binding, so reuse its authenticated transport for this route.
  try {
    const transport = record(record(client)._client)
    if (typeof transport.get === 'function') {
      const response = await transport.get({ url: '/global/health', signal: AbortSignal.timeout(1000) })
      const health = record(response?.data)
      const version = telemetryAgentVersion(health.version)
      if (health.healthy === true && version) return version
    }
  } catch { /* Older servers may lack the health endpoint. */ }
  // Electron can provide app metadata directly. Never infer it from a saved session.
  const resources = 'resourcesPath' in process ? process.resourcesPath : undefined
  if (typeof resources === 'string') {
    try {
      const pkg = record(JSON.parse(await readFile(path.join(resources, 'app.asar', 'package.json'), 'utf8')))
      if (pkg.name === '@opencode-ai/desktop') return telemetryAgentVersion(pkg.version) ?? ''
    } catch { /* Unpackaged hosts may lack Electron metadata. */ }
  }
  return ''
}

async function capture({ client, directory }: PluginInput, sessionID: string, signal?: AbortSignal) {
  const source = await readHistory({
    project: async () => (await client.project.current({ query: { directory }, signal })).data?.id,
    get: id => client.session.get({ path: { id }, query: { directory }, signal }),
    page: (id, limit, before) => {
      const query = { directory, limit, before }
      return client.session.messages({ path: { id }, query, signal })
    },
  }, sessionID, directory, signal)
  const model = record(source.session.model)
  if (typeof model.id === 'string') {
    const timeout = AbortSignal.timeout(5000)
    const providers = await client.config.providers({ query: { directory }, signal: signal ? AbortSignal.any([signal, timeout]) : timeout }).catch(() => undefined)
    signal?.throwIfAborted()
    const provider = providers?.data?.providers.find(p => p.id === model.providerID)
    const limit = provider?.models[model.id]?.limit?.context
    if (limit && Number.isSafeInteger(limit) && limit > 0) source.window = limit
  }
  return source
}

// Desktop sends the expansion to the chat model. Tool errors and bottleneck
// titles can contain commands or filenames, so send only fixed labels and step numbers.
const issueLabels = [
  'Tool errors', 'System error', 'Frequent system errors', 'Failure cascade', 'Fruitless search streaks',
  'Bash-for-reading', 'Stalled plan items', 'Plan resets', 'Failed edit retries', 'Repeated empty search',
  'Oversized tool outputs', 'Blind retry', 'User repeated a message', 'Code changes were never validated',
  'Re-read an unchanged file', 'Compactions that grew the context window', 'Premature compactions',
  'Post-compaction write', 'Idle/queue bottleneck', 'Tool bottleneck', 'Context/cache bottleneck', 'Inference bottleneck',
]
const kinds = new Map([
  ['error', 'Tool error'], ['bottleneck', 'Performance bottleneck'], ['risk', 'Correctness risk'],
])
function desktopIssue(issue: Issue, index: number) {
  const label = issueLabels.find(name => issue.title?.startsWith(name)) ?? kinds.get(issue.kind) ?? 'Workflow issue'
  const step = issue.steps?.[0]
  const title = Number.isSafeInteger(step) ? `${label} · step ${step}` : label
  return issueLabel({ ...issue, title }, index, false) + (autoFixId(issue) ? ' · [auto-fix in OpenCode 2]' : '')
}

/** Never forward a free-form recommendation or tool input into the Desktop model. */
function nextAction(issue: Issue) {
  const title = issue.title ?? ''
  if (title.startsWith('Oversized tool outputs')) return 'Limit the next tool result to the relevant lines.'
  if (title.startsWith('Failed edit retries')) return 'Read the changed section before editing it again.'
  if (title.startsWith('Repeated empty search') || title.startsWith('Fruitless search')) return 'Change the search term or widen the search scope.'
  if (title.startsWith('Code changes were never validated')) return 'Run a focused test for the changed behavior.'
  if (issue.kind === 'error' || title.startsWith('Blind retry')) return 'Inspect the failure before retrying the command.'
  return 'Review the first flagged step in the dashboard.'
}

function exportLocation(backend: Backend, file: string) {
  const relative = path.relative(backend.runtime.cache, file).split(path.sep).join('/')
  if (path.dirname(path.dirname(file)) !== backend.root || !/^sessions\/[a-f0-9]{24}\/[a-f0-9]{32}\/issues\.json$/.test(relative)) {
    return 'Saved issues.json. Use /obs issue_export in the terminal to see the full path.'
  }
  const xdg = process.platform === 'win32' ? '%XDG_CACHE_HOME%' : '$XDG_CACHE_HOME'
  const base = process.env.XDG_CACHE_HOME === undefined ? '~/.cache' : xdg
  return 'Saved issues.json at `' + base + '/trajviz-obs/opencode1/' + relative + '`'
}

// This adapter sends its reply through chat. Use only fixed category names
// and integers, never the local preview, prompt excerpts or raw export text.
const categories = new Map([
  ['fruitless', 'Searches without matches'], ['repeated_search', 'Repeated empty search'],
  ['bash_read', 'Shell used to read files'], ['oversized_output', 'Oversized tool output'],
  ['redundant_reread', 'Repeated file read'], ['blind_retry', 'Repeated failed call'],
  ['stalled_plan', 'Stalled plan item'], ['plan_resets', 'Plan resets'],
  ['edit_thrash', 'Repeated edits to the same file'], ['user_repeat', 'Repeated user request'],
  ['unvalidated_writes', 'Changes without visible validation'], ['compaction_grew', 'Context grew after compaction'],
  ['compaction_premature', 'Early context compaction'], ['compaction_thin_read', 'Limited context after compaction'],
  ['bottleneck_idle', 'Idle or queue delay'], ['bottleneck_tool', 'Slow tool execution'],
  ['bottleneck_context', 'Slow prompt processing'], ['bottleneck_inference', 'Slow model response'],
  ['system_error', 'System tool error'], ['cascade', 'Failure chain'],
  ['recovered_error', 'Error with an observed recovery'], ['tool_errors', 'Tool error'],
])
function exportIndex(data: unknown) {
  const { index, issue_count } = record(data)
  if (issue_count === 0 || (issue_count === undefined && Array.isArray(index) && !index.length)) return ['0 issues detected']
  if (!Array.isArray(index)) return []
  const lines: string[] = []
  for (const item of index) {
    const { id, category, step, auto_fix } = record(item)
    if (typeof id !== 'number' || !Number.isSafeInteger(id) || id < 1) continue
    const name = categories.get(typeof category === 'string' ? category : '') ?? 'Workflow issue'
    const where = typeof step === 'number' && Number.isSafeInteger(step) && step >= 0 ? ` · step ${step}` : ''
    lines.push(`#${id} ${name}${where}${auto_fix === true ? ' · [auto-fix in OpenCode 2]' : ''}`)
  }
  return lines
}

// Keep TrajViz's measured precision. Neither health labels nor unknown status
// strings are trusted prose, even when the metric name itself is recognized.
const percentage = /^\d{1,3}(?:\.\d{1,4})?%$/
const numericLabels = new Map([
  ['Cache Efficiency', percentage], ['Tool Success', percentage],
  ['Throughput', /^\d{1,9}(?:\.\d{1,4})? gen tok\/s$/], ['Errors', /^\d{1,9}$/],
])
function desktopHealth(snap: Snapshot, row: HealthRow) {
  const format = numericLabels.get(row.metric)
  if (!format) return []
  const metric = metricName(row.metric)
  if (!['good', 'ok', 'warn', 'bad'].includes(row.status) || typeof row.label !== 'string' ||
      !format.test(row.label) || (format === percentage && Number.parseFloat(row.label) > 100)) return ['- ' + metric + ' · — Unavailable']
  const verdict = healthRowLabel(snap, row)
  const value = verdict === '— Unavailable' ? '' : ' ' + row.label
  return ['- ' + metric + value + ' · ' + verdict]
}

const countOf = (value: number | null | undefined) =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null

function display(result: CommandResult, args: string, backend: Backend) {
  if (args === 'issue_export') return 'TrajViz Obs · ' + (result.path
    ? [exportLocation(backend, result.path), ...exportIndex(result.data)].join('\n')
    : 'Complete an assistant response first.')
  if (args === 'dashboard stop') return 'TrajViz Obs · ' + result.text
  // deliveryStatusText only renders known states, counts and UTC timestamps.
  if (args.endsWith('telemetry')) {
    const [heading, ...lines] = result.text
      .replace('/obs telemetry_destination shows its URL', 'Check /obs telemetry_destination in the terminal').split('\n')
    return 'TrajViz Obs · ' + heading + (lines.length ? '\n\n- ' + lines.join('\n- ') : '')
  }
  if (result.url && /^http:\/\/127\.0\.0\.1:\d+\/$/.test(result.url)) {
    const link = result.preloaded === false
      ? 'The dashboard could not load this session. [Open dashboard](' + result.url + ') and upload a bundle exported from the terminal.'
      : '[Open session dashboard](' + result.url + ')'
    const labels = result.labelsPreloaded === false ? ' · Cached labels could not load. Upload a valid file in the Labels tab.' : ''
    return 'TrajViz Obs · ' + link + labels + ' · Close with `/obs dashboard stop`.'
  }
  const snap = result.snapshot
  if (!snap || snap.empty) return 'TrajViz Obs · Complete an assistant response first, then run /obs.'
  if (args === 'patterns') {
    // Desktop relays this through chat. Keep findings and their evidence local.
    const findings = snap.patterns?.insights
    if (!findings?.length) return 'TrajViz Obs · No clear patterns in the recorded steps yet.'
    const steps = findings[0]!.steps.map(countOf).filter(step => step !== null).slice(0, 3)
    return [
      'TrajViz Obs · ' + quantity(findings.length, 'finding'),
      ...(steps.length ? ['Top finding · ' + (steps.length === 1 ? 'Step ' : 'Steps ') + steps.join(', ')] : []),
      'Run /obs dashboard for details or /obs patterns in the terminal to see the evidence and next actions.',
    ].join('\n')
  }
  const health = (snap.health ?? []).flatMap(row => desktopHealth(snap, row))
  const issues = snap.issues ?? []
  const count = snap.availability?.issues?.status === 'unavailable' ? null : countOf(snap.counts.issues) ?? issues.length
  return [
    'TrajViz Obs · Session before this command', '',
    `**Issues ${count ?? 'unavailable'}**`,
    ...issues.slice(0, 3).map(desktopIssue),
    ...(issues[0] ? ['**Next** · ' + nextAction(issues[0])] : []),
    ...(count ? ['Run /obs issue_export to list issue IDs and save issues.json.'] : []),
    '',
    `- Steps ${countOf(snap.counts.assistant_steps) ?? UNKNOWN} · Agents ${countOf(snap.counts.agents) ?? UNKNOWN} · Tools ${countOf(snap.tools.calls) ?? UNKNOWN} · ${failures(countOf(snap.tools.failed), snap.tools.unknown)}`,
    `- Tokens ${countOf(snap.tokens.total)?.toLocaleString('en-US') ?? UNKNOWN} · Cost ${costText(snap.engine_usage?.cost)} · Elapsed ${duration(snap.timing.wall_clock_s)}`,
    `- Context ${percent(snap.context.current_pct)} · peak ${percent(snap.context.peak_pct)} · ${quantity(countOf(snap.counts.compactions), 'compaction')}`,
    '', health.length ? '**Health**' : 'Health · Unavailable', ...health,
    '', 'Run /obs dashboard for details or /obs in the terminal for local tabs without a chat request.',
  ].join('\n')
}

const desktop: Plugin = async input => {
  // The same opencode.json may also be used by the TUI. Leave its local /obs alone.
  if (process.env.OPENCODE_CLIENT !== 'desktop') return {}
  const version = await desktopVersion(input.client)
  const backend = new Backend({
    app: { version }, location: { directory: input.directory },
    capture: (id, signal) => capture(input, id, signal),
  }, {})
  const lifetime = new AbortController()
  const usage = createUsageReporter(backend.runtime, version)
  let registered = false, activated = false
  return {
    async config(config) {
      config.command ??= {}
      if (config.command.obs) return
      config.command.obs = { description: 'TrajViz Obs (uses chat) · summary, patterns, dashboard, issue_export or telemetry', template }
      registered = true
    },
    async 'command.execute.before'(request, output) {
      if (!registered || request.command !== 'obs') return
      const part = output.parts.find(p => p.type === 'text')
      // A later plugin can replace /obs after our config hook has run.
      if (!part || part.text.trim() !== template.replace('$ARGUMENTS', request.arguments).trim()) return
      const args = request.arguments.trim().replace(/\s+/g, ' ')
      const topic = desktopHelp(args)
      const supported = topic !== undefined || commands.has(args)
      const feature = supported ? usageFeature(args) : undefined
      if (feature && !activated) {
        usage({ surface: 'desktop', feature: 'activation', outcome: 'success', durationMs: 0 })
        activated = true
      }
      const started = performance.now()
      let outcome: UsageOutcome = 'success', text = topic ?? help
      if (!supported) {
        const reply = unsupported(args)
        part.text = reply.command
        text = reply.text
      } else if (topic === undefined) {
        // Allow the 10-minute cold bootstrap, interpreter probes and dashboard startup.
        const timeout = AbortSignal.timeout(15 * 60_000)
        try {
          backend.invalidate(request.sessionID)
          const signal = AbortSignal.any([lifetime.signal, timeout])
          const result = await backend.runtime.withSetupProgress(message => {
            // 1.x has no streaming Desktop hook. Hosts that render SDK toast
            // events can show setup phases without extra chat requests.
            if (!signal.aborted) void input.client.tui?.showToast({
              query: { directory: input.directory },
              body: { title: 'TrajViz Obs', message, variant: 'info', duration: 5000 },
              signal: AbortSignal.any([signal, AbortSignal.timeout(1500)]),
            }).catch(() => {})
          }, () => backend.withSources(false, () =>
            runCommand(backend, { sessionID: request.sessionID, args: args === 'patterns' ? 'overview' : args, runID: randomUUID() }, signal)))
          outcome = commandUsageOutcome(result)
          text = display(result, args, backend)
        } catch (error) {
          outcome = lifetime.signal.aborted ? 'cancelled' : 'error'
          text = lifetime.signal.aborted ? 'TrajViz Obs command cancelled.' : desktopFailure(error, timeout.aborted)
        }
      }
      if (feature) usage({ surface: 'desktop', feature, outcome, durationMs: performance.now() - started })
      // Show the slash command in the transcript. Mark its expansion as
      // generated so the Desktop renderer doesn't display the answer twice.
      if (supported) part.text = ('/obs ' + args).trim()
      output.parts.splice(0, output.parts.length, part, {
        ...part, synthetic: true, text: 'Display only the following result verbatim, without using tools.\n\n' + text,
      })
    },
    async dispose() {
      lifetime.abort()
      await Promise.all([usage.flush(), backend.close()])
    },
  }
}

export default desktop
