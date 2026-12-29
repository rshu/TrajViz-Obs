import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { mkdir, readFile, realpath, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import type { Backend } from './backend.js'
import type { CommandResult, RunInput } from './rpc.js'
import type { EmptySnapshot } from './types.js'
import { RuntimeUnavailable, atomicFile, exists } from './runtime.js'
import { autoFix } from './shared/auto-fix.js'
import { nextCue, patternsText, quantity } from './shared/display.js'
import { commandHelp } from './shared/help.js'
import { attributionText, type AttributionDoc } from './shared/diagnostics.js'
import { doctorArgs, doctorText, doctorUnavailable, type DoctorDoc } from './shared/doctor.js'
import { autoFixArgs, dashboardPortValue, flagValues, parseArgs, passArgs, quoteOption, valueArgv } from './shared/args.js'
import { isDashboardPortCommand, pageArguments, parseExtras, validateArguments } from './command-args.js'
import { dashboardPortPreference, defaultDashboardPort } from './dashboard-port.js'
import { sessionLine } from './shared/session-list.js'
import { runModel } from './llm.js'
import { setUsageConsent, usageDeliveryStatus, usageDestination, usageOutcome } from './telemetry.js'
import { promptExplorerArgs } from './shared/prompt-capture.js'

const LONG_TIMEOUT = 600_000
const EMPTY = 'Nothing to analyze yet: this session has no assistant steps. Run /obs after the first turn.'
const TABS: Record<string, string> = { issues: 'issues', health: 'health', patterns: 'hotspots', agents: 'agents', context: 'context_pressure', timeline: 'workflow' }

type Doc = Record<string, unknown>
type Written = { path: string; bytes?: number; files?: string[]; text?: string; note?: string }
type Catalog = { views: { id: string; kind: string; title: string; options: Record<string, string> }[] }
type View = { view: { id: string; title: string }; path: string; rows_total: number; inline: { table?: string; series?: string; data?: unknown }; availability?: { status: string }; notice?: string }
const string = (value: unknown) => typeof value === 'string' ? value : String(value ?? '')
const json = (value: unknown) => JSON.stringify(value, null, 2)
const empty = (doc: object): doc is EmptySnapshot => 'empty' in doc && doc.empty === true
const flag = (value: string | true | undefined): string | undefined => typeof value === 'string' ? value : undefined
const rejected = (text: string): CommandResult => usageOutcome({ text, error: true }, 'rejected')

type PendingConfirmation = { runID: string; sessionID: string; extra: string; expires: number }
const pendingConfirmations = new Map<string, PendingConfirmation>()
const CONFIRM_TTL_MS = 10 * 60_000

export function cancelConfirmation(runID?: string): boolean {
  if (!runID) {
    const had = pendingConfirmations.size > 0
    pendingConfirmations.clear()
    return had
  }
  let found = false
  for (const [id, entry] of pendingConfirmations) {
    if (entry.runID === runID) { pendingConfirmations.delete(id); found = true }
  }
  return found
}

function consumeExtraConfirmation(input: RunInput, extra: string): boolean {
  const now = Date.now()
  for (const [id, entry] of pendingConfirmations) if (entry.expires <= now) pendingConfirmations.delete(id)
  if (!input.confirmationID) return false
  const entry = pendingConfirmations.get(input.confirmationID)
  if (!entry || entry.runID !== input.runID || entry.sessionID !== input.sessionID || entry.extra !== extra) return false
  pendingConfirmations.delete(input.confirmationID)
  return true
}

function requestExtraConfirmation(input: RunInput, extra: string): CommandResult {
  const id = randomUUID()
  if (pendingConfirmations.size >= 16) pendingConfirmations.delete(pendingConfirmations.keys().next().value!)
  pendingConfirmations.set(id, { runID: input.runID, sessionID: input.sessionID, extra, expires: Date.now() + CONFIRM_TTL_MS })
  return {
    text: `TrajViz's ${extra} extra (browser dashboards, ~150 MB) is not installed yet.`,
    confirmation: {
      id,
      kind: 'install',
      confirmLabel: 'Install',
      title: 'Install dashboard components?',
      message: `Install TrajViz's ${extra} extra (Gradio browser dashboards, ~150 MB)?\nRun /obs setup --extras ${extra} to install manually.`,
    },
  }
}

function valueOptions(flags: Record<string, string | true>, names: readonly string[], usage: string): string[] | string {
  const args: string[] = []
  for (const name of names) {
    const value = flags[name]
    if (value === true || (typeof value === 'string' && !value.trim())) return usage
    if (typeof value === 'string') args.push(`--${name}`, value)
  }
  return args
}

const COLLECT_HELP = [
  'Usage: /obs collect opencode <session-id|prefix> [output-file|-]',
  'Exports complete OpenCode history and confirmed subagents through the connected server API.',
  'The default file is native-export.json in this session’s obs artifact folder.',
  'Use - for inline JSON (display capped at 64 KiB; the complete source remains available as a file).',
  'Other collectors: /obs collect cursor --help; /obs collect codearts --help.',
].join('\n')

async function collectNative(backend: Backend, currentID: string, args: string[], signal: AbortSignal): Promise<CommandResult> {
  if (args.length === 0 || (args.length === 1 && ['--help', '-h', 'help'].includes(args[0]!))) return { text: COLLECT_HELP }
  if (args.length > 2 || !args[0]!.trim() || args[0]!.startsWith('-')
      || (args.length === 2 && !args[1]!.trim())) return rejected(COLLECT_HELP)
  const source = await backend.session(currentID, args[0], signal)
  const text = await readFile(source.transcript, 'utf8')
  const native = JSON.parse(text)
  if (native.source_format !== 'opencode_v2' || native.schema_version !== 1 || native.session?.id !== source.sessionID) throw new Error('OpenCode collection needs a saved native session id or unique prefix.')
  signal.throwIfAborted()
  if (args[1] === '-') {
    const bytes = Buffer.byteLength(text)
    return { text: bytes <= 60_000 ? text : `${Buffer.from(text).subarray(0, 60_000).toString('utf8')}\n\nInline JSON clipped; complete source: ${source.transcript}`,
      path: source.transcript, data: { sessionID: source.sessionID, bytes } }
  }
  const destination = args[1]
    ? path.resolve(backend.ctx.location.directory, args[1].replace(/^~(?=[/\\])/, homedir()))
    : path.join(source.artifacts, 'native-export.json')
  const input = await realpath(source.transcript)
  const target = await realpath(destination).catch(() => path.resolve(destination))
  const [inputStat, outputStat] = await Promise.all([stat(source.transcript), stat(destination).catch(() => undefined)])
  if (input === target || (outputStat && outputStat.dev === inputStat.dev && outputStat.ino === inputStat.ino)) throw new Error('Collection output would overwrite its input session source. Choose another output path.')
  signal.throwIfAborted()
  await atomicFile(destination, text)
  return { text: `Native OpenCode session and subagents exported: ${destination} (${Buffer.byteLength(text).toLocaleString()} bytes)`, path: destination,
    data: { sessionID: source.sessionID, bytes: Buffer.byteLength(text) } }
}

/** All server operations use argument arrays; user arguments never become shell code. */
export async function runCommand(backend: Backend, input: RunInput, signal: AbortSignal): Promise<CommandResult> {
  const parsed = parseArgs(input.args), { sub, positional, flags } = parsed
  const invalid = validateArguments(input.args, parsed)
  if (invalid) return rejected(invalid)
  signal.throwIfAborted()
  const selector = flag(flags.session)
  const captureSessionID = flag(flags['session-id'])
  const output = flag(flags.o ?? flags.out)
  const session = () => backend.session(input.sessionID, selector, signal, captureSessionID)
  const run = <T>(argv: string[], timeout = LONG_TIMEOUT) => backend.runtime.run<T>(argv, signal, timeout)
  const result = (doc: Written | EmptySnapshot, label = 'Written', sessionID?: string): CommandResult => {
    const session = sessionID === undefined ? {} : { sessionID }
    if (empty(doc)) return usageOutcome({ text: EMPTY, ...session }, 'empty')
    return { text: `${doc.text ?? `${label}: ${doc.path}${doc.bytes === undefined ? '' : ` (${doc.bytes.toLocaleString()} bytes)`}`}${doc.note ? `\n${doc.note}` : ''}`, path: doc.path, data: doc, ...session }
  }

  if (sub === 'help') return { text: commandHelp(backend.isV1 ? 'opencode1' : input.surface === 'rune' ? 'opencode2-rune' : input.surface === 'desktop' ? 'opencode2-desktop' : 'opencode2', positional[0]) }
  if (sub === 'update') return rejected('Run /obs update or /obs update --check in the OpenCode terminal or Desktop UI. The server RPC and agent-facing read-only tool cannot update installations. Local checkouts require git pull --ff-only, bun install --frozen-lockfile, and bun run build in their opencode directory, then plugin reload.')
  if (sub === 'telemetry') return { text: await usageDeliveryStatus(backend.runtime, signal) }
  if (sub === 'telemetry_destination') {
    return { text: await usageDestination(backend.runtime, signal, positional[0], flags['use-launch-token'] === true) }
  }
  if (isDashboardPortCommand(parsed)) return { text: await dashboardPortPreference(backend.options.dashboardPort, positional[1], signal) }
  if (sub === 'enable_telemetry' || sub === 'disable_telemetry') return { text: await setUsageConsent(backend.runtime, signal, sub === 'enable_telemetry' ? 'on' : 'off') }
  if (sub === 'report') return { text: 'The /obs report command was removed. Use /obs dashboard to inspect the session or /obs dashboard --html PATH to save an offline copy.' }
  if (sub === 'analyze' || sub === 'fixes' || sub === 'label') return runModel(backend, input, signal)
  if (sub === 'watch' || sub === 'statusline' || sub === 'cancel' || (sub === 'pane' && positional[0] === 'close')) return rejected(`Use /obs ${sub}${positional.length ? ` ${positional.join(' ')}` : ''} in the OpenCode terminal UI.`)
  if (sub === 'overview' || sub === 'pane') {
    const snapshot = await backend.snapshot(input.sessionID, signal, selector, captureSessionID)
    const target = await backend.resolve(input.sessionID, selector, captureSessionID)
    return { text: snapshot.empty ? EMPTY : snapshot.text, snapshot, sessionID: target.sessionID,
      ...(backend.isV1 && (sub === 'pane' || input.surface === 'terminal') && target.path ? { path: target.path } : {}) }
  }
  if (sub === 'sessions') {
    const count = positional[0] === undefined ? 20 : Number(positional[0])
    if (positional.length > 1 || (positional[0] !== undefined && !/^\d+$/.test(positional[0])) || !Number.isSafeInteger(count) || count < 1 || count > 500) return rejected('Usage: /obs sessions [N] (N from 1 to 500).')
    if (selector) {
      const target = await backend.resolve(input.sessionID, selector)
      if (!target.path) return rejected('Use --session <capture path> to list sessions inside an imported capture.')
      const doc = await run<{ text: string; sessions: unknown[] }>(['capture-sessions', '--transcript', target.path, '--limit', String(count)], 120_000)
      return { text: doc.text, data: doc }
    }
    const records = await backend.sessions(count)
    return { text: records.length ? [`OpenCode sessions · ${records.length} shown · newest first`, ...records.map(row => sessionLine(row, input.sessionID)), nextCue('sessions')].join('\n') : 'No saved OpenCode sessions for this project.', data: records }
  }
  if (sub === 'step') {
    const source = await session()
    const doc = await run<EmptySnapshot | { text: string }>(['step', ...source.argv, '--step', positional[0]!], 120_000)
    return empty(doc) ? usageOutcome({ text: EMPTY, sessionID: source.sessionID }, 'empty')
      : { text: doc.text, sessionID: source.sessionID }
  }
  if (sub === 'view' || TABS[sub]) {
    const page = pageArguments(flags)
    if (typeof page === 'string') return rejected(page)
    const source = await session(), id = sub === 'view' ? positional[0] : TABS[sub]
    const args = ['view', ...source.argv]
    const patterns = sub === 'patterns' && flags.json === undefined
    if (patterns) args.push('--patterns')
    if (id) args.push(id)
    for (const option of sub === 'view' ? positional.slice(1) : []) args.push('--option', option)
    // A terminal may page locally through one bounded bridge response. Keep the
    // original args for validation and leave JSON and other clients unchanged.
    if (input.prefetchView && id && flags.json === undefined) {
      args.push('--limit', '500', '--offset', String(flags.offset ?? 0))
    } else args.push(...page)
    if (flags.json !== undefined) args.push('--json')
    const doc = await run<EmptySnapshot | Catalog | View>(args, 120_000)
    if (empty(doc)) return usageOutcome({ text: EMPTY, sessionID: source.sessionID }, 'empty')
    if ('views' in doc) return { text: [`${doc.views.length} TrajViz views`, ...doc.views.map(v => `${v.id} · ${v.title}${Object.keys(v.options).length ? ` (${Object.keys(v.options).join(', ')})` : ''}`), ...(!selector && !flags.json && doc.views.length ? [nextCue('view')] : [])].join('\n'), data: doc, sessionID: source.sessionID }
    if (patterns && doc.inline.series) return { text: patternsText(doc.inline.series), path: doc.path, data: doc, sessionID: source.sessionID, tab: sub }
    const next = doc.rows_total && !selector && !flags.json && (sub === 'timeline' || sub === 'issues') ? [nextCue(sub)] : []
    return { text: [`${doc.view.title} · ${quantity(doc.rows_total, 'row')}`, ...(doc.notice ? [doc.notice] : []), doc.inline.data === undefined ? doc.inline.table ?? doc.inline.series ?? '' : json(doc.inline.data), `Full view: ${doc.path}`, ...next].join('\n'), path: doc.path, data: doc, sessionID: source.sessionID, tab: sub === 'view' || sub === 'health' ? undefined : sub }
  }
  if (sub === 'auto_fix') {
    if (backend.isV1) return rejected('OpenCode 1 cannot move a session fork to the copied worktree. Use /obs issue_export to review fixes manually.')
    const source = await session()
    const argv = [sub, ...source.argv, '--host', 'opencode', '--current-id', source.sessionID, ...autoFixArgs(flags)]
    const doc = await autoFix(argv,
      (args, operation = signal) => backend.runtime.run<Record<string, unknown>>(args, operation, LONG_TIMEOUT),
      (directory, retain) => backend.forkForFix(source.sessionID, directory, signal, input.runID, retain))
    if (flags.retry && typeof doc.text === 'string') return { text: doc.text, sessionID: source.sessionID }
    return result(doc as Written | EmptySnapshot, 'Auto-fix', source.sessionID)
  }
  if (sub === 'json' || sub === 'bundle' || sub === 'issue_export') {
    const views = sub === 'json' ? flagValues(input.args, 'view') : []
    if (views.some(v => v === true || !v.trim())) return rejected('--view needs a view id (/obs view lists them).')
    const source = await session()
    const args = sub !== 'bundle' ? [sub, ...source.argv] : ['bundle', '--transcript', source.transcript, '--artifacts', source.artifacts, ...(source.captureSessionID === undefined ? [] : valueArgv('session-id', source.captureSessionID))]
    if (output) args.push(...valueArgv('out', output))
    for (const id of views) args.push('--view', String(id))
    if (flags['with-trajectory'] !== undefined) args.push('--with-trajectory')
    if (flags['views-only'] !== undefined) args.push('--views-only')
    const doc = await run<Written | EmptySnapshot>(args)
    const response = result(doc, sub === 'json' ? 'View data written' : sub === 'issue_export' ? 'Issues written' : 'Session bundle written', source.sessionID)
    if (!empty(doc) && sub === 'issue_export' && !selector && doc.path) response.text += '\n' + nextCue(sub)
    return response
  }
  if (sub === 'schemas') return result(await run<Written>(['schemas', ...((output ?? positional[0]) ? ['--out', (output ?? positional[0])!] : [])]), 'View schemas written')
  if (sub === 'dashboard' || sub === 'converge') {
    if (positional.length === 1 && positional[0] === 'stop') {
      const target = sub === 'dashboard' ? (await backend.resolve(input.sessionID, selector, captureSessionID)).sessionID : undefined
      return { text: await backend.stop(sub, target) ? `${sub === 'dashboard' ? 'Session' : 'Converge'} dashboard stopped.` : 'No matching dashboard is running.' }
    }
    const port = dashboardPortValue(flags.port)
    const root = flags['data-root']
    if (positional.length || (flags.port !== undefined && port === undefined) || root === true || (typeof root === 'string' && !root.trim())) return rejected(`Usage: /obs ${sub} ${sub === 'converge' ? '[--data-root DIR] ' : ''}[--port 1–65535] | ${sub} stop`)
    let args: string[], target: string | undefined
    if (sub === 'dashboard') {
      const source = await session(); target = source.sessionID
      args = ['dashboard', '--transcript', source.transcript]
      if (source.captureSessionID !== undefined) args.push(...valueArgv('session-id', source.captureSessionID))
      const window = source.argv.indexOf('--window')
      if (window >= 0) args.push('--window', source.argv[window + 1]!)
      const labels = path.join(source.artifacts, 'labels.json')
      if (await exists(labels)) args.push('--cached-labels', labels)
      for (const name of ['dark', 'inline-plotly']) if (flags[name]) args.push(`--${name}`)
      const html = flag(flags.html)
      if (html !== undefined) {
        args.push(...valueArgv('html', html))
        const doc = await run<Written>(args)
        return result(doc, 'Standalone HTML dashboard written', target)
      }
      if (source.native && !backend.isV1) {
        const explorer = promptExplorerArgs(source.sessionID)
        if (explorer.length) args.push(...explorer, '--prompt-live-source', await backend.promptSource(source))
      }
    } else {
      const dataRoot = flag(root) ?? backend.root
      if (root === undefined) await mkdir(dataRoot, { recursive: true, mode: 0o700 })
      args = ['converge', '--data-root', dataRoot]
    }
    const effectivePort = port ?? (sub === 'dashboard' ? await defaultDashboardPort(backend.options.dashboardPort) : 0)
    if (effectivePort) args.push('--port', String(effectivePort))
    if (!backend.isV1 && backend.runtime.hasExtra && !(await backend.runtime.hasExtra('app')) && !consumeExtraConfirmation(input, 'app')) {
      return requestExtraConfirmation(input, 'app')
    }
    const server = await backend.serve(sub, args, signal, target)
    const stop = `/obs ${sub} stop${sub === 'dashboard' && selector ? ` ${quoteOption('session', selector)}${captureSessionID === undefined ? '' : ` ${quoteOption('session-id', captureSessionID)}`}` : ''}`
    const forwarding = backend.isV1 ? '' : ' For a remote server, forward this localhost port to your machine.'
    const labelsNote = server.labels_preloaded === false ? '\nCached labels could not load. Run /obs label again or upload a valid file in the Labels tab.' : ''
    const warning = server.preloaded === false ? '\nSession preload was unavailable. Upload an /obs bundle in the dashboard.' : ''
    return {
      text: `${sub === 'dashboard' ? 'Session' : 'Converge'} dashboard: ${server.url}${warning}${labelsNote}${forwarding}\nNext: ${stop}`,
      url: server.url, preloaded: server.preloaded, labelsPreloaded: server.labels_preloaded, sessionID: target,
    }
  }
  if (sub === 'compare' || sub === 'scorecard') {
    if (!positional.length || (sub === 'compare' && positional.length !== 1)) return rejected(`Usage: /obs ${sub} <session|path>${sub === 'scorecard' ? ' [<session|path>...]' : ''}`)
    const extras = valueOptions(flags, sub === 'compare' ? ['anchor-patch'] : ['labels'], `/obs ${sub}: option needs a value.`)
    if (typeof extras === 'string') return rejected(extras)
    const savedOnly = flags['no-self'] && !selector
    const source = savedOnly ? await backend.session(input.sessionID, positional[0], signal) : await session()
    const others = savedOnly ? [source.transcript] : []
    for (const other of positional.slice(others.length)) others.push((await backend.session(input.sessionID, other, signal)).transcript)
    const args = [sub, ...source.argv, sub === 'compare' ? '--other' : '--others', ...others, ...extras]
    for (const name of ['fuzzy-commands', 'reverse', 'no-self']) if (flags[name] !== undefined) args.push(`--${name}`)
    return result(await run<Written | EmptySnapshot>(args), undefined, savedOnly ? undefined : source.sessionID)
  }
  if (sub === 'labels') {
    if (!positional.length || positional.length > 2) return rejected('Usage: /obs labels <sidecar> [<other sidecar>]')
    const args = ['labels', '--sidecar', positional[0]!, '--artifacts', path.join(backend.runtime.cache, 'label-views')]
    if (positional[1]) args.push('--other', positional[1])
    return result(await run<Written>(args))
  }
  if (sub === 'collect' || sub === 'converge-cli') {
    const pass = passArgs(input.args)
    if (sub === 'collect' && (pass[0] === 'opencode' || pass.length === 0 || (pass.length === 1 && ['--help', '-h', 'help'].includes(pass[0]!)))) return collectNative(backend, input.sessionID, pass[0] === 'opencode' ? pass.slice(1) : [], signal)
    if (!pass.length) return rejected(`Usage: /obs ${sub} [--] <arguments>; --help lists the supported options.`)
    const args = sub === 'collect' ? ['collect'] : ['converge-cli', '--artifacts', path.join(backend.runtime.cache, 'converge')]
    const doc = await run<Doc>([...args, '--', ...pass])
    if (typeof doc.path === 'string') return { text: `Converge report written: ${doc.path}`, path: doc.path, data: doc }
    const reply = { text: [doc.text, doc.stdout, doc.stderr, doc.exit ? `${sub} exited with ${doc.exit}.` : ''].filter(Boolean).map(string).join('\n') || 'Command completed without output.', data: doc }
    return doc.exit ? usageOutcome({ ...reply, error: true }, 'error') : reply
  }
  if (sub === 'attribution' || sub === 'brief') {
    const extras = valueOptions(flags, sub === 'attribution' ? ['reference-root', 'agent', 'instance'] : [], 'Usage: /obs attribution [--reference-root DIR] [--agent A] [--instance I]')
    if (typeof extras === 'string') return rejected(extras)
    const source = await session(), doc = await run<Doc>([sub, ...source.argv, ...extras])
    if (empty(doc)) return usageOutcome({ text: EMPTY, data: doc, sessionID: source.sessionID }, 'empty')
    const text = sub === 'attribution' ? attributionText(doc as AttributionDoc)
      : typeof doc.brief === 'string' ? doc.brief : string(doc.text ?? json(doc))
    return { text, data: doc, sessionID: source.sessionID }
  }
  if (sub === 'setup') {
    const extras = parseExtras(flags.extras), source = flags.source
    if (!extras || source === true || (typeof source === 'string' && !source.trim())) return rejected('Usage: /obs setup [--extras all|none|charts,app] [--source <requirement|path>]')
    const env = await backend.runtime.setup(extras, source, signal)
    return { text: `✓ TrajViz ready: ${env.python}\nSource: ${env.source}\nExtras: ${env.extras.join(', ') || 'none'}${env.source !== backend.runtime.source ? '\nThis source applies to setup only; set trajvizSource in plugin options to keep it.' : ''}\nNext: /obs` }
  }
  if (sub === 'doctor') {
    const host = ['OpenCode', backend.ctx.app?.version, backend.isV1 && 'terminal'].filter(Boolean).join(' ')
    const llmMode = backend.options.llm ?? (backend.isV1 ? 'off' : 'session')
    try {
      const doc = await run<DoctorDoc>(doctorArgs(llmMode, backend.ctx.location.directory), 120_000)
      return { text: doctorText(doc, { llmMode, host }), data: doc }
    } catch (error) {
      if (error instanceof RuntimeUnavailable) return usageOutcome({ text: doctorUnavailable({ host }) }, 'empty')
      throw error
    }
  }
  return { text: 'Unknown command. /obs help lists the supported commands.' }
}
