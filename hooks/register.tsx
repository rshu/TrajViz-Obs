import type { Register } from 'claude-code'
import type { Language } from '../shared/language'
import { isCurrentSnapshot } from './lib/actions'
import { obsCompletions, parseArgs } from './lib/args'
import { safeRenderText } from './lib/format'
import { resetServers, stopAll } from './lib/servers'
import { clearLegacyPin, forgetTranscript, rememberTranscript } from './lib/session'
import { isEmpty, parseSnapshotId } from './lib/snapshot'
import { finishTelemetry, reportTelemetry, setTelemetrySurface, telemetryConsentAtStart } from './lib/telemetry'
import { capturePromptObservation, capturePromptRequest, createPromptCapture, finishPromptCapture, promptRequestCorrelation } from './lib/prompt-capture'
import { OBS_TOOL, serveTool } from './lib/tool'
import { onTurnComplete, resetStatusLine, setStatusPresentation } from './lib/watch'
import { readDashboards, readFlags, readLatest, readPaneTab, readRefresh, readSavedPane, readSnapshotMember, resetRefreshLock, seedFlags } from './lib/state'
import { commandFailure, dispatch } from './commands/index'
import { dismissPane, paneOpening } from './commands/pane'
import { cardColumns, renderCard, showsButtons } from './render/card'
import { dismissReview, renderConfirmation } from './render/confirmation'
import { backInspection, cancelInspection, clearInspection, type Inspection } from './render/inspection'
import { paneShortcut, paneUsage, renderPane, renderPaneFailure, selectTab, showPaneKeys } from './render/pane'
import { scheduleUpdateNotice, type UpdateNoticeTrigger } from './lib/update-notice'

export const register: Register = (on, options) => {
  let started = false
  let interactiveTerminal = false
  let interactiveSession = false
  let colorless = false
  let currentLanguage: Language = 'en'
  const updateNotice: UpdateNoticeTrigger = {}
  const inspection: Inspection = {}
  let promptCapture = createPromptCapture(options)

  // Observe prompt components without changing their text or claiming an agent/request scope.
  on('prompt.compose', async ($, e, next) => {
    const capture = promptCapture
    const result = await next(e)
    await capturePromptObservation($, capture, { stage: 'component.compose', model: { id: e.model }, data: { input: e, output: result, linkage: 'unlinked' } })
    return result
  })
  on('prompt.section', async ($, e, next) => {
    const capture = promptCapture
    const result = await next(e)
    await capturePromptObservation($, capture, { stage: 'component.section', data: { input: e, output: result, linkage: 'unlinked' } })
    return result
  })
  on('prompt.context', async ($, e, next) => {
    const capture = promptCapture
    const result = await next(e)
    await capturePromptObservation($, capture, { stage: 'component.context', data: { input: e, output: result, linkage: 'unlinked' } })
    return result
  })
  on('prompt.attachment', async ($, e, next) => {
    const capture = promptCapture
    const result = await next(e)
    await capturePromptObservation($, capture, { stage: 'component.attachment',
      correlation: { agent_id: e.agentId ?? null, scope: e.agentId ? 'agent' : 'main' }, data: { input: e, output: result, linkage: 'request_unlinked' } })
    return result
  })
  on('skill.prompt', async ($, e, next) => {
    const capture = promptCapture
    const result = await next(e)
    await capturePromptObservation($, capture, { stage: 'component.skill', data: { input: e, output: result, linkage: 'unlinked' } })
    return result
  })
  on('tool.describe', async ($, e, next) => {
    const capture = promptCapture
    const result = await next(e)
    await capturePromptObservation($, capture, { stage: 'component.tool', data: { input: e, output: result, linkage: 'unlinked' } })
    return result
  })
  on('turn.step', async function* ($, e, next) {
    const capture = promptCapture
    await capturePromptRequest($, capture, e)
    let completed = false
    try {
      const result = yield* next(e)
      completed = true
      await capturePromptObservation($, capture, { stage: 'request.complete', kind: 'primary', correlation: promptRequestCorrelation(e),
        data: { usage: result.usage, stop_reason: result.stopReason, outcome: result.stopReason === null ? 'unavailable' : 'success' } })
      return result
    } catch (error) {
      completed = true
      await capturePromptObservation($, capture, { stage: 'request.complete', kind: 'primary', correlation: promptRequestCorrelation(e),
        data: { outcome: error instanceof Error && error.name === 'AbortError' ? 'cancelled' : 'error' } })
      throw error
    } finally {
      if (!completed) await capturePromptObservation($, capture, { stage: 'request.complete', kind: 'primary', correlation: promptRequestCorrelation(e), data: { outcome: 'cancelled' } })
    }
  })
  on('session.start', async ($, e, next) => {
    interactiveTerminal = e.isInteractive && e.surface === 'terminal'
    colorless = interactiveTerminal && (Boolean(await $.env.get('NO_COLOR').catch(() => undefined)) || await $.env.get('TERM').catch(() => undefined) === 'dumb')
    setStatusPresentation(!colorless)
    interactiveSession = e.isInteractive || e.surface === 'desktop' || e.surface === 'vscode'
    if (promptCapture.stopped) promptCapture = createPromptCapture(options)
    // Session state survives a reload; the old environment's operations do
    // not. A duplicate start in this live environment must retain its locks.
    if (!started) {
      started = true
      await resetRefreshLock($)
      await clearLegacyPin($)
    }
    await $.command.register({
      name: 'obs',
      description: "Visualize and diagnose this session's trajectory with TrajViz",
      argumentHint: '[overview|dashboard|pane|issues|health|analyze|fixes|json|update|help] [--session id]',
      immediate: true,
    })
    // --tools '' and some hosts deliberately disable model tools. The slash
    // command and live UI still work, so optional registration cannot abort
    // their flags and dashboard initialization.
    try {
      await $.tool.register(OBS_TOOL)
    } catch (error) {
      $.ui.log(`obs model tool unavailable: ${error instanceof Error ? error.message : String(error)}`, { to: 'debug' })
    }
    const previouslyEnabled = (await readFlags($)).statusline
    await seedFlags($, options, e.isInteractive)
    currentLanguage = (await readFlags($)).language ?? 'en'
    // Usage may be delayed; a status draw must not hold up plugin startup.
    void resetStatusLine($, previouslyEnabled, interactiveSession).catch(error => {
      $.ui.log(`obs statusline: ${error instanceof Error ? error.message : String(error)}`, { to: 'debug' })
    })
    // A restarted function environment (a config change or source reload)
    // has lost its previous children, so the dashboard state follows.
    await resetServers($)
    setTelemetrySurface(e.surface, e.isInteractive)
    void reportTelemetry($, options, 'activation', 'success', 0)
    return next(e)
  })

  on('prompt.autocomplete', { text: /^\/obs[ \t]+(?:help[ \t]+)?[a-z_]+$/ }, async (_$, e, next) => {
    const base = await next(e)
    const candidates = obsCompletions(e.text, e.start, e.cursor)
    return { suggestions: [...base.suggestions, ...candidates.map(text => ({ text }))] }
  })

  on('command.run', { command: 'obs' }, async ($, e) => {
    try {
      const personRequested = e.origin?.kind === 'composer' || e.origin?.kind === 'bridge'
      if (e.presentation?.isColorless) colorless = true
      setStatusPresentation(!colorless, e.presentation?.columns)
      const parsed = parseArgs(e.args)
      if (e.args.trim() === '' || parsed.sub === 'pane' && parsed.positional[0] === 'close') clearInspection(inspection)
      void scheduleUpdateNotice($, updateNotice, { interactive: interactiveSession, personRequested, sub: parsed.sub })
      const result = await dispatch($, { args: e.args, parsed, options, presentation: e.presentation, personRequested, interactiveTerminal, interactiveSession })
      if (parsed.sub === 'language' || parsed.sub === 'lang') currentLanguage = (await readFlags($)).language ?? 'en'
      return result
    } catch (error) {
      return { text: `obs: ${error instanceof Error ? error.message : String(error)}` }
    }
  }).catch((_$, e, next) => commandFailure(e.args, next.error))

  // The obs tool, answered here: the model's call never reaches a server.
  on('tool.call', { tool: 'mcp__trajviz-obs__obs' }, ($, e) => serveTool($, options, e))

  on('ui.render', { component: 'Pane', requestId: /^obs-confirm-[0-9]+$/ }, ($, e) => renderConfirmation($, e, colorless && e.surface === 'terminal', currentLanguage))

  // The overview card: the text output row drawn from the snapshot its
  // provenance line names (never the latest). An error row carries no id,
  // and a pruned member is gone: both leave the row to the engine.
  on('ui.render', { component: 'CommandOutput', props: { command: 'obs' } }, async ($, e, next) => {
    const id = parseSnapshotId(e.props.text)
    if (id === null) return next(e)
    const snap = await readSnapshotMember($, id)
    if (snap === null || isEmpty(snap)) return next(e)
    const marker = e.props.text.split('\n', 2)[1]
    let savedLabel = marker?.startsWith('Saved session · ') ? marker : undefined
    if (!savedLabel && !await isCurrentSnapshot($, snap)) savedLabel = 'Saved session · one-time view'
    return safeRenderText(renderCard($, e, snap, { language: currentLanguage, options, savedLabel, showButtons: showsButtons(e), columns: cardColumns(e), usage: snap.engine_usage ?? null, colorless: colorless && e.surface === 'terminal' }))
  })

  // The live pane (`$.ui.open({ id: 'obs' })`): the latest snapshot on the
  // open tab. Each state read subscribes the pane, so a new snapshot, a tab
  // press or a flag change redraws it.
  on('ui.render', { component: 'Pane', requestId: 'obs' }, async ($, e) => {
    const selected = await readSavedPane($)
    const snap = selected?.snap ?? await readLatest($)
    const tab = await readPaneTab($)
    const flags = await readFlags($)
    currentLanguage = flags.language ?? 'en'
    const dashboards = await readDashboards($)
    const refresh = await readRefresh($)
    const phase = refresh.busy ? refresh.phase ?? 'Analyzing steps…' : paneOpening() ? 'Opening session…' : undefined
    const capturedUsage = snap !== null && !isEmpty(snap) ? snap.engine_usage ?? null : null
    const usage = tab !== 1 && tab !== 6 ? null
      : selected || phase || !snap || isEmpty(snap) || (e.surface === 'terminal' && inspection.keys) ? capturedUsage : await paneUsage($, tab, capturedUsage)
    return safeRenderText(renderPane($, e, snap, tab, flags, dashboards, {
      options, inspection, selected, phase, colorless: colorless && e.surface === 'terminal', usage,
    }))
  }).catch(($, e, next) => safeRenderText(renderPaneFailure($, e, next.error, options, currentLanguage)))

  // No prompt, other panes, or modified chords. ui.key has a 50 ms
  // deadline, so let the tab state update independently of key handling.
  on('ui.key', { component: 'Pane', requestId: 'obs', key: /^(tab|escape|j|k|[1-7])$/ }, ($, e, next) => {
    const action = paneShortcut(e, inspection.mode, !!inspection.keys, inspection.compactTabs)
    if (!action) return next(e)
    if (action === 'pane:scrollUp' || action === 'pane:scrollDown') return next({ ...e, action })
    if (action === 'stay') return {}
    if (action === 'hideKeys') showPaneKeys($, inspection, undefined)
    else if (action === 'cancel') void cancelInspection($, inspection, inspection.language).catch(() => $.ui.toast('Could not return. Press 1–7 to switch tabs.'))
    else if (action === 'back') void backInspection($, inspection).catch(() => $.ui.toast('Could not return. Press b to try again.'))
    else void selectTab($, action, { options, inspection }).catch(() => $.ui.toast('Could not switch tabs. Press 1–7 to try again.'))
    return {}
  })

  // Slash commands report their own close. The host raises this separately
  // for its native close mark and keyboard shortcut.
  on('ui.close', { id: 'obs', origin: { kind: 'person' } }, async ($, e, next) => {
    const startedAt = Date.now()
    const consentAtStart = telemetryConsentAtStart($)
    const closed = await next(e)
    if (closed.deny === undefined) {
      clearInspection(inspection)
      await dismissPane($)
    }
    void reportTelemetry($, options, 'pane.close', closed.deny === undefined ? 'success' : 'error', Date.now() - startedAt, consentAtStart)
    return closed
  })

  // Live refresh: after a main-loop turn (`e.agentId` absent), one more
  // snapshot for the open pane or the status line, detached from the
  // dispatch so the answer is never held for it.
  on('turn.complete', async ($, e, next) => {
    const done = await next(e)
    if (e.agentId === undefined) void onTurnComplete($, options)
    return done
  })

  // The dashboards are the session's: its end ends their children.
  on('session.end', async ($, e, next) => {
    clearInspection(inspection)
    await dismissPane($)
    await dismissReview($)
    if (e.reason === 'clear' || e.reason === 'resume') await forgetTranscript($)
    const telemetry = e.reason === 'clear' || e.reason === 'resume' ? undefined : finishTelemetry($)
    await stopAll($)
    await telemetry
    await finishPromptCapture($, promptCapture)
    // /clear and /resume change the conversation without a new session.start.
    if (e.reason === 'clear' || e.reason === 'resume') promptCapture = createPromptCapture(options)
    return next(e)
  })

  // Observe-only pass-throughs: each carries the transcript Claude Code is
  // writing, the latest of which is the session to analyze.
  on('classic.SessionStart', async ($, e, next) => {
    if (e.source === 'clear' || e.source === 'resume') {
      clearInspection(inspection)
      await dismissReview($)
    }
    await rememberTranscript($, e)
    return next(e)
  }).catch(($, e, next) => next(e))
  on('classic.Stop', async ($, e, next) => {
    await rememberTranscript($, e)
    return next(e)
  }).catch(($, e, next) => next(e))
  on('classic.UserPromptSubmit', async ($, e, next) => {
    await rememberTranscript($, e)
    return next(e)
  }).catch(($, e, next) => next(e))
}
