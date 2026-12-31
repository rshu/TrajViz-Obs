import { afterEach, describe, expect, spyOn, test } from 'bun:test'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import * as pi from '@earendil-works/pi-coding-agent'
import { createEventBus, discoverAndLoadExtensions, SessionManager, type ExtensionCommandContext, type ExtensionContext, type Theme } from '@earendil-works/pi-coding-agent'
import { stripTerminalSequences, visibleWidth, type Component } from '@earendil-works/pi-tui'
import { Controller } from '../src/index.js'
import { Backend } from '../src/backend.js'
import { SNAPSHOT } from '../../hooks/testdata/snapshot.js'
import type { Snapshot } from '../src/types.js'

const folders: string[] = []
const controllers: Controller[] = []
const environment = new Map<string, string | undefined>()
function setenv(key: string, value: string): void { if (!environment.has(key)) environment.set(key, process.env[key]); process.env[key] = value }
afterEach(async () => {
  for (const controller of controllers.splice(0)) await controller.close()
  for (const folder of folders.splice(0)) await rm(folder, { recursive: true, force: true })
  for (const [key, value] of environment) { if (value === undefined) delete process.env[key]; else process.env[key] = value }
  environment.clear()
})
function deferred<T>() { let resolve!: (value: T) => void, reject!: (error: unknown) => void; const promise = new Promise<T>((a, b) => { resolve = a; reject = b }); return { promise, resolve, reject } }
const tick = async () => { for (let i = 0; i < 5; i++) await Promise.resolve() }
const frame = (component: Component, width = 80) => component.render(width).map(stripTerminalSequences).join('\n')
const theme = { fg: (_name: string, value: string) => value } as Theme
type Overlay = { component?: Component; options?: any; closed: boolean; renders: number; mount(): void; close(): void }

async function fixture(mode: ExtensionContext['mode'] = 'tui', deferredUI = false) {
  const directory = await mkdtemp(path.join(tmpdir(), 'trajviz-pi-controller-')); folders.push(directory)
  setenv('TRAJVIZ_OBS_TELEMETRY_STATE_DIR', path.join(directory, 'telemetry'))
  setenv('TRAJVIZ_OBS_TELEMETRY', '0')
  setenv('PI_CODING_AGENT_DIR', path.join(directory, 'agent'))
  setenv('TERM', 'xterm-256color')
  const manager = SessionManager.inMemory(directory, { id: 'controller-test' })
  const widgets: unknown[] = [], statuses: (string | undefined)[] = [], notifications: string[] = [], overlays: Overlay[] = [], tracked: { feature: string; outcome: string }[] = []
  const context = { cwd: directory, mode, hasUI: mode === 'tui' || mode === 'rpc', sessionManager: manager, getContextUsage: () => undefined,
    ui: {
      setWidget: (_name: string, value: unknown) => { widgets.push(value) },
      setStatus: (_name: string, value: string | undefined) => { statuses.push(value) },
      notify: (value: string) => { notifications.push(value) },
      custom: (factory: any, options?: any) => {
        const result = deferred<unknown>()
        const overlay: Overlay = { options, closed: false, renders: 0, close(value?: unknown) { if (!overlay.closed) { overlay.closed = true; result.resolve(value) } }, mount() {
          overlay.component = factory({ terminal: { rows: 30, columns: 80 }, requestRender() { overlay.renders++ } }, theme, {}, overlay.close)
        } }
        overlays.push(overlay)
        if (!deferredUI) overlay.mount()
        return result.promise
      },
    },
  } as unknown as ExtensionCommandContext
  const backend = new Backend(directory, { cacheRoot: path.join(directory, 'cache') })
  backend.snapshot = async () => structuredClone(SNAPSHOT)
  backend.runtime.hasExtra = async () => true
  const controller = new Controller(backend, context, '1.5.2'); controllers.push(controller)
  controller.usage.report = event => { tracked.push(event) }
  return { controller, backend, context, manager, directory, widgets, statuses, notifications, overlays, tracked }
}

describe('Pi controller state and cancellation', () => {
  test('bare /obs opens one dismissible pane and /obs last restores text only in this session', async () => {
    setenv('TRAJVIZ_OBS_UPDATE_NOTICES', '0')
    const h = await fixture()
    await h.controller.command('', h.context)
    expect(h.overlays).toHaveLength(1)
    const screen = h.overlays[0]!
    const original = frame(screen.component!)
    expect(original).toContain('! 1. Edit loop on hooks/lib/state.ts')
    expect(original).toContain('e Step 140')
    expect(original).toContain('? Keys')
    expect(original).not.toContain('l Last result')
    screen.component!.handleInput!('?')
    const keys = frame(screen.component!)
    expect(keys).toContain('? / Esc Back')
    expect(keys).not.toContain('Esc prompt · x Close')
    expect(keys).not.toContain('Reopen last result')
    screen.component!.handleInput!('x')
    expect(screen.closed).toBe(false)
    screen.component!.handleInput!('\x1b')
    expect(frame(screen.component!)).toBe(original)
    screen.component!.handleInput!('x')
    expect(screen.closed).toBe(true)
    expect(h.widgets.filter(Boolean)).toHaveLength(0)
    await h.controller.execute('overview')
    expect(h.widgets.at(-1)).toBeDefined()
    await h.controller.execute('pane close')
    expect(h.widgets.at(-1)).toBeUndefined()
    const help = await h.controller.execute('help')
    expect((await h.controller.execute('last')).text).toBe(help.text)
    const next = await fixture()
    expect((await next.controller.execute('last')).text).not.toBe(help.text)
  })

  test.each(['analyze', 'fixes'])('Esc, l and /obs last restore the same copyable %s answer without calling a model again', async feature => {
    setenv('TRAJVIZ_OBS_UPDATE_NOTICES', '0')
    const h = await fixture()
    let calls = 0
    h.backend.options.llm = 'env'
    h.backend.source = async () => ({ sessionID: h.manager.getSessionId(), transcript: path.join(h.directory, 'capture.json'), artifacts: h.directory, argv: [] })
    h.backend.runtime.run = async <T>(argv: readonly string[]) => {
      if (argv[0] === 'llm-prompt') return { hash: 'hash', env_model: 'provider/model', plan: { calls: 1, approx_input_tokens: 750 } } as T
      calls++
      const response = '\x1b]52;c;c2VjcmV0\x07Fix the loop.\nReview the next step.'
      return (feature === 'analyze' ? { reply: response, thread_text: 'Analysis · Turn 2' } : { text: response, errors: ['Partial'] }) as T
    }
    const copy = spyOn(pi, 'copyToClipboard').mockResolvedValue(undefined)
    try {
      const running = h.controller.command(feature, h.context)
      for (let i = 0; i < 40 && h.overlays.length < 2; i++) await Bun.sleep(5)
      const target = h.overlays[1]!.component!
      expect(frame(target)).toContain(feature === 'analyze' ? 'c Copy answer' : 'c Copy fixes')
      expect(frame(target)).toContain('Fix the loop.')
      expect(frame(target)).not.toContain('52;c;')
      target.handleInput!('\x1b')
      await running
      expect(copy).not.toHaveBeenCalled()
      await h.controller.command('', h.context)
      const pane = h.overlays.at(-1)!.component!
      pane.handleInput!('?')
      expect(frame(pane, 56)).toContain('Reopen last result')
      pane.handleInput!('?')
      pane.handleInput!('l')
      const reopened = h.overlays.at(-1)!.component!
      expect(frame(reopened)).toBe(frame(target))
      reopened.handleInput!('c')
      await tick()
      expect(copy.mock.calls).toEqual([['Fix the loop.\nReview the next step.']])
      reopened.handleInput!('\x1b')
      pane.handleInput!('x')
      const restoring = h.controller.command('last', h.context)
      for (let i = 0; i < 40 && h.overlays.at(-1)?.closed; i++) await Bun.sleep(5)
      const restored = h.overlays.at(-1)!.component!
      expect(frame(restored)).toBe(frame(target))
      h.manager.getSessionId = () => 'switched'
      expect(frame(restored)).not.toContain('Fix the loop.')
      restored.handleInput!('c')
      await tick()
      expect(copy).toHaveBeenCalledTimes(1)
      restored.handleInput!('\x1b')
      await restoring
      expect((await h.controller.execute('last')).text).toContain('No previous result')
      expect(calls).toBe(1)
      expect(h.manager.getEntries()).toHaveLength(0)
    } finally { copy.mockRestore() }
  })

  test('a model answer cannot follow the user across a session change during inference', async () => {
    const h = await fixture(), reply = deferred<void>(), started = deferred<void>()
    h.backend.options.llm = 'env'
    h.backend.source = async () => ({ sessionID: h.manager.getSessionId(), transcript: path.join(h.directory, 'capture.json'), artifacts: h.directory, argv: [] })
    h.backend.runtime.run = async <T>(argv: readonly string[]) => {
      if (argv[0] === 'llm-prompt') return { hash: 'hash', env_model: 'provider/model', plan: { calls: 1, approx_input_tokens: 750 } } as T
      started.resolve()
      await reply.promise
      return { reply: 'Private answer' } as T
    }
    const pending = h.controller.execute('analyze')
    await started.promise
    h.manager.getSessionId = () => 'switched'
    reply.resolve()
    expect((await pending).outcome).toBe('cancelled')
    expect((await h.controller.execute('last')).text).toContain('No previous result')
  })

  test('bare /obs shows live setup progress, rejects overlapping refresh and stays closed after dismissal', async () => {
    const h = await fixture()
    setenv('TRAJVIZ_OBS_UPDATE_NOTICES', '0')
    const capture = deferred<Snapshot>()
    let count = 0
    h.backend.snapshot = async () => { count++; return capture.promise }
    h.backend.runtime.withSetupProgress = async (report, work) => {
      report('One-time setup (1/3) · Creating Python environment…')
      return work()
    }
    const pending = h.controller.command('', h.context)
    await tick()
    const overlay = h.overlays[0]!
    expect(frame(overlay.component!, 56)).toContain('⏳ One-time setup (1/3)')
    expect(frame(overlay.component!, 64)).toContain('Creating Python environment')
    overlay.component!.handleInput!('r')
    expect(count).toBe(1)
    overlay.component!.handleInput!('\x1b')
    capture.resolve(structuredClone(SNAPSHOT))
    await pending
    expect(h.controller.state.setup).toBeUndefined()
    expect(overlay.closed).toBe(true)
    expect(h.overlays).toHaveLength(1)
    expect(h.widgets.filter(Boolean)).toHaveLength(0)
  })

  test('retry drafts only into an empty editor on request and never sends a message', async () => {
    const h = await fixture()
    let draft = ''
    Object.assign(h.context.ui, { getEditorText: () => draft, setEditorText: (text: string) => { draft = text } })
    const review = async (key: string, text: string) => {
      const pending = h.controller.present({ text, retrySession: h.manager.getSessionId() }, h.context, true)
      const screen = h.overlays.at(-1)!.component!
      expect(frame(screen)).toContain('Nothing sent')
      screen.handleInput!(key)
      await pending
    }
    await review('n', 'cancel')
    expect(draft).toBe('')
    await review('y', 'two\nlines')
    expect(draft).toBe('two\nlines')
    await review('y', 'other prompt')
    expect(draft).toBe('two\nlines')
    expect(h.manager.getEntries()).toHaveLength(0)
  })

  test('SDK execute returns read-only results and interactive overview updates only plugin UI', async () => {
    const h = await fixture()
    h.manager.appendMessage({ role: 'user', content: 'Keep this conversation unchanged.', timestamp: Date.now() })
    const before = JSON.stringify(h.manager.getEntries())
    const result = await h.controller.execute('overview')
    expect(result.snapshot).toEqual(SNAPSHOT)
    expect(h.widgets.length).toBeGreaterThan(0)
    expect(h.statuses.at(-1)).toContain('ctx 71%')
    expect(h.statuses.at(-1)).toContain('7 failed')
    expect(h.statuses.at(-1)).toContain('edit loop')
    await h.controller.present(result, h.context)
    expect(h.overlays).toHaveLength(0)
    expect(h.notifications).toHaveLength(0)
    const help = await h.controller.execute('help')
    expect(help.text).toContain('TrajViz for Pi')
    expect(JSON.stringify(h.manager.getEntries())).toBe(before)
    expect(h.tracked.map(({ feature, outcome }) => ({ feature, outcome }))).toEqual([{ feature: 'overview', outcome: 'success' }, { feature: 'help', outcome: 'success' }])
    h.backend.snapshot = async () => ({ ...structuredClone(SNAPSHOT), issues: [], counts: { ...SNAPSHOT.counts, issues: 1 } })
    await h.controller.refresh()
    expect(h.statuses.at(-1)).toContain('1 issue')
    expect(h.statuses.at(-1)).not.toContain('1 issues')
  })

  test('footer uses host alert colors only for anomalies and honors statusline off and NO_COLOR', async () => {
    const h = await fixture()
    setenv('TERM', 'xterm-256color')
    setenv('NO_COLOR', '1')
    delete process.env.NO_COLOR
    Object.assign(h.context.ui, { theme: { fg: (tone: string, text: string) => '[' + tone + '] ' + text } })
    const snap = structuredClone(SNAPSHOT)
    snap.engine_usage = { cost: { usd: 1.42 } }
    h.backend.snapshot = async () => structuredClone(snap)
    await h.controller.execute('help')
    expect(h.statuses.at(-1)).toBeUndefined()
    await h.controller.execute('')
    expect(h.statuses.at(-1)).toContain('[error] × ctx 71% · $1.42 · 7 failed')
    snap.tools.failed = 0
    snap.context.current_pct = 81
    await h.controller.refresh()
    expect(h.statuses.at(-1)).toContain('[warning] ! ctx 81%')
    setenv('NO_COLOR', '1')
    await h.controller.refresh()
    expect(h.statuses.at(-1)).toStartWith('! ctx 81%')
    await h.controller.execute('statusline off')
    await h.controller.execute('overview')
    expect(h.statuses.at(-1)).toBeUndefined()
  })

  test('c cancels first load inside the pane, allowing a retry without closing the overlay', async () => {
    setenv('TRAJVIZ_OBS_UPDATE_NOTICES', '0')
    const h = await fixture()
    const started = deferred<void>()
    h.backend.snapshot = async (_ctx, signal) => {
      started.resolve()
      return new Promise((_resolve, reject) => signal!.addEventListener('abort', () => reject(signal!.reason), { once: true }))
    }
    const running = h.controller.command('', h.context)
    await started.promise
    const overlay = h.overlays[0]!
    overlay.options.onHandle({ isHidden: () => false })
    const pane = overlay.component!
    expect(frame(pane, 56)).toContain('c Cancel')
    pane.handleInput!('c')
    await running
    expect(frame(pane)).toContain('Obs command cancelled.')
    expect(frame(pane)).not.toContain('c Cancel')
    expect(overlay.closed).toBe(false)
    h.backend.snapshot = async () => structuredClone(SNAPSHOT)
    pane.handleInput!('r')
    await tick()
    expect(frame(pane)).toContain('e Step 140')
  })

  test('overlapping commands reject, cancellation propagates, and a later command recovers', async () => {
    const h = await fixture()
    const started = deferred<void>()
    let abort!: AbortSignal
    h.backend.snapshot = async (_ctx, signal) => {
      abort = signal!; started.resolve()
      return new Promise((_resolve, reject) => signal!.addEventListener('abort', () => reject(new Error('cancelled by test')), { once: true }))
    }
    const running = h.controller.execute('')
    await started.promise
    expect(h.controller.state.busy).toBe(true)
    expect((await h.controller.execute('help')).outcome).toBe('rejected')
    expect((await h.controller.execute('cancel')).text).toContain('cancelled')
    expect(abort.aborted).toBe(true)
    expect((await running).outcome).toBe('cancelled')
    expect(h.controller.state.busy).toBe(false)
    expect(h.controller.state.error).toBeUndefined()
    expect((await h.controller.execute('help')).text).toContain('TrajViz for Pi')
    expect(h.tracked.filter(event => event.feature === 'overview').map(({ feature, outcome }) => ({ feature, outcome }))).toEqual([{ feature: 'overview', outcome: 'cancelled' }])
    expect(h.tracked.filter(event => event.feature === 'help').map(event => event.outcome)).toEqual(['rejected', 'success'])
  })

  test('a newer refresh wins and stale errors never replace the newest data', async () => {
    const h = await fixture()
    const replies = [deferred<Snapshot>(), deferred<Snapshot>(), deferred<Snapshot>()]
    const signals: AbortSignal[] = []
    h.backend.snapshot = async (_ctx, signal) => { signals.push(signal!); return replies[signals.length - 1]!.promise }
    const first = h.controller.refresh(), second = h.controller.refresh()
    expect(signals[0]!.aborted).toBe(true)
    replies[1]!.resolve({ ...SNAPSHOT, title: 'newest' }); expect(await second).toBe('success')
    replies[0]!.reject(new Error('stale failure')); expect(await first).toBe('cancelled')
    expect(h.controller.state.snapshot).toHaveProperty('title', 'newest')
    expect(h.controller.state.error).toBeUndefined()
    const third = h.controller.refresh()
    replies[2]!.reject(new Error('latest failure')); expect(await third).toBe('error')
    expect(h.controller.state.error).toBe('latest failure')
    expect(h.controller.state.snapshot).toHaveProperty('title', 'newest')
  })

  test('explicit commands invalidate an older automatic refresh', async () => {
    const h = await fixture()
    const delayed = deferred<Snapshot>()
    let calls = 0, oldSignal!: AbortSignal
    h.backend.snapshot = async (_ctx, signal) => { if (++calls === 1) { oldSignal = signal!; return delayed.promise } return { ...SNAPSHOT, title: 'selected session' } }
    const refresh = h.controller.refresh()
    await h.controller.execute('--session selected')
    delayed.resolve({ ...SNAPSHOT, title: 'old current session' }); await refresh
    expect(oldSignal.aborted).toBe(true)
    expect(h.controller.state.snapshot).toHaveProperty('title', 'selected session')
  })

  test.each(['snapshot', 'error'])('pinning a saved session invalidates a live %s and timer started during selection', async outcome => {
    const h = await fixture()
    await h.controller.execute('pane')
    const selecting = deferred<void>(), saved = deferred<Snapshot>(), live = deferred<Snapshot>()
    h.backend.snapshot = async (_ctx, _signal, selector) => {
      if (!selector) return live.promise
      selecting.resolve()
      return saved.promise
    }
    const pin = h.controller.execute('pane --session saved')
    await selecting.promise
    let progress!: (phase: string) => void
    h.backend.runtime.withSetupProgress = async (report, work) => { progress = report; return work() }
    const refreshing = h.controller.refresh()
    h.controller.schedule(h.context)
    saved.resolve({ ...SNAPSHOT, title: 'saved' })
    await pin
    progress('late live progress')
    expect(h.controller.state.setup).toBeUndefined()
    if (outcome === 'error') live.reject(new Error('late live failure'))
    else live.resolve({ ...SNAPSHOT, title: 'live' })
    expect(await refreshing).toBe('cancelled')
    expect(h.controller.state.error).toBeUndefined()
    expect(h.controller.state.snapshot).toHaveProperty('title', 'saved')
    expect(h.controller.state.watchPaused).toBe(true)
    expect((await h.controller.execute('cancel')).text).toBe('No obs command is running.')
  })

  test('a live refresh error during selection clears when the saved snapshot arrives', async () => {
    const h = await fixture()
    await h.controller.execute('pane')
    const saved = deferred<Snapshot>()
    h.backend.snapshot = async (_ctx, _signal, selector) => {
      if (!selector) throw new Error('live refresh failed')
      return saved.promise
    }
    const pin = h.controller.execute('pane --session saved')
    expect(await h.controller.refresh()).toBe('error')
    saved.resolve({ ...SNAPSHOT, title: 'saved' })
    await pin
    expect(h.controller.state.error).toBeUndefined()
    expect(h.controller.state.snapshot).toHaveProperty('title', 'saved')
  })

  test('manual refresh retains a selected capture and automatic watch stays paused until returning current', async () => {
    const h = await fixture()
    const captures: { selector?: string; capturedID?: string }[] = []
    h.backend.snapshot = async (_ctx, _signal, selector, capturedID) => { captures.push({ selector, capturedID }); return structuredClone(SNAPSHOT) }
    const scheduled: unknown[] = []
    const original = globalThis.setTimeout
    const timer = spyOn(globalThis, 'setTimeout').mockImplementation(((callback: () => void, ms: number) => {
      const handle = original(callback, ms === 200 ? 60_000 : ms)
      if (ms === 200) scheduled.push(handle)
      return handle
    }) as typeof setTimeout)
    try {
      await h.controller.execute('pane --session "saved capture.zip" --session-id selected-run')
      expect(h.controller.state.watchPaused).toBe(true)
      expect(await h.controller.refresh()).toBe('success')
      expect(captures).toEqual([{ selector: 'saved capture.zip', capturedID: 'selected-run' }, { selector: 'saved capture.zip', capturedID: 'selected-run' }])
      h.controller.schedule(h.context)
      expect(scheduled).toEqual([])
      h.controller.state.dashboardUrl = 'http://127.0.0.1:7891/'
      await h.controller.execute('pane')
      expect(h.controller.state.watchPaused).toBe(false)
      expect(h.controller.state.dashboardUrl).toBeUndefined()
      await h.controller.refresh()
      expect(captures.at(-1)).toEqual({ selector: undefined, capturedID: undefined })
      h.controller.schedule(h.context)
      expect(scheduled).toHaveLength(1)
    } finally { timer.mockRestore() }
  })

  test.each(['x', 'pane close'])('%s releases the saved pin, restores live status and discards stale saved work', async close => {
    const h = await fixture()
    const reads: (string | undefined)[] = []
    h.backend.snapshot = async (_ctx, _signal, selector) => {
      reads.push(selector)
      const snap = structuredClone(SNAPSHOT)
      snap.context.current_pct = selector ? 98 : 14
      snap.title = selector ?? 'live'
      return snap
    }
    await h.controller.execute('pane')
    const live = h.statuses.at(-1)
    expect(live).toContain('ctx 14%')
    await h.controller.execute('pane --session saved')
    h.controller.openPane()
    const overlay = h.overlays.at(-1)!
    expect(h.statuses.at(-1)).toBeUndefined()
    expect(frame(overlay.component!)).toContain('Saved session')
    let pending!: AbortSignal
    const reply = deferred<Snapshot>()
    h.backend.snapshot = async (_ctx, signal, selector) => { reads.push(selector); pending = signal!; return reply.promise }
    const refresh = h.controller.refresh(true)
    if (close === 'x') overlay.component!.handleInput!('x')
    else await h.controller.execute('pane close')
    await tick()
    expect(pending.aborted).toBe(true)
    reply.resolve({ ...SNAPSHOT, title: 'stale saved' })
    expect(await refresh).toBe('cancelled')
    expect(h.controller.state.watchPaused).toBe(false)
    expect(h.controller.state.snapshot).toHaveProperty('title', 'live')
    expect(h.statuses.at(-1)).toBe(live)
    expect(reads).toEqual([undefined, 'saved', 'saved'])
  })

  test('Esc preserves a saved pane and its cursor, then x catches up once on the live session', async () => {
    const h = await fixture()
    const reads: (string | undefined)[] = []
    h.backend.snapshot = async (_ctx, _signal, selector) => {
      reads.push(selector)
      return { ...SNAPSHOT, title: selector ?? 'live' }
    }
    await h.controller.execute('pane --session imported')
    h.controller.openPane()
    const overlay = h.overlays[0]!
    let hidden = false
    overlay.options.onHandle({ setHidden: (value: boolean) => { hidden = value }, isHidden: () => hidden })
    for (const key of ['3', 'j', ']', '\x1b']) overlay.component!.handleInput!(key)
    h.controller.schedule(h.context)
    h.controller.schedule(h.context)
    await h.controller.command('pane', h.context)
    expect(frame(overlay.component!)).toContain('e Step 143')
    expect(h.statuses.at(-1)).toBeUndefined()
    expect(reads).toEqual(['imported'])
    overlay.component!.handleInput!('x')
    await tick()
    expect(h.controller.state.snapshot).toBeUndefined()
    for (let i = 0; i < 150 && reads.length < 2; i++) await Bun.sleep(5)
    expect(reads).toEqual(['imported', undefined])
    expect(h.controller.state.snapshot).toHaveProperty('title', 'live')
    expect(h.statuses.at(-1)).toContain('ctx 71%')
  })

  test('a saved widget identifies its source and close respects disabled status and watch', async () => {
    const h = await fixture()
    await h.controller.execute('pane')
    await h.controller.execute('statusline off')
    await h.controller.execute('watch off')
    await h.controller.execute('overview --session saved')
    const widget = h.widgets.at(-1) as (tui: unknown, theme: Theme) => Component
    const summary = frame(widget({}, theme))
    expect(summary).toContain('Saved · /obs pane close')
    expect(summary).not.toContain('/obs dashboard')
    expect(h.controller.state.watchPaused).toBe(true)
    await h.controller.execute('pane close')
    expect(h.widgets.at(-1)).toBeUndefined()
    expect(h.controller.state.watchPaused).toBe(false)
    expect(h.controller.state.watch).toBe(false)
    expect(h.statuses.at(-1)).toBeUndefined()
  })

  test('watch schedules only after activation and off cancels queued refresh work', async () => {
    const h = await fixture()
    let calls = 0
    h.backend.snapshot = async () => { calls++; return structuredClone(SNAPSHOT) }
    const callbacks: (() => void)[] = []
    const original = globalThis.setTimeout
    const timer = spyOn(globalThis, 'setTimeout').mockImplementation(((callback: () => void, ms: number) => {
      if (ms === 200) callbacks.push(callback)
      return original(callback, 60_000)
    }) as typeof setTimeout)
    try {
      h.controller.schedule(h.context)
      expect(callbacks).toHaveLength(0)
      await h.controller.execute('')
      h.controller.schedule(h.context); h.controller.schedule(h.context)
      expect(callbacks).toHaveLength(2)
      await h.controller.execute('watch off')
      expect(h.controller.state.watch).toBe(false)
      h.controller.schedule(h.context)
      expect(callbacks).toHaveLength(2)
      expect(calls).toBe(1)
    } finally { timer.mockRestore() }
  })

  test('pane watch-off cancels the queued timer and active refresh just like the command', async () => {
    const h = await fixture()
    await h.controller.execute('')
    h.controller.openPane()
    const callbacks: ReturnType<typeof setTimeout>[] = []
    const original = globalThis.setTimeout
    const timer = spyOn(globalThis, 'setTimeout').mockImplementation(((callback: () => void, ms: number) => {
      const handle = original(callback, ms === 200 ? 60_000 : ms)
      if (ms === 200) callbacks.push(handle)
      return handle
    }) as typeof setTimeout)
    const clear = spyOn(globalThis, 'clearTimeout')
    try {
      h.controller.schedule(h.context)
      const delayed = deferred<Snapshot>()
      let incoming!: AbortSignal
      h.backend.snapshot = async (_ctx, signal) => { incoming = signal!; return delayed.promise }
      const refreshing = h.controller.refresh()
      h.overlays[0]!.component!.handleInput!('w')
      expect(h.controller.state.watch).toBe(false)
      expect(clear).toHaveBeenCalledWith(callbacks[0])
      expect(incoming.aborted).toBe(true)
      delayed.resolve(SNAPSHOT)
      expect(await refreshing).toBe('cancelled')
      h.controller.schedule(h.context)
      expect(callbacks).toHaveLength(1)
      h.overlays[0]!.component!.handleInput!('w')
      h.controller.schedule(h.context)
      expect(callbacks).toHaveLength(2)
    } finally { timer.mockRestore(); clear.mockRestore() }
  })

  test('pane refresh telemetry records cancellation, success and error from the operation outcome', async () => {
    const h = await fixture()
    h.controller.openPane()
    const delayed = deferred<Snapshot>()
    let incoming!: AbortSignal
    h.backend.snapshot = async (_ctx, signal) => { incoming = signal!; return delayed.promise }
    const pane = h.overlays[0]!.component!
    pane.handleInput!('r')
    expect((await h.controller.execute('cancel')).text).toContain('command cancelled')
    expect(incoming.aborted).toBe(true)
    delayed.resolve(SNAPSHOT); await tick()
    expect(h.tracked.filter(event => event.feature === 'pane.refresh').map(event => event.outcome)).toEqual(['cancelled'])
    h.backend.snapshot = async () => structuredClone(SNAPSHOT)
    pane.handleInput!('r'); await tick()
    h.backend.snapshot = async () => { throw new Error('refresh failed') }
    pane.handleInput!('r'); await tick()
    expect(h.tracked.filter(event => event.feature === 'pane.refresh').map(event => event.outcome)).toEqual(['cancelled', 'success', 'error'])
    expect(h.controller.state.error).toBe('refresh failed')
  })

  test('shutdown aborts work, clears UI once and prevents stale completion from writing UI', async () => {
    const h = await fixture()
    const delayed = deferred<Snapshot>()
    let signal!: AbortSignal
    h.backend.snapshot = async (_ctx, incoming) => { signal = incoming!; return delayed.promise }
    const running = h.controller.execute('')
    await tick()
    const closing = h.controller.close()
    delayed.resolve(SNAPSHOT)
    await closing
    expect(signal.aborted).toBe(true)
    expect((await running).outcome).toBe('cancelled')
    expect(h.widgets.at(-1)).toBeUndefined()
    expect(h.statuses.at(-1)).toBeUndefined()
    const size = [h.widgets.length, h.statuses.length, h.overlays.length, h.notifications.length]
    await h.controller.present({ text: 'late output' }, h.context)
    h.controller.openPane()
    expect([h.widgets.length, h.statuses.length, h.overlays.length, h.notifications.length]).toEqual(size)
    expect((await h.controller.execute('help')).outcome).toBe('cancelled')
  })
})

describe('Pi output surfaces and overlays', () => {
  test.each(['y', 'enter', '\r', 'n', '\x1b', 'cancel', 'changed'])('auto-fix checks the reviewed token and active Pi branch on %p', async input => {
    const h = await fixture()
    const token = '0123456789abcdef01234567', calls: string[][] = []
    const preview = 'Preview · #7\n⚠ Attachment present\n' + 'Review proposed instructions\n'.repeat(35) + '+ - Only one new line'
    const manual = `/obs auto_fix --issue 7 --apply ${token}`
    Object.assign(h.context, { isIdle: () => true, hasPendingMessages: () => false })
    h.manager.getSessionFile = () => path.join(h.directory, 'parent.jsonl')
    h.manager.appendMessage({ role: 'user', content: 'Check this project', timestamp: Date.now() })
    h.backend.runtime.run = async <T>(args: readonly string[]) => {
      calls.push([...args])
      return (args.includes('--fork-id') ? { text: 'Turn 1 excerpt · Check this project' }
        : args.includes('--apply') ? { needs_fork: true, worktree: '/copy', directory: '/copy', fork_token: 'nonce' }
        : { text: preview + '\n' + manual, preview, issue: 7, token }) as T
    }
    let forks = 0
    h.backend.forkForFix = async () => { forks++; return 'forked' }
    expect((await h.controller.execute('auto_fix')).outcome).toBe('rejected')
    const pending = h.controller.command('auto_fix', h.context)
    for (let i = 0; i < 200 && h.overlays.length < 2; i++) await Bun.sleep(5)
    const overlay = h.overlays[1]!
    expect(h.overlays[0]!.closed).toBe(true)
    expect(overlay.options.blocked.kind).toBe('permission')
    const pane = overlay.component!
    pane.handleInput!('\r') // No acceptance before the first render.
    expect(frame(pane)).toContain('Esc/n Cancel · Enter review · y Apply fix')
    expect(frame(pane)).toContain('⚠ Attachment present')
    pane.handleInput!('\x1b[F')
    expect(frame(pane)).toContain('+ - Only one new line')
    expect(frame(pane)).not.toContain(token)
    pane.handleInput!('\x1b[121;1:3u') // Key release
    pane.handleInput!('\x1b[13;1:2u') // Key repeat
    expect(overlay.closed).toBe(false)
    if (input === 'changed') h.manager.appendMessage({ role: 'user', content: 'New work', timestamp: Date.now() })
    if (input === 'cancel') await h.controller.execute('cancel')
    else if (input === 'enter' || input === '\r') {
      pane.handleInput!('\r')
      pane.handleInput!('\r') // queued Enter before the armed state has rendered
      expect(overlay.closed).toBe(false)
      expect(frame(pane)).toContain('Enter again to confirm')
      pane.handleInput!(input === 'enter' ? '\r' : 'n')
    } else pane.handleInput!(input === 'changed' ? 'y' : input)
    await pending
    expect(overlay.closed).toBe(true)
    if (input === 'y' || input === 'enter') {
      expect(forks).toBe(1)
      expect(calls[1]).toEqual([...calls[0]!, '--issue', '7', '--apply', token])
      expect(calls[2]).toEqual([...calls[1]!, '--fork-token', 'nonce', '--fork-id', 'forked'])
      expect(h.notifications.at(-1)).toContain('Turn 1 excerpt')
    } else {
      expect(forks).toBe(0)
      expect(calls).toHaveLength(1)
      expect(h.notifications.at(-1)).toContain(input === 'changed' ? 'busy or changed' : input === 'cancel' ? 'cancelled' : 'Cancelled — no changes made')
    }
  })

  test('a dirty preview stays read-only and never inserts the instruction into Pi’s editor', async () => {
    const h = await fixture()
    let draft = ''
    Object.assign(h.context.ui, { getEditorText: () => draft, setEditorText: (value: string) => { draft = value } })
    const pending = h.controller.present({ text: '⚠ Dirty worktree\n+ - Prefer bounded reads.', fixReview: { dirty: true, owner: h.manager.getSessionId() } }, h.context)
    const overlay = h.overlays[0]!
    const pane = overlay.component!
    expect(frame(pane)).toContain('Read-only preview')
    expect(frame(pane)).toContain('+ - Prefer bounded reads.')
    expect(frame(pane)).not.toContain('[Apply fix]')
    pane.handleInput!('y')
    pane.handleInput!('\r')
    expect(overlay.closed).toBe(false)
    pane.handleInput!('\x1b')
    await pending
    expect(draft).toBe('')
  })

  test.each([true, false])('c explicitly copies only the reviewed line, dirty=%p', async dirty => {
    const h = await fixture()
    const owner = h.manager.getSessionId()
    const line = dirty ? '- Prefer bounded reads.' : "cd -- '/tmp/clean checkout/project' && pi --session reviewed"
    const copy = spyOn(pi, 'copyToClipboard').mockResolvedValue(undefined)
    try {
      const pending = h.controller.present({ text: 'Review\n' + line, fixReview: { dirty, owner, line } }, h.context)
      const pane = h.overlays[0]!.component!
      pane.handleInput!('c')
      expect(frame(pane)).toContain(dirty ? 'c Copy instruction' : 'c Copy launch command')
      pane.handleInput!('\x1b[99;1:2u') // Key repeat
      expect(copy).not.toHaveBeenCalled()
      pane.handleInput!('c')
      await tick()
      expect(copy.mock.calls).toEqual([[line]])
      expect(frame(pane)).toContain('Copied')
      h.manager.getSessionId = () => 'changed'
      pane.handleInput!('c')
      await tick()
      expect(copy).toHaveBeenCalledTimes(1)
      expect(frame(pane)).toContain('Cannot copy')
      pane.handleInput!('\x1b')
      await pending
    } finally { copy.mockRestore() }
  })

  test('model confirmation owns the viewport and accepted calls restore a cancellable progress panel', async () => {
    const h = await fixture(), generating = deferred<void>()
    const calls: string[] = []
    Object.assign(h.context, { model: { provider: 'controlled', id: 'model' }, modelRegistry: {
      streamSimple: (_model: unknown, _context: unknown, options: { signal: AbortSignal }) => ({ result: () => {
        generating.resolve()
        return new Promise((_resolve, reject) => options.signal.addEventListener('abort', () => reject(options.signal.reason), { once: true }))
      } }),
    } })
    h.backend.source = async () => ({ sessionID: 'model-confirmation', transcript: path.join(h.directory, 'capture.json'), artifacts: h.directory, argv: [] })
    h.backend.runtime.run = async <T>(argv: readonly string[]) => {
      calls.push(argv[0]!)
      return { hash: 'confirmation-plan', plan: { calls: 5, approx_input_tokens: 500 }, prompts: Array.from({ length: 5 }, (_, index) => ({
        index, system: 'Controlled system', prompt: 'Controlled prompt', max_tokens: 32, timeout_s: 5,
      })), path: path.join(h.directory, 'plan.json') } as T
    }
    const running = h.controller.command('fixes --limit 5', h.context)
    for (let i = 0; i < 20 && h.overlays.length < 2; i++) await Bun.sleep(5)
    expect(h.overlays[0]!.closed).toBe(true)
    expect(h.overlays[1]!.closed).toBe(false)
    expect(frame(h.overlays[1]!.component!)).toContain('Run model analysis?')
    expect(frame(h.overlays[1]!.component!)).toContain('controlled/model · 5 model calls')
    expect(frame(h.overlays[1]!.component!)).toContain('~500 input tokens')
    h.overlays[1]!.component!.handleInput!('y')
    await generating.promise
    expect(h.overlays).toHaveLength(3)
    expect(h.overlays[1]!.closed).toBe(true)
    expect(frame(h.overlays[2]!.component!)).toContain('Running call 1 of 5')
    h.overlays[2]!.component!.handleInput!('\x1b')
    await running
    expect(calls).toEqual(['llm-prompt'])
    expect(h.notifications.at(-1)).toContain('cancelled')
    expect(h.controller.state.busy).toBe(false)
  })

  test('RPC notifications carry read-only results; print/JSON preserve protocol stdout', async () => {
    const rpc = await fixture('rpc')
    await rpc.controller.command('help', rpc.context)
    expect(rpc.notifications[0]).toContain('TrajViz for Pi')
    expect(rpc.overlays).toHaveLength(0)
    expect((await rpc.controller.execute('pane')).outcome).toBe('rejected')
    expect((await rpc.controller.execute('pane')).text).toContain('requires interactive Pi')
    expect(rpc.tracked.filter(event => event.feature === 'pane').map(event => event.outcome)).toEqual(['rejected', 'rejected'])
    for (const mode of ['print', 'json'] as const) {
      const h = await fixture(mode)
      const stdout = spyOn(process.stdout, 'write').mockImplementation(() => true)
      const stderr = spyOn(process.stderr, 'write').mockImplementation(() => true)
      try {
        await h.controller.command('help', h.context)
        expect(stdout).not.toHaveBeenCalled()
        expect(stderr).toHaveBeenCalledTimes(1)
        expect(h.notifications).toHaveLength(0)
        expect(h.manager.getEntries()).toEqual([])
        expect((await h.controller.execute('help')).text).toContain('TrajViz for Pi')
      } finally { stdout.mockRestore(); stderr.mockRestore() }
    }
  })

  test('replacing a mounted pane retains the new close/render handlers', async () => {
    const h = await fixture()
    await h.controller.execute('')
    h.controller.openPane(); h.controller.openPane()
    await tick()
    expect(h.overlays).toHaveLength(2)
    expect(h.overlays[0]!.closed).toBe(true)
    const current = h.overlays[1]!
    expect(current.options.overlayOptions).toEqual({ width: '100%', maxHeight: '100%', anchor: 'top-left' })
    const compact = current.component!.render(121)
    expect(compact).toHaveLength(30)
    expect(compact[0]).toBe(' '.repeat(121))
    expect(compact[2]?.startsWith(' '.repeat(12))).toBe(true)
    for (const line of compact) expect(visibleWidth(line)).toBe(121)
    current.component!.handleInput!('f')
    expect(current.component!.render(121)[0]?.trim()).not.toBeEmpty()
    const rendered = current.component!.render(80)
    expect(rendered).toHaveLength(30)
    for (const line of rendered) expect(visibleWidth(line)).toBe(80)
    expect(current.closed).toBe(false)
    await h.controller.execute('statusline off')
    expect(current.renders).toBeGreaterThan(0)
    await h.controller.execute('pane close')
    expect(current.closed).toBe(true)
  })

  test('Esc releases focus and /obs pane resumes the same tab, while 0 restores live selection', async () => {
    const h = await fixture()
    let hidden = false
    const selectors: (string | undefined)[] = []
    h.backend.snapshot = async (_ctx, _signal, selector) => {
      selectors.push(selector)
      return structuredClone(SNAPSHOT)
    }
    await h.controller.execute('pane --session saved')
    h.controller.openPane()
    const overlay = h.overlays[0]!
    const pane = overlay.component!
    overlay.options.onHandle({ setHidden: (value: boolean) => { hidden = value }, isHidden: () => hidden })
    pane.handleInput!('6')
    pane.handleInput!('\x1b')
    expect(hidden).toBe(true)
    expect(overlay.closed).toBe(false)
    await h.controller.command('pane', h.context)
    expect(hidden).toBe(false)
    expect(h.overlays).toHaveLength(1)
    expect(frame(pane)).toContain('Window source')
    expect(frame(pane)).toContain('0 Live · Saved session')
    pane.handleInput!('0')
    await Bun.sleep(15)
    expect(selectors).toEqual(['saved', undefined])
    expect(frame(pane)).not.toContain('Saved session')
    pane.handleInput!('x')
    expect(overlay.closed).toBe(true)
  })

  test('pane dashboard action keeps the selected capture and displays its URL inside the full-screen pane', async () => {
    const h = await fixture()
    const imported = path.join(h.directory, 'saved capture.json')
    await writeFile(imported, '[]')
    await h.controller.execute(`pane --session "${imported}" --session-id selected-run`)
    const served: string[][] = []
    h.backend.serve = async (_key, argv) => { served.push(argv); return { url: 'http://127.0.0.1:7891/' } }
    let launched: ReturnType<Controller['execute']> | undefined
    const execute = h.controller.execute.bind(h.controller)
    h.controller.execute = (input, ctx) => {
      const promise = execute(input, ctx)
      if (input.startsWith('dashboard')) launched = promise
      return promise
    }
    h.controller.openPane()
    const pane = h.overlays[0]!.component!
    pane.handleInput!('d')
    expect(launched).toBeDefined()
    await launched
    expect(served[0]).toContain(imported)
    expect(served[0]).toContain('selected-run')
    expect(h.notifications.at(-1)).toContain('http://127.0.0.1:7891/')
    expect(frame(pane)).toContain('c Copy URL')
    pane.handleInput!('f')
    expect(frame(pane)).toContain('Dashboard: http://127.0.0.1:7891/')
    expect(h.controller.state.dashboardUrl).toBe('http://127.0.0.1:7891/')
    const copy = spyOn(pi, 'copyToClipboard').mockResolvedValue(undefined)
    try {
      pane.handleInput!('c')
      await tick()
      expect(copy.mock.calls).toEqual([['http://127.0.0.1:7891/']])
    } finally { copy.mockRestore() }
  })

  test('pane evidence supports b Back without losing the selected issue, citation or Page Up', async () => {
    const h = await fixture()
    const text = Array.from({ length: 90 }, (_, i) => 'Evidence line ' + i).join('\n')
    h.backend.source = async () => ({ sessionID: 'saved', transcript: 'saved', artifacts: h.directory, argv: [] })
    h.backend.runtime.run = async <T>(args: readonly string[]) => {
      expect(args).toEqual(['step', '--step', '143'])
      return { text } as T
    }
    await h.controller.execute('pane --session saved')
    h.controller.openPane()
    const parent = h.overlays[0]!.component!
    for (const key of ['3', 'j', ']']) parent.handleInput!(key)
    const before = frame(parent)
    expect(before).toContain('e Step 143')
    parent.handleInput!('e')
    for (let i = 0; i < 100 && h.overlays.length < 3; i++) await Bun.sleep(5)
    const overlay = h.overlays.at(-1)!
    const child = overlay.component!
    child.handleInput!('b')
    expect(overlay.closed).toBe(false)
    expect(frame(child)).toContain('b Back')
    child.handleInput!('\x1b[6~')
    expect(frame(child)).not.toContain('Evidence line 0')
    child.handleInput!('\x1b[5~')
    expect(frame(child)).toContain('Evidence line 0')
    child.handleInput!('b')
    expect(overlay.closed).toBe(true)
    expect(h.overlays[0]!.closed).toBe(false)
    const restored = frame(parent)
    expect(restored).toContain('l Last result')
    expect(restored.split('? Keys')[0]).toBe(before.split('? Keys')[0])
  })

  test('a dashboard starts from one capture and preserves launch warnings over the compact pane', async () => {
    const h = await fixture()
    let captures = 0
    h.backend.source = async () => {
      captures++
      return { sessionID: 'current', transcript: path.join(h.directory, 'session.json'), artifacts: h.directory, argv: [] }
    }
    h.backend.serve = async () => ({ url: 'http://127.0.0.1:7891/', labels_preloaded: false })
    await h.controller.execute('pane')
    h.controller.openPane()
    const overlay = h.overlays[0]!
    overlay.options.onHandle({ isHidden: () => false })
    overlay.component!.handleInput!('d')
    for (let i = 0; i < 200 && h.overlays.length < 2; i++) await Bun.sleep(5)
    expect(captures).toBe(1)
    const warning = h.overlays[1]!.component!
    expect(frame(warning)).toContain('Cached labels could not load')
    expect(frame(warning)).toContain('c Copy URL')
    expect(frame(warning)).toContain('b Back')
    warning.handleInput!('b')
    expect(h.overlays[1]!.closed).toBe(true)
    expect(overlay.closed).toBe(false)
    expect(frame(overlay.component!)).toContain('c Copy URL')
  })

  test('pane dashboard links follow their selected session and disappear when that dashboard stops', async () => {
    const h = await fixture()
    h.backend.source = async (_ctx, selector) => ({ sessionID: selector === 'saved-prefix' ? 'saved' : selector ?? 'current', transcript: path.join(h.directory, `${selector ?? 'current'}.json`), artifacts: h.directory, argv: [] })
    let savedStarts = 0
    h.backend.serve = async key => ({ url: key === 'dashboard:current' ? 'http://127.0.0.1:7891/' : key === 'dashboard:saved' ? `http://127.0.0.1:${7892 + savedStarts++}/` : 'http://127.0.0.1:7899/' })
    h.backend.stop = async () => true
    await h.controller.execute('pane')
    await h.controller.execute('dashboard')
    expect(h.controller.state.dashboardUrl).toBe('http://127.0.0.1:7891/')
    await h.controller.execute('dashboard --session saved')
    expect(h.controller.state.dashboardUrl).toBe('http://127.0.0.1:7891/')
    await h.controller.execute('converge')
    expect(h.controller.state.dashboardUrl).toBe('http://127.0.0.1:7891/')
    await h.controller.execute('pane --session saved')
    expect(h.controller.state.dashboardUrl).toBe('http://127.0.0.1:7892/')
    await h.controller.execute('dashboard --session saved-prefix')
    expect(h.controller.state.dashboardUrl).toBe('http://127.0.0.1:7893/')
    await h.controller.execute('dashboard stop --session saved-prefix')
    expect(h.controller.state.dashboardUrl).toBeUndefined()
    await h.controller.execute('pane')
    expect(h.controller.state.dashboardUrl).toBe('http://127.0.0.1:7891/')
    await h.controller.execute('dashboard stop')
    expect(h.controller.state.dashboardUrl).toBeUndefined()
  })

  test('late pane/progress factories cannot reopen a closed or replaced overlay', async () => {
    const h = await fixture('tui', true)
    h.controller.openPane()
    await h.controller.execute('pane close')
    h.overlays[0]!.mount()
    expect(h.overlays[0]!.closed).toBe(true)
    h.controller.openPane()
    await h.controller.close()
    h.overlays[1]!.mount()
    expect(h.overlays[1]!.closed).toBe(true)
    const next = await fixture('tui', true)
    await next.controller.command('overview', next.context)
    expect(next.overlays).toHaveLength(1)
    const laterCommand = next.controller.execute('help')
    next.overlays[0]!.mount()
    expect(next.overlays[0]!.closed).toBe(true)
    await laterCommand
  })

  test('view navigation uses actual clipped page counts, preserves saved selectors and copies only visible results', async () => {
    const h = await fixture()
    const calls: string[] = [], offsets: number[] = []
    h.backend.source = async (_ctx, selector) => {
      calls.push(selector!)
      return { sessionID: 'saved', transcript: 'example', artifacts: h.directory, argv: [] }
    }
    h.backend.runtime.run = async <T>(args: readonly string[]) => {
      const offset = Number(args[args.indexOf('--offset') + 1])
      offsets.push(offset)
      const count = offset === 1 ? 2 : 1
      return { view: { title: 'Timeline' }, path: 'view.json', rows_total: 6, page: { offset, count, total: 6, unit: 'rows' },
        inline: { series: 'Recorded page ' + offset } } as T
    }
    const read = async (n: number) => {
      for (let i = 0; i < 80 && h.overlays.length < n; i++) await Bun.sleep(5)
      return h.overlays[n - 1]!.component!
    }
    const copy = spyOn(pi, 'copyToClipboard').mockResolvedValue(undefined)
    try {
      const run = h.controller.command('timeline --session "saved file" --limit 3 --offset 1', h.context)
      const first = await read(2)
      expect(frame(first)).toContain('Rows 2–3 of 6')
      first.handleInput!('n')
      const second = await read(4)
      expect(frame(second)).toContain('Rows 4–4 of 6')
      expect(frame(second)).toContain('b Previous')
      second.handleInput!('c')
      await tick()
      expect(copy.mock.calls[0]?.[0]).toContain('Recorded page 3')
      second.handleInput!('b')
      const back = await read(6)
      expect(frame(back)).toContain('Rows 2–3 of 6')
      expect(offsets).toEqual([1, 3, 1])
      expect(calls).toEqual(['saved file', 'saved file', 'saved file'])
      back.handleInput!('x')
      await run
    } finally { copy.mockRestore() }
  })

  test('Chinese result controls distinguish page navigation from returning to the pane', async () => {
    const h = await fixture()
    await h.controller.execute('language zh-CN')
    const showing = h.controller.present({
      text: 'Unchanged evidence', page: { args: 'timeline --offset 1 --limit 1' },
      data: { rows_total: 3, page: { unit: 'rows', offset: 1, count: 1, total: 3 } },
    }, h.context, 'pane-detail')
    const page = h.overlays.at(-1)!.component!
    const rows = frame(page, 56)
    expect(rows).toContain('第 2–2 行 · 共 3 行')
    expect(rows).toContain('Unchanged evidence')
    expect(rows).toContain('b 上一页 · n 下一页 · c 复制结果 · Esc 关闭')
    expect(rows).not.toContain('b 返回')
    page.handleInput!('\x1b')
    await showing

    const url = 'http://127.0.0.1:7860/'
    const copy = spyOn(pi, 'copyToClipboard').mockResolvedValue(undefined)
    try {
      const dashboard = h.controller.present({ text: 'Dashboard link', url }, h.context, 'pane-detail')
      const screen = h.overlays.at(-1)!.component!
      expect(frame(screen, 56)).toContain('b 返回 · c 复制网址 · Esc 关闭')
      expect(frame(screen)).not.toContain('b 上一页')
      screen.handleInput!('c')
      await tick()
      expect(copy.mock.calls).toEqual([[url]])
      expect(frame(screen)).toContain('已复制 · Esc 关闭')
      screen.handleInput!('b')
      await dashboard
    } finally { copy.mockRestore() }
  })

  test('Chinese read-only preview keeps the exact instruction and offers copy only', async () => {
    const h = await fixture()
    await h.controller.execute('language zh-CN')
    const line = '- Prefer bounded reads.'
    const showing = h.controller.present({
      text: '+ ' + line, fixReview: { dirty: true, owner: h.manager.getSessionId(), line },
    }, h.context, 'pane-detail')
    const screen = h.overlays.at(-1)!.component!
    const rendered = frame(screen, 56)
    expect(rendered).toContain('只读预览 · ↑↓ 滚动')
    expect(rendered).toContain(line)
    expect(rendered).toContain('c 复制指令 · Esc 关闭')
    expect(rendered).not.toContain('b 返回')
    screen.handleInput!('\x1b')
    await showing
  })

  test('comparison tables keep columns when they fit and reflow on resize', async () => {
    const h = await fixture()
    const text = 'Comparison\n\n| Metric | reference | compared |\n|---|---|---|\n| steps | 2 | 5 |\n| tokens | — | 800 |'
    const showing = h.controller.present({ text, table: true }, h.context)
    const screen = h.overlays[0]!.component!
    const wide = frame(screen, 56)
    expect(wide).toMatch(/Metric +reference +compared/)
    expect(wide).toMatch(/steps +2 +5/)
    expect(wide).toMatch(/tokens +— +800/)
    expect(frame(screen, 25)).toContain('reference: 2')
    expect(frame(screen, 56)).toBe(wide)
    screen.handleInput!('\x1b')
    await showing
  })

  test('result screens scroll without source mutations or terminal injection', async () => {
    const h = await fixture()
    const text = '\x1b]52;c;c2VjcmV0\x07\x1bPsecret payload\x1b\\' + Array.from({ length: 80 }, (_, i) => `line ${i}: 中文🧪`).join('\r\n')
    const showing = h.controller.present({ text }, h.context)
    const screen = h.overlays[0]!
    expect(screen.options.overlayOptions).toEqual({ width: '100%', maxHeight: '100%', anchor: 'top-left' })
    const first = frame(screen.component!, 40)
    screen.component!.handleInput!('\x1b[6~')
    expect(screen.renders).toBeGreaterThan(0)
    expect(frame(screen.component!, 40)).not.toBe(first)
    screen.component!.handleInput!('\x1b[F')
    expect(frame(screen.component!, 40)).toContain('line 79')
    screen.component!.handleInput!('\x1b[H')
    expect(frame(screen.component!, 40)).toBe(first)
    for (const width of [1, 2, 8, 24, 80]) for (const line of screen.component!.render(width)) {
      expect(visibleWidth(line)).toBeLessThanOrEqual(width)
      expect(line).not.toContain('\r')
    }
    expect(first).not.toContain('secret')
    expect(first).not.toContain('52;c;')
    expect(h.manager.getEntries()).toEqual([])
    screen.component!.handleInput!('\x1b')
    await showing
  })
})

test('installed Pi loader recognizes the native default extension and command lifecycle', async () => {
  const h = await fixture('rpc')
  const agentDir = path.join(h.directory, 'empty-agent')
  await mkdir(agentDir)
  const manifest = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'))
  expect(manifest.pi.extensions).toEqual(['./dist/trajviz-obs.js'])
  const result = await discoverAndLoadExtensions([path.resolve(import.meta.dir, '../src/index.ts')], h.directory, agentDir, createEventBus())
  expect(result.errors).toEqual([])
  expect(result.extensions).toHaveLength(1)
  const extension = result.extensions[0]!
  expect([...extension.commands.keys()]).toEqual(['obs'])
  expect(extension.tools.size).toBe(0)
  expect(extension.handlers.has('session_shutdown')).toBe(true)
  expect(extension.handlers.has('turn_end')).toBe(true)
  expect(extension.handlers.has('session_switch')).toBe(false)
  const native = extension.commands.get('obs')!
  expect((await native.getArgumentCompletions!('dash'))?.map(row => row.value)).toEqual(['dashboard'])
  expect((await native.getArgumentCompletions!('help l'))?.map(row => row.value)).toEqual(['help labels', 'help label', 'help language', 'help last'])
  expect((await native.getArgumentCompletions!('help a'))?.map(row => row.value)).toContain('help auto_fix')
  for (const command of ['issue_export', 'auto_fix', 'help', 'help label', 'label', 'pane']) expect(await native.getArgumentCompletions!(command)).toBeNull()
  const before = JSON.stringify(h.manager.getEntries())
  for (const handler of extension.handlers.get('session_start')!) await handler({ type: 'session_start', reason: 'startup' }, h.context)
  await native.handler('help', h.context)
  expect(h.notifications.at(-1)).toContain('TrajViz for Pi')
  for (const handler of extension.handlers.get('session_shutdown')!) await handler({ type: 'session_shutdown', reason: 'reload' }, h.context)
  expect(JSON.stringify(h.manager.getEntries())).toBe(before)
})

test('shutdown during native initialization cannot create a controller after the session ends', async () => {
  const h = await fixture('rpc')
  const agentDir = path.join(h.directory, 'empty-agent')
  await mkdir(agentDir)
  const result = await discoverAndLoadExtensions([path.resolve(import.meta.dir, '../src/index.ts')], h.directory, agentDir, createEventBus())
  expect(result.errors).toEqual([])
  const extension = result.extensions[0]!
  const startup = Promise.resolve(extension.handlers.get('session_start')![0]!({ type: 'session_start', reason: 'startup' }, h.context)).catch(error => error as Error)
  await extension.handlers.get('session_shutdown')![0]!({ type: 'session_shutdown', reason: 'quit' }, h.context)
  expect(String(await startup)).toContain('unloading')
  expect(h.notifications).toEqual([])
  expect(h.widgets).toEqual([])
  expect(h.manager.getEntries()).toEqual([])
})

test('manual r refresh shows visible loading state and confirms completion', async () => {
  setenv('TRAJVIZ_OBS_UPDATE_NOTICES', '0')
  const h = await fixture()
  await h.controller.command('', h.context)
  const pane = h.overlays[0]!.component!
  const gate = deferred<Snapshot>()
  h.backend.snapshot = async () => gate.promise
  pane.handleInput!('r')
  expect(h.controller.state.refreshing).toBe(true)
  expect(frame(pane)).toContain('⏳ Refreshing session…')
  gate.resolve(structuredClone(SNAPSHOT))
  await tick()
  expect(h.controller.state.refreshing).toBe(false)
  expect(frame(pane)).not.toContain('⏳ Refreshing session…')
  expect(frame(pane)).toMatch(/Updated \d\d:\d\d:\d\d/)
  expect(h.notifications).toContain('✓ Session refreshed.')
  // Error notice clears on subsequent successful refresh instead of persisting.
  h.controller.state.notice = { tone: 'error', message: 'Previous failure' }
  h.backend.snapshot = async () => structuredClone(SNAPSHOT)
  await h.controller.refresh()
  expect(h.controller.state.notice).toBeUndefined()
})

test('Pi language applies immediately to an open pane and help, then switches back', async () => {
  setenv('TRAJVIZ_OBS_UPDATE_NOTICES', '0')
  const h = await fixture()
  await h.controller.command('', h.context)
  const pane = h.overlays[0]!.component!
  expect(frame(pane)).toContain('e Step 140')
  await h.controller.execute('language zh-CN')
  expect(frame(pane)).toContain('e 步骤 140')
  expect(frame(pane)).toContain('i 询问 AI')
  expect((await h.controller.execute('help')).text).toContain('快速开始')
  pane.handleInput!('?')
  expect(frame(pane)).toContain('面板快捷键')
  await h.controller.execute('lang en')
  expect(frame(pane)).toContain('Pane shortcuts')
})

test('Pi paged view overlay uses a clean localized title instead of leaking raw CLI flags and paths', async () => {
  setenv('TRAJVIZ_OBS_UPDATE_NOTICES', '0')
  const h = await fixture()
  const paged = {
    text: '| Step | Activity |\n|---|---|\n| 0 | User |',
    table: true,
    data: { page: { offset: 0, count: 1, total: 100, unit: 'rows' } },
    page: { args: 'view workflow --session "/Users/secret/path/run.jsonl" --limit 25 --offset 0' },
  }
  const pendingEn = h.controller.present(paged, h.context, true)
  const overlayEn = h.overlays.at(-1)!
  const topEn = frame(overlayEn.component!, 90).split('\n')[0]!
  expect(topEn).toContain('TrajViz Obs · Full timeline')
  expect(topEn).not.toContain('/Users/secret')
  expect(topEn).not.toContain('--session')
  overlayEn.component!.handleInput!('\x1b')
  await pendingEn
  await h.controller.execute('language zh-CN')
  const pendingZh = h.controller.present(paged, h.context, true)
  const overlayZh = h.overlays.at(-1)!
  const topZh = frame(overlayZh.component!, 90).split('\n')[0]!
  expect(topZh).toContain('TrajViz Obs · 完整时间线')
  expect(topZh).not.toContain('--session')
  overlayZh.component!.handleInput!('\x1b')
  await pendingZh
})

test('Pi step detail overlay uses a localized Step title and supports [/] step cycling across cited steps', async () => {
  setenv('TRAJVIZ_OBS_UPDATE_NOTICES', '0')
  const h = await fixture()
  const executed: string[] = []
  h.backend.runtime.run = async <T>(argv: readonly string[]) => {
    const idx = argv.indexOf('--step')
    const step = idx >= 0 ? argv[idx + 1]! : '0'
    executed.push(step)
    return { text: `Step ${step} · assistant\nDetails for step ${step}` } as T
  }
  const pending = h.controller.present({ text: 'Step 66 · assistant\nInitial', step: 66 }, h.context, 'pane-detail', [54, 66, 76])
  const firstOverlay = h.overlays.at(-1)!
  const firstFrame = frame(firstOverlay.component!, 90)
  expect(firstFrame.split('\n')[0]).toContain('TrajViz Obs · Step 66')
  expect(firstFrame).toContain('[ Step 54')
  expect(firstFrame).toContain('] Step 76')
  firstOverlay.component!.handleInput!(']')
  for (let i = 0; i < 100 && h.overlays.length < 3; i++) await Bun.sleep(5)
  const secondOverlay = h.overlays.at(-1)!
  const secondFrame = frame(secondOverlay.component!, 90)
  expect(secondFrame.split('\n')[0]).toContain('TrajViz Obs · Step 76')
  expect(secondFrame).toContain('[ Step 66')
  secondOverlay.component!.handleInput!('\x1b')
  await pending
  expect(executed).toEqual(['76'])

  // Single-step issue falls back to adjacent step navigation rather than hiding [/].
  h.controller.state.snapshot = SNAPSHOT as unknown as Snapshot
  const singlePending = h.controller.present({ text: 'Step 4 · assistant\nSingle citation', step: 4 }, h.context, 'pane-detail', [4])
  const singleOverlay = h.overlays.at(-1)!
  const singleFrame = frame(singleOverlay.component!, 90)
  expect(singleFrame).toContain('[ Step 3')
  expect(singleFrame).toContain('] Step 5')
  singleOverlay.component!.handleInput!(']')
  for (let i = 0; i < 100 && !executed.includes('5'); i++) await Bun.sleep(5)
  h.overlays.at(-1)!.component!.handleInput!('\x1b')
  await singlePending
  expect(executed).toContain('5')
})
