import { commandResultText, helpText, tr, type Language } from '../../shared/language.js'
import path from 'node:path'
import { readFile, realpath, stat, mkdir } from 'node:fs/promises'
import { homedir } from 'node:os'
import type { ExtensionContext } from '@earendil-works/pi-coding-agent'
import { autoFix, autoFixApproval, autoFixCleanupApproval } from '../../shared/auto-fix.js'
import { attributionText, type AttributionDoc } from '../../shared/diagnostics.js'
import { doctorArgs, doctorText, doctorUnavailable, type DoctorDoc } from '../../shared/doctor.js'
import { autoFixArgs, parseArgs, flagValues, passArgs, valueArgv, dashboardPortValue } from '../../hooks/lib/args.js'
import { CANCELLED, displayText, fmtTime, nextCue, patternsText, quantity, statusLineLabel, watchLabel } from '../../hooks/lib/display.js'
import { validateArguments, isDashboardPortCommand, pageArguments, parseExtras } from '../../shared/command-args.js'
import { RuntimeUnavailable, atomicFile } from '../../opencode/src/runtime.js'
import { Backend } from './backend.js'
import { dashboardPort } from './config.js'
import { commandHelp } from '../../shared/help.js'
import { runModel, type ModelConfirmation, type Result } from './model.js'
import type { Usage } from './telemetry.js'
import type { Snapshot, EmptySnapshot } from './types.js'
import { protectNativeOutput } from './outputs.js'
import type { PageRequest } from '../../shared/result-page.js'
import type { UpdateResult } from './update.js'
import { promptExplorerArgs } from '../../shared/prompt-capture.js'

export type CommandResult = Result & Pick<UpdateResult, 'reload' | 'applyUpdate'> & { page?: PageRequest; step?: number; table?: boolean; fixReview?: { dirty: boolean; owner: string; line?: string }; retrySession?: string; snapshot?: Snapshot | EmptySnapshot; pane?: boolean; url?: string; dashboardSessionID?: string; dashboardWarning?: boolean }
export type Actions = { language?: Language; watch(value?: boolean): boolean; statusline(value?: boolean): boolean; closePane(): void; last?(): Result | undefined; progress(text: string): void; confirm?: ModelConfirmation; update?(check: boolean, signal: AbortSignal): Promise<CommandResult> }

const TABS: Record<string, string> = { issues: 'issues', health: 'health', patterns: 'hotspots', agents: 'agents', context: 'context_pressure', timeline: 'workflow' }
const asFlag = (value: string | true | undefined) => typeof value === 'string' ? value : undefined
const pretty = (value: unknown) => JSON.stringify(value, null, 2)
const rejected = (text: string): CommandResult => ({ text, outcome: 'rejected' })
const written = (doc: Record<string, unknown>): CommandResult => doc.empty
  ? { text: String(doc.reason ?? 'Nothing to analyze yet. Complete an assistant response first.'), outcome: 'empty', data: doc }
  : { text: String(doc.text ?? doc.reply ?? doc.brief ?? (doc.path ? `Written: ${doc.path}` : pretty(doc))), data: doc,
    ...(typeof doc.path === 'string' ? { path: doc.path } : {}) }

/** Keep the exact, one-line handoff separate from wrapped terminal output. */
function fixResult(doc: Record<string, unknown>, owner: string): CommandResult {
  const result = written(doc)
  const dirty = doc.dirty === true
  const line = dirty ? doc.instruction : doc.applied === true ? doc.launch_command : undefined
  if (dirty || typeof line === 'string') {
    const visible = typeof line === 'string' && line.trim() && line === displayText(line) && result.text.split('\n').some(row => row === line || (!dirty && row === 'Next: ' + line))
    result.fixReview = { dirty, owner, line: visible ? line : undefined }
  }
  return result
}

export async function runCommand(backend: Backend, ctx: ExtensionContext, input: string, signal: AbortSignal, actions: Actions, usage: Usage): Promise<CommandResult> {
  const parsed = parseArgs(input), { sub, positional, flags } = parsed
  const invalid = validateArguments(input, parsed)
  if (invalid) return rejected(invalid)
  signal.throwIfAborted()
  if (sub === 'help') return { text: helpText(actions.language, commandHelp('pi', positional[0])) }
  if (sub === 'last') return actions.last?.() ?? { text: 'No previous result for this session.' }
  if (sub === 'update') return actions.update ? actions.update(flags.check === true, signal) : rejected('Plugin updates require the direct /obs update command.')
  await backend.protect?.(ctx)
  const selector = asFlag(flags.session), captured = asFlag(flags['session-id']), output = asFlag(flags.o ?? flags.out)
  if (sub !== 'analyze') await protectNativeOutput(ctx, sub === 'collect' && output === '-' ? [] : [flags.o, flags.out, flags.html])
  const source = () => backend.source(ctx, selector, signal, captured)
  const run = (argv: string[], timeout = 600_000) => backend.runtime.run<Record<string, unknown>>(argv, signal, timeout)
  if (sub === 'telemetry') return { text: await usage.control('status', signal) }
  if (sub === 'telemetry_destination') return { text: await usage.control('destination', signal, positional[0], flags['use-launch-token'] === true) }
  if (sub === 'enable_telemetry' || sub === 'disable_telemetry') return { text: await usage.control(sub === 'enable_telemetry' ? 'on' : 'off', signal) }
  if (isDashboardPortCommand(parsed)) return { text: (await dashboardPort(backend.options.dashboardPort, positional[1])).text }
  if (sub === 'report') return rejected('Use /obs dashboard, or /obs dashboard --html PATH for an offline copy.')
  if (sub === 'watch' || sub === 'statusline') {
    const current = sub === 'watch' ? actions.watch() : actions.statusline()
    const next = positional[0] === undefined ? !current : positional[0] === 'on'
    return { text: tr(actions.language, sub === 'watch' ? watchLabel(actions.watch(next)) : statusLineLabel(actions.statusline(next))) }
  }
  if (sub === 'cancel') return { text: 'No other obs command is running.' }
  if (sub === 'pane' && positional[0] === 'close') { actions.closePane(); return { text: 'Obs pane closed.' } }
  if (sub === 'overview' || sub === 'pane') {
    const snapshot = await backend.snapshot(ctx, signal, selector, captured)
    return { text: snapshot.empty ? snapshot.reason : snapshot.text, snapshot,
      ...(sub === 'pane' || (!input.trim() && ctx.mode === 'tui') ? { pane: true } : {}), ...(snapshot.empty ? { outcome: 'empty' as const } : {}) }
  }
  if (sub === 'analyze' || sub === 'fixes' || sub === 'label') return runModel(backend, ctx, input, signal, actions.progress, actions.confirm)
  if (sub === 'sessions') {
    const count = positional[0] === undefined ? 20 : Number(positional[0])
    if (positional.length > 1 || !Number.isSafeInteger(count) || count < 1 || count > 500) return rejected('Usage: /obs sessions [1–500]')
    if (selector) {
      const imported = await source()
      return written(await run(['capture-sessions', '--transcript', imported.transcript, '--limit', String(count)]))
    }
    const rows = (await backend.sessions(ctx, signal)).slice(0, count)
    const lines = rows.map(row => {
      const stamp = row.modified ? fmtTime(row.modified, true) : '—'
      const name = (row.name || row.firstMessage || '').replace(/\s+/g, ' ').trim() || 'Untitled'
      const title = name.length > 100 ? name.slice(0, 99) + '…' : name
      const messages = `${row.messageCount ?? '—'} message${row.messageCount === 1 ? '' : 's'}`
      return `${row.id === ctx.sessionManager.getSessionId() ? '* ' : '  '}${row.id} · ${title}\n    ${stamp} · ${messages}`
    })
    return { text: lines.length ? ['Pi sessions, newest first:', ...lines, nextCue('sessions')].join('\n') : 'No saved Pi sessions for this project.', data: rows }
  }
  if (sub === 'step') {
    const res = written(await run(['step', ...(await source()).argv, '--step', positional[0]!]))
    const num = Number(positional[0])
    return Number.isSafeInteger(num) && num >= 0 ? { ...res, step: num } : res
  }
  if (sub === 'view' || TABS[sub]) {
    const page = pageArguments(flags)
    if (typeof page === 'string') return rejected(page)
    const selected = await source(), id = sub === 'view' ? positional[0] : TABS[sub]
    const argv = ['view', ...selected.argv, ...(id ? [id] : []), ...page]
    const patterns = sub === 'patterns' && flags.json === undefined
    if (patterns) argv.push('--patterns')
    for (const option of sub === 'view' ? positional.slice(1) : []) argv.push('--option', option)
    if (flags.json) argv.push('--json')
    const doc = await run(argv)
    if (doc.empty) return written(doc)
    if (Array.isArray(doc.views)) return { text: `${doc.views.length} TrajViz views:\n${doc.views.map(row => `${row.id} · ${row.title}`).join('\n')}\n${nextCue('view')}`, data: doc }
    const view = doc as { view: { title: string }; rows_total: number; notice?: string; inline: { data?: unknown; table?: string; series?: string }; path: string }
    if (patterns && view.inline.series) return { text: patternsText(view.inline.series), data: doc, path: view.path,
      ...(ctx.mode === 'tui' ? { page: { args: input } } : {}) }
    const cue = !flags.json && !selector && (sub === 'issues' || sub === 'timeline') ? '\n' + nextCue(sub) : ''
    return { text: `${view.view.title} · ${quantity(view.rows_total, 'row')}\n${view.notice ?? ''}\n${view.inline.data === undefined ? view.inline.table ?? view.inline.series ?? '' : pretty(view.inline.data)}\nFull view: ${view.path}${cue}`, data: doc, path: view.path,
      ...(ctx.mode === 'tui' && !flags.json ? { page: { args: input }, table: true } : {}) }
  }
  if (sub === 'auto_fix') {
    const file = ctx.sessionManager.getSessionFile()
    const ready = () => file && file === ctx.sessionManager.getSessionFile() && ctx.isIdle() && !ctx.hasPendingMessages()
    if (flags.apply && !ready()) return rejected('Auto-fix needs a saved, idle Pi session.')
    const selected = await source()
    const base = [sub, ...selected.argv, '--host', 'pi', '--current-id', selected.sessionID]
    const execute = (options: typeof flags) => autoFix([...base, ...autoFixArgs(options)],
      (args, operation = signal) => backend.runtime.run<Record<string, unknown>>(args, operation, 600_000),
      (directory, retain) => backend.forkForFix(ctx, selected, directory, retain, signal))
    const doc = await execute(flags)
    if (flags.retry && typeof doc.text === 'string') {
      if (selected.sessionID !== ctx.sessionManager.getSessionId()) return rejected('Session changed. Reopen the fork to retry.')
      return { text: doc.text, retrySession: selected.sessionID }
    }
    if (flags.cleanup && !flags.confirm) {
      const cleanup = autoFixCleanupApproval(doc, flags.cleanup)
      if (!cleanup || !ctx.hasUI || !actions.confirm) return written(doc)
      signal.throwIfAborted()
      const accepted = await actions.confirm('Remove detached copy?', cleanup.preview, signal)
      signal.throwIfAborted()
      if (!accepted) return { text: 'Cancelled. Detached copy was not removed.', outcome: 'cancelled' }
      return written(await execute(cleanup.flags))
    }
    if (flags.finish || flags.cleanup || flags.confirm) return written(doc)
    const approval = !flags.apply && autoFixApproval(doc, flags.issue)
    if (!approval) {
      const result = fixResult(doc, selected.sessionID)
      result.text = commandResultText(actions.language, sub, result.text, doc)
      return result
    }
    if (!ready()) return { text: `${approval.preview}\nRun /obs auto_fix --issue ${approval.flags.issue} in a saved, idle Pi session to apply this fix.` }
    if (!ctx.hasUI || !actions.confirm) return written(doc)
    signal.throwIfAborted()
    const accepted = await actions.confirm('Apply fix', approval.preview, signal)
    signal.throwIfAborted()
    if (!accepted) return { text: CANCELLED, outcome: 'cancelled' }
    // The immutable preview capture stays pinned until the host finishes the fork.
    if (!ready() || selected.sessionID !== ctx.sessionManager.getSessionId() || selected.leafID !== ctx.sessionManager.getLeafId()) {
      return rejected('The Pi session is busy or changed. Wait for it to finish and preview the fix again.')
    }
    return fixResult(await execute(approval.flags), selected.sessionID)
  }
  if (sub === 'json' || sub === 'bundle' || sub === 'issue_export') {
    const selected = await source(), argv = [sub, ...selected.argv]
    if (sub === 'bundle') argv.splice(argv.indexOf('--kind'), argv.includes('--kind') ? 2 : 0)
    if (output) argv.push(...valueArgv('out', output))
    if (sub === 'json') {
      for (const id of flagValues(input, 'view')) {
        if (id === true || !id.trim()) return rejected('--view needs a view id.')
        argv.push(...valueArgv('view', id))
      }
      for (const flag of ['with-trajectory', 'views-only']) if (flags[flag]) argv.push(`--${flag}`)
    }
    const result = written(await run(argv))
    if (sub === 'issue_export' && result.path && !selector) result.text += '\n' + nextCue('issue_export')
    return result
  }
  if (sub === 'schemas') return written(await run(['schemas', ...((output ?? positional[0]) ? valueArgv('out', (output ?? positional[0])!) : [])]))
  if (sub === 'dashboard' || sub === 'converge') {
    let key = sub, argv: string[]
    const selected = sub === 'dashboard' ? await source() : undefined
    const dashboardSessionID = selected?.sessionID
    if (dashboardSessionID !== undefined) key += `:${dashboardSessionID}`
    if (positional[0] === 'stop') return { text: await backend.stop(key) ? 'Dashboard stopped.' : 'No matching dashboard is running.', ...(dashboardSessionID === undefined ? {} : { dashboardSessionID }) }
    if (positional.length) return rejected(`Usage: /obs ${sub} [options] | ${sub} stop`)
    if (flags.port !== undefined && dashboardPortValue(flags.port) === undefined) return rejected('--port must be from 1 to 65535.')
    if (selected) {
      argv = ['dashboard', '--transcript', typeof flags.html === 'string' ? selected.transcript : selected.liveTranscript ?? selected.transcript]
      if (selected.captureSessionID !== undefined) argv.push(...valueArgv('session-id', selected.captureSessionID))
      const labels = path.join(selected.artifacts, 'labels.json')
      try { await stat(labels); argv.push('--cached-labels', labels) } catch { /* Labels are optional. */ }
      for (const flag of ['dark', 'inline-plotly']) if (flags[flag]) argv.push(`--${flag}`)
      if (typeof flags.html === 'string') return written(await run([...argv, ...valueArgv('html', flags.html)]))
      if (selected.liveTranscript) argv.push(...promptExplorerArgs(selected.sessionID))
    } else {
      const root = asFlag(flags['data-root']) ?? backend.root
      await mkdir(root, { recursive: true, mode: 0o700 })
      argv = ['converge', '--data-root', root]
    }
    const port = dashboardPortValue(flags.port) ?? (sub === 'dashboard' ? (await dashboardPort(backend.options.dashboardPort)).port : 0)
    if (port) argv.push('--port', String(port))
    if (backend.runtime.hasExtra && !(await backend.runtime.hasExtra('app')) && ctx.hasUI && actions.confirm) {
      signal.throwIfAborted()
      const accepted = await actions.confirm(
        'Install dashboard components?',
        "Install TrajViz's app extra (browser dashboards, ~150 MB)? Run /obs setup --extras app to install manually.",
        signal,
      )
      signal.throwIfAborted()
      if (!accepted) return { text: 'Cancelled. Dashboard extra was not installed. Run /obs setup --extras app to install manually.', outcome: 'cancelled' }
    }
    const server = await backend.serve(key, argv, usage.dashboardArgs(), signal)
    let note = server.labels_preloaded === false ? '\nCached labels could not load. Run /obs label again or upload a valid file in the Labels tab.' : ''
    if (backend.options.openBrowser) {
      const opener = process.platform === 'darwin' ? ['open', server.url] : process.platform === 'win32'
        ? ['rundll32', 'url.dll,FileProtocolHandler', server.url] : ['xdg-open', server.url]
      try { await backend.runtime.execute(opener, signal, 10_000, 16_384, true) }
      catch { signal.throwIfAborted(); note += '\nThe browser could not be opened automatically. Open the URL above.' }
    }
    const stop = sub === 'dashboard' && selector ? 'dashboard stop --session <id>' : sub + ' stop'
    return { text: `${sub === 'dashboard' ? 'Session' : 'Comparison'} dashboard: ${server.url}${note}\nNext: /obs ${stop}`, url: server.url,
      ...(dashboardSessionID === undefined ? {} : { dashboardSessionID, dashboardWarning: !!note }) }
  }
  if (sub === 'compare' || sub === 'scorecard') {
    if (!positional.length || (sub === 'compare' && positional.length !== 1)) return rejected(`Usage: /obs ${sub} <session|path>${sub === 'scorecard' ? ' [others...]' : ''}`)
    const savedOnly = flags['no-self'] && !selector
    const selected = savedOnly ? await backend.source(ctx, positional[0], signal) : await source()
    const others = savedOnly ? [selected.transcript] : []
    for (const other of positional.slice(others.length)) others.push((await backend.source(ctx, other, signal)).transcript)
    const argv = [sub, ...selected.argv, sub === 'compare' ? '--other' : '--others', ...others]
    for (const flag of ['anchor-patch', 'labels']) if (typeof flags[flag] === 'string') argv.push(...valueArgv(flag, flags[flag]))
    for (const flag of ['fuzzy-commands', 'reverse', 'no-self']) if (flags[flag]) argv.push(`--${flag}`)
    return { ...written(await run(argv)), table: true }
  }
  if (sub === 'labels') return positional.length < 1 || positional.length > 2 ? rejected('Usage: /obs labels <sidecar> [<other sidecar>]')
    : written(await run(['labels', '--sidecar', positional[0]!, '--artifacts', path.join(backend.runtime.cache, 'label-views'), ...(positional[1] ? ['--other', positional[1]] : [])]))
  if (sub === 'attribution' || sub === 'brief') {
    const selected = await source(), argv = [sub, ...selected.argv]
    for (const flag of ['reference-root', 'agent', 'instance']) if (typeof flags[flag] === 'string') argv.push(...valueArgv(flag, flags[flag]))
    const doc = await run(argv)
    if (sub === 'attribution') return { text: attributionText(doc as AttributionDoc), data: doc }
    const result = written(doc)
    result.text = result.text.replace(/\bdecaf(?:[-_]attribution)?\b/gi, 'attribution')
    return result
  }
  if (sub === 'collect' || sub === 'converge-cli') {
    const pass = passArgs(input)
    if (sub === 'collect' && pass[0] === 'pi') {
      if (positional.length > 2 || Object.keys(flags).some(flag => !['session', 'o', 'out'].includes(flag))) return rejected('Usage: /obs collect pi [output-file|-] [--session ID|PATH]')
      const selected = await source()
      const original = await readFile(selected.transcript, 'utf8')
      let rows: unknown
      try { rows = JSON.parse(original) } catch { /* Native Pi files are JSONL. */ }
      const first = Array.isArray(rows) ? rows[0] : JSON.parse(original.split('\n').find(line => line.trim()) ?? 'null')
      if (first?.type !== 'session' || ![1, 2, 3].includes(first.version)) throw new Error('Pi collection requires a native Pi session or a captured Pi tree.')
      const text = Array.isArray(rows) ? rows.map(row => JSON.stringify(row)).join('\n') + '\n' : original
      const name = output ?? positional[1]
      if (name === '-') return { text: Buffer.byteLength(text) > 60_000 ? `${text.slice(0, 60_000)}\nClipped; complete capture: ${selected.transcript}` : text, path: selected.transcript }
      const destination = path.resolve(ctx.cwd, (name ?? path.join(selected.artifacts, 'pi-session.jsonl')).replace(/^~(?=[/\\])/, homedir()))
      await protectNativeOutput(ctx, [destination])
      for (const input of [selected.transcript, ctx.sessionManager.getSessionFile()].filter((file): file is string => Boolean(file))) {
        const [left, right] = await Promise.all([stat(input), stat(destination).catch(() => undefined)])
        if (await realpath(input) === await realpath(destination).catch(() => destination) || (right && left.dev === right.dev && left.ino === right.ino)) throw new Error('Collection output would overwrite a session source. Choose another path.')
      }
      await atomicFile(destination, text)
      return { text: `Pi session exported: ${destination}`, path: destination }
    }
    if (!pass.length) return { text: 'Use /obs collect pi [output-file|-] [--session ID|PATH]; other collectors: cursor, codearts.' }
    const doc = await run([sub, ...(sub === 'converge-cli' ? ['--artifacts', path.join(backend.runtime.cache, 'converge')] : []), '--', ...pass])
    return { ...written(doc), text: String(doc.text ?? doc.stdout ?? doc.path ?? pretty(doc)), ...(doc.exit ? { outcome: 'error' as const } : {}) }
  }
  if (sub === 'setup') {
    const extras = parseExtras(flags.extras), source = flags.source
    if (!extras || source === true || (typeof source === 'string' && !source.trim())) return rejected('Usage: /obs setup [--extras all|none|charts,app] [--source S]')
    const env = await backend.runtime.setup(extras, source, signal)
    return { text: `✓ TrajViz ready: ${env.python}\nSource: ${env.source}\nExtras: ${env.extras.join(', ') || '—'}\nNext: /obs` }
  }
  if (sub === 'doctor') {
    const llmMode = backend.options.llm ?? 'session'
    try {
      const doc = await backend.runtime.run<DoctorDoc>(doctorArgs(llmMode, ctx.cwd), signal)
      return { text: doctorText(doc, { host: 'Pi', llmMode }), data: doc }
    } catch (error) {
      if (error instanceof RuntimeUnavailable) return { text: doctorUnavailable({ host: 'Pi' }), outcome: 'empty' }
      throw error
    }
  }
  return rejected('Unknown command. Run /obs help.')
}
