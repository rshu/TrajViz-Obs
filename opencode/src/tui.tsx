import { uiText, commandResultText, languageCommand, localizedPageLabel, type Language } from './shared/language.js'
import { caption, keyLabel } from './ui-language.js'
import { Plugin } from '@opencode/plugin/tui'
import { ErrorBoundary, For, Match, Show, Switch, createEffect, createMemo, createSignal, on, onCleanup, onMount } from 'solid-js'
import { useTerminalDimensions } from '@opentui/solid'
import type { ScrollBoxRenderable } from '@opentui/core'
import { captureSession } from './collect.js'
import { elapsedLabel } from './activity.js'
import { cleanupReview, fixReview, listenForFork } from './fork.js'
import { createInteractionReporter } from './interaction.js'
import { Obs, type CommandResult, type UsageInteraction } from './rpc.js'
import { analyzeSelection, parseArgs, passArgs, quoteOption } from './shared/args.js'
import { isSessionlessCommand, needsSessionSource, validateArguments } from './command-args.js'
import { usageFeature } from './usage-features.js'
import { CANCELLED, statusIcon, statusLineLabel } from './shared/display.js'
import { horizontalRule, lineGaugeParts } from './shared/tui-widgets.js'
import { FrameBox, phaseRatio, scrollbarOptions, SectionBand } from './tui-frame.js'
import { terminalCopyAction } from './tui-copy.js'
import { ViewPages } from './tui-pages.js'
import { PAGED_COMMANDS, ASK_ISSUE, canReopen, copyInTerminal, modelCopyAction, privateRetry, withTarget, TABS, commandDisplay, resultText, localTime, watchLabel, duration, errorMessage as errorText, failures, tokenBreakdown, terminalTabs, quantity, resultNavigation, resultTitle, stepResultNavigation, type PageRequest, safeText, sections, statusEnabled, type Section } from './tui-model.js'
import { agentFailureTone, comparisonTone, fixPreviewRows, metricTone, resultFragments, type Tone } from './presentation.js'
import { detailActions, ShortcutGuide, TerminalToolbar } from './tui-shortcuts.js'
import { TerminalActivity, TerminalHealth } from './tui-health.js'
import { issueNavigation, terminalHighlight, TerminalIssues, TerminalSteps } from './tui-issues.js'
import { TerminalCharts, TerminalText, terminalPalette, chartLabel } from './tui-charts.js'
import { StatusFooter } from './tui-status.js'
import { updatePlugin } from './update.js'
import { UpdateNotices } from './update-notice.js'
import { openDashboard } from './open-dashboard.js'
import { canCheckForUpdates, UPDATE_TOAST_MS, type UpdateNoticeState } from './shared/update-notice.js'
import type { EmptySnapshot, Snapshot } from './types.js'

type SnapshotDoc = Snapshot | EmptySnapshot
type Job = { dialog?: boolean; keepCurrent?: boolean; error?: boolean; args: string; sessionID: string; targetID?: string; tab?: string; text: string; tableSource?: string; started?: number; pending: boolean; url?: string; path?: string; snapshot?: SnapshotDoc; data?: unknown }
type UIState = {
  tab: number
  selected: Record<string, string>
  files: Record<string, { origin: string; selector: string; captureSessionID?: string }>
  snapshots: Record<string, SnapshotDoc>
  errors: Record<string, string>
  jobs: Record<string, Job>
  running: Record<string, string>
}
type Panel = { name: string; sessionID: string; width: number; presentation: 'panel' | 'fullscreen'; focused: boolean; focus(): void; close(): void; toggleFullscreen(): void }
const PANEL = 'trajviz-obs'
const displayResult = (text: string, model = false): string => {
  const clean = safeText(text)
  return clean.length > 64_000 ? `${clean.slice(0, 64_000)}\n\nDisplay clipped. ${model ? 'Press c to copy the full response.' : 'Use /obs json for full session data.'}` : clean
}
// Leave space for the host frame, title, actions and key hints. Short results
// shrink to fit. A scrollbox keeps long or word-wrapped content reachable.
function dialogRows(text: string, width: number, maximum: number): number {
  let rows = 1
  for (const line of text.split('\n')) {
    rows += Math.max(1, Math.ceil(Bun.stringWidth(line) / width))
    if (rows >= maximum) return maximum
  }
  return Math.max(3, rows)
}

/** Direct UI commands never submit an agent prompt or alter conversation history. */
export function setup(context: Plugin.Context): () => void {
  let mountedPanel: Panel | undefined
  const [resultID, setResultID] = createSignal<string>()
  const [confirmation, setConfirmation] = createSignal<{ action: 'update' | 'model' | 'fix' | 'install' | 'cleanup'; accept(): void; cancel(reason?: 'reconnect'): void; move(amount: number): void; page(direction: number): void }>()
  const [settings, updateSettings] = context.storage.store<{ watch: boolean; statusline: boolean | null; language?: Language }>('settings', {
    initial: { watch: context.options.watch !== false, statusline: typeof context.options.statusline === 'boolean' ? context.options.statusline : null },
  })
  const lang = (): Language => settings.language === 'zh-CN' ? 'zh-CN' : 'en'
  const setLang = (value: Language) => updateSettings(draft => { draft.language = value })
  const t = (label: string) => caption(lang(), label)
  const [noticeStates, updateNoticeStates] = context.storage.store<{ values: Record<string, UpdateNoticeState> }>('update-notices', { initial: { values: {} } })
  const [state, update] = context.storage.memory<UIState>('ui-v1', {
    initial: { tab: 0, selected: {}, files: {}, snapshots: {}, errors: {}, jobs: {}, running: {} },
  })
  let disposed = false
  const aborts = new Set<AbortController>()
  const jobs = new Map<string, AbortController>()
  const views = new Map<string, ViewPages>()
  const nativeUpdates = new Map<string, typeof context.client>()
  const timers = new Map<string, ReturnType<typeof setTimeout>>()
  type Refresh = { progressID: string; controller: AbortController; started: number; client: typeof context.client; origin?: string; text?: string }
  const refreshing = new Map<string, Refresh>()
  const [revision, revise] = createSignal(0)
  const loading = (id: string) => { revision(); return refreshing.get(id) }
  const dirty = new Set<string>()
  const generations = new Map<string, number>()
  const claim = (id: string): number => {
    const generation = (generations.get(id) ?? 0) + 1
    generations.set(id, generation)
    return generation
  }
  const selected = (base: string): string => state.selected[base] ?? base
  const showStatus = (base: string) => statusEnabled(settings.statusline, state.snapshots[base])
  const location = (id: string) => context.data.session.get(id)?.location ?? context.location ?? context.data.location.default()
  const active = (): string | undefined => {
    const route = context.ui.router.current()
    return route.type === 'session' ? route.sessionID : context.ui.panel.current()?.sessionID
  }
  const notice = (message: string, error = false, duration?: number) => context.ui.toast.show({ ...(duration ? { duration } : {}), title: 'TrajViz Obs', message: safeText(message), variant: error ? 'error' : 'info' })
  const updateNotices = new UpdateNotices(text => notice(text, false, UPDATE_TOAST_MS), { read: key => noticeStates.values[key], write: (key, value) => updateNoticeStates(draft => { draft.values[key] = value }) })
  const rpc = () => context.client.rpc(Obs)
  const reportInteraction = createInteractionReporter('terminal')
  function beginInteraction(base: string, started: number) {
    if (disposed) return
    try {
      const client = context.client
      const finish = reportInteraction(client, location(base), started)
      return (feature: UsageInteraction['feature'], outcome: UsageInteraction['outcome']): void => {
        try { if (!disposed && context.client === client) void finish?.(feature, outcome) }
        catch { /* The UI can be reloading or between connections. */ }
      }
    } catch { /* The UI can be reloading or between connections. */ }
  }
  function interaction(base: string, feature: UsageInteraction['feature'], outcome: UsageInteraction['outcome'], started: number): void {
    beginInteraction(base, started)?.(feature, outcome)
  }
  function paneAction(base: string, feature: 'pane.tab' | 'pane.expand' | 'pane.close', action: () => void): void {
    const started = performance.now()
    let outcome: UsageInteraction['outcome'] = 'error'
    try { action(); outcome = 'success' }
    finally { interaction(base, feature, outcome, started) }
  }
  // Memory survives reload, but the old generation's asynchronous work does not.
  for (const [base, runID] of Object.entries(state.running)) {
    void rpc().cancel({ runID }, { location: location(base) }).catch(() => {})
    update(draft => {
      delete draft.running[base]
      if (draft.jobs[runID]) { draft.jobs[runID]!.pending = false; draft.jobs[runID]!.text = 'Obs command interrupted by plugin reload.' }
    })
  }

  async function sync(id: string, signal: AbortSignal): Promise<void> {
    const client = context.client
    const source = await captureSession(client, id, signal)
    signal.throwIfAborted()
    if (client !== context.client) throw new Error('The server reconnected. Run the command again to refresh its result.')
    await client.rpc(Obs).sync({ source }, { location: location(id), signal })
  }

  async function refresh(id: string): Promise<UsageInteraction['outcome']> {
    if (disposed || id === 'home') return 'cancelled'
    if (refreshing.has(id)) { dirty.add(id); return 'cancelled' }
    const generation = claim(id)
    const controller = new AbortController()
    const pending: Refresh = { progressID: crypto.randomUUID(), controller, started: performance.now(), client: context.client }
    refreshing.set(id, pending)
    revise(n => n + 1)
    aborts.add(controller)
    try {
      const file = state.files[id]
      if (!file) await sync(id, controller.signal)
      controller.signal.throwIfAborted()
      const origin = file?.origin ?? id
      pending.origin = origin
      const snapshot = await rpc().snapshot({ sessionID: origin, progressID: pending.progressID, useSynced: true, ...(file ? { selector: file.selector, ...(file.captureSessionID ? { captureSessionID: file.captureSessionID } : {}) } : {}) }, { location: location(origin), signal: controller.signal })
      if (disposed || controller.signal.aborted || pending.client !== context.client || generations.get(id) !== generation) return 'cancelled'
      update(draft => { draft.snapshots[id] = snapshot; delete draft.errors[id] })
      return snapshot.empty ? 'empty' : 'success'
    } catch (error) {
      if (!disposed && !controller.signal.aborted && generations.get(id) === generation) update(draft => { draft.errors[id] = errorText(error) })
      return disposed || controller.signal.aborted ? 'cancelled' : 'error'
    } finally {
      aborts.delete(controller)
      refreshing.delete(id)
      if (!disposed) revise(n => n + 1)
      if (dirty.delete(id) && !disposed && !controller.signal.aborted) schedule(id)
    }
  }

  function schedule(id: string): void {
    if (disposed || timers.has(id)) return
    timers.set(id, setTimeout(() => { timers.delete(id); void refresh(id) }, 350))
  }

  // The prompt always describes the conversation the user is typing in.
  // A pinned native session can update alongside it, a file only on request.
  function visibleSessions() {
    const base = active()
    const sessions = new Set<string>()
    if (base) {
      if (showStatus(base)) sessions.add(base)
      const target = selected(base)
      if (context.ui.panel.current()?.name === PANEL && !state.files[target]) sessions.add(target)
    }
    return sessions
  }

  function changed(id: string): void {
    if (!settings.watch) return
    for (const target of visibleSessions()) {
      if (target === id || context.data.session.family(target).includes(id)) schedule(target)
    }
  }

  let stopChanged = () => {}
  let stopProgress = () => {}
  let stopCapture = () => {}
  let subscribedClient: typeof context.client | undefined
  const captureReads = new Set<AbortController>()
  function subscribe(): void {
    stopChanged()
    stopProgress()
    stopCapture()
    for (const controller of captureReads) controller.abort()
    const client = context.client
    if (subscribedClient && subscribedClient !== client) for (const [id, owner] of nativeUpdates) if (owner === subscribedClient) jobs.get(id)?.abort()
    if (subscribedClient) reportInteraction.reset(subscribedClient)
    subscribedClient = client
    const peer = client.rpc(Obs)
    stopCapture = peer.events.on('capture', event => {
      const controller = new AbortController()
      captureReads.add(controller); aborts.add(controller)
      const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(15_000)])
      void (async () => {
        try {
          const source = await captureSession(client, event.data.sessionID, signal)
          signal.throwIfAborted()
          if (!disposed) await peer.sync({ source, requestID: event.data.requestID }, { location: { directory: source.directory }, signal })
        } catch { /* Another window may answer first; cancelled or expired requests are harmless. */ }
        finally { captureReads.delete(controller); aborts.delete(controller) }
      })()
    })
    stopChanged = rpc().events.on('changed', event => changed(event.data.sessionID))
    stopProgress = rpc().events.on('progress', event => {
      const job = state.jobs[event.data.runID]
      if (job?.pending && !privateRetry(job.args)) update(draft => { draft.jobs[event.data.runID]!.text = displayResult(event.data.text) })
      for (const request of refreshing.values()) {
        if (request.progressID !== event.data.runID || request.client !== client || request.controller.signal.aborted) continue
        request.text = displayResult(event.data.text)
        revise(n => n + 1)
        break
      }
    })
  }
  subscribe()
  const stopEvents = context.data.listen(({ details }) => {
    if (details.type === 'server.connected') {
      views.clear()
      confirmation()?.cancel('reconnect')
      for (const id of nativeUpdates.keys()) jobs.get(id)?.abort()
      subscribe()
      for (const target of visibleSessions()) schedule(target)
    } else if (/^session\.(?:execution\.|compaction\.|tool\.|usage\.|revert\.|deleted|moved)/.test(details.type)) {
      const data = details.data as unknown as { sessionID?: unknown }
      if (typeof data.sessionID === 'string') changed(data.sessionID)
    }
  })

  async function cancel(base?: string): Promise<void> {
    const id = base ?? active() ?? 'home'
    const runID = state.running[id]
    if (!runID) {
      const target = selected(id), request = refreshing.get(target)
      if (!request) { notice('No obs command is running for this session.'); return }
      clearTimeout(timers.get(target)); timers.delete(target)
      update(draft => { draft.errors[target] = 'Refresh cancelled.' })
      request.controller.abort()
      if (request.origin) void request.client.rpc(Obs).cancel({ runID: request.progressID },
        { location: location(request.origin), signal: AbortSignal.timeout(5000) }).catch(() => {})
      return
    }
    jobs.get(runID)?.abort()
    if (nativeUpdates.has(runID)) { notice('Stopped waiting for the Obs update. A dispatched update may still finish on the server.'); return }
    try {
      const result = await rpc().cancel({ runID }, { location: location(id) })
      notice(result.cancelled ? 'Cancelling obs command…' : 'The obs command has already finished.')
    } catch (error) { notice(errorText(error), true) }
  }

  const openURL = (value: string) => openDashboard(value, notice)

  const palette = () => terminalPalette(context.theme)
  const Action = (props: { label: string; run(): void; tone?: Tone | 'muted' }): ReturnType<typeof Text> => {
    const parts = () => /^(\S+)(\s+.*)?$/.exec(keyLabel(lang(), props.label))
    const key = () => parts()?.[1] ?? props.label
    const rest = () => parts()?.[2] ?? ''
    const fg = () => props.tone === 'muted' ? palette().muted : props.tone ? palette().tone(props.tone) : palette().tone('info')
    return <text fg={palette().muted} onMouseDown={props.run}>
      [<span style={{ fg: fg() }}><b>{key()}</b></span><span style={{ fg: fg() }}>{rest()}</span>]
    </text>
  }
  const Text = (props: { children: string; muted?: boolean; tone?: Tone }) => <TerminalText palette={palette()} muted={props.muted} tone={props.tone}>{props.children}</TerminalText>

  let openResult: string | undefined
  function showResult(runID: string, back?: PageRequest, retry?: () => string): void {
    openResult = runID
    context.ui.dialog.show(() => <Result runID={runID} back={back} retry={retry} />, () => {
      if (openResult === runID) openResult = undefined
    })
    context.ui.dialog.set({ size: 'large', centered: true })
  }

  // A native dialog.confirm() can remain pending after a command or its plugin
  // has been cancelled. Own the dialog so only this prompt closes on abort.
  function confirmAction(base: string, action: 'update' | 'model' | 'fix' | 'install' | 'cleanup', question: { title: string; message: string }, signal: AbortSignal, restore: () => void): Promise<boolean> {
    // The user may have dismissed the loading dialog and navigated away
    // while the original session's plan was being prepared.
    const current = () => (active() ?? 'home') === base
    return new Promise(resolve => {
      if (signal.aborted || !current()) { resolve(false); return }
      let visible = false, settled = false, scroll: ScrollBoxRenderable | undefined
      const finish = (accepted: boolean, close: boolean, reason?: 'reconnect') => {
        if (settled) return
        const owned = visible && confirmation() === controls
        visible = false; settled = true
        if (confirmation() === controls) setConfirmation(undefined)
        signal.removeEventListener('abort', abort); resolve(accepted)
        if (close && owned) context.ui.dialog.clear()
        // Native dismissals also call onClose. Report a decline exactly once,
        // without echoing a command abort, reload or superseded confirmation.
        if (owned && !accepted && !disposed && !signal.aborted && current()) {
          const message = {
            fix: 'Cancelled. No fix was applied.',
            model: 'Cancelled. No model call was made.',
            update: 'Update cancelled. No changes were made.',
            install: 'Cancelled. Dashboard extra was not installed.',
            cleanup: 'Cancelled. Detached copy was not removed.',
          }[action]
          notice(reason === 'reconnect' ? `OpenCode reconnected. ${message} Run the command again.` : CANCELLED)
        }
      }
      const abort = () => finish(false, true)
      const accept = () => {
        if (!visible || settled || confirmation() !== controls) return
        if (!current()) return finish(false, true)
        finish(true, false)
        restore()
      }
      const controls = {
        action, accept,
        cancel: (reason?: 'reconnect') => finish(false, true, reason),
        move: (amount: number) => scroll?.scrollBy(amount),
        page: (direction: number) => scroll?.scrollBy(direction * Math.max(1, (scroll?.height ?? 4) - 1)),
      }
      signal.addEventListener('abort', abort, { once: true })
      try {
        visible = true; setConfirmation(controls)
        const Confirmation = () => {
          createEffect(() => { if (!current()) controls.cancel() })
          const terminal = useTerminalDimensions()
          const fix = action === 'fix'
          const [measured, setMeasured] = createSignal(0)
          const width = () => Math.max(24, measured() || Math.min(96, terminal().width - 12))
          const rows = createMemo(() => dialogRows(question.message, width(), Math.max(3, Math.floor(terminal().height * 0.75) - 10)))
          // Submit and confirm must be separate key presses. Bind only after
          // this dialog mounts, and ignore repeats from a held Enter key.
          const [ready, setReady] = createSignal(false)
          onMount(() => {
            const timer = setTimeout(() => setReady(true), 0)
            onCleanup(() => clearTimeout(timer))
          })
          context.keymap.layer(() => ({
            mode: 'global', priority: 10, enabled: () => ready() && confirmation() === controls,
            commands: [
              ...['return', 'y'].map(bind => ({
                bind, title: 'Accept confirmation',
                run: (_: unknown, event?: { eventType?: string; repeated?: boolean }) => {
                  if (!ready() || confirmation() !== controls || (event?.eventType && event.eventType !== 'press') || event?.repeated) return
                  accept()
                },
              })),
              { bind: 'j', title: 'Scroll confirmation down', run: () => controls.move(1) },
              { bind: 'k', title: 'Scroll confirmation up', run: () => controls.move(-1) },
              { bind: 'home', title: 'Top of confirmation', run: () => scroll?.scrollTo(0) },
              { bind: 'end', title: 'Bottom of confirmation', run: () => scroll?.scrollTo(scroll.scrollHeight) },
            ],
          }))
          let savedScroll = 0
          const bindScroll = (el: ScrollBoxRenderable | undefined) => {
            if (scroll && scroll !== el) savedScroll = scroll.scrollTop
            scroll = el
            if (el && savedScroll > 0) queueMicrotask(() => { if (scroll === el) el.scrollTo(savedScroll) })
          }
          const bordered = () => terminal().height >= 22 && terminal().width >= 48
          const tight = () => terminal().height < 24
          const accentTone = (): Tone => action === 'cleanup' ? 'danger' : fix || action === 'update' ? 'warning' : 'info'
          const ruleW = () => measured() ? measured() + 2 : Math.max(8, width() - (bordered() ? 2 : 0))
          return <FrameBox mode={bordered() ? 'rounded' : 'none'} color={palette().tone(accentTone())} ascii={palette().ascii}
            gap={tight() ? 0 : 1} padding={tight() ? 0 : 1} paddingX={1}>
            <box flexDirection="column" flexShrink={0}>
              <text fg={palette().tone(accentTone())} wrapMode="word"><b>{caption(lang(), safeText(question.title))}</b></text>
              <text fg={palette().muted} wrapMode="none" truncate>{horizontalRule(ruleW(), palette().ascii)}</text>
            </box>
            <scrollbox ref={bindScroll} height={rows()} scrollX={false}
              verticalScrollbarOptions={scrollbarOptions(palette().tone(accentTone()))}
              onSizeChange={() => setMeasured(Math.max(8, (scroll?.width ?? 26) - 2))}>
              <Show when={fix} fallback={<Text>{safeText(question.message)}</Text>}>
                <For each={fixPreviewRows(question.message)}>{row => <Text tone={row.tone}>{row.text}</Text>}</For>
              </Show>
            </scrollbox>
            <box flexDirection="column" flexShrink={0}>
              <text fg={palette().muted} wrapMode="none" truncate>{horizontalRule(ruleW(), palette().ascii)}</text>
              <box flexDirection="row" flexWrap="wrap" gap={2}>
                <Action label="x Cancel" tone="muted" run={controls.cancel} />
                <Action label={fix ? 'y Apply fix' : action === 'update' ? 'u Update' : action === 'install' ? 'y Install' : action === 'cleanup' ? 'y Remove copy' : 'y Run'} tone={accentTone()} run={accept} />
              </box>
              <Text muted>{lang() === 'zh-CN' ? 'Enter/y 确认 · Esc/n/x 取消 · ↑↓ j/k PgUp/PgDn 滚动' : 'Enter/y accept · Esc/n/x cancel · ↑↓ j/k PgUp/PgDn scroll'}</Text>
            </box>
          </FrameBox>
        }
        context.ui.dialog.show(() => <Confirmation />, () => finish(false, false))
        context.ui.dialog.set({ size: 'large', centered: true })
      } catch { visible = false; finish(false, false) }
    })
  }

  function Result(props: { runID: string; back?: PageRequest; retry?: () => string }) {
    const job = () => state.jobs[props.runID]
    let visible = true
    const copy = createMemo(() => terminalCopyAction(job()))
    const copyResult = () => {
      const action = copy()
      if (!action || !visible || disposed || confirmation() || resultID() !== props.runID) return
      if (job()?.sessionID !== (active() ?? 'home')) return notice('Return to the result’s session to copy it.')
      notice(copyInTerminal(context.renderer, action.value))
    }
    const elapsed = elapsedLabel(() => job()?.pending ? job()?.started : undefined, true)
    let back = props.back
    const page = createMemo(() => {
      const current = job()
      return current && !current.pending ? resultNavigation(current.args, current.data, back) : undefined
    })
    const stepNav = createMemo(() => {
      const current = job()
      if (!current || current.pending) return undefined
      const targetKey = current.targetID ?? selected(current.sessionID)
      return stepResultNavigation(current.args, state.snapshots[targetKey], {
        error: current.error,
        hasResolvedTarget: current.targetID !== undefined,
      })
    })
    const changeStep = (direction: 'prev' | 'next') => {
      const current = job(), nav = stepNav(), target = nav?.[direction]
      if (target === undefined || !current || !ownsModal()) return
      if (current.sessionID !== (active() ?? 'home')) return notice('Return to the result’s session to inspect steps.')
      void execute(nav!.targetArgs(target), current.sessionID, 'dialog')
    }
    const changePage = (direction: 'previous' | 'next') => {
      const current = job(), request = page()?.[direction]
      if (!request || !current || !visible || confirmation() || resultID() !== props.runID) return
      if (current.sessionID !== (active() ?? 'home')) return notice('Return to the result’s session to change pages.')
      const pages = views.get(props.runID)
      const local = pages?.read(request.args)
      if (!local) return execute(request.args, current.sessionID, 'dialog', request.back, pages)
      back = request.back
      update(draft => {
        const entry = draft.jobs[props.runID]!
        entry.args = request.args
        entry.text = displayResult(local.text)
        entry.data = local.data
      })
      scroll?.scrollTo(0)
    }
    // OpenCode leaves the pane focused behind the modal. Give only the
    // topmost dialog the shared navigation keys, including during replacement.
    onMount(() => setResultID(props.runID))
    onCleanup(() => { visible = false; if (resultID() === props.runID) setResultID(undefined) })
    const terminal = useTerminalDimensions()
    const [measured, setMeasured] = createSignal(0)
    const width = () => Math.max(24, measured() || Math.min(96, terminal().width - 12))
    const snapshot = () => { const value = job()?.snapshot; return value && !value.empty ? value : undefined }
    let scroll: ScrollBoxRenderable | undefined
    let savedScroll = 0
    const bindScroll = (el: ScrollBoxRenderable | undefined) => {
      if (scroll && scroll !== el) savedScroll = scroll.scrollTop
      scroll = el
      if (el && savedScroll > 0) queueMicrotask(() => { if (scroll === el) el.scrollTo(savedScroll) })
    }
    const bordered = () => terminal().height >= 22 && terminal().width >= 48
    const tight = () => terminal().height < 24
    const bodyText = createMemo(() => {
      const current = job()
      const body = resultText(current, width(), Bun.stringWidth) || 'Loading…'
      return current ? commandResultText(lang(), parseArgs(current.args).sub, body, current.data) : body
    })
    const bodyHeight = createMemo(() => {
      const maximum = Math.max(3, Math.floor(terminal().height * 0.8) - (bordered() ? 13 : 11))
      return snapshot() || page() || props.retry?.() ? maximum : dialogRows(bodyText(), width(), maximum)
    })
    const ownsModal = () => visible && !disposed && !confirmation() && resultID() === props.runID
    const livePane = () => {
      if (!ownsModal()) return
      const current = job()
      const base = active()
      if (!base || current?.sessionID !== base) { notice('Return to the result’s session to open its live pane.'); return }
      if (current.pending || state.running[base]) { notice('Wait for the result before opening the pane.'); return }
      if (current.targetID) selectPaneTarget(base, current.targetID)
      // Only an explicit Open in pane should switch tabs behind a dialog.
      const tab = TABS.findIndex(name => name.toLowerCase() === current.tab?.toLowerCase())
      if (tab >= 0) update(draft => { draft.tab = tab })
      context.ui.dialog.clear(); void command('pane')
    }
    const browser = () => { if (!ownsModal()) return; const url = job()?.url; if (url) void openURL(url) }
    const cancelPending = () => {
      if (!ownsModal()) return
      const current = job()
      if (!current?.pending) return
      if (current.sessionID !== (active() ?? 'home')) return notice('Return to the result’s session to cancel it.')
      void cancel(current.sessionID)
    }
    const retryFailed = () => {
      if (!ownsModal()) return
      const current = job()
      if (!current?.args) return
      if (current.sessionID !== (active() ?? 'home')) return notice('Return to the result’s session to retry it.')
      context.ui.dialog.clear(); void command(current.args)
    }
    const runDoctor = () => { if (!ownsModal()) return; context.ui.dialog.clear(); void command('doctor') }
    const closeModal = () => { if (!ownsModal()) return; context.ui.dialog.clear() }
    // Returning from a step must not open or refresh the pane, which would
    // lose the exact position the user was inspecting.
    const backToPane = () => {
      const current = job()
      return current && !current.pending && !page()?.previous && current.sessionID === mountedPanel?.sessionID &&
        current.targetID === selected(current.sessionID) && ['step', 'dashboard', 'view', 'timeline', 'analyze', 'issues'].includes(parseArgs(current.args).sub)
    }
    context.keymap.layer(() => ({ mode: 'global', priority: 5, enabled: () => visible && resultID() === props.runID && !confirmation(), commands: [
      { bind: 'c', title: 'Cancel running command or copy result', enabled: () => !!job()?.pending || !!copy(),
        run: () => job()?.pending ? cancelPending() : copyResult() },
      { bind: 'r', title: 'Retry failed command', enabled: () => !job()?.pending && !!job()?.error, run: retryFailed },
      { bind: 'd', title: 'Run /obs doctor', enabled: () => !job()?.pending && !!job()?.error, run: runDoctor },
      { bind: 'p', title: 'Open live pane', run: livePane },
      { bind: 'o', title: 'Open dashboard URL', enabled: () => !!job()?.url, run: browser },
      { bind: '[', title: 'Previous step', enabled: () => stepNav()?.prev !== undefined, run: () => changeStep('prev') },
      { bind: ']', title: 'Next step', enabled: () => stepNav()?.next !== undefined, run: () => changeStep('next') },
      { bind: 'b', title: 'Previous rows or back to pane', enabled: () => !!page()?.previous || !!backToPane(),
        run: () => page()?.previous ? changePage('previous') : closeModal() },
      { bind: 'n', title: 'Next rows', enabled: () => !!page()?.next, run: () => changePage('next') },
      { bind: 'x', title: 'Close result', run: closeModal },
      ...['down', 'j'].map(bind => ({ bind, title: 'Scroll down', run: () => scroll?.scrollBy(1) })),
      ...['up', 'k'].map(bind => ({ bind, title: 'Scroll up', run: () => scroll?.scrollBy(-1) })),
      { bind: 'pagedown', title: 'Next page', run: () => scroll?.scrollBy(Math.max(1, bodyHeight() - 1)) },
      { bind: 'pageup', title: 'Previous page', run: () => scroll?.scrollBy(-Math.max(1, bodyHeight() - 1)) },
      { bind: 'home', title: 'Start of result', run: () => scroll?.scrollTo(0) },
      { bind: 'end', title: 'End of result', run: () => scroll?.scrollTo(scroll.scrollHeight) },
    ] }))
    const ruleW = () => measured() ? measured() + 2 : Math.max(8, width() - (bordered() ? 2 : 0))
    const canOpenPane = () => !job()?.pending && !!active() && job()?.sessionID !== 'home'
    const progressRatio = () => job()?.pending ? phaseRatio(job()?.text) : null
    const progressParts = () => lineGaugeParts(progressRatio(), Math.min(28, Math.max(8, width() - 6)), palette().ascii)
    return <FrameBox mode={bordered() ? 'rounded' : 'none'}
      color={palette().tone(job()?.error && !job()?.pending ? 'danger' : 'info')} ascii={palette().ascii}
      gap={tight() ? 0 : 1} padding={tight() ? 0 : 1} paddingX={1}>
      <box flexDirection="column" flexShrink={0}>
        <text fg={palette().tone(job()?.pending ? 'info' : job()?.error ? 'danger' : 'neutral')} wrapMode="word">
          <b>{chartLabel((job()?.pending ? (palette().ascii ? '... ' : statusIcon('pending') + ' ') : '') + 'TrajViz Obs · ' + resultTitle(job()?.args || 'overview', lang()), width() - Bun.stringWidth(elapsed()), palette().ascii) + elapsed()}</b>
        </text>
        <Show when={page()?.previous || page()?.next}><Text muted>{localizedPageLabel(lang(), page()!.label)}</Text></Show>
        <text fg={palette().muted} wrapMode="none" truncate>{horizontalRule(ruleW(), palette().ascii)}</text>
      </box>
      <scrollbox ref={bindScroll} height={bodyHeight()} scrollX={false} contentOptions={{gap:1}}
        verticalScrollbarOptions={scrollbarOptions(palette().tone(job()?.error && !job()?.pending ? 'danger' : 'info'))}
        onSizeChange={() => setMeasured(Math.max(8,(scroll?.width ?? 26)-2))}>
        <Show when={progressRatio() !== null}>
          <text wrapMode="none">
            <span style={{ fg: palette().tone('info') }}>{progressParts().filled}</span>
            <span style={{ fg: palette().muted }}>{progressParts().unfilled}</span>
          </text>
        </Show>
        <Show when={props.retry?.()} fallback={
          <Show when={job()?.error && !job()?.pending} fallback={<TerminalText palette={palette()} fragments={resultFragments(bodyText(),job()?.snapshot,job()?.data)}/>}>
            <Text tone="danger">{bodyText().startsWith('× ') ? bodyText() : '× ' + bodyText()}</Text>
          </Show>
        }>
          {text => <Text>{text()}</Text>}
        </Show>
        <Show when={snapshot()}><TerminalCharts lang={lang()} snapshot={snapshot()!} width={width()} palette={palette()} mode="overview" compact/></Show>
      </scrollbox>
      <box flexDirection="column" flexShrink={0}>
        <text fg={palette().muted} wrapMode="none" truncate>{horizontalRule(ruleW(), palette().ascii)}</text>
        <box flexDirection="row" flexWrap="wrap" columnGap={2} rowGap={0}>
          <Show when={job()?.pending}><Action label="c Cancel" tone="warning" run={cancelPending} /></Show>
          <Show when={!job()?.pending && job()?.error}><Action label="r Retry" tone="info" run={retryFailed} /></Show>
          <Show when={!job()?.pending && job()?.error}><Action label="d Doctor" tone="info" run={runDoctor} /></Show>
          <Show when={stepNav()?.prev !== undefined}><Action label={`[ Step ${stepNav()!.prev!}`} run={() => changeStep('prev')} /></Show>
          <Show when={stepNav()?.next !== undefined}><Action label={`] Step ${stepNav()!.next!}`} run={() => changeStep('next')} /></Show>
          <Show when={copy()}>{action => <Action label={action().label} run={copyResult} />}</Show>
          <Show when={page()?.previous}><Action label={lang() === 'zh-CN' ? 'b Previous page' : 'b Prev'} run={() => changePage('previous')} /></Show>
          <Show when={page()?.next}><Action label={lang() === 'zh-CN' ? 'n Next page' : 'n Next'} run={() => changePage('next')} /></Show>
          <Show when={job()?.url}><Action label="o Open URL" tone="success" run={browser} /></Show>
          <Show when={backToPane()} fallback={<Show when={canOpenPane()}><Action label="p Open in pane" run={livePane} /></Show>}>
            <Action label="b Back" run={closeModal} />
          </Show>
          <Action label="x Close" tone="muted" run={closeModal} />
        </box>
        <Text muted>{lang() === 'zh-CN' ? '↑↓ j/k PgUp/PgDn 滚动 · Esc 关闭' : '↑↓ j/k PgUp/PgDn scroll · Esc close'}</Text>
      </box>
    </FrameBox>
  }

  async function execute(args: string, base: string, presentation: 'dialog' | 'pane', back?: PageRequest, priorPages?: ViewPages): Promise<void> {
    const started = performance.now(), feature = presentation === 'dialog' ? usageFeature(args) : undefined
    if (state.running[base]) {
      const id = state.running[base]!
      if (parseArgs(args).sub === 'setup' && state.jobs[id]?.dialog && state.jobs[id]?.args === args && !confirmation()) {
        if (resultID() !== id) showResult(id)
        return
      }
      if (feature) interaction(base, feature, 'rejected', started)
      notice('An obs command is running. Use /obs cancel to stop it.')
      return
    }
    const finishUsage = feature ? beginInteraction(base, started) : undefined
    const runID = crypto.randomUUID()
    // The retry prompt lives only in the open result, never in the reloadable UI store.
    const retry = privateRetry(args) ? createSignal('') : undefined
    const controller = new AbortController()
    aborts.add(controller)
    jobs.set(runID, controller)
    update(draft => {
      draft.running[base] = runID
      draft.jobs[runID] = { args, started, dialog: !retry && presentation === 'dialog', sessionID: base, text: `Running /obs ${args || 'overview'}…`, pending: true }
    })
    if (presentation === 'dialog') showResult(runID, back, retry?.[0])
    let target = base
    let stopFork: (() => void) | undefined
    let generation: number | undefined
    let dispatched = false
    let preflightOutcome: 'error' | 'rejected' = 'error'
    try {
      const parsed = parseArgs(args), needsSource = needsSessionSource(parsed)
      if (parsed.sub === 'update') {
        const client = context.client
        nativeUpdates.set(runID, client)
        const sourceLocation = location(base)
        const directory = sourceLocation ? { ...sourceLocation } : { directory: (await client.location.get(undefined, { signal: controller.signal })).directory }
        const result = await updatePlugin(client, {
          check: parsed.flags.check === true, location: directory, signal: controller.signal,
          current: () => !disposed && context.client === client,
          progress: text => { if (!disposed && context.client === client) update(draft => { draft.jobs[runID]!.text = displayResult(text) }) },
          confirm: (question, signal) => confirmAction(base, 'update', question, signal, () => { if (!disposed && context.client === client) showResult(runID) }),
        })
        if (!disposed) update(draft => {
          const job = draft.jobs[runID]!
          job.text = displayResult(result.text)
          job.pending = false
          if (result.state === 'cancelled' || result.state === 'error') job.dialog = false
        })
        return
      }
      if (needsSource) {
        // Questions preserve apostrophes; the generic shell lexer can treat one as an open quote.
        const analyze = parsed.sub === 'analyze' ? analyzeSelection(args) : undefined
        const selector = analyze ? analyze.session : parsed.flags.session
        const captureSessionID = analyze ? analyze.captureSessionId : parsed.flags['session-id']
        if (base === 'home' && typeof selector !== 'string') {
          preflightOutcome = 'rejected'
          throw new Error('Open a session before using this command, or select a saved session with --session. /obs help and /obs doctor are available here.')
        }
        if (typeof selector === 'string') {
          const resolved = await rpc().resolve({ sessionID: base, selector, ...(typeof captureSessionID === 'string' ? { captureSessionID } : {}) }, { location: location(base), signal: controller.signal })
          target = resolved.sessionID
          generation = claim(target)
          if (resolved.path) update(draft => { draft.files[target] = { origin: base, selector: resolved.path!, ...(typeof captureSessionID === 'string' ? { captureSessionID } : {}) } })
          else if (!priorPages) await sync(target, controller.signal)
        } else {
          generation = claim(target)
          if (!priorPages) await sync(target, controller.signal)
        }
      }
      if (parsed.sub === 'compare' || parsed.sub === 'scorecard') for (const other of parsed.positional) {
        const resolved = await rpc().resolve({ sessionID: base, selector: other }, { location: location(base), signal: controller.signal })
        if (!resolved.path) await sync(resolved.sessionID, controller.signal)
      }
      if (parsed.sub === 'collect') {
        const collect = passArgs(args)
        const selector = collect[1]
        if (collect[0] === 'opencode' && collect.length >= 2 && collect.length <= 3 && selector && selector !== 'help' && !selector.startsWith('-')) {
          const resolved = await rpc().resolve({ sessionID: base, selector }, { location: location(base), signal: controller.signal })
          if (!resolved.path) await sync(resolved.sessionID, controller.signal)
        }
      }
      const selectedModel = context.ui.model.current()
      if (parsed.sub === 'auto_fix' && parsed.flags.apply) {
        const client = context.client
        stopFork = listenForFork(client, base, runID, { location: location(base), signal: controller.signal },
          () => !disposed && context.client === client && jobs.has(runID))
      }
      const model = selectedModel ? { providerID: selectedModel.providerID, id: selectedModel.modelID, ...(selectedModel.variant === undefined ? {} : { variant: selectedModel.variant }) } : undefined
      const client = context.client, peer = client.rpc(Obs)
      const prefetch = PAGED_COMMANDS.includes(parsed.sub) && parsed.flags.json === undefined
      const input = { sessionID: base, args, runID, model, useSynced: true, ...(prefetch ? { prefetchView: true as const } : {}), ...(presentation === 'pane' ? { paneSnapshot: true as const } : {}) }
      const options = { location: location(base), signal: controller.signal }
      const check = () => {
        controller.signal.throwIfAborted()
        if (client !== context.client) throw new Error('The server reconnected. Run the command again to refresh its result.')
      }
      check()
      dispatched = true
      let result: CommandResult = await peer.run(input, options)
      check()
      if (retry) {
        if (!disposed && active() === base) retry[1](safeText(result.text))
        update(draft => { draft.jobs[runID]!.text = 'The retry is available only in the original dialog.' })
        return
      }
      const review = fixReview(input, result)
      const cleanup = !review ? cleanupReview(input, result) : undefined
      let declined = false
      if (review) {
        const current = () => !disposed && client === context.client && active() === base && jobs.has(runID)
        if (!current()) throw new Error('The active session changed. Preview the fix again.')
        const accepted = await confirmAction(base, 'fix', review.question, controller.signal, () => {
          if (current()) showResult(runID)
        })
        check()
        if (accepted) {
          if (!current()) throw new Error('The active session changed. Preview the fix again.')
          update(draft => { draft.jobs[runID]!.text = 'Creating the isolated session fork…' })
          await sync(base, controller.signal)
          check()
          if (!current()) throw new Error('The active session changed. Preview the fix again.')
          stopFork = listenForFork(client, base, runID, options, current)
          result = await peer.run(review.apply, options)
        } else {
          declined = true
          result = { text: 'Cancelled. No fix was applied.' }
        }
      } else if (cleanup) {
        const current = () => !disposed && client === context.client && active() === base && jobs.has(runID)
        if (!current()) throw new Error('The active session changed. Review cleanup again.')
        const accepted = await confirmAction(base, 'cleanup', cleanup.question, controller.signal, () => {
          if (current()) showResult(runID)
        })
        check()
        if (accepted) {
          if (!current()) throw new Error('The active session changed. Review cleanup again.')
          result = await peer.run(cleanup.remove, options)
        } else {
          declined = true
          result = { text: 'Cancelled. Detached copy was not removed.' }
        }
      } else if (result.confirmation) {
        const kind = result.confirmation.kind ?? 'model'
        let confirmed = false
        try {
          check()
          update(draft => { draft.jobs[runID]!.text = displayResult(result.text) })
          const accepted = await confirmAction(base, kind, result.confirmation, controller.signal, () => {
            if (!disposed && context.client === client && presentation === 'dialog') showResult(runID)
          })
          check()
          confirmed = accepted && (active() ?? 'home') === base
        } finally {
          // Abort/dispose already cancel remotely. A decline or reconnect
          // discards the plan on the original server without blocking the UI.
          if (!confirmed && !controller.signal.aborted) {
            void peer.cancel({ runID }, { ...options, signal: AbortSignal.timeout(5000) }).catch(() => {})
          }
        }
        declined = !confirmed
        result = confirmed ? await peer.run({ ...input, confirmationID: result.confirmation.id }, options)
          : { text: kind === 'install' ? 'Cancelled. Dashboard extra was not installed.' : kind === 'cleanup' ? 'Cancelled. Detached copy was not removed.' : `${result.text}\nCancelled: no model call was made.` }
      }
      check()
      target = result.sessionID ?? target
      if (disposed) return
      const pages = prefetch ? priorPages ?? new ViewPages() : undefined
      if (pages?.add(result)) views.set(runID, pages)
      const visible = views.get(runID)?.read(args) ?? commandDisplay(result)
      const keepCurrent = state.jobs[runID]?.keepCurrent
      const reopen = presentation === 'dialog' && !declined && canReopen(args, result.data, result.error)
      if (presentation === 'pane' && !keepCurrent) selectPaneTarget(base, target)
      update(draft => {
        if (result.snapshot && generations.get(target) === generation) { draft.snapshots[target] = result.snapshot; delete draft.errors[target] }
        draft.jobs[runID] = {
          args, dialog: reopen, ...(result.error ? { error: true } : {}), sessionID: base, ...(needsSource ? { targetID: target } : {}),
          tableSource: visible.tableSource, text: displayResult(visible.text, !!modelCopyAction({ args, data: visible.data })),
          pending: false, url: result.url, path: result.path, snapshot: result.snapshot, data: visible.data, tab: result.tab,
        }
      })
      if (presentation === 'pane' && !result.snapshot) await refresh(target)
      if (parsed.sub === 'label' && result.path && selected(base) === target && !keepCurrent) await refresh(target)
      if (presentation === 'pane' && result.text && !result.snapshot) notice(result.text)
      if (reopen && openResult !== runID && active() === base) {
        notice('Obs result ready. Press l or run /obs last.')
      }
      if (result.url && context.options.openBrowser === true) void openURL(result.url)
    } catch (error) {
      if (!dispatched && feature) {
        finishUsage?.(feature, controller.signal.aborted ? 'cancelled' : preflightOutcome)
      }
      if (!disposed) {
        const message = controller.signal.aborted ? 'Obs command cancelled.' : errorText(error)
        update(draft => {
          draft.jobs[runID]!.text = message; draft.jobs[runID]!.pending = false
          if (controller.signal.aborted) draft.jobs[runID]!.dialog = false
          else draft.jobs[runID]!.error = true
          if (presentation === 'pane' && generations.get(target) === generation) draft.errors[target] = message
        })
      }
    } finally {
      stopFork?.()
      aborts.delete(controller)
      jobs.delete(runID)
      nativeUpdates.delete(runID)
      if (!disposed) update(draft => {
        delete draft.running[base]
        if (draft.jobs[runID]) draft.jobs[runID]!.pending = false
        for (const id of Object.keys(draft.jobs).slice(0, -8)) if (!draft.jobs[id]?.pending) {
          views.delete(id)
          delete draft.jobs[id]
        }
      })
    }
  }

  function selectPaneTarget(base: string, target: string) {
    if (selected(base) === target) return
    update(draft => {
      if (target === base) delete draft.selected[base]
      else draft.selected[base] = target
      draft.tab = 0
    })
  }

  function lastResult(base: string) {
    return Object.entries(state.jobs).reverse().find(([, job]) =>
      job.dialog && job.sessionID === base && !job.pending && canReopen(job.args, job.data, job.error))?.[0]
  }
  async function command(raw = '', followSelection = false): Promise<void> {
    let args = raw.trim().replace(/^\/obs(?:\s+|$)/, '')
    const base = active() ?? 'home'
    const choice = languageCommand(args, lang())
    if (choice) { setLang(choice.language); notice(choice.text); return }
    if (followSelection && !isSessionlessCommand(parseArgs(args))) {
      const target = selected(base)
      const file = state.files[target]
      if (file) args = withTarget(args, ` ${quoteOption('session', file.selector)}${file.captureSessionID ? ` ${quoteOption('session-id', file.captureSessionID)}` : ''}`)
      else if (target !== base) args = withTarget(args, ` ${quoteOption('session', target)}`)
    }
    const invalid = validateArguments(args)
    if (invalid) {
      const feature = usageFeature(args)
      if (feature) interaction(base, feature, 'rejected', performance.now())
      notice(invalid, true)
      return
    }
    const parsed = parseArgs(args)
    if (parsed.sub === 'last') {
      const entry = lastResult(base)
      if (entry) showResult(entry)
      else notice('No completed Obs result in this session.')
      return
    }
    if (canCheckForUpdates(parsed.sub)) {
      const client = context.client
      updateNotices.check(client, location(base), () => !disposed && context.client === client)
    }
    if (parsed.sub === 'cancel') { await cancel(base); return }
    if (parsed.sub === 'watch' || parsed.sub === 'statusline') {
      const option = parsed.positional[0]
      if (option && option !== 'on' && option !== 'off') { notice(`Usage: /obs ${parsed.sub} [on|off]`, true); return }
      const key = parsed.sub
      const enabled = option ? option === 'on' : !(key === 'statusline' ? showStatus(base) : settings.watch)
      const finishUsage = beginInteraction(base, performance.now())
      let outcome: UsageInteraction['outcome'] = 'error'
      try { await updateSettings(draft => { draft[key] = enabled }); outcome = 'success' }
      finally { finishUsage?.(key, outcome) }
      notice(t(key === 'watch' ? watchLabel(enabled) : statusLineLabel(enabled)))
      const target = key === 'statusline' ? base : selected(base)
      if (enabled && base !== 'home' && !refreshing.has(target)) await refresh(target)
      return
    }
    if (!args && base !== 'home') {
      update(draft => {
        const pending = draft.running[base]
        if (pending && draft.jobs[pending]) draft.jobs[pending]!.keepCurrent = true
        delete draft.selected[base]
        draft.tab = 0
      })
    }
    if (parsed.sub === 'pane' || !args) {
      if (parsed.positional[0] === 'close') {
        if (context.ui.panel.current()?.name === PANEL) paneAction(base, 'pane.close', () => context.ui.panel.close())
        notice('Pane closed.'); return
      }
      const started = performance.now()
      if (base === 'home' || !context.ui.panel.open(PANEL)) {
        interaction(base, args ? 'pane' : 'overview', 'rejected', started)
        notice(base === 'home' ? 'Open a session before opening the Obs pane.' : 'This surface cannot open a session panel. Use /obs overview for a summary.', true)
        return
      }
      // Reopening an existing panel doesn't remount it or move focus out of the prompt.
      if (mountedPanel?.sessionID === base && !mountedPanel.focused) mountedPanel.focus()
      interaction(base, args ? 'pane' : 'overview', 'success', started)
      if (parsed.flags.session) await execute(args.replace(/^\S+/, 'overview'), base, 'pane')
      else if (!state.running[base] && !refreshing.has(selected(base))) await refresh(selected(base))
      return
    }
    await execute(args, base, 'dialog')
  }

  function DiagnosticSection(props: { section: Section; snapshot?: Snapshot; width: number; rows: number; compact: boolean; summary: boolean; nav: ReturnType<typeof issueNavigation> }) {
    const trend = () => !!props.snapshot && props.section.title.startsWith('Trends')
    const framedTrend = () => trend() && !props.summary && props.width >= 72
    // Keep each ranked step with its value when the next pair would wrap.
    const sectionText = () => props.section.lines.map(line => {
      if (props.section.title !== 'Hotspots' || Bun.stringWidth(line) <= props.width) return line
      const parts = line.split(' · '), rows = [parts.shift()!]
      for (const part of parts) {
        const joined = rows.at(-1) + ' · ' + part
        if (Bun.stringWidth(joined) > props.width) rows.push('  ' + part)
        else rows[rows.length - 1] = joined
      }
      return rows.join('\n')
    }).join('\n')
    const issues = () => props.nav.current() && ['Top issues','Issues'].includes(props.section.title)
    const sectionTone = (): Tone | undefined => {
      const title = props.section.title
      if (title === 'Before and after') return comparisonTone(props.snapshot?.auto_fix_comparison?.status)
      if (['Data quality', 'Repeated edits', 'Searches without results', 'Repeated searches', 'Premature compactions'].includes(title)) return 'warning'
      if (['Failures and recovery', 'Error clusters', 'Failure chains'].includes(title)) return 'danger'
      if (title === 'Tool outcomes' && props.snapshot) return metricTone(props.snapshot, 'Tools')
      if (title === 'Context' && props.snapshot) return metricTone(props.snapshot, 'Context')
      if (title === 'Hotspots') return 'info'
      if (['Top issues', 'Issues'].includes(title) && sectionText() === t('No observed issues.')) return 'success'
      return undefined
    }
    const tokenRows = createMemo(() => {
      if (!props.snapshot || props.section.title !== 'Token use' || props.width < 40) return null
      return tokenBreakdown(props.snapshot.tokens)
    })
    const hideHeading = () => framedTrend() || issues() || ['Health', 'Data quality', 'Before and after'].includes(props.section.title)
      || (props.section.title === 'Context' && props.width >= 50)
    const fallbackText = () => ['Top issues', 'Issues'].includes(props.section.title) && sectionText() === t('No observed issues.')
      ? (palette().ascii ? '+ ' : '✓ ') + t('No observed issues.') : sectionText()
    const firstSpawnAgent = () => props.snapshot?.agents.find(a => typeof a.spawned_by_step === 'number' && Number.isSafeInteger(a.spawned_by_step) && a.spawned_by_step >= 0)
    return <box flexDirection="column" flexShrink={0}>
      <Show when={!hideHeading()}>
        <SectionBand title={t(props.section.title)} width={props.width} text={palette().base} muted={palette().muted} ascii={palette().ascii} />
      </Show>
      <Switch fallback={<Text muted={props.section.title === 'Notes' || props.section.title === 'Unavailable'} tone={sectionTone()}>{fallbackText()}</Text>}>
        <Match when={props.section.title === 'Before and after'}>
          <FrameBox mode={props.width >= 32 ? 'left' : 'none'} color={palette().tone(comparisonTone(props.snapshot?.auto_fix_comparison?.status))} ascii={palette().ascii}>
            <Text tone={comparisonTone(props.snapshot?.auto_fix_comparison?.status)}>{sectionText()}</Text>
          </FrameBox>
        </Match>
        <Match when={props.section.title === 'Data quality'}>
          <Show when={props.section.lines.length}>
            <FrameBox mode={props.width >= 32 ? 'left' : 'none'} color={palette().tone('warning')} ascii={palette().ascii}>
              <Text tone="warning">{sectionText()}</Text>
            </FrameBox>
          </Show>
        </Match>
        <Match when={props.snapshot && props.section.title === 'Context'}>
          <box flexDirection="column" flexShrink={0}>
            <For each={props.section.lines}>{(line, idx) =>
              <Text tone={idx() === 0 ? metricTone(props.snapshot!, 'Context') : undefined} muted={idx() > 0 && (line.startsWith('Window') || line.startsWith('窗口'))}>{line}</Text>
            }</For>
          </box>
        </Match>
        <Match when={tokenRows()}>
          {rows => <box flexDirection="column" flexShrink={0}>
            <For each={rows()}>{row => {
              const parts = () => lineGaugeParts(row.ratio, Math.min(12, Math.max(6, props.width - 36)), palette().ascii)
              return <text wrapMode="none" flexShrink={0}>
                <span style={{ fg: palette().muted }}>{t(row.label) + ' '.repeat(Math.max(0, 12 - Bun.stringWidth(t(row.label))))}</span>
                <span style={{ fg: palette().tone('info') }}>{parts().filled}</span>
                <span style={{ fg: palette().muted }}>{parts().unfilled}</span>
                <span style={{ fg: palette().base }}>{' ' + row.padded}</span>
                <Show when={row.share}><span style={{ fg: palette().muted }}>{' ' + row.share.padStart(6)}</span></Show>
              </text>
            }}</For>
          </box>}
        </Match>
        <Match when={props.section.stepAt || props.section.citations?.length}>
          <TerminalSteps lang={lang()} nav={props.nav} section={props.section} width={props.width} ascii={palette().ascii} color={tone => tone === 'muted' ? palette().muted : palette().tone(tone)} />
        </Match>
        <Match when={trend()}>
          <FrameBox mode={framedTrend() ? 'rounded' : 'none'} color={palette().muted} ascii={palette().ascii}
            title={framedTrend() ? ' ' + t('Trends · earlier → later') + ' ' : undefined} titleColor={palette().tone('info')}>
            <TerminalCharts lang={lang()} snapshot={props.snapshot!} width={framedTrend() ? Math.max(8, props.width - 4) : props.width} palette={palette()} mode="overview" compact={props.compact} summary={props.summary}/>
          </FrameBox>
        </Match>
        <Match when={props.snapshot && props.section.title === 'Health'}>
          <TerminalHealth lang={lang()} snapshot={props.snapshot!} width={props.width} ascii={palette().ascii} summary={props.summary}
            color={tone => tone === 'muted' ? palette().muted : palette().tone(tone)} />
        </Match>
        <Match when={issues()}>
          <TerminalIssues lang={lang()} nav={props.nav} overview={props.section.title === 'Top issues'}
            total={props.snapshot?.counts.issues} roomy={props.rows >= 16} width={props.width} ascii={palette().ascii}
            color={tone => tone === 'muted' ? palette().muted : palette().tone(tone)} />
        </Match>
        <Match when={props.snapshot && props.section.title==='Agents'}>
          <box flexDirection="column" flexShrink={0} gap={1}>
            <For each={props.snapshot?.agents??[]} fallback={<Text muted>{t('No agent activity recorded.')}</Text>}>{agent => {
              const count = agent.unknown_outcomes ? agent.observed_errors ?? agent.errors : agent.errors
              const showFail = count !== 0 || !!agent.unknown_outcomes
              return <FrameBox mode={props.width >= 32 ? 'left' : 'none'} color={palette().tone('agent')} ascii={palette().ascii}>
                <text fg={palette().tone('agent')} wrapMode="word"><b>{safeText(`${agent.label}${agent.type?` (${agent.type})`:''}`)}</b></text>
                <Show when={typeof agent.spawned_by_step==='number' && Number.isSafeInteger(agent.spawned_by_step) && agent.spawned_by_step>=0}>
                  <text fg={palette().tone('info')} onMouseDown={() => props.nav.run('step ' + agent.spawned_by_step)}>
                    {`[${agent === firstSpawnAgent() ? 'g ' : ''}${t('Spawned at step')} #${agent.spawned_by_step}]`}
                  </text>
                </Show>
                <Text>{uiText(lang(), `${quantity(agent.steps, 'step')} · ${quantity(agent.tokens, 'token')} · ${quantity(agent.tool_calls, 'tool')} · ${duration(agent.duration_s)}`)}</Text>
                <Show when={showFail}>
                  <Text tone={agentFailureTone(agent)}>{[statusIcon(agentFailureTone(agent)), failures(count, agent.unknown_outcomes, lang())].filter(Boolean).join(' ')}</Text>
                </Show>
                <Show when={agent.description}><Text muted>{agent.description!}</Text></Show>
              </FrameBox>
            }}</For>
          </box>
        </Match>
      </Switch>
      <Show when={props.section.actions?.length}>
        <box flexDirection="row" columnGap={1} flexWrap="wrap" flexShrink={0}>
          <For each={props.section.actions}>{action => {
            const key = action.command === 'view data_quality' ? 'q' : action.command === 'view hotspots' ? 'h' : ''
            return <text fg={palette().tone('info')} onMouseDown={() => props.nav.run(action.command)}>
              {`[${key ? key + ' ' : ''}${t(action.label)}]`}
            </text>
          }}</For>
        </box>
      </Show>
    </box>
  }

  function Pane(props: { panel: Panel }) {
    let scroll: ScrollBoxRenderable | undefined
    const id = () => selected(props.panel.sessionID)
    const snapshot = () => state.snapshots[id()]
    const known = () => { const value = snapshot(); return value && !value.empty ? value : undefined }
    const terminal = useTerminalDimensions()
    // The host's composer and status rows can take space from a docked
    // panel even on tall terminals. Budget against the actual scrollbox.
    const [viewportRows, measureRows] = createSignal(0)
    const rows = () => viewportRows() || terminal().height - 5
    const width = () => Math.max(8, props.panel.width - 4)
    const compact = () => terminal().height <= 44 || width() < 78
    const manual = () => !!state.files[id()]
    const saved = () => id() !== props.panel.sessionID || manual()
    const focused = () => props.panel.focused && !resultID() && !confirmation()
    const pending = () => {
      // The active modal owns its spinner and cancellation keys. If it is
      // dismissed while work continues, surface progress here again.
      if (confirmation() || resultID()) return
      const run = state.running[props.panel.sessionID]
      return run ? state.jobs[run] : loading(id())
    }
    const elapsed = elapsedLabel(() => pending()?.started, true)
    const sessionLabel = () => t(saved() ? 'Saved session' : 'Current session') + (manual() ? ' · ' + t('Manual refresh') : '')
    const sessionTitle = () => safeText(state.files[id()]?.captureSessionID || known()?.title || (saved() ? id() : '')).replace(/\s+/g, ' ').trim()
    const provenance = () => sessionLabel() + (sessionTitle() ? ' · ' + sessionTitle() : '')
    const [expandedTitle, setExpandedTitle] = createSignal(false)
    const longTitle = () => Bun.stringWidth(provenance()) > width()
    const toggleTitle = () => {
      if (!longTitle()) return
      setExpandedTitle(value => !value)
      if (expandedTitle()) scroll?.scrollTo(0)
    }
    const heading = () => !longTitle() ? provenance() : expandedTitle() ? sessionLabel() + ` [s ${t('Hide title')}]`
      : chartLabel(provenance(), width() - 4, palette().ascii) + ' [s]'
    const selectTab = (tab: number) => {
      if (tab !== state.tab) paneAction(props.panel.sessionID, 'pane.tab', () => update(draft => { draft.tab = tab }))
      scroll?.scrollTo(0)
    }
    const nav = issueNavigation({
      snapshot: known, tab: () => state.tab, selectTab, resetScroll: () => scroll?.scrollTo(0),
      canFix: () => !saved() && !state.errors[id()],
      run: async args => {
        const base = props.panel.sessionID, target = id(), client = context.client
        if (active() !== base || confirmation()) return
        if (args.startsWith('analyze ')) {
          const controller = new AbortController()
          aborts.add(controller)
          try {
            if (!await confirmAction(base, 'model', ASK_ISSUE, controller.signal, () => context.ui.dialog.clear())) return
          } finally { aborts.delete(controller) }
          if (disposed || active() !== base || client !== context.client || id() !== target) return
        }
        void command(args, true)
      },
    })
    const manualRefresh = async () => {
      if (pending()) return
      const finishUsage = beginInteraction(props.panel.sessionID, performance.now())
      const outcome = await refresh(id())
      finishUsage?.('pane.refresh', outcome)
    }
    const fullscreen = () => paneAction(props.panel.sessionID, 'pane.expand', () => props.panel.toggleFullscreen())
    const close = () => paneAction(props.panel.sessionID, 'pane.close', () => props.panel.close())
    const returnToPrompt = () => {
      // OpenCode only exposes the prompt alongside a docked pane. On narrow
      // terminals the host forces fullscreen, so Esc must dismiss the pane.
      if (props.panel.presentation === 'fullscreen') {
        props.panel.toggleFullscreen()
        if (props.panel.presentation === 'fullscreen') return close()
      }
      context.keymap.dispatch('pane.focus.left')
    }
    const details = createMemo(() => detailActions(known(), state.tab))
    const [guide, setGuide] = createSignal(false)
    // Refreshing the same session keeps the cursor. A different run can
    // have identical issue titles and step numbers with unrelated evidence.
    createEffect(on(id, () => {
      nav.reset()
      setExpandedTitle(false)
      setGuide(false)
    }, { defer: true }))
    let keyScroll: ScrollBoxRenderable | undefined
    const currentScroll = () => guide() ? keyScroll : scroll
    const toggleGuide = (_: unknown, event?: { eventType?: string; repeated?: boolean }) => {
      if ((event?.eventType && event.eventType !== 'press') || event?.repeated) return
      setGuide(open => !open)
    }
    const footerTail = () => {
      const time = known() ? ' · ' + localTime(known()!.generated_at) : ''
      if (lang() === 'zh-CN') {
        const available = width() - Bun.stringWidth(width() >= 34 ? '已聚焦 · ? 按键' : '? 按键')
        const escape = width() < 24 ? ' · Esc' : ' · Esc 输入'
        const issueHint = state.tab === 2 && nav.rows().length > 1
          ? (Bun.stringWidth(escape + ' · j/k 问题 · ↑↓ 滚动') <= available ? ' · j/k 问题 · ↑↓ 滚动' : ' · j/k 问题')
          : ' · Tab 切换'
        const hint = escape + (Bun.stringWidth(escape + issueHint) <= available ? issueHint : '')
        return hint + (Bun.stringWidth(hint + time) <= available ? time : '')
      }
      const available = width() - (width() >= 34 ? 'Focused · ? Keys' : '? Keys').length
      const escape = width() < 24 ? ' · Esc' : ' · Esc prompt'
      const issueHint = state.tab === 2 && nav.rows().length > 1
        ? (escape.length + ' · j/k issues · ↑↓ scroll'.length <= available ? ' · j/k issues · ↑↓ scroll' : ' · j/k issues')
        : ' · Tab switch'
      const hint = escape + (escape.length + issueHint.length <= available ? issueHint : '')
      return hint + (hint.length + time.length <= available ? time : '')
    }
    onMount(() => {
      const panel = props.panel
      mountedPanel = panel
      panel.focus()
      onCleanup(() => { if (mountedPanel === panel) mountedPanel = undefined })
    })
    createEffect(() => { const target = id(); if (!state.running[props.panel.sessionID] && !refreshing.has(target) && !state.snapshots[target] && !state.errors[target]) void refresh(target) })
    context.keymap.layer(() => ({
      mode: 'base', enabled: focused,
      commands: [
        // Standard terminals report '?'. Kitty and modifyOtherKeys can preserve Shift.
        ...['?', 'shift+/', 'shift+?'].map(bind => ({ bind, title: 'Toggle pane shortcuts', run: toggleGuide })),
        { bind: 'down', title: 'Scroll pane down', run: () => currentScroll()?.scrollBy(1) },
        { bind: 'up', title: 'Scroll pane up', run: () => currentScroll()?.scrollBy(-1) },
        { bind: 'pagedown', title: 'Next pane page', run: () => currentScroll()?.scrollBy(Math.max(1, (currentScroll()?.height ?? terminal().height) - 1)) },
        { bind: 'pageup', title: 'Previous pane page', run: () => currentScroll()?.scrollBy(-Math.max(1, (currentScroll()?.height ?? terminal().height) - 1)) },
        { bind: 'home', title: 'Start of pane', run: () => currentScroll()?.scrollTo(0) },
        { bind: 'end', title: 'End of pane', run: () => currentScroll()?.scrollTo(currentScroll()?.scrollHeight ?? 0) },
      ],
    }))
    context.keymap.layer(() => ({
      mode: 'base', enabled: () => focused() && guide(),
      commands: [
        { bind: 'escape', title: 'Back to pane', run: () => setGuide(false) },
        { bind: 'j', title: 'Scroll shortcuts down', run: () => keyScroll?.scrollBy(1) },
        { bind: 'k', title: 'Scroll shortcuts up', run: () => keyScroll?.scrollBy(-1) },
      ],
    }))
    context.keymap.layer(() => ({
      mode: 'base', enabled: () => focused() && !guide(),
      commands: [
        ...TABS.map((name, index) => ({ bind: String(index + 1), title: name, run: () => selectTab(index) })),
        { bind: 'tab', title: 'Next pane tab', run: () => selectTab((state.tab + 1) % TABS.length) },
        { bind: 'shift+tab', title: 'Previous pane tab', run: () => selectTab((state.tab + TABS.length - 1) % TABS.length) },
        { bind: '0', title: 'Return to live session', enabled: saved, run: () => command() },
        { bind: 'escape', title: 'Return to prompt', run: returnToPrompt },
        { bind: 'j', title: 'Next issue or scroll down', run: () => { if (!nav.handle('j')) scroll?.scrollBy(1) } },
        { bind: 'k', title: 'Previous issue or scroll up', run: () => { if (!nav.handle('k')) scroll?.scrollBy(-1) } },
        ...Object.entries({ left: 'Previous cited step', right: 'Next cited step', '[': 'Previous cited step', ']': 'Next cited step',
          e: 'Inspect evidence or filter Timeline errors', i: 'Ask AI about issue', a: 'Preview fix' }).map(([bind, title]) => ({
          bind, title, enabled: () => {
            if (state.tab === 6) return bind === 'e'
            const cycle = ['left', 'right', '[', ']'].includes(bind)
            if (state.tab === 3) return cycle ? nav.citations().length > 1 : bind === 'e' && nav.citations().length > 0
            if (cycle) return state.tab === 2 && (nav.current()?.steps.length ?? 0) > 1
            return [0, 2].includes(state.tab) && !!nav.current() && (bind === 'i' ||
              (bind === 'a' ? !!nav.current()?.actions.preview : !!nav.current()?.actions.evidence))
          },
          run: () => { nav.handle(bind) },
        })),
        { bind: 's', title: 'Toggle full session title', enabled: longTitle, run: toggleTitle },
        ...['g', 'h', 'q', 't', 'u', 'v'].map(bind => {
          const action = () => details().find(item => item.key === bind)
          return { bind, title: 'Inspect session details', enabled: () => !!action(), run: () => {
            const item = action()
            if (item) nav.run(item.command)
          } }
        }),
        { bind: 'r', title: 'Refresh', run: manualRefresh },
        { bind: 'l', title: 'Reopen last result', run: () => command('last') },
        { bind: 'c', title: 'Cancel loading', enabled: () => !!pending(), run: () => cancel(props.panel.sessionID) },
        { bind: 'w', title: 'Toggle watch', enabled: () => !manual(), run: () => command('watch') },
        { bind: 'd', title: 'Dashboard', run: () => command('dashboard', true) },
        { bind: 'f', title: 'Toggle fullscreen', run: fullscreen },
        { bind: 'x', title: 'Close pane', run: close },
      ],
    }))
    const tabChartTitle = () => ' ' + t(state.tab === 1 ? 'Tools' : state.tab === 4 ? 'Agent activity' : 'Context') + ' '
    const framedTabChart = () => width() >= 50
    const issueCount = () => known()?.counts.issues ?? known()?.issues.length ?? 0
    const tabs = createMemo(() => terminalTabs(width(), state.tab, issueCount(), palette().ascii, lang()))
    const activeColors = createMemo(() => terminalHighlight(palette().tone('info')))
    const docked = () => props.panel.presentation !== 'fullscreen'
    const tabTitle = (index: number) => tabs().labels[index]
    const chromeRule = () => terminal().height >= 24 && width() >= 24 && !known()
    const pendingPhaseRatio = () => phaseRatio(pending()?.text)
    const pendingPhaseParts = () => lineGaugeParts(pendingPhaseRatio(), Math.min(24, Math.max(8, width() - 10)), palette().ascii)
    const content = <box visible={!guide()} flexDirection="column" flexGrow={1} minHeight={0} paddingX={1} onMouseDown={() => props.panel.focus()}>
      <box id="obs-pane-tabs" flexDirection="row" flexWrap="wrap" flexShrink={0} columnGap={tabs().gap} rowGap={0}>
        <For each={TABS}>{(_, index) => {
          const activeTab = () => state.tab === index()
          const hasAlert = () => index() === 2 && issueCount() > 0 && !activeTab()
          return <text fg={activeTab() ? activeColors().fg : hasAlert() ? palette().tone('warning') : palette().muted}
            bg={activeTab() ? activeColors().bg : undefined}
            onMouseDown={() => selectTab(index())}>
            <Show when={activeTab()} fallback={tabTitle(index())}><b>{tabTitle(index())}</b></Show>
          </text>
        }}</For>
      </box>
      <text fg={saved() ? palette().tone('warning') : palette().muted} flexShrink={0} wrapMode="word" onMouseDown={toggleTitle}>{safeText(heading())}</text>
      <Show when={chromeRule()}>
        <text fg={focused() ? palette().tone('info') : palette().muted} flexShrink={0} wrapMode="none" truncate>{horizontalRule(Math.max(8, props.panel.width - 2), palette().ascii)}</text>
      </Show>
      <Show when={pending()}><Text tone="info">{(palette().ascii ? '... ' : statusIcon('pending') + ' ') + chartLabel(pending()?.text || t('Loading session data…'), width() * 2 - 11, palette().ascii) + elapsed()}</Text></Show>
      <scrollbox id="obs-pane-body" ref={scroll} flexGrow={1} minHeight={0} scrollX={false}
        onSizeChange={() => measureRows(scroll?.height ?? 0)}
        contentOptions={{ gap: state.tab === 0 && (rows() < 16 || width() < 44) ? 0 : 1 }}
        verticalScrollbarOptions={scrollbarOptions(focused() ? palette().tone('info') : palette().muted)}>
        <Show when={longTitle() && expandedTitle()}><Text>{sessionTitle()}</Text></Show>
        <Show when={saved()}><Action label="0 Back to live session" tone="warning" run={() => { void command() }} /></Show>
        <Show when={state.errors[id()] && !pending()}>
          <FrameBox mode={width() >= 32 ? 'left' : 'none'} color={palette().tone('danger')} ascii={palette().ascii}>
            <Text tone="danger">{`${palette().ascii ? 'x' : '×'} ${state.errors[id()]} ${t('Press r to retry.')}`}</Text>
            <box flexDirection="row" flexWrap="wrap" columnGap={2} flexShrink={0}>
              <Action label="r Retry" tone="info" run={() => { void manualRefresh() }} />
              <Action label="Doctor" tone="muted" run={() => { void command('doctor') }} />
            </box>
          </FrameBox>
        </Show>
        <Show when={!snapshot() && pending() && pendingPhaseRatio() !== null}>
          <FrameBox mode={width() >= 36 ? 'rounded' : 'none'} color={palette().tone('info')} ascii={palette().ascii} title={` ${t('Setup')} `}>
            <text wrapMode="none">
              <span style={{ fg: palette().tone('info') }}>{pendingPhaseParts().filled}</span>
              <span style={{ fg: palette().muted }}>{pendingPhaseParts().unfilled}</span>
            </text>
            <Text muted>{lang() === 'zh-CN' ? 'Esc 输入 · c 取消' : 'Esc prompt · c cancel'}</Text>
          </FrameBox>
        </Show>
        <Show when={known() && (state.tab === 1 || state.tab === 4 || (state.tab === 5 && (known()!.context.window != null || rows() >= 22)))}>
          <FrameBox mode={framedTabChart() ? 'rounded' : 'none'} color={palette().muted} ascii={palette().ascii}
            title={framedTabChart() ? tabChartTitle() : undefined} titleColor={palette().tone('info')}>
            <TerminalCharts lang={lang()} snapshot={known()!} width={framedTabChart() ? Math.max(8, width() - 4) : width()} palette={palette()} mode={state.tab===1?'tools':state.tab===4?'agents':'context'} compact={compact()} onRun={args => nav.run(args)}/>
          </FrameBox>
        </Show>
        <For each={snapshot() ? sections(snapshot(), state.tab, width(), docked() && state.tab === 0 ? 'summary' : 'terminal', nav.errorsOnly(), lang()) : []}>{section => <>
          <DiagnosticSection section={section} snapshot={known()} width={width()} rows={rows()} compact={compact()}
            summary={docked()} nav={nav} />
          <Show when={section.title === 'Health' && docked() && rows() >= 14 && known()}>{snap =>
            <TerminalActivity snapshot={snap()} lang={lang()} width={width()} rows={rows()} patterns={nav.openPatterns} ascii={palette().ascii}
              color={tone => tone === 'muted' ? palette().muted : palette().tone(tone)} inspect={step => nav.run('step ' + step)} />
          }</Show>
        </>}</For>
      </scrollbox>
      <Show when={terminal().height >= 24 && known()}>
        <text fg={palette().muted} flexShrink={0} wrapMode="none" truncate>{horizontalRule(width(), palette().ascii)}</text>
      </Show>
      <TerminalToolbar width={width()} lang={lang()} watch={settings.watch} manual={manual()} pending={!!pending()} expanded={!docked()}
        hasLast={!!lastResult(props.panel.sessionID)} color={tone => tone === 'muted' ? palette().muted : palette().tone(tone)}
        run={key => {
          switch (key) {
            case 'd': return void command('dashboard', true)
            case 'c': return void cancel(props.panel.sessionID)
            case 'r': return void manualRefresh()
            case 'w': return void command('watch')
            case 'l': return void command('last')
            case 'f': return fullscreen()
            case 'x': return close()
          }
        }} />
      <box flexDirection="row" flexShrink={0}>
        <Show when={props.panel.focused} fallback={
          <text fg={palette().muted} wrapMode="none" truncate>{(context.keymap.shortcuts('pane.focus.right')[0] || '/obs pane') + (lang() === 'zh-CN' ? ' 聚焦' : ' to focus')}</text>
        }>
          <Show when={width() >= 34}><text fg={palette().muted}>{lang() === 'zh-CN' ? '已聚焦 · ' : 'Focused · '}</text></Show>
          <text fg={palette().tone('info')} onMouseDown={() => { if (focused()) setGuide(true) }}><b>? {t('Keys')}</b></text>
          <text fg={palette().muted} wrapMode="none" truncate>{footerTail()}</text>
        </Show>
      </box>
    </box>
    // Keep the diagnostic scrollbox mounted, including its viewport and selection.
    return <>{content}<Show when={guide()}>
      <box flexDirection="column" flexGrow={1} minHeight={0} paddingX={1} onMouseDown={() => props.panel.focus()}>
        <scrollbox id="obs-pane-keys" ref={keyScroll} flexGrow={1} minHeight={0} scrollX={false}
          verticalScrollbarOptions={scrollbarOptions(palette().tone('info'))}>
          <ShortcutGuide lang={lang()} version={2} nav={nav} tab={state.tab} width={width()} ascii={palette().ascii}
            color={tone => tone === 'muted' ? palette().muted : palette().tone(tone)}
            snapshot={known()} saved={saved()} manual={manual()} hasLast={!!lastResult(props.panel.sessionID)}
            pending={!!pending()} longTitle={longTitle()} />
        </scrollbox>
        <box flexDirection="row" flexShrink={0}>
          <text fg={palette().tone('info')} onMouseDown={() => setGuide(false)}>Esc / ? {t('Back')}</text>
          <Show when={width() >= 26}><text fg={palette().muted}> · j/k {lang() === 'zh-CN' ? '滚动' : 'scroll'}</text></Show>
        </box>
      </box>
    </Show></>
  }

  const stopPanel = context.ui.slot({ append: 'session.panel', render: panel => <Show when={panel.name === PANEL}>
    <ErrorBoundary fallback={() => <FrameBox mode="rounded" color={palette().tone('danger')} ascii={palette().ascii} title={` ${t('Error')} `} padding={1} gap={1}><Text tone="danger">{t('Unable to draw the obs pane.')}</Text><box flexDirection="row" columnGap={2}><Action label="Retry" run={() => { context.ui.panel.close(); void command('pane') }} /><Action label="Close" tone="muted" run={() => paneAction(panel.sessionID, 'pane.close', () => panel.close())} /></box></FrameBox>}>
      <Pane panel={panel} />
    </ErrorBoundary>
  </Show> })
  const stopFooter = context.ui.slot({ append: 'prompt.footer.status', render: input => {
    const id = () => input.sessionID
    createEffect(() => {
      const target = id()
      if (settings.statusline && target && !state.snapshots[target] && !state.errors[target] && !refreshing.has(target)) void refresh(target)
    })
    return <Show when={input.sessionID && showStatus(input.sessionID)}>
      <StatusFooter lang={lang()} snapshot={state.snapshots[id()!]} progress={loading(id()!)?.text}
        color={tone => tone ? palette().tone(tone) : palette().muted} />
    </Show>
  } })
  context.keymap.layer(() => ({ mode: 'global', commands: [{ id: 'trajviz-obs.command', title: 'TrajViz Obs', description: 'Visualize and diagnose session activity', group: 'TrajViz Obs', palette: true, slash: { name: 'obs', arguments: true }, run: input => command(input) }] }))
  context.keymap.layer(() => ({ mode: 'global', priority: 10, enabled: () => !!confirmation(), commands: [
    { id: 'trajviz-obs.update.accept', bind: 'u', title: 'Update TrajViz Obs', enabled: () => confirmation()?.action === 'update', run: () => confirmation()?.accept() },
    { id: 'trajviz-obs.model.accept', bind: 'r', title: 'Run model analysis', enabled: () => confirmation()?.action === 'model', run: () => confirmation()?.accept() },
    { bind: 'escape', title: 'Dismiss confirmation', run: () => confirmation()?.cancel() },
    { bind: 'n', title: 'Decline confirmation', run: () => confirmation()?.cancel() },
    { id: 'trajviz-obs.update.cancel', bind: 'x', title: 'Cancel confirmation', run: () => confirmation()?.cancel() },
    { bind: 'down', title: 'Scroll confirmation down', run: () => confirmation()?.move(1) },
    { bind: 'up', title: 'Scroll confirmation up', run: () => confirmation()?.move(-1) },
    { bind: 'pagedown', title: 'Next confirmation page', run: () => confirmation()?.page(1) },
    { bind: 'pageup', title: 'Previous confirmation page', run: () => confirmation()?.page(-1) },
  ] }))

  return () => {
    disposed = true
    updateNotices.close()
    stopChanged(); stopProgress(); stopCapture(); stopEvents(); stopPanel(); stopFooter()
    for (const timer of timers.values()) clearTimeout(timer)
    for (const controller of aborts) controller.abort()
    for (const [base, runID] of Object.entries(state.running)) if (jobs.has(runID)) {
      if (!nativeUpdates.has(runID)) void rpc().cancel({ runID }, { location: location(base) }).catch(() => {})
      update(draft => {
        if (draft.running[base] === runID) delete draft.running[base]
        if (draft.jobs[runID]) { draft.jobs[runID]!.pending = false; draft.jobs[runID]!.text = nativeUpdates.has(runID) ? 'The plugin reloaded during its update. Run /obs update --check to verify the installed version.' : 'Obs command interrupted by plugin reload.' }
      })
    }
    context.ui.panel.close()
  }
}

export default Plugin.define({ id: 'trajviz-obs.tui', setup })
