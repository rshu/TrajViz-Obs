import { Plugin } from '@opencode/plugin/tui'
import { ErrorBoundary, For, Match, Show, Switch, createEffect, createSignal, onMount } from 'solid-js'
import { useTerminalDimensions } from '@opentui/solid'
import type { ScrollBoxRenderable } from '@opentui/core'
import { captureSession } from './collect.js'
import { createInteractionReporter } from './interaction.js'
import { Obs, type CommandResult, type UsageInteraction } from './rpc.js'
import { analyzeSelection, parseArgs, passArgs, quoteOption } from './shared/args.js'
import { isSessionlessCommand, validateArguments } from './command-args.js'
import { usageFeature } from './usage-features.js'
import { TABS, commandText, compact as compactNumber, duration, errorMessage as errorText, failures, metrics, safeText, sections, statusText, type Section } from './tui-model.js'
import { agentFailureTone, healthRowTone, healthStatusLabel, metricTone, resultFragments, type Tone } from './presentation.js'
import { TerminalCharts, TerminalText, terminalPalette } from './tui-charts.js'
import { updatePlugin } from './update.js'
import { UpdateNotices } from './update-notice.js'
import type { UpdateNoticeState } from './shared/update-notice.js'
import type { EmptySnapshot, Snapshot } from './types.js'

type SnapshotDoc = Snapshot | EmptySnapshot
type Job = { args: string; sessionID: string; targetID?: string; text: string; pending: boolean; url?: string; path?: string; snapshot?: SnapshotDoc; data?: unknown }
type UIState = {
  tab: number
  selected: Record<string, string>
  files: Record<string, { origin: string; selector: string; captureSessionID?: string }>
  snapshots: Record<string, SnapshotDoc>
  errors: Record<string, string>
  jobs: Record<string, Job>
  running: Record<string, string>
}
type Panel = { name: string; sessionID: string; width: number; focused: boolean; focus(): void; close(): void; toggleFullscreen(): void }
const PANEL = 'trajviz-obs'
const displayResult = (text: string): string => {
  const clean = safeText(text)
  return clean.length > 64_000 ? `${clean.slice(0, 64_000)}\n\nDisplay clipped. Use /obs json for full session data.` : clean
}
const localTime = (stamp: string): string => {
  const date = new Date(stamp)
  return Number.isNaN(date.getTime()) ? '—' : date.toLocaleTimeString(undefined, { hour12: false })
}

/** Direct UI commands never submit an agent prompt or alter conversation history. */
export function setup(context: Plugin.Context): () => void {
  const [updateConfirmation, setUpdateConfirmation] = createSignal<{ accept(): void; cancel(): void; move(amount: number): void; page(direction: number): void }>()
  const [settings, updateSettings] = context.storage.store('settings', { initial: { watch: context.options.watch !== false, statusline: context.options.statusline === true } })
  const [noticeStates, updateNoticeStates] = context.storage.store<{ values: Record<string, UpdateNoticeState> }>('update-notices', { initial: { values: {} } })
  const [state, update] = context.storage.memory<UIState>('ui-v1', {
    initial: { tab: 0, selected: {}, files: {}, snapshots: {}, errors: {}, jobs: {}, running: {} },
  })
  let disposed = false
  const aborts = new Set<AbortController>()
  const jobs = new Map<string, AbortController>()
  const nativeUpdates = new Map<string, typeof context.client>()
  const timers = new Map<string, ReturnType<typeof setTimeout>>()
  const refreshing = new Set<string>()
  const dirty = new Set<string>()
  const generations = new Map<string, number>()
  const claim = (id: string): number => {
    const generation = (generations.get(id) ?? 0) + 1
    generations.set(id, generation)
    return generation
  }
  const selected = (base: string): string => state.selected[base] ?? base
  const location = (id: string) => context.data.session.get(id)?.location ?? context.location ?? context.data.location.default()
  const active = (): string | undefined => {
    const route = context.ui.router.current()
    return route.type === 'session' ? route.sessionID : context.ui.panel.current()?.sessionID
  }
  const notice = (message: string, error = false) => context.ui.toast.show({ title: 'TrajViz Obs', message: safeText(message), variant: error ? 'error' : 'info' })
  const updateNotices = new UpdateNotices(notice, { read: key => noticeStates.values[key], write: (key, value) => updateNoticeStates(draft => { draft.values[key] = value }) })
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
    const source = await captureSession(context.client, id, signal)
    await rpc().sync({ source }, { location: location(id), signal })
  }

  async function refresh(id: string): Promise<UsageInteraction['outcome']> {
    if (disposed || id === 'home') return 'cancelled'
    if (refreshing.has(id)) { dirty.add(id); return 'cancelled' }
    const generation = claim(id)
    refreshing.add(id)
    const controller = new AbortController()
    aborts.add(controller)
    try {
      const file = state.files[id]
      if (!file) await sync(id, controller.signal)
      const origin = file?.origin ?? id
      const snapshot = await rpc().snapshot({ sessionID: origin, useSynced: true, ...(file ? { selector: file.selector, ...(file.captureSessionID ? { captureSessionID: file.captureSessionID } : {}) } : {}) }, { location: location(origin), signal: controller.signal })
      if (disposed || generations.get(id) !== generation) return 'cancelled'
      update(draft => { draft.snapshots[id] = snapshot; delete draft.errors[id] })
      return snapshot.empty ? 'empty' : 'success'
    } catch (error) {
      if (!disposed && !controller.signal.aborted && generations.get(id) === generation) update(draft => { draft.errors[id] = errorText(error) })
      return disposed || controller.signal.aborted ? 'cancelled' : 'error'
    } finally {
      aborts.delete(controller)
      refreshing.delete(id)
      if (dirty.delete(id) && !disposed) schedule(id)
    }
  }

  function schedule(id: string): void {
    if (disposed || timers.has(id)) return
    timers.set(id, setTimeout(() => { timers.delete(id); void refresh(id) }, 350))
  }

  function changed(id: string): void {
    if (!settings.watch) return
    const base = active()
    if (!base) return
    const target = selected(base)
    if (state.files[target]) return
    const visible = context.ui.panel.current()?.name === PANEL || settings.statusline
    if (visible && (target === id || context.data.session.family(target).includes(id))) schedule(target)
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
      if (job?.pending) update(draft => { draft.jobs[event.data.runID]!.text = displayResult(event.data.text) })
    })
  }
  subscribe()
  const stopEvents = context.data.listen(({ details }) => {
    if (details.type === 'server.connected') {
      for (const id of nativeUpdates.keys()) jobs.get(id)?.abort()
      subscribe()
      const base = active()
      if (base && (settings.statusline || context.ui.panel.current()?.name === PANEL)) schedule(selected(base))
    } else if (/^session\.(?:execution\.|compaction\.|tool\.|usage\.|revert\.|deleted|moved)/.test(details.type)) {
      const data = details.data as unknown as { sessionID?: unknown }
      if (typeof data.sessionID === 'string') changed(data.sessionID)
    }
  })

  async function cancel(base?: string): Promise<void> {
    const id = base ?? active() ?? 'home'
    const runID = state.running[id]
    if (!runID) { notice('No obs command is running for this session.'); return }
    jobs.get(runID)?.abort()
    if (nativeUpdates.has(runID)) { notice('Stopped waiting for the Obs update. A dispatched update may still finish on the server.'); return }
    try {
      const result = await rpc().cancel({ runID }, { location: location(id) })
      notice(result.cancelled ? 'Cancelling obs command…' : 'The obs command has already finished.')
    } catch (error) { notice(errorText(error), true) }
  }

  async function openURL(value: string): Promise<void> {
    try {
      const url = new URL(value)
      if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error('Only HTTP dashboard URLs can be opened.')
      const command = process.platform === 'darwin' ? ['open', url.href] : process.platform === 'win32' ? ['rundll32.exe', 'url.dll,FileProtocolHandler', url.href] : ['xdg-open', url.href]
      const child = Bun.spawn(command, { stdin: 'ignore', stdout: 'ignore', stderr: 'ignore' })
      if (await child.exited) notice(`Open this URL in your browser: ${url.href}`)
    } catch (error) { notice(`Browser unavailable: ${errorText(error)}. URL: ${value}`, true) }
  }

  const palette = () => terminalPalette(context.theme)
  const Action = (props: { label: string; run(): void }): ReturnType<typeof Text> => <text fg={palette().tone('info')} onMouseDown={props.run}>{`[${props.label}]`}</text>
  const Text = (props: { children: string; muted?: boolean; tone?: Tone }) => <TerminalText palette={palette()} muted={props.muted} tone={props.tone}>{props.children}</TerminalText>

  function showResult(runID: string): void {
    context.ui.dialog.set({ size: 'large', centered: true })
    context.ui.dialog.show(() => <Result runID={runID} />)
  }

  function confirmUpdate(question: { title: string; message: string }, signal: AbortSignal, restore: () => void): Promise<boolean> {
    return new Promise(resolve => {
      if (signal.aborted) { resolve(false); return }
      let visible = false, settled = false, scroll: ScrollBoxRenderable | undefined
      const finish = (accepted: boolean, close: boolean) => {
        if (settled) return
        const owned = visible; visible = false; settled = true
        if (updateConfirmation() === controls) setUpdateConfirmation(undefined)
        signal.removeEventListener('abort', abort); resolve(accepted)
        if (close && owned) context.ui.dialog.clear()
      }
      const abort = () => finish(false, true)
      const accept = () => { if (!visible || settled) return; finish(true, false); restore() }
      const controls = { accept, cancel: () => finish(false, true), move: (amount: number) => scroll?.scrollBy(amount), page: (direction: number) => scroll?.scrollBy(direction * Math.max(1, (scroll?.height ?? 4) - 1)) }
      signal.addEventListener('abort', abort, { once: true })
      try {
        context.ui.dialog.set({ size: 'large', centered: true }); visible = true; setUpdateConfirmation(controls)
        const Confirmation = () => {
          const terminal = useTerminalDimensions()
          return <box flexDirection="column" gap={1} padding={1}>
            <Text tone="info">{safeText(question.title)}</Text>
            <scrollbox ref={scroll} height={Math.max(3, Math.min(18, terminal().height - 12))} scrollX={false}><Text>{safeText(question.message)}</Text></scrollbox>
            <box flexDirection="row" flexWrap="wrap" gap={2}><Action label="u Update" run={accept} /><Action label="x Cancel" run={() => finish(false, true)} /></box>
            <Text muted>↑↓ scroll · u update · x/Esc cancel</Text>
          </box>
        }
        context.ui.dialog.show(() => <Confirmation />, () => { visible = false; finish(false, false) })
      } catch { visible = false; finish(false, false) }
    })
  }

  function Result(props: { runID: string }) {
    const job = () => state.jobs[props.runID]
    const terminal = useTerminalDimensions()
    const [width, setWidth] = createSignal(24)
    const snapshot = () => { const value = job()?.snapshot; return value && !value.empty ? value : undefined }
    let scroll: ScrollBoxRenderable | undefined
    const livePane = () => {
      const current = job()
      const base = active() ?? current?.sessionID
      if (current?.targetID && base) update(draft => { draft.selected[base] = current.targetID! })
      context.ui.dialog.clear(); void command('pane')
    }
    const browser = () => { const url = job()?.url; if (url) void openURL(url) }
    context.keymap.layer(() => ({ mode: 'global', commands: [
      { bind: 'c', title: 'Cancel obs command', enabled: () => !!job()?.pending, run: () => cancel(job()?.sessionID) },
      { bind: 'p', title: 'Open live pane', run: livePane },
      { bind: 'o', title: 'Open dashboard URL', enabled: () => !!job()?.url, run: browser },
      { bind: 'x', title: 'Close result', run: () => context.ui.dialog.clear() },
      { bind: 'down', title: 'Scroll down', run: () => scroll?.scrollBy(1) },
      { bind: 'up', title: 'Scroll up', run: () => scroll?.scrollBy(-1) },
      { bind: 'pagedown', title: 'Next page', run: () => scroll?.scrollBy(Math.max(1, terminal().height - 16)) },
      { bind: 'pageup', title: 'Previous page', run: () => scroll?.scrollBy(-Math.max(1, terminal().height - 16)) },
      { bind: 'home', title: 'Start of result', run: () => scroll?.scrollTo(0) },
      { bind: 'end', title: 'End of result', run: () => scroll?.scrollTo(scroll.scrollHeight) },
    ] }))
    return <box flexDirection="column" gap={1} padding={1}>
      <Text>{`TrajViz Obs · ${(job()?.args || 'overview').slice(0, 100)}`}</Text>
      <scrollbox ref={scroll} height={Math.max(3, Math.min(24, terminal().height - 14))} scrollX={false} contentOptions={{gap:1}} onSizeChange={() => setWidth(Math.max(8,(scroll?.width ?? 26)-2))}>
        <TerminalText palette={palette()} fragments={resultFragments(job()?.text || 'Loading…',job()?.snapshot,job()?.data)}/>
        <Show when={snapshot()}><TerminalCharts snapshot={snapshot()!} width={width()} palette={palette()} mode="overview" compact/></Show>
      </scrollbox>
      <box flexDirection="row" flexWrap="wrap" gap={2}>
        <Show when={job()?.pending}><Action label="c Cancel" run={() => { void cancel(job()?.sessionID) }} /></Show>
        <Show when={job()?.url}><Action label="o Open URL" run={browser} /></Show>
        <Action label="p Live pane" run={livePane} />
        <Action label="x Close" run={() => context.ui.dialog.clear()} />
      </box>
      <Text muted>↑↓ or PgUp/PgDn to scroll · Esc to close</Text>
    </box>
  }

  async function execute(args: string, base: string, presentation: 'dialog' | 'pane'): Promise<void> {
    const started = performance.now(), feature = presentation === 'dialog' ? usageFeature(args) : undefined
    if (state.running[base]) {
      if (feature) interaction(base, feature, 'rejected', started)
      notice('An obs command is running. Use /obs cancel to stop it.')
      return
    }
    const finishUsage = feature ? beginInteraction(base, started) : undefined
    const runID = crypto.randomUUID()
    const controller = new AbortController()
    aborts.add(controller)
    jobs.set(runID, controller)
    update(draft => {
      draft.running[base] = runID
      draft.jobs[runID] = { args, sessionID: base, text: `Running /obs ${args || 'overview'}…`, pending: true }
    })
    if (presentation === 'dialog') showResult(runID)
    let target = base
    let generation: number | undefined
    let dispatched = false
    let preflightOutcome: 'error' | 'rejected' = 'error'
    try {
      const parsed = parseArgs(args), sessionless = isSessionlessCommand(parsed)
      if (parsed.sub === 'update') {
        const client = context.client
        nativeUpdates.set(runID, client)
        const sourceLocation = location(base)
        const directory = sourceLocation ? { ...sourceLocation } : { directory: (await client.location.get(undefined, { signal: controller.signal })).directory }
        const result = await updatePlugin(client, {
          check: parsed.flags.check === true, location: directory, signal: controller.signal,
          current: () => !disposed && context.client === client,
          progress: text => { if (!disposed && context.client === client) update(draft => { draft.jobs[runID]!.text = displayResult(text) }) },
          confirm: (question, signal) => confirmUpdate(question, signal, () => { if (!disposed && context.client === client) showResult(runID) }),
        })
        if (!disposed) update(draft => { draft.jobs[runID]!.text = displayResult(result.text); draft.jobs[runID]!.pending = false })
        return
      }
      if (!sessionless) {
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
          else await sync(target, controller.signal)
        } else { generation = claim(target); await sync(target, controller.signal) }
        if (parsed.sub === 'compare' || parsed.sub === 'scorecard') for (const other of parsed.positional) {
          const resolved = await rpc().resolve({ sessionID: base, selector: other }, { location: location(base), signal: controller.signal })
          if (!resolved.path) await sync(resolved.sessionID, controller.signal)
        }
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
      const model = selectedModel ? { providerID: selectedModel.providerID, id: selectedModel.modelID, ...(selectedModel.variant === undefined ? {} : { variant: selectedModel.variant }) } : undefined
      dispatched = true
      let result: CommandResult = await rpc().run({ sessionID: base, args, runID, model, useSynced: true,
        ...(presentation === 'pane' ? { paneSnapshot: true } : {}) }, { location: location(base), signal: controller.signal })
      if (result.confirmation) {
        update(draft => { draft.jobs[runID]!.text = result.text })
        const confirmed = await context.ui.dialog.confirm({ title: safeText(result.confirmation.title), message: safeText(result.confirmation.message), label: { confirm: 'Run', cancel: 'Cancel' } })
        if (confirmed) result = await rpc().run({ sessionID: base, args, runID, model, useSynced: true, confirmationID: result.confirmation.id }, { location: location(base), signal: controller.signal })
        else {
          await rpc().cancel({ runID }, { location: location(base) })
          result = { text: `${result.text}\nCancelled: no model call was made.` }
        }
        if (presentation === 'dialog') showResult(runID)
      }
      target = result.sessionID ?? target
      if (disposed) return
      update(draft => {
        if (base !== 'home' && !sessionless) draft.selected[base] = target
        if (result.snapshot && generations.get(target) === generation) { draft.snapshots[target] = result.snapshot; delete draft.errors[target] }
        draft.jobs[runID] = { args, sessionID: base, ...(!sessionless ? { targetID: target } : {}), text: displayResult(commandText(result)), pending: false, url: result.url, path: result.path, snapshot: result.snapshot, data: result.data }
        if (result.tab) { const tab = TABS.findIndex(name => name.toLowerCase() === result.tab?.toLowerCase()); if (tab >= 0) draft.tab = tab }
      })
      if (presentation === 'pane' && !result.snapshot) await refresh(target)
      if (parsed.sub === 'label' && result.path && presentation !== 'pane') await refresh(target)
      if (presentation === 'pane' && result.text && !result.snapshot) notice(result.text)
      if (result.url && context.options.openBrowser === true) void openURL(result.url)
    } catch (error) {
      if (!dispatched && feature) {
        finishUsage?.(feature, controller.signal.aborted ? 'cancelled' : preflightOutcome)
      }
      if (!disposed) {
        const message = controller.signal.aborted ? 'Obs command cancelled.' : errorText(error)
        update(draft => {
          draft.jobs[runID]!.text = message; draft.jobs[runID]!.pending = false
          if (presentation === 'pane' && generations.get(target) === generation) draft.errors[target] = message
        })
      }
    } finally {
      aborts.delete(controller)
      jobs.delete(runID)
      nativeUpdates.delete(runID)
      if (!disposed) update(draft => {
        delete draft.running[base]
        if (draft.jobs[runID]) draft.jobs[runID]!.pending = false
        for (const id of Object.keys(draft.jobs).slice(0, -8)) if (!draft.jobs[id]?.pending) delete draft.jobs[id]
      })
    }
  }

  async function command(raw = '', followSelection = false): Promise<void> {
    let args = raw.trim().replace(/^\/obs(?:\s+|$)/, '')
    const base = active() ?? 'home'
    if (followSelection && !isSessionlessCommand(parseArgs(args))) {
      const target = selected(base)
      const file = state.files[target]
      if (file) args += ` ${quoteOption('session', file.selector)}${file.captureSessionID ? ` ${quoteOption('session-id', file.captureSessionID)}` : ''}`
      else if (target !== base) args += ` ${quoteOption('session', target)}`
    }
    const invalid = validateArguments(args)
    if (invalid) {
      const feature = usageFeature(args)
      if (feature) interaction(base, feature, 'rejected', performance.now())
      notice(invalid, true)
      return
    }
    const parsed = parseArgs(args)
    if (parsed.sub !== 'update' && parsed.sub !== 'cancel') {
      const client = context.client
      updateNotices.check(client, location(base), () => !disposed && context.client === client)
    }
    if (parsed.sub === 'cancel') { await cancel(base); return }
    if (parsed.sub === 'watch' || parsed.sub === 'statusline') {
      const option = parsed.positional[0]
      if (option && option !== 'on' && option !== 'off') { notice(`Usage: /obs ${parsed.sub} [on|off]`, true); return }
      const key = parsed.sub
      const enabled = option ? option === 'on' : !settings[key]
      const finishUsage = beginInteraction(base, performance.now())
      let outcome: UsageInteraction['outcome'] = 'error'
      try { await updateSettings(draft => { draft[key] = enabled }); outcome = 'success' }
      finally { finishUsage?.(key, outcome) }
      notice(`${key} ${enabled ? 'on' : 'off'}`)
      if (enabled && base !== 'home') await refresh(selected(base))
      return
    }
    if (parsed.sub === 'pane') {
      if (parsed.positional[0] === 'close') {
        if (context.ui.panel.current()?.name === PANEL) paneAction(base, 'pane.close', () => context.ui.panel.close())
        notice('Pane closed.'); return
      }
      const started = performance.now()
      if (base === 'home' || !context.ui.panel.open(PANEL)) {
        interaction(base, 'pane', 'rejected', started)
        notice(base === 'home' ? 'Open a session before opening the obs pane.' : 'This surface cannot open a session panel.', true)
        return
      }
      interaction(base, 'pane', 'success', started)
      if (parsed.flags.session) await execute(args.replace(/^pane\b/, 'overview'), base, 'pane')
      else await refresh(selected(base))
      return
    }
    if (!args) update(draft => { delete draft.selected[base] })
    await execute(args, base, 'dialog')
  }

  function DiagnosticSection(props: { section: Section; snapshot?: Snapshot; width: number; compact: boolean }) {
    const trend = () => !!props.snapshot && props.section.title.startsWith('Trends')
    const shownIssues = () => props.snapshot?.issues.slice(0,props.section.title==='Top issues'?3:undefined) ?? []
    const moreIssues = () => Math.max(0,(props.snapshot?.counts.issues ?? props.snapshot?.issues.length ?? 0)-shownIssues().length)
    return <box flexDirection="column" flexShrink={0}>
      <Show when={!trend()}><Text tone="info">{props.section.title}</Text></Show>
      <Switch fallback={<Text muted={props.section.title==='Notes'}>{props.section.lines.join('\n')}</Text>}>
        <Match when={trend()}><TerminalCharts snapshot={props.snapshot!} width={props.width} palette={palette()} mode="overview" compact={props.compact}/></Match>
        <Match when={props.snapshot && props.section.title==='Health'}>
          <For each={props.snapshot?.health??[]}>{row=><Text tone={healthRowTone(props.snapshot!,row)}>{`${row.metric}: ${row.label} · ${healthStatusLabel(row.status)}`}</Text>}</For>
        </Match>
        <Match when={props.snapshot && ['Top issues','Issues'].includes(props.section.title)}>
          <For each={shownIssues()} fallback={<Text>{props.section.lines.join('\n')}</Text>}>{(issue,index)=><box flexDirection="column" flexShrink={0}>
            <Text tone={issue.kind==='error'?'danger':'warning'}>{`${index()+1}. ${issue.title}${props.section.title==='Issues'?` · steps ${issue.steps.join(', ')||'—'}`:''}`}</Text>
            <Show when={props.section.title==='Issues'}><For each={[issue.evidence,issue.detail,issue.why].filter(Boolean)}>{line=><Text>{line}</Text>}</For></Show>
          </box>}</For>
          <Show when={props.section.title==='Top issues' && shownIssues().length}><Text muted>Open Issues for evidence and affected steps.</Text></Show>
          <Show when={moreIssues()>0}><Text muted>{`${moreIssues()} more · /obs issues for details`}</Text></Show>
        </Match>
        <Match when={props.snapshot && props.section.title==='Agents'}>
          <For each={props.snapshot?.agents??[]} fallback={<Text>No agent activity recorded.</Text>}>{agent=><box flexDirection="column" flexShrink={0}>
            <Text tone="agent">{`${agent.label}${agent.type?` (${agent.type})`:''}`}</Text>
            <Show when={typeof agent.spawned_by_step==='number' && Number.isSafeInteger(agent.spawned_by_step) && agent.spawned_by_step>=0}><Text tone="info">{`Spawned at step #${agent.spawned_by_step}`}</Text></Show>
            <Text>{`${agent.steps} steps · ${compactNumber(agent.tokens)} tokens · ${agent.tool_calls} tools · ${duration(agent.duration_s)}`}</Text>
            <Text tone={agentFailureTone(agent)}>{failures(agent.unknown_outcomes?agent.observed_errors??agent.errors:agent.errors,agent.unknown_outcomes)}</Text>
            <Show when={agent.description}><Text muted>{agent.description!}</Text></Show>
          </box>}</For>
        </Match>
      </Switch>
    </box>
  }

  function Pane(props: { panel: Panel }) {
    let scroll: ScrollBoxRenderable | undefined
    const id = () => selected(props.panel.sessionID)
    const snapshot = () => state.snapshots[id()]
    const known = () => { const value = snapshot(); return value && !value.empty ? value : undefined }
    const terminal = useTerminalDimensions()
    const compact = () => terminal().height < 34
    const short = () => terminal().height < 24
    const provenance = () => `${id()===props.panel.sessionID?'Current session':'Saved session'}${state.files[id()]?.captureSessionID?` · ${state.files[id()]!.captureSessionID}`:''}${known()?.title?` · ${known()!.title}`:''}`
    const selectTab = (tab: number) => {
      if (tab !== state.tab) paneAction(props.panel.sessionID, 'pane.tab', () => update(draft => { draft.tab = tab }))
      scroll?.scrollTo(0)
    }
    const manualRefresh = async () => {
      const finishUsage = beginInteraction(props.panel.sessionID, performance.now())
      const outcome = await refresh(id())
      finishUsage?.('pane.refresh', outcome)
    }
    const fullscreen = () => paneAction(props.panel.sessionID, 'pane.expand', () => props.panel.toggleFullscreen())
    const close = () => paneAction(props.panel.sessionID, 'pane.close', () => props.panel.close())
    onMount(() => props.panel.focus())
    createEffect(() => { const target = id(); if (!state.snapshots[target] && !state.errors[target]) void refresh(target) })
    context.keymap.layer(() => ({
      mode: 'global', enabled: () => props.panel.focused,
      commands: [
        ...TABS.map((name, index) => ({ bind: String(index + 1), title: name, run: () => selectTab(index) })),
        { bind: 'down', title: 'Scroll pane down', run: () => scroll?.scrollBy(1) },
        { bind: 'up', title: 'Scroll pane up', run: () => scroll?.scrollBy(-1) },
        { bind: 'pagedown', title: 'Next pane page', run: () => scroll?.scrollBy(Math.max(1, (scroll?.height ?? terminal().height) - 1)) },
        { bind: 'pageup', title: 'Previous pane page', run: () => scroll?.scrollBy(-Math.max(1, (scroll?.height ?? terminal().height) - 1)) },
        { bind: 'home', title: 'Start of pane', run: () => scroll?.scrollTo(0) },
        { bind: 'end', title: 'End of pane', run: () => scroll?.scrollTo(scroll.scrollHeight) },
        { bind: 'r', title: 'Refresh', run: manualRefresh },
        { bind: 'w', title: 'Toggle watch', run: () => command('watch') },
        { bind: 'd', title: 'Dashboard', run: () => command('dashboard', true) },
        { bind: 'f', title: 'Toggle fullscreen', run: fullscreen },
        { bind: 'x', title: 'Close pane', run: close },
      ],
    }))
    return <box flexDirection="column" flexGrow={1} minHeight={0} padding={1} gap={1} onMouseDown={() => props.panel.focus()}>
      <box id="obs-pane-tabs" flexDirection="row" flexWrap="wrap" flexShrink={0} columnGap={1} rowGap={0}>
        <For each={TABS}>{(name, index) => <text fg={palette().tone(state.tab===index()?'info':'neutral')} onMouseDown={() => selectTab(index())}>{`${state.tab === index() ? '▸' : ''}${index() + 1} ${name}`}</text>}</For>
      </box>
      <box id="obs-pane-actions" flexDirection="row" flexWrap="wrap" flexShrink={0} columnGap={2} rowGap={0}>
        <Action label="r Refresh" run={() => { void manualRefresh() }} />
        <Action label={short()?'w Watch':`w Watch ${settings.watch ? 'on' : 'off'}`} run={() => { void command('watch') }} />
        <Action label={short()?'d Web':'d Dashboard'} run={() => { void command('dashboard', true) }} />
        <Action label={short()?'f Full':'f Fullscreen'} run={fullscreen} />
        <Action label="x Close" run={close} />
      </box>
      <Text muted>{short()?id()===props.panel.sessionID?'Current session':'Saved session':provenance()}</Text>
      <scrollbox id="obs-pane-body" ref={scroll} flexGrow={1} minHeight={0} scrollX={false} contentOptions={{ gap: 1 }}>
        <Show when={short()}><Text muted>{provenance()}</Text></Show>
        <Show when={state.errors[id()]}><Text tone="danger">{`Unable to refresh: ${state.errors[id()]}. Press r to retry.`}</Text></Show>
        <Show when={state.tab === 0 && snapshot() && !snapshot()!.empty}>
          <box flexDirection="row" flexWrap="wrap" columnGap={1} rowGap={compact() ? 0 : 1}>
            <For each={metrics(snapshot() as Snapshot)}>{metric => <box flexDirection="column" width={Math.max(16, Math.floor((props.panel.width - 6) / 2))}>
              <Show when={!compact()} fallback={<Text tone={metricTone(known()!,metric.label)}>{`${metric.label}: ${metric.value}`}</Text>}>
                <Text muted>{metric.label}</Text><Text tone={metricTone(known()!,metric.label)}>{metric.value}</Text><Show when={metric.detail}><Text muted>{metric.detail!}</Text></Show>
              </Show>
            </box>}</For>
          </box>
        </Show>
        <Show when={known() && [1,4,5].includes(state.tab)}><TerminalCharts snapshot={known()!} width={props.panel.width-4} palette={palette()} mode={state.tab===1?'tools':state.tab===4?'agents':'context'} compact={compact()}/></Show>
        <For each={sections(snapshot(), state.tab, props.panel.width - 4)}>{section => <DiagnosticSection section={section} snapshot={known()} width={props.panel.width-4} compact={compact()}/>}</For>
      </scrollbox>
      <Text muted>{snapshot() && !snapshot()!.empty ? `Updated ${localTime((snapshot() as Snapshot).generated_at)} · ${(snapshot() as Snapshot).counts.assistant_steps} steps · watch ${settings.watch ? 'on' : 'off'} · ↑↓ scroll` : 'Dashboard provides the full interactive workflow.'}</Text>
    </box>
  }

  const stopPanel = context.ui.slot({ append: 'session.panel', render: panel => <Show when={panel.name === PANEL}>
    <ErrorBoundary fallback={() => <box padding={1} flexDirection="column" gap={1}><Text>Unable to draw the obs pane.</Text><Action label="Retry" run={() => { context.ui.panel.close(); void command('pane') }} /><Action label="Close" run={() => paneAction(panel.sessionID, 'pane.close', () => panel.close())} /></box>}>
      <Pane panel={panel} />
    </ErrorBoundary>
  </Show> })
  const stopFooter = context.ui.slot({ append: 'prompt.footer.status', render: input => {
    const id = () => input.sessionID ? selected(input.sessionID) : undefined
    createEffect(() => { const target = id(); if (settings.statusline && target && !state.snapshots[target] && !state.errors[target]) void refresh(target) })
    return <Show when={settings.statusline}><text fg={palette().muted}>{safeText(id() ? statusText(state.snapshots[id()!]) : 'obs: open a session')}</text></Show>
  } })
  context.keymap.layer(() => ({ mode: 'global', commands: [{ id: 'trajviz-obs.command', title: 'TrajViz Obs', description: 'Visualize and diagnose session activity', group: 'TrajViz Obs', palette: true, slash: { name: 'obs', arguments: true }, run: input => command(input) }] }))
  context.keymap.layer(() => ({ mode: 'global', priority: 10, enabled: () => !!updateConfirmation(), commands: [
    { id: 'trajviz-obs.update.accept', bind: 'u', title: 'Update TrajViz Obs', run: () => updateConfirmation()?.accept() },
    { id: 'trajviz-obs.update.cancel', bind: 'x', title: 'Cancel Obs update', run: () => updateConfirmation()?.cancel() },
    { bind: 'down', title: 'Scroll confirmation down', run: () => updateConfirmation()?.move(1) },
    { bind: 'up', title: 'Scroll confirmation up', run: () => updateConfirmation()?.move(-1) },
    { bind: 'pagedown', title: 'Next confirmation page', run: () => updateConfirmation()?.page(1) },
    { bind: 'pageup', title: 'Previous confirmation page', run: () => updateConfirmation()?.page(-1) },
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
