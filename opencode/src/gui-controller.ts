import { followTarget } from './gui-target.js'
import type { OpenCodeClient, LocationRef } from '@opencode/client'
import { captureSession } from './collect.js'
import { cleanupReview, fixReview, listenForFork } from './fork.js'
import { createInteractionReporter } from './interaction.js'
import { Obs, type CommandResult, type RunInput, type UsageInteraction } from './rpc.js'
import { analyzeSelection, parseArgs, passArgs } from './shared/args.js'
import { needsSessionSource, pageArguments, validateArguments } from './command-args.js'
import { usageFeature } from './usage-features.js'
import { PAGED_COMMANDS, canReopen, modelCopyAction, privateRetry, commandDisplay, errorMessage as message, safeText, TABS } from './tui-model.js'
import { updatePlugin } from './update.js'
import { canCheckForUpdates, UPDATE_TOAST_MS } from './shared/update-notice.js'
import { UpdateNotices, type UpdateNoticeStorage } from './update-notice.js'
import type { Snapshot, EmptySnapshot } from './types.js'

/** An origin never changes servers while an operation is in flight. */
export type GuiOrigin = {
  key: string
  id: string
  client(): OpenCodeClient
  connected?(): boolean
  current?(): boolean
  location(): LocationRef | undefined
  server?: string
}
export type GuiTarget = { id: string; selector?: string; captureSessionID?: string }
export type GuiJob = { id: string; args: string; origin: GuiOrigin; target?: GuiTarget; keepCurrent?: boolean; error?: boolean; text: string; tab?: number; unread?: boolean; started: number; pending: boolean; url?: string; path?: string; data?: unknown; snapshot?: Snapshot | EmptySnapshot }
type Refresh = { controller: AbortController; progressID: string; client: OpenCodeClient; location?: LocationRef; started: number; text?: string }
export type GuiView = { selected?: GuiTarget; errorsOnly?: boolean; tab: number; snapshots: Record<string, Snapshot | EmptySnapshot>; errors: Record<string, string>; running?: string; latest?: string }
export type GuiHooks = {
  updateNoticeStorage?: UpdateNoticeStorage
  changed(): void
  confirm(confirmation: NonNullable<CommandResult['confirmation']>, signal: AbortSignal): Promise<boolean>
  notice(text: string, error?: boolean, duration?: number): void
}
const display = (text: string, model = false) => {
  const clean = safeText(text)
  return clean.length > 64_000 ? clean.slice(0, 64_000) + '\n\nDisplay clipped. ' +
    (model ? 'Use Copy to get the full response.' : 'Export the full result with /obs json.') : clean
}
const pause = (signal: AbortSignal, milliseconds = 1000) => new Promise<void>((resolve, reject) => {
  signal.throwIfAborted()
  const abort = () => { clearTimeout(timer); reject(signal.reason) }
  const timer = setTimeout(() => { signal.removeEventListener('abort', abort); resolve() }, milliseconds)
  signal.addEventListener('abort', abort, { once: true })
})
const rpcUnavailable = (error: unknown): boolean => typeof error === 'object' && error !== null && 'type' in error && error.type === 'rpc.unavailable'

/** Browser-only coordinator; source reads and RPC always use the same authenticated server client. */
export class GuiController {
  readonly views = new Map<string, GuiView>()
  readonly jobs = new Map<string, GuiJob>()
  private readonly active = new Map<string, { controller: AbortController; client: OpenCodeClient; location?: LocationRef; nativeUpdate?: true; reviewing?: boolean }>()
  private readonly refreshes = new Map<string, Refresh>()
  private readonly dismissed = new Set<string>()
  private readonly generations = new Map<string, number>()
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>()
  private readonly dirty = new Set<string>()
  private readonly report = createInteractionReporter('desktop')
  private closed = false
  private readonly updateNotices: UpdateNotices
  constructor(readonly hooks: GuiHooks, readonly lifetime?: AbortSignal) { this.updateNotices = new UpdateNotices(text => hooks.notice(text, false, UPDATE_TOAST_MS), hooks.updateNoticeStorage) }
  checkUpdateNotice(origin: GuiOrigin): void {
    const client = origin.client()
    this.updateNotices.check(client, origin.location(), () => !this.closed && !this.lifetime?.aborted && origin.client() === client && origin.connected?.() !== false)
  }
  view(origin: GuiOrigin): GuiView {
    let view = this.views.get(origin.key)
    if (!view) { view = { tab: 0, snapshots: {}, errors: {} }; this.views.set(origin.key, view) }
    return view
  }
  target(origin: GuiOrigin): GuiTarget { return this.view(origin).selected ?? { id: origin.id } }
  saved(origin: GuiOrigin): boolean {
    const target = this.target(origin)
    return target.id !== origin.id || !!target.selector
  }
  snapshot(origin: GuiOrigin) { return this.view(origin).snapshots[this.target(origin).id] }
  error(origin: GuiOrigin) { return this.view(origin).errors[this.target(origin).id] }
  resetInteractionConsent(client: OpenCodeClient): void { this.report.reset(client) }
  private beginInteraction(origin: GuiOrigin, started: number) {
    if (this.closed || this.lifetime?.aborted) return
    try {
      const client = origin.client()
      const finish = this.report(client, origin.location(), started)
      return (feature: UsageInteraction['feature'], outcome: UsageInteraction['outcome']): void => {
        try { if (!this.closed && !this.lifetime?.aborted && origin.client() === client) void finish?.(feature, outcome) }
        catch { /* The UI can be reloading or between connections. */ }
      }
    } catch { /* The UI can be reloading or between connections. */ }
  }
  interaction(origin: GuiOrigin, feature: UsageInteraction['feature'], outcome: UsageInteraction['outcome'], started: number): void {
    this.beginInteraction(origin, started)?.(feature, outcome)
  }
  currentOverview(origin: GuiOrigin) {
    const view = this.view(origin)
    const pending = view.running && this.jobs.get(view.running)
    if (pending) pending.keepCurrent = true
    delete view.selected
    view.tab = 0
    delete view.errorsOnly
    this.hooks.changed()
  }
  toggleTimelineErrors(origin: GuiOrigin) {
    const view = this.view(origin)
    view.errorsOnly = !view.errorsOnly
    this.hooks.changed()
  }
  selectTab(origin: GuiOrigin, tab: number) {
    const view = this.view(origin), next = Math.max(0, Math.min(TABS.length - 1, tab))
    if (view.tab === next) return
    const started = performance.now()
    view.tab = next
    this.hooks.changed()
    this.interaction(origin, 'pane.tab', 'success', started)
  }
  /** A dialog can close during dispatch, then reattach (e.g. setup). */
  observeResult(id: string) {
    this.dismissed.delete(id)
    const job = this.jobs.get(id)
    if (job?.unread) { delete job.unread; this.hooks.changed() }
    return () => { if (!this.closed && this.jobs.get(id)?.pending) this.dismissed.add(id) }
  }
  restoreResult(origin: GuiOrigin, id: string): boolean {
    const job = this.jobs.get(id)
    if (this.closed || !job || job.pending || !job.target || job.origin.key !== origin.key || this.view(origin).running) return false
    this.selectTarget(origin, job.target)
    if (job.tab !== undefined) this.view(origin).tab = job.tab
    this.hooks.changed()
    return true
  }
  private selectTarget(origin: GuiOrigin, target: GuiTarget) {
    if (this.target(origin).id === target.id) return
    const view = this.view(origin)
    if (target.id === origin.id && !target.selector) delete view.selected
    else view.selected = { ...target }
    view.tab = 0
    delete view.errorsOnly
  }
  follow(origin: GuiOrigin, args: string): string {
    return followTarget(args, origin.id, this.target(origin))
  }
  private key(origin: GuiOrigin, target: GuiTarget) { return JSON.stringify([origin.key, target.id]) }
  private claim(key: string) { const next = (this.generations.get(key) ?? 0) + 1; this.generations.set(key, next); return next }
  private controller() {
    const controller = new AbortController()
    if (this.lifetime?.aborted) controller.abort()
    return controller
  }
  private signal(controller: AbortController) { return this.lifetime ? AbortSignal.any([controller.signal, this.lifetime]) : controller.signal }
  private async location(origin: GuiOrigin, client: OpenCodeClient, signal: AbortSignal): Promise<LocationRef> {
    const location = origin.location()
    if (location) return { ...location }
    if (origin.id !== 'home') throw new Error('Session location is still loading. Try again when the session is ready.')
    return { directory: (await client.location.get(undefined, { signal })).directory }
  }
  private checkClient(origin: GuiOrigin, client: OpenCodeClient, signal: AbortSignal): void {
    signal.throwIfAborted()
    if (origin.client() !== client) throw new Error('The server reconnected. Run the command again to refresh its result.')
  }
  private async waitForRpc<T>(origin: GuiOrigin, client: OpenCodeClient, signal: AbortSignal, call: () => Promise<T>): Promise<T> {
    const delays = [200, 500, 1000]
    for (let attempt = 0;; attempt++) {
      this.checkClient(origin, client, signal)
      try { return await call() }
      catch (error) {
        const delay = delays[attempt]
        // The host rejected dispatch before the workspace plugin registered.
        if (delay === undefined || !rpcUnavailable(error)) throw error
        await pause(signal, delay)
      }
    }
  }
  private async sync(origin: GuiOrigin, client: OpenCodeClient, id: string, signal: AbortSignal): Promise<void> {
    const source = await captureSession(client, id, signal)
    await this.waitForRpc(origin, client, signal, () => client.rpc(Obs).sync({ source }, { location: { directory: source.directory }, signal }))
  }
  private cancelRemote(client: OpenCodeClient, runID: string, location?: LocationRef): void {
    try {
      void client.rpc(Obs).cancel({ runID }, { location, signal: AbortSignal.timeout(5000) }).catch(() => {})
    } catch { /* A disposed client cannot delay local cancellation or unload. */ }
  }
  private async confirm(question: NonNullable<CommandResult['confirmation']>, signal: AbortSignal) {
    signal.throwIfAborted()
    let abort!: () => void
    const cancelled = new Promise<false>(resolve => { abort = () => resolve(false) })
    signal.addEventListener('abort', abort, { once: true })
    try { return await Promise.race([this.hooks.confirm(question, signal), cancelled]) }
    finally { signal.removeEventListener('abort', abort) }
  }
  private async remote(job: GuiJob, client: OpenCodeClient, input: RunInput,
                       options: { location: LocationRef; signal: AbortSignal }): Promise<CommandResult> {
    const rpc = client.rpc(Obs), { signal, location } = options
    const check = () => this.checkClient(job.origin, client, signal)
    let startError: unknown
    try {
      // Retry rejected dispatch during registration. For an ambiguous acknowledgement,
      // poll the existing phase identity instead of starting it again.
      try { await this.waitForRpc(job.origin, client, signal, () => rpc.start(input, options)) }
      catch (error) {
        check()
        if (rpcUnavailable(error)) throw error
        startError = error
      }
      for (;;) {
        check()
        const state = await rpc.poll({ sessionID: input.sessionID, runID: input.runID,
          ...(input.confirmationID === undefined ? {} : { confirmationID: input.confirmationID }) }, options)
        check()
        if (state.state === 'finished') return state.result
        if (state.state === 'expired') throw startError ?? new Error('The obs result expired or the server restarted. Start a new command to retry.')
        startError = undefined
        if (state.progress) { job.text = display(state.progress); this.hooks.changed() }
        await pause(signal)
      }
    } catch (error) {
      if (!signal.aborted) this.cancelRemote(client, input.runID, location)
      throw error
    }
  }
  start(origin: GuiOrigin, raw: string, model?: RunInput['model'], paneSnapshot?: true, retry?: (text: string) => void): { id: string; done: Promise<void> } {
    if (this.closed) throw new Error('TrajViz Obs is reloading.')
    const started = performance.now(), args = raw.trim(), parsed = parseArgs(args)
    const paging = PAGED_COMMANDS.includes(parsed.sub) ? pageArguments(parsed.flags) : undefined
    const invalid = validateArguments(args, parsed) ?? (typeof paging === 'string' ? paging : undefined)
    const view = this.view(origin)
    const refusal = invalid ?? (view.running ? 'An obs command is running. Cancel it before starting another.' : undefined)
    if (refusal) {
      const feature = paneSnapshot ? undefined : usageFeature(args)
      if (feature) this.interaction(origin, feature, 'rejected', started)
      throw new Error(refusal)
    }
    if (canCheckForUpdates(parsed.sub)) this.checkUpdateNotice(origin)
    const id = crypto.randomUUID(), controller = this.controller(), client = origin.client()
    const job: GuiJob = { id, args, origin, text: `Running /obs ${args || 'overview'}…`, started, pending: true }
    this.jobs.set(id, job); this.active.set(id, { controller, client, ...(parsed.sub === 'update' ? { nativeUpdate: true as const } : {}) }); view.running = id
    this.hooks.changed()
    return { id, done: this.execute(job, controller, client, model, paneSnapshot, retry) }
  }
  private async execute(job: GuiJob, controller: AbortController, client: OpenCodeClient, model?: RunInput['model'], paneSnapshot?: true, retry?: (text: string) => void): Promise<void> {
    const { origin, args } = job, view = this.view(origin), signal = this.signal(controller), rpc = client.rpc(Obs)
    const started = performance.now(), feature = paneSnapshot ? undefined : usageFeature(args)
    const finishUsage = feature ? this.beginInteraction(origin, started) : undefined
    let target: GuiTarget = { id: origin.id }, key: string | undefined, generation: number | undefined
    let stopFork: (() => void) | undefined
    let dispatched = false
    let cancelled = false
    let preflightOutcome: 'error' | 'rejected' = 'error'
    try {
      const location = await this.location(origin, client, signal), options = { location, signal }, parsed = parseArgs(args)
      const resolve = (selector: string, captureSessionID?: string) => this.waitForRpc(origin, client, signal, () => rpc.resolve({
        sessionID: origin.id, selector, ...(captureSessionID === undefined ? {} : { captureSessionID }),
      }, options))
      const needsSource = needsSessionSource(parsed)
      const active = this.active.get(job.id)
      if (active) active.location = location
      if (parsed.sub === 'update') {
        if (active) active.nativeUpdate = true
        const result = await updatePlugin(client, {
          check: parsed.flags.check === true, location, signal, server: origin.server,
          current: () => !this.closed && origin.client() === client && origin.connected?.() !== false,
          progress: text => { if (!this.closed && origin.client() === client) { job.text = display(text); this.hooks.changed() } },
          confirm: question => this.hooks.confirm({ ...question, id: job.id }, signal),
        })
        cancelled = result.state === 'cancelled'
        if (!this.closed) job.text = display(result.text)
        return
      }
      if (needsSource) {
        const analyze = parsed.sub === 'analyze' ? analyzeSelection(args) : undefined
        const selector = analyze ? analyze.session : parsed.flags.session, captureID = analyze ? analyze.captureSessionId : parsed.flags['session-id']
        if (origin.id === 'home' && typeof selector !== 'string') {
          preflightOutcome = 'rejected'
          throw new Error('Open a session first, or select a saved session with --session.')
        }
        if (typeof selector === 'string') {
          const resolved = await resolve(selector, typeof captureID === 'string' ? captureID : undefined)
          target = { id: resolved.sessionID, ...(resolved.path ? { selector: resolved.path, ...(typeof captureID === 'string' ? { captureSessionID: captureID } : {}) } : {}) }
        }
        key = this.key(origin, target); generation = this.claim(key)
        if (!target.selector) await this.sync(origin, client, target.id, signal)
      }
      if (parsed.sub === 'compare' || parsed.sub === 'scorecard') for (const other of parsed.positional) {
        const resolved = await resolve(other)
        if (!resolved.path) await this.sync(origin, client, resolved.sessionID, signal)
      }
      if (parsed.sub === 'collect') {
        const collect = passArgs(args), selector = collect[1]
        if (collect[0] === 'opencode' && collect.length >= 2 && collect.length <= 3 && selector && selector !== 'help' && !selector.startsWith('-')) {
          const resolved = await resolve(selector)
          if (!resolved.path) await this.sync(origin, client, resolved.sessionID, signal)
        }
      }
      const input = { sessionID: origin.id, args, runID: job.id, surface: 'desktop' as const, model, useSynced: true, ...(paneSnapshot ? { paneSnapshot } : {}) }
      if (parsed.sub === 'auto_fix' && parsed.flags.apply) {
        stopFork = listenForFork(client, origin.id, job.id, options,
          () => !this.closed && origin.client() === client && job.pending)
      }
      dispatched = true
      if (privateRetry(args)) {
        // Keep the prompt out of the server polling cache and the Desktop result history.
        const result = await rpc.run(input, options)
        this.checkClient(origin, client, signal)
        if (!this.closed && origin.current?.() !== false) retry?.(result.text)
        job.text = 'The retry is available only in the original dialog.'
        return
      }
      let result = await this.remote(job, client, input, options)
      const current = () => !this.closed && job.pending && origin.client() === client && origin.connected?.() !== false &&
        origin.current?.() !== false && (origin.id === 'home' || origin.location()?.directory === location.directory)
      const review = fixReview(input, result)
      if (review) {
        const check = () => {
          signal.throwIfAborted()
          if (!current()) throw new Error('Session or connection changed. Preview the fix again.')
        }
        check()
        if (active) active.reviewing = true
        let accepted = false
        try {
          job.text = display(review.question.message); this.hooks.changed()
          accepted = await this.confirm(review.question, signal)
          check()
          if (accepted) {
            job.text = 'Creating the isolated session fork…'; this.hooks.changed()
            await this.sync(origin, client, origin.id, signal)
            check()
          }
        } finally {
          if (active) active.reviewing = false
        }
        if (accepted) {
          stopFork = listenForFork(client, origin.id, job.id, options, current)
          result = await this.remote(job, client, review.apply, options)
        } else result = { text: 'Cancelled. No fix was applied.' }
      } else {
        const cleanup = cleanupReview(input, result)
        if (cleanup) {
          let accepted = false
          try {
            if (active) active.reviewing = true
            job.text = display(result.text); this.hooks.changed()
            const answer = current() && await this.confirm(cleanup.question, signal)
            this.checkClient(origin, client, signal)
            accepted = answer && current()
          } finally { if (active) active.reviewing = false }
          result = accepted ? await this.remote(job, client, cleanup.remove, options) : { text: 'Cancelled. Detached copy was not removed.' }
        } else if (result.confirmation) {
          const kind = result.confirmation.kind ?? 'model'
          let accepted = false
          try {
            // Dismissing the progress dialog does not cancel planning. Never
            // present its approval in a different session on the same server.
            if (active) active.reviewing = true
            job.text = display(result.text); this.hooks.changed()
            const answer = current() && await this.confirm(result.confirmation, signal)
            this.checkClient(origin, client, signal)
            accepted = answer && current()
          } finally {
            if (active) active.reviewing = false
            if (!accepted) this.cancelRemote(client, job.id, location)
          }
          cancelled = !accepted
          result = accepted ? await this.remote(job, client, { ...input, confirmationID: result.confirmation.id }, options)
            : { text: kind === 'install' ? 'Cancelled. Dashboard extra was not installed.' : kind === 'cleanup' ? 'Cancelled. Detached copy was not removed.' : `${result.text}\nCancelled: no model call was made.` }
        }
      }
      signal.throwIfAborted()
      if (this.closed) return
      if (origin.client() !== client) throw new Error('The server reconnected. Run the command again to refresh its result.')
      if (result.sessionID) target = { ...target, id: result.sessionID }
      if (needsSource) {
        // A selector belongs to the result. Only a deliberate pane request or
        // Open in pane changes the session followed by the live controls.
        if (paneSnapshot && !job.keepCurrent) this.selectTarget(origin, target)
        job.target = target
      }
      if (result.snapshot && key && this.generations.get(key) === generation) { view.snapshots[target.id] = result.snapshot; delete view.errors[target.id] }
      const visible = commandDisplay(result, 'desktop')
      // A modal is a one-off inspection until the user chooses Open in pane.
      const tab = TABS.findIndex(name => name.toLowerCase() === (result.tab ?? parsed.sub).toLowerCase())
      if (tab >= 0) job.tab = tab
      job.error = result.error ? true : undefined
      job.text = display(visible.text, !!modelCopyAction({ args, data: visible.data }))
      job.url = result.url; job.path = result.path; job.data = visible.data; job.snapshot = result.snapshot
      if (this.target(origin).id === target.id && !job.keepCurrent) {
        if (parsed.sub === 'label' && result.path) void this.refresh(origin)
      }
    } catch (error) {
      if (!dispatched && feature) {
        finishUsage?.(feature, signal.aborted ? 'cancelled' : preflightOutcome)
      }
      if (!this.closed) {
        job.text = signal.aborted ? 'Obs command cancelled.' : message(error)
        if (!signal.aborted) job.error = true
      }
    } finally {
      stopFork?.()
      this.active.delete(job.id); job.pending = false
      if (view.running === job.id) delete view.running
      const dismissed = this.dismissed.delete(job.id)
      if (!this.closed) {
        if (!paneSnapshot && !cancelled && !signal.aborted && canReopen(args, job.data, job.error)) {
          view.latest = job.id
          if (dismissed) {
            job.unread = true
            if (origin.current?.() !== false && !this.lifetime?.aborted) {
              this.hooks.notice('Obs result ready. Open Last result or run /obs last.')
            }
          }
        }
        // Evict in completion order. A long-running job can finish after
        // many other sessions and must still be available when announced.
        this.jobs.delete(job.id)
        this.jobs.set(job.id, job)
        for (const [id, old] of [...this.jobs].slice(0, -16)) if (!old.pending) this.jobs.delete(id)
        this.hooks.changed()
      }
    }
  }
  async refreshPane(origin: GuiOrigin): Promise<void> {
    const finishUsage = this.beginInteraction(origin, performance.now())
    const outcome = await this.refresh(origin)
    finishUsage?.('pane.refresh', outcome)
  }
  async refresh(origin: GuiOrigin): Promise<UsageInteraction['outcome']> {
    if (this.closed || origin.id === 'home') return 'cancelled'
    const target = { ...this.target(origin) }, key = this.key(origin, target)
    if (this.refreshes.has(key)) { this.dirty.add(key); return 'cancelled' }
    const generation = this.claim(key), controller = this.controller(), signal = this.signal(controller), client = origin.client(), view = this.view(origin)
    const pending: Refresh = { controller, progressID: crypto.randomUUID(), client, started: performance.now() }
    this.refreshes.set(key, pending); this.hooks.changed()
    try {
      const location = await this.location(origin, client, signal)
      if (!target.selector) await this.sync(origin, client, target.id, signal)
      pending.location = location
      const snapshot = await this.waitForRpc(origin, client, signal, () => client.rpc(Obs).snapshot({
        sessionID: target.selector ? origin.id : target.id,
        useSynced: true, progressID: pending.progressID,
        ...(target.selector ? { selector: target.selector, ...(target.captureSessionID ? { captureSessionID: target.captureSessionID } : {}) } : {}),
      }, { location, signal }))
      if (this.closed || signal.aborted || origin.client() !== client || this.generations.get(key) !== generation) return 'cancelled'
      view.snapshots[target.id] = snapshot
      delete view.errors[target.id]
      return snapshot.empty ? 'empty' : 'success'
    } catch (error) {
      if (!this.closed && !signal.aborted && this.generations.get(key) === generation) view.errors[target.id] = message(error)
      return this.closed || signal.aborted ? 'cancelled' : 'error'
    } finally {
      this.refreshes.delete(key)
      if (!this.closed) { this.hooks.changed(); if (this.dirty.delete(key) && !signal.aborted) this.schedule(origin) }
    }
  }
  loading(origin: GuiOrigin) { return this.refreshes.get(this.key(origin, this.target(origin))) }
  refreshing(origin: GuiOrigin) { return !!this.loading(origin) }
  schedule(origin: GuiOrigin) {
    if (this.closed || this.saved(origin) || this.timers.has(origin.key)) return
    this.timers.set(origin.key, setTimeout(() => {
      this.timers.delete(origin.key)
      // A saved session can be opened during the live event debounce.
      if (!this.saved(origin)) void this.refresh(origin)
    }, 350))
  }
  progress(runID: string, text: string, client?: OpenCodeClient) {
    const job = this.jobs.get(runID)
    if (job?.pending && !privateRetry(job.args) && (!client || this.active.get(runID)?.client === client)) {
      job.text = display(text); this.hooks.changed()
      return
    }
    for (const pending of this.refreshes.values()) {
      if (pending.progressID !== runID || pending.controller.signal.aborted || (client && pending.client !== client)) continue
      pending.text = display(text)
      this.hooks.changed()
      return
    }
  }
  async cancel(origin: GuiOrigin): Promise<void> {
    const id = this.view(origin).running, job = id ? this.active.get(id) : undefined
    if (!id || !job) {
      const pending = this.loading(origin)
      if (!pending) { this.hooks.notice('No obs command is running.'); return }
      clearTimeout(this.timers.get(origin.key)); this.timers.delete(origin.key)
      this.view(origin).errors[this.target(origin).id] = 'Refresh cancelled.'
      pending.controller.abort()
      if (pending.location) this.cancelRemote(pending.client, pending.progressID, pending.location)
      this.hooks.changed()
      return
    }
    job.controller.abort()
    if (!job.nativeUpdate) this.cancelRemote(job.client, id, job.location)
  }
  cancelStaleUpdates(reconnected?: OpenCodeClient): void {
    for (const [id, active] of this.active) {
      if (!active.nativeUpdate && !active.reviewing) continue
      const origin = this.jobs.get(id)?.origin
      try {
        if (reconnected === active.client || !origin || origin.client() !== active.client || origin.connected?.() === false ||
          (active.reviewing && (origin.current?.() === false || (origin.id !== 'home' && origin.location()?.directory !== active.location?.directory)))) {
          active.controller.abort()
        }
      }
      catch { active.controller.abort() }
    }
  }
  dispose() {
    this.closed = true
    this.updateNotices.close()
    for (const timer of this.timers.values()) clearTimeout(timer)
    for (const pending of this.refreshes.values()) pending.controller.abort()
    for (const [id, job] of this.active) { job.controller.abort(); if (!job.nativeUpdate) this.cancelRemote(job.client, id, job.location) }
    this.timers.clear(); this.refreshes.clear(); this.active.clear(); this.dismissed.clear()
  }
}
