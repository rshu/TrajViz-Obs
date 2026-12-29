import { describe, expect, mock, test } from 'bun:test'
import type { Plugin } from '@opencode/plugin/tui'
import type { PluginInfo } from '@opencode/client'
import { SNAPSHOT } from '../../hooks/testdata/snapshot.js'
import type { CommandResult, RunInput, UsageInteraction } from '../src/rpc.js'
import { setup } from '../src/tui.js'

function host(options: Record<string, unknown> = {}, onSession = true) {
  let sessionID = 'ses_current'
  let setupComplete = false
  let panel: { name: string; sessionID: string } | undefined
  let command: ((input?: string) => void | Promise<void>) | undefined
  let nativeEvent!: (event: {details:{type:string}}) => void
  const listeners = new Map<string, (event: { data: Record<string, string> }) => void>()
  const unsubscribed: string[] = []
  const memory = new Map<string, object>()
  const persisted = new Map<string, object>()
  const rpc = {
    updateNotice: mock(async (_input: object, _options?: unknown): Promise<{ enabled: boolean; notice?: { id: string; available: string } }> => ({ enabled: false })),
    sync: mock(async (_input: unknown, _options?: unknown) => ({ sessionID: 'ses_current' })),
    resolve: mock(async (_input: unknown, _options?: unknown): Promise<{ sessionID: string; path?: string }> => ({ sessionID: 'ses_other' })),
    snapshot: mock(async (_input: unknown, _options?: unknown) => structuredClone(SNAPSHOT)),
    run: mock(async (_input: RunInput, _options?: unknown): Promise<CommandResult> => ({ text: 'Done', snapshot: structuredClone(SNAPSHOT), sessionID: 'ses_current' })),
    cancel: mock(async (_input: unknown, _options?: unknown) => ({ cancelled: true })),
    usageStatus: mock(async (_input: object, _options?: unknown) => ({ enabled: false })),
    usageInteraction: mock(async (_input: UsageInteraction, _options?: unknown) => ({})),
    localUpdateCheck: mock(async (_input: unknown, _options?: unknown) => ({ state: 'current' as const, text: 'The local checkout is current.' })),
    events: { on: (name: string, callback: (event: { data: Record<string, string> }) => void) => { listeners.set(name, callback); return () => { unsubscribed.push(name); listeners.delete(name) } } },
  }
  const sessionGet = mock(async (input: { sessionID: string }, _options?: unknown) => ({ id: input.sessionID, location: { directory: '/test-project' } }))
  const messageList = mock(async (_input: unknown, _options?: { signal?: AbortSignal }): Promise<{ data: Record<string, unknown>[]; cursor: { next?: string } }> => ({ data: [], cursor: {} }))
  const toast = mock((_input: unknown) => {})
  const confirm = mock(async (_input: unknown) => true as boolean | undefined)
  let confirmationActions: { active(): boolean; accept(): void | Promise<void>; cancel(): void | Promise<void> } | undefined
  let dialogClosed: (() => void) | undefined
  const dialogShow = mock((_render: unknown, onClose?: () => void) => {
    const prior = dialogClosed; dialogClosed = onClose; prior?.()
    if (onClose && confirmationActions?.active()) void confirm({ title: 'Update TrajViz Obs?' }).then(accepted => (accepted ? confirmationActions?.accept : confirmationActions?.cancel)?.())
  })
  const dialogClear = mock(() => { const prior = dialogClosed; dialogClosed = undefined; prior?.() })
  const installation: PluginInfo = { id: 'trajviz-obs', source: { type: 'local', path: '/server/TrajViz-Obs/opencode' }, features: { server: true, tui: true, gui: true, rpc: true }, state: { status: 'active' } }
  const plugin = { list: mock(async (_input: unknown, _options?: unknown) => ({ data: [structuredClone(installation)] })), check: mock(async (_input: unknown, _options?: unknown) => ({ data: [structuredClone(installation)] })), update: mock(async (_input: unknown, _options?: unknown) => {}) }
  const context = {
    options,
    location: { directory: '/test-project' },
    renderer: { height: 40 },
    client: { rpc: () => rpc, session: { get: sessionGet }, message: { list: messageList }, plugin, server: { info: async () => ({ version: '2.2.5', urls: ['https://remote.example'] }) } },
    storage: {
      store: (key: string, input: { initial: object }) => { persisted.set(key, input.initial); return [input.initial, async (fn: (state: object) => void) => fn(input.initial)] },
      memory: (key: string, input: { initial: object }) => { memory.set(key, input.initial); return [input.initial, (fn: (state: object) => void) => fn(input.initial)] },
    },
    data: {
      session: { get: () => ({ location: { directory: '/test-project' } }), family: (id: string) => [id] },
      location: { default: () => ({ directory: '/test-project' }) },
      listen: (fn: typeof nativeEvent) => { nativeEvent = fn; return () => { unsubscribed.push('native') } },
    },
    theme: { text: { base: 'white', muted: 'gray' } },
    keymap: { layer: (factory: () => { commands?: { id?: string; enabled?(): boolean; run(input?: string): void | Promise<void> }[] }) => {
      // Logic tests have no renderer's Keymap.Provider after setup. Native
      // rendering scopes are exercised separately by tui-render.spec.ts.
      if (setupComplete) throw new Error('Keymap.Provider is missing outside setup or a render scope')
      const commands = factory().commands ?? []
      command = commands.find(row => row.id === 'trajviz-obs.command')?.run ?? command
      const accept = commands.filter(row => row.id?.endsWith('.accept')), cancel = commands.find(row => row.id === 'trajviz-obs.update.cancel')
      if (accept.length && cancel) confirmationActions = {
        active: () => accept.some(row => row.enabled?.()),
        accept: () => accept.find(row => row.enabled?.())?.run(),
        cancel: () => cancel.run(),
      }
    } },
    ui: {
      toast: { show: toast },
      router: { current: () => onSession ? { type: 'session', sessionID } : { type: 'home' } },
      panel: { current: () => panel, open: (name: string) => { panel = { name, sessionID: 'ses_current' }; return true }, close: () => { panel = undefined } },
      dialog: { set: (_input: unknown) => {}, show: dialogShow, clear: dialogClear, confirm },
      model: { current: () => ({ providerID: 'test-provider', modelID: 'test-model', variant: 'high' }) },
      slot: (_input: unknown) => () => { unsubscribed.push('slot') },
    },
  }
  const cleanup = setup(context as unknown as Plugin.Context)
  setupComplete = true
  return { rpc, sessionGet, messageList, toast, confirm, dialogShow, dialogClear, cleanup, persisted, memory, plugin, installation, client: context.client,
    switchSession: (id: string) => { sessionID = id },
    reconnect: (client: typeof context.client) => { context.client = client; nativeEvent({ details: { type: 'server.connected' } }) },
    listeners, unsubscribed, nativeEvent: (type: string) => nativeEvent({details:{type}}), command: (args: string) => Promise.resolve(command!(args)) }
}

describe('OpenCode command adapter', () => {
  test('bare /obs and pane on the home screen both direct users to a session without a stray modal', async () => {
    const h = host({}, false)
    try {
      for (const input of ['/obs', 'pane']) {
        await h.command(input)
        expect(h.toast.mock.calls.at(-1)?.[0]).toMatchObject({ message: expect.stringContaining('Open a session') })
      }
      expect(h.dialogShow).not.toHaveBeenCalled()
      expect(h.rpc.sync).not.toHaveBeenCalled()
      expect(h.rpc.run).not.toHaveBeenCalled()
    } finally { h.cleanup() }
  })

  test('human terminal commands check for updates once without waiting or submitting a prompt', async () => {
    const h = host({}, false)
    h.rpc.updateNotice.mockResolvedValue({ enabled: true, notice: { id: '0.5.10', available: '0.5.10' } })
    try {
      await h.command('help'); await new Promise(resolve => setTimeout(resolve, 0))
      await h.command('help')
      expect(h.rpc.updateNotice).toHaveBeenCalledTimes(1)
      expect(h.toast.mock.calls.some(([value]) => JSON.stringify(value).includes('0.5.10'))).toBe(true)
      expect(h.plugin.update).not.toHaveBeenCalled()
    } finally { h.cleanup() }
  })

  test('cancelling an owned update confirmation closes it and ignores a late acceptance', async () => {
    const h = host({}, false), entered = Promise.withResolvers<void>(), answer = Promise.withResolvers<boolean>()
    h.installation.source = { type: 'package', target: 'trajviz-obs-opencode@latest', version: 'controlled', outdated: true }
    h.confirm.mockImplementation(async () => { entered.resolve(); return answer.promise })
    try {
      const update = h.command('update'); await entered.promise
      await h.command('cancel'); await update
      expect(h.dialogClear).toHaveBeenCalledTimes(1)
      expect(h.dialogShow).toHaveBeenCalledTimes(2)
      answer.resolve(true); await Promise.resolve(); await Promise.resolve()
      expect(h.dialogShow).toHaveBeenCalledTimes(2)
      expect(h.plugin.update).not.toHaveBeenCalled()
    } finally { h.cleanup() }
  })

  test('a replacement dialog survives cancellation of the previous update confirmation', async () => {
    const h = host({}, false), entered = Promise.withResolvers<void>(), answer = Promise.withResolvers<boolean>()
    h.installation.source = { type: 'package', target: 'trajviz-obs-opencode@latest', outdated: true }
    h.confirm.mockImplementation(async () => { entered.resolve(); return answer.promise })
    try {
      const update = h.command('update'); await entered.promise
      h.dialogShow(() => 'Unrelated native dialog')
      await h.command('cancel'); await update
      expect(h.dialogClear).not.toHaveBeenCalled()
      expect(h.dialogShow).toHaveBeenCalledTimes(3)
      answer.resolve(true); await Promise.resolve(); await Promise.resolve()
      expect(h.dialogShow).toHaveBeenCalledTimes(3)
      expect(h.plugin.update).not.toHaveBeenCalled()
    } finally { h.cleanup() }
  })

  test('reconnecting while an update confirmation is open closes only its old prompt', async () => {
    const old = host({}, false), next = host({}, false), entered = Promise.withResolvers<void>(), answer = Promise.withResolvers<boolean>()
    old.installation.source = { type: 'package', target: 'trajviz-obs-opencode@latest', outdated: true }
    old.confirm.mockImplementation(async () => { entered.resolve(); return answer.promise })
    try {
      const update = old.command('update'); await entered.promise
      old.reconnect(next.client); await update
      expect(old.dialogClear).toHaveBeenCalledTimes(1)
      answer.resolve(true); await Promise.resolve(); await Promise.resolve()
      expect(old.plugin.update).not.toHaveBeenCalled(); expect(next.plugin.update).not.toHaveBeenCalled()
    } finally { old.cleanup(); next.cleanup() }
  })

  test('a same-client event-stream reconnect revokes its update confirmation after normal initial connection', async () => {
    const h = host({}, false), entered = Promise.withResolvers<void>(), answer = Promise.withResolvers<boolean>()
    h.installation.source = { type: 'package', target: 'trajviz-obs-opencode@latest', outdated: true }
    h.nativeEvent('server.connected')
    h.confirm.mockImplementation(async () => { entered.resolve(); return answer.promise })
    try {
      const run = h.command('update'); await entered.promise
      expect(h.dialogClear).not.toHaveBeenCalled()
      h.nativeEvent('server.connected'); await run
      expect(h.dialogClear).toHaveBeenCalledTimes(1)
      answer.resolve(true); await Promise.resolve()
      expect(h.plugin.update).not.toHaveBeenCalled()
    } finally { h.cleanup() }
  })

  test('reopening setup restores progress without starting a second installation', async () => {
    const h = host(), entered = Promise.withResolvers<void>(), ready = Promise.withResolvers<void>()
    h.rpc.run.mockImplementationOnce(async () => {
      entered.resolve()
      await ready.promise
      return { text: 'Installed' }
    })
    try {
      const running = h.command('setup --extras app')
      await entered.promise
      h.dialogClear()
      const runID = h.rpc.run.mock.calls[0]![0].runID
      h.listeners.get('progress')!({ data: { runID, text: 'One-time setup (2/3)' } })
      await h.command('setup --extras app')
      expect(h.rpc.run).toHaveBeenCalledTimes(1)
      expect(h.dialogShow).toHaveBeenCalledTimes(2)
      expect(JSON.stringify(h.memory.get('ui-v1'))).toContain('One-time setup (2/3)')
      ready.resolve()
      await running
    } finally { ready.resolve(); h.cleanup() }
  })

  test('a completed update check does not reopen a dismissed progress dialog', async () => {
    const h = host({}, false), entered = Promise.withResolvers<void>(), ready = Promise.withResolvers<void>()
    h.installation.source = { type: 'package', target: 'trajviz-obs-opencode@latest', version: 'controlled', outdated: true }
    h.plugin.check.mockImplementation(async () => { entered.resolve(); await ready.promise; return { data: [structuredClone(h.installation)] } })
    try {
      const running = h.command('update --check'); await entered.promise
      expect(h.dialogShow).toHaveBeenCalledTimes(1)
      h.dialogClear(); ready.resolve(); await running
      expect(h.dialogShow).toHaveBeenCalledTimes(1)
      expect(h.plugin.update).not.toHaveBeenCalled()
    } finally { h.cleanup() }
  })

  test('update checks work on the home screen without history, telemetry, or server command RPC', async () => {
    const h = host({ watch: false, statusline: false }, false)
    try {
      const preferences = structuredClone(h.persisted.get('settings'))
      await h.command('update --check')
      expect(h.plugin.list).toHaveBeenCalledTimes(1)
      expect(h.plugin.list.mock.calls[0]?.[0]).toEqual({ location: { directory: '/test-project' } })
      expect(h.rpc.run).not.toHaveBeenCalled(); expect(h.rpc.sync).not.toHaveBeenCalled(); expect(h.messageList).not.toHaveBeenCalled()
      expect(h.rpc.usageStatus).not.toHaveBeenCalled(); expect(h.rpc.usageInteraction).not.toHaveBeenCalled()
      expect(h.persisted.get('settings')).toEqual(preferences)
      expect(h.rpc.localUpdateCheck).toHaveBeenCalledTimes(1)
      expect(JSON.stringify(h.memory.get('ui-v1'))).toContain('local checkout')
    } finally { h.cleanup() }
  })

  test('native package updates require the terminal confirmation and target only the connected installation', async () => {
    const h = host({}, false)
    h.installation.source = { type: 'package', target: 'trajviz-obs-opencode@latest', version: 'controlled', outdated: true }
    try {
      const preferences = structuredClone(h.persisted.get('settings'))
      h.confirm.mockResolvedValueOnce(false)
      await h.command('update')
      expect(h.plugin.update).not.toHaveBeenCalled()
      h.plugin.update.mockImplementation(async () => { if (h.installation.source.type === 'package') { delete h.installation.source.outdated; h.installation.source.version = 'updated' } })
      await h.command('update')
      expect(h.plugin.update.mock.calls[0]?.[0]).toEqual({ targets: ['trajviz-obs-opencode@latest'], location: { directory: '/test-project' } })
      expect(h.confirm.mock.calls).toHaveLength(2)
      expect(h.persisted.get('settings')).toEqual(preferences)
      expect(h.rpc.run).not.toHaveBeenCalled(); expect(h.rpc.usageInteraction).not.toHaveBeenCalled()
    } finally { h.cleanup() }
  })

  test('native update cancellation and plugin unload never send unrelated Obs RPC cancellation', async () => {
    const h = host({}, false), entered = Promise.withResolvers<void>()
    h.installation.source = { type: 'package', target: 'trajviz-obs-opencode@latest', outdated: true }
    h.plugin.check.mockImplementation(async (_input, options) => {
      ;(options as { signal: AbortSignal }).signal.throwIfAborted()
      entered.resolve()
      await new Promise<void>((_resolve, reject) => (options as { signal: AbortSignal }).signal.addEventListener('abort', () => reject(new Error('Cancelled')), { once: true }))
      return { data: [] }
    })
    try {
      const running = h.command('update'); await entered.promise
      await h.command('cancel'); await running
      expect(h.rpc.cancel).not.toHaveBeenCalled(); expect(h.plugin.update).not.toHaveBeenCalled()
      expect(JSON.stringify(h.memory.get('ui-v1'))).toContain('cancelled before dispatch')
      const next = h.command('update'); await Promise.resolve(); h.cleanup(); await next
      expect(h.rpc.cancel).not.toHaveBeenCalled()
    } finally { h.cleanup() }
  })

  test('known commands that fail before dispatch report only the allowlisted outcome', async () => {
    const h = host()
    h.rpc.usageStatus.mockResolvedValue({ enabled: true })
    try {
      await h.command('help --private-flag "private argument"')
      await h.command('private-unknown-command')
      h.rpc.resolve.mockRejectedValueOnce(new Error('private resolve error'))
      await h.command('issues --session "/private/missing.json"')
      expect(h.rpc.run).not.toHaveBeenCalled()
      await h.command('help')
      expect(h.rpc.run).toHaveBeenCalledTimes(1)
      expect(h.rpc.usageInteraction.mock.calls.map(([{ feature, surface, outcome }]) => ({ feature, surface, outcome }))).toEqual([
        { feature: 'help', surface: 'terminal', outcome: 'rejected' },
        { feature: 'issues', surface: 'terminal', outcome: 'error' },
      ])
      expect(JSON.stringify(h.rpc.usageInteraction.mock.calls.map(([input]) => input))).not.toContain('private')
    } finally { h.cleanup() }
  })

  test('enabling during terminal preflight does not report a command started while off', async () => {
    const h = host()
    const resolving = Promise.withResolvers<{ sessionID: string }>()
    h.rpc.resolve.mockReturnValueOnce(resolving.promise)
    try {
      const command = h.command('issues --session missing')
      await Bun.sleep(0)
      expect(h.rpc.usageStatus).toHaveBeenCalledTimes(1)
      h.rpc.usageStatus.mockResolvedValue({ enabled: true })
      resolving.reject(new Error('Missing session'))
      await command
      expect(h.rpc.usageInteraction).not.toHaveBeenCalled()
    } finally { h.cleanup() }
  })

  test('pane gestures require server consent and skip the snapshot used to render the pane', async () => {
    const off = host(), on = host()
    on.rpc.usageStatus.mockResolvedValue({ enabled: true })
    try {
      await off.command('pane')
      await off.command('pane close')
      await Bun.sleep(0)
      expect(off.rpc.usageStatus.mock.calls.map(([input]) => input)).toEqual([{}, {}])
      expect(off.rpc.usageInteraction).not.toHaveBeenCalled()
      off.rpc.usageStatus.mockResolvedValue({ enabled: true })
      await off.command('pane')
      await Bun.sleep(0)
      expect(off.rpc.usageStatus).toHaveBeenCalledTimes(3)
      expect(off.rpc.usageInteraction).toHaveBeenCalledTimes(1)
      off.rpc.usageStatus.mockResolvedValue({ enabled: false })
      await off.command('pane close')
      await Bun.sleep(0)
      expect(off.rpc.usageInteraction).toHaveBeenCalledTimes(1)
      await on.command('pane --session "/private/session.json"')
      await on.command('watch on')
      await on.command('statusline off')
      await on.command('pane close')
      await Bun.sleep(0)
      expect(on.rpc.run.mock.calls[0]?.[0]).toMatchObject({ args: 'overview --session "/private/session.json"', paneSnapshot: true })
      expect(on.rpc.usageInteraction.mock.calls.map(([{ durationMs, ...event }]) => {
        expect(durationMs).toBeGreaterThanOrEqual(0)
        return event
      })).toEqual((['pane', 'watch', 'statusline', 'pane.close'] as const).map(feature => ({ feature, surface: 'terminal', outcome: 'success' })))
      expect(JSON.stringify(on.rpc.usageInteraction.mock.calls.map(([input]) => input))).not.toContain('private')
    } finally { off.cleanup(); on.cleanup() }
  })

  test('completed results retain their captured facts after later live refreshes', async () => {
    const h = host()
    try {
      await h.command('overview')
      const state = [...h.memory.values()][0] as { jobs:Record<string,{snapshot?:typeof SNAPSHOT}>; snapshots:Record<string,typeof SNAPSHOT> }
      const job = Object.values(state.jobs)[0]!
      const original = job.snapshot!.counts.assistant_steps
      const newer = structuredClone(SNAPSHOT)
      newer.counts.assistant_steps = original + 100
      h.rpc.snapshot.mockResolvedValueOnce(newer)
      await h.command('watch on')
      expect(state.snapshots.ses_current!.counts.assistant_steps).toBe(original+100)
      expect(job.snapshot!.counts.assistant_steps).toBe(original)
    } finally { h.cleanup() }
  })

  test('fresh history requests work with the pane closed and watch disabled', async () => {
    const h = host({watch:false},false)
    try {
      h.listeners.get('capture')!({data:{sessionID:'ses_requested',requestID:'fresh-request'}})
      await new Promise(resolve => setTimeout(resolve,0))
      expect(h.sessionGet.mock.calls[0]?.[0]).toEqual({sessionID:'ses_requested'})
      expect(h.rpc.sync.mock.calls[0]?.[0]).toMatchObject({source:{session:{id:'ses_requested'}},requestID:'fresh-request'})
      expect(h.rpc.sync.mock.calls[0]?.[1]).toMatchObject({location:{directory:'/test-project'}})
    } finally { h.cleanup() }
    expect(h.unsubscribed).toContain('capture')
  })

  test('reconnecting cancels an old capture responder before subscribing to the current server', async () => {
    const h = host({watch:false},false)
    let started!: () => void
    const reading = new Promise<void>(resolve => { started = resolve })
    h.messageList.mockImplementationOnce(async (_input,options) => {
      started()
      return new Promise((_resolve,reject) => options!.signal!.addEventListener('abort',() => reject(new Error('Disconnected')),{once:true}))
    })
    try {
      h.listeners.get('capture')!({data:{sessionID:'ses_requested',requestID:'old-request'}})
      await reading
      h.nativeEvent('server.connected')
      h.listeners.get('capture')!({data:{sessionID:'ses_requested',requestID:'new-request'}})
      await new Promise(resolve => setTimeout(resolve,0))
      expect(h.rpc.sync).toHaveBeenCalledTimes(1)
      expect(h.rpc.sync.mock.calls[0]?.[0]).toMatchObject({requestID:'new-request'})
    } finally { h.cleanup() }
  })

  test('slash diagnostics synchronize the exact connected session without prompting the agent', async () => {
    const h = host()
    try {
      await h.command('/obs issues --limit 3')
      expect(h.sessionGet.mock.calls[0]?.[0]).toEqual({ sessionID: 'ses_current' })
      expect(h.rpc.sync).toHaveBeenCalledTimes(1)
      expect(h.rpc.run.mock.calls[0]?.[0]).toMatchObject({ sessionID: 'ses_current', args: 'issues --limit 3', model: { providerID: 'test-provider', id: 'test-model', variant: 'high' }, useSynced: true })
      expect(h.rpc.run.mock.calls[0]?.[0].runID.length).toBeGreaterThan(0)
    } finally { h.cleanup() }
  })

  test('stopping a dashboard needs no capture, even when the target history is unavailable', async () => {
    const h = host()
    try {
      h.sessionGet.mockRejectedValue(new Error('History unavailable'))
      for (const args of ['dashboard stop', 'dashboard stop --session ses_other']) {
        await h.command('/obs ' + args)
        expect(h.rpc.run.mock.calls.at(-1)?.[0]).toMatchObject({ sessionID: 'ses_current', args })
      }
      expect(h.sessionGet).not.toHaveBeenCalled()
      expect(h.messageList).not.toHaveBeenCalled()
      expect(h.rpc.sync).not.toHaveBeenCalled()
      h.sessionGet.mockResolvedValueOnce({ id: 'ses_current', location: { directory: '/test-project' } })
      await h.command('dashboard')
      expect(h.rpc.sync).toHaveBeenCalledTimes(1)
    } finally { h.cleanup() }
  })

  test('setup commands work before a session exists and diagnostics explain the missing session', async () => {
    const h = host({}, false)
    try {
      await h.command('help')
      expect(h.rpc.run.mock.calls[0]?.[0].sessionID).toBe('home')
      await h.command('telemetry')
      expect(h.rpc.run.mock.calls[1]?.[0]).toMatchObject({ sessionID: 'home', args: 'telemetry' })
      await h.command('enable_telemetry')
      await h.command('disable_telemetry')
      expect(h.rpc.run.mock.calls[2]?.[0]).toMatchObject({ sessionID: 'home', args: 'enable_telemetry' })
      expect(h.rpc.run.mock.calls[3]?.[0]).toMatchObject({ sessionID: 'home', args: 'disable_telemetry' })
      await h.command('telemetry_destination https://collector.example --use-launch-token')
      await h.command('dashboard port 8400')
      expect(h.rpc.run.mock.calls[4]?.[0]).toMatchObject({ sessionID: 'home', args: 'telemetry_destination https://collector.example --use-launch-token' })
      expect(h.rpc.run.mock.calls[5]?.[0]).toMatchObject({ sessionID: 'home', args: 'dashboard port 8400' })
      expect(h.rpc.sync).toHaveBeenCalledTimes(0)
      await h.command('issues')
      expect(h.rpc.run).toHaveBeenCalledTimes(6)
      const state = [...h.memory.values()][0] as { jobs: Record<string, { text: string }> }
      expect(Object.values(state.jobs).some(job => job.text.includes('Open a session'))).toBe(true)
    } finally { h.cleanup() }
  })

  test('saved session selection captures the resolved session, while file selectors stay on the server', async () => {
    const h = host()
    try {
      await h.command('overview --session ses_other')
      expect(h.rpc.resolve.mock.calls[0]?.[0]).toEqual({ sessionID: 'ses_current', selector: 'ses_other' })
      expect(h.sessionGet.mock.calls[0]?.[0]).toEqual({ sessionID: 'ses_other' })
      h.rpc.resolve.mockResolvedValueOnce({ sessionID: 'source_file', path: '/server/saved.json' })
      h.rpc.run.mockResolvedValueOnce({ text: 'File', snapshot: structuredClone(SNAPSHOT), sessionID: 'source_file' })
      await h.command('pane --session /server/saved.json')
      expect(h.sessionGet).toHaveBeenCalledTimes(1)
      await h.command('pane')
      expect(h.rpc.snapshot.mock.calls.at(-1)?.[0]).toEqual({ progressID: expect.any(String), sessionID: 'ses_current', selector: '/server/saved.json', useSynced: true })
      expect(h.sessionGet).toHaveBeenCalledTimes(1)
    } finally { h.cleanup() }
  })

  test('a one-off saved result does not take over the TUI pane or a later refresh', async () => {
    const h = host()
    try {
      h.rpc.run.mockResolvedValueOnce({ text: 'Other session', sessionID: 'ses_other', tab: 'issues' })
      await h.command('issues --session ses_other')
      const state = h.memory.get('ui-v1') as { selected: object; tab: number; jobs: Record<string, { targetID: string }> }
      expect(state.selected).toEqual({})
      expect(state.tab).toBe(0)
      expect(Object.values(state.jobs)[0]?.targetID).toBe('ses_other')
      await h.command('pane')
      expect(h.rpc.snapshot.mock.calls.at(-1)?.[0]).toEqual({ progressID: expect.any(String), sessionID: 'ses_current', useSynced: true })
    } finally { h.cleanup() }
  })

  test('a one-off command for the current session does not switch tabs behind a dialog', async () => {
    const h = host()
    try {
      await h.command('pane')
      const state = h.memory.get('ui-v1') as { tab: number }
      state.tab = 2
      h.rpc.run.mockResolvedValueOnce({ text: 'Workflow', sessionID: 'ses_current', tab: 'timeline' })
      await h.command('timeline')
      expect(state.tab).toBe(2)
    } finally { h.cleanup() }
  })

  test('watch updates the live prompt while an imported capture is pinned and after closing it', async () => {
    const h = host({ statusline: true, watch: true })
    try {
      h.rpc.resolve.mockResolvedValueOnce({ sessionID: 'capture', path: '/saved.json' })
      h.rpc.run.mockResolvedValueOnce({ text: 'File', snapshot: structuredClone(SNAPSHOT), sessionID: 'capture' })
      await h.command('pane --session /saved.json')
      for (const close of [false, true]) {
        if (close) await h.command('pane close')
        h.listeners.get('changed')!({ data: { sessionID: 'ses_current' } })
        await Bun.sleep(450)
        expect(h.rpc.snapshot).toHaveBeenCalledTimes(close ? 2 : 1)
        expect(h.rpc.snapshot.mock.calls.at(-1)?.[0]).toEqual({ sessionID: 'ses_current', progressID: expect.any(String), useSynced: true })
      }
    } finally { h.cleanup() }
  })

  test('a TUI scorecard without self synchronizes both other sessions and skips the current one', async () => {
    const h = host()
    try {
      h.rpc.resolve.mockResolvedValueOnce({ sessionID: 'ses_first' }).mockResolvedValueOnce({ sessionID: 'ses_second' })
      await h.command('scorecard ses_first ses_second --no-self')
      expect(h.sessionGet.mock.calls.map(([input]) => input.sessionID)).toEqual(['ses_first', 'ses_second'])
      expect(h.rpc.sync).toHaveBeenCalledTimes(2)
      expect(h.rpc.run).toHaveBeenCalledTimes(1)
    } finally { h.cleanup() }
  })

  test('analysis questions with apostrophes still synchronize an explicit saved session', async () => {
    const h = host()
    try {
      await h.command("analyze what's wrong --session ses_other")
      expect(h.rpc.resolve.mock.calls[0]?.[0]).toEqual({ sessionID: 'ses_current', selector: 'ses_other' })
      expect(h.sessionGet.mock.calls[0]?.[0]).toEqual({ sessionID: 'ses_other' })
    } finally { h.cleanup() }
  })

  test('capture session selection survives refresh and isolates late snapshots from another session in the same file', async () => {
    const h = host()
    const source = '/server/shared capture.json'
    let started!: () => void
    let finish!: (snapshot: typeof SNAPSHOT) => void
    const ready = new Promise<void>(resolve => { started = resolve })
    try {
      h.rpc.resolve.mockResolvedValueOnce({ sessionID: 'capture_A', path: source })
      h.rpc.run.mockResolvedValueOnce({ text: 'A', snapshot: structuredClone(SNAPSHOT), sessionID: 'capture_A' })
      await h.command(`pane --session "${source}" --session-id A`)
      expect(h.rpc.resolve.mock.calls.at(-1)?.[0]).toEqual({ sessionID: 'ses_current', selector: source, captureSessionID: 'A' })
      h.rpc.snapshot.mockImplementationOnce(async () => { started(); return new Promise(resolve => { finish = resolve }) })
      const oldRefresh = h.command('watch on')
      await ready
      expect(h.rpc.snapshot.mock.calls.at(-1)?.[0]).toEqual({ progressID: expect.any(String), sessionID: 'ses_current', selector: source, captureSessionID: 'A', useSynced: true })
      const newer = structuredClone(SNAPSHOT)
      newer.counts.assistant_steps = 999
      h.rpc.resolve.mockResolvedValueOnce({ sessionID: 'capture_B', path: source })
      h.rpc.run.mockResolvedValueOnce({ text: 'B', snapshot: newer, sessionID: 'capture_B' })
      await h.command(`pane --session "${source}" --session-id B`)
      finish(structuredClone(SNAPSHOT))
      await oldRefresh
      const state = [...h.memory.values()][0] as {
        selected: Record<string, string>
        files: Record<string, { selector: string; captureSessionID?: string }>
        snapshots: Record<string, typeof SNAPSHOT>
      }
      expect(state.selected.ses_current).toBe('capture_B')
      expect(state.files.capture_A?.captureSessionID).toBe('A')
      expect(state.files.capture_B?.captureSessionID).toBe('B')
      expect(state.snapshots.capture_B?.counts.assistant_steps).toBe(999)
      await h.command('pane')
      expect(h.rpc.snapshot.mock.calls.at(-1)?.[0]).toEqual({ progressID: expect.any(String), sessionID: 'ses_current', selector: source, captureSessionID: 'B', useSynced: true })
      expect(h.sessionGet).toHaveBeenCalledTimes(0)
    } finally { h.cleanup() }
  })

  test('analysis questions preserve an explicit capture session ID after an apostrophe', async () => {
    const h = host()
    try {
      h.rpc.resolve.mockResolvedValueOnce({ sessionID: 'capture_A', path: '/server/capture.json' })
      h.rpc.run.mockResolvedValueOnce({ text: 'A', snapshot: structuredClone(SNAPSHOT), sessionID: 'capture_A' })
      await h.command("analyze what's missing --session /server/capture.json --session-id 'session A'")
      expect(h.rpc.resolve.mock.calls[0]?.[0]).toEqual({ sessionID: 'ses_current', selector: '/server/capture.json', captureSessionID: 'session A' })
    } finally { h.cleanup() }
  })

  test('native collection works as the first command on a remote client without an active session', async () => {
    const h = host({}, false)
    try {
      h.rpc.run.mockResolvedValueOnce({ text: 'Native export written', path: '/tmp/native.json', data: { sessionID: 'ses_other' } })
      await h.command('collect opencode ses_other /tmp/native.json')
      expect(h.rpc.resolve.mock.calls[0]?.[0]).toEqual({ sessionID: 'home', selector: 'ses_other' })
      expect(h.sessionGet.mock.calls[0]?.[0]).toEqual({ sessionID: 'ses_other' })
      expect(h.rpc.sync).toHaveBeenCalledTimes(1)
      const state = [...h.memory.values()][0] as { selected: Record<string, string> }
      expect(state.selected).toEqual({})
    } finally { h.cleanup() }
  })

  test('native collection captures fresh growth even after an old overview with watch off', async () => {
    const h = host({ watch: false })
    try {
      h.messageList.mockResolvedValueOnce({ data: [{ type: 'user', id: 'old' }], cursor: {} })
      await h.command('overview')
      h.rpc.resolve.mockResolvedValueOnce({ sessionID: 'ses_current' })
      h.messageList.mockResolvedValueOnce({ data: [{ type: 'user', id: 'old' }, { type: 'assistant', id: 'fresh' }], cursor: {} })
      h.rpc.run.mockResolvedValueOnce({ text: 'Native export written', path: '/tmp/native.json' })
      await h.command('collect -- opencode ses_current /tmp/native.json')
      expect(h.rpc.sync).toHaveBeenCalledTimes(2)
      const input = h.rpc.sync.mock.calls.at(-1)?.[0] as { source: { messages: { id: string }[] } }
      expect(input.source.messages.map(message => message.id)).toEqual(['old', 'fresh'])
    } finally { h.cleanup() }
  })

  test('collection help and other collectors do not synchronize unrelated sessions', async () => {
    const h = host({}, false)
    try {
      await h.command('collect opencode --help')
      await h.command('collect cursor --help')
      expect(h.rpc.sync).toHaveBeenCalledTimes(0)
      expect(h.sessionGet).toHaveBeenCalledTimes(0)
    } finally { h.cleanup() }
  })

  test.each(['planning', 'confirming'])('switching sessions while %s discards the original model plan', async phase => {
    const h = host(), entered = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>()
    const pause = async () => { entered.resolve(); await resume.promise }
    h.rpc.run.mockImplementationOnce(async () => {
      if (phase === 'planning') await pause()
      return { text: 'Plan', confirmation: { id: 'plan', title: 'Run?', message: 'Five calls' } }
    })
    h.confirm.mockImplementationOnce(async () => {
      if (phase === 'confirming') await pause()
      return true
    })
    try {
      const run = h.command('fixes --limit 5')
      await entered.promise
      if (phase === 'planning') h.dialogClear()
      h.switchSession('ses_other')
      resume.resolve()
      await run
      expect(h.confirm).toHaveBeenCalledTimes(phase === 'planning' ? 0 : 1)
      expect(h.rpc.run).toHaveBeenCalledTimes(1)
      expect(h.rpc.cancel).toHaveBeenCalledTimes(1)
      expect(h.rpc.cancel.mock.calls[0]?.[0]).toEqual({ runID: h.rpc.run.mock.calls[0]![0].runID })
      expect(h.memory.get('ui-v1')).toHaveProperty('running', {})
    } finally { h.cleanup() }
  })

  test('model confirmation is explicit and a declined plan never executes', async () => {
    const h = host()
    try {
      const plan = { id: 'plan-1', title: 'Label five steps?', message: '5 model calls' }
      h.rpc.run.mockResolvedValueOnce({ text: 'Plan: 5 calls', confirmation: plan })
      await h.command('label --max-steps 5')
      expect(h.confirm).toHaveBeenCalledTimes(1)
      expect(h.rpc.run.mock.calls[1]?.[0].confirmationID).toBe('plan-1')
      h.rpc.run.mockResolvedValueOnce({ text: 'Plan: 5 calls', confirmation: plan })
      h.confirm.mockResolvedValueOnce(false)
      await h.command('label --max-steps 5')
      expect(h.rpc.run).toHaveBeenCalledTimes(3)
      expect(h.rpc.cancel).toHaveBeenCalledTimes(1)
      const state = h.memory.get('ui-v1') as { jobs: Record<string, { dialog: boolean; text: string }> }
      expect(Object.values(state.jobs).filter(job => job.dialog).map(job => job.text)).toEqual(['Done'])
      await h.command('last')
      expect(h.rpc.run).toHaveBeenCalledTimes(3)
    } finally { h.cleanup() }
  })

  test.each(['cancel', 'dispose', 'reconnect', 'replace client'])('%s releases an unanswered model confirmation and ignores late approval', async action => {
    const h = host(), entered = Promise.withResolvers<void>(), answer = Promise.withResolvers<boolean>()
    h.rpc.run.mockResolvedValueOnce({ text: 'Plan', confirmation: { id: 'plan-1', title: 'Run?', message: 'Five calls' } })
    h.confirm.mockImplementationOnce(async () => { entered.resolve(); return answer.promise })
    try {
      const running = h.command('label --max-steps 5')
      await entered.promise
      if (action === 'cancel') await h.command('cancel')
      else if (action === 'dispose') h.cleanup()
      else if (action === 'replace client') h.reconnect({ ...h.client })
      else h.nativeEvent('server.connected')
      await running
      if (action === 'reconnect' || action === 'replace client') {
        h.nativeEvent('server.connected')
        expect(h.toast).toHaveBeenCalledTimes(1)
        expect(h.toast).toHaveBeenCalledWith(expect.objectContaining({ message: expect.stringMatching(/reconnected.*no model call/i) }))
      }
      expect(h.dialogClear).toHaveBeenCalledTimes(1)
      expect(h.rpc.cancel).toHaveBeenCalledTimes(1)
      expect(h.memory.get('ui-v1')).toHaveProperty('running', {})
      answer.resolve(true); await Bun.sleep(1)
      expect(h.rpc.run).toHaveBeenCalledTimes(1)
      expect(h.dialogShow).toHaveBeenCalledTimes(2)
    } finally { if (action !== 'dispose') h.cleanup() }
  })

  test('an accepted plan restores progress before model calls and does not reopen on completion', async () => {
    const h = host(), entered = Promise.withResolvers<void>(), ready = Promise.withResolvers<void>()
    h.rpc.run.mockResolvedValueOnce({ text: 'Plan', confirmation: { id: 'plan-1', title: 'Run?', message: 'Five calls' } })
    h.rpc.run.mockImplementationOnce(async () => { entered.resolve(); await ready.promise; return { text: 'Done' } })
    try {
      const running = h.command('label --max-steps 5')
      await entered.promise
      expect(h.dialogShow).toHaveBeenCalledTimes(3)
      const runID = h.rpc.run.mock.calls[1]![0].runID
      h.listeners.get('progress')!({ data: { runID, text: 'Call 2 of 5' } })
      expect(h.memory.get('ui-v1')).toHaveProperty(`jobs.${runID}.text`, 'Call 2 of 5')
      h.dialogClear(); ready.resolve(); await running
      expect(h.dialogShow).toHaveBeenCalledTimes(3)
    } finally { ready.resolve(); h.cleanup() }
  })

  test('completed labeling refreshes native phase data even with watch off', async () => {
    const h = host({ watch: false })
    try {
      h.rpc.run.mockResolvedValueOnce({ text: 'Labels written', path: '/tmp/labels.json' })
      await h.command('label --max-steps 2')
      expect(h.rpc.snapshot).toHaveBeenCalledTimes(1)
      expect(h.rpc.sync).toHaveBeenCalledTimes(2)
    } finally { h.cleanup() }
  })

  test('an older watch snapshot cannot overwrite a newer explicit overview', async () => {
    const h = host()
    let started!: () => void
    let finish!: (snapshot: typeof SNAPSHOT) => void
    const ready = new Promise<void>(resolve => { started = resolve })
    h.rpc.snapshot.mockImplementationOnce(async () => {
      started()
      return new Promise(resolve => { finish = resolve })
    })
    try {
      const watch = h.command('pane')
      await ready
      const newer = structuredClone(SNAPSHOT)
      newer.counts.assistant_steps = 999
      h.rpc.run.mockResolvedValueOnce({ text: 'Fresh overview', snapshot: newer, sessionID: 'ses_current' })
      await h.command('overview')
      finish(structuredClone(SNAPSHOT))
      await watch
      const state = [...h.memory.values()][0] as { snapshots: Record<string, typeof SNAPSHOT>; errors: Record<string, string> }
      expect(state.snapshots.ses_current?.counts.assistant_steps).toBe(999)
      expect(state.errors.ses_current).toBeUndefined()
    } finally { h.cleanup() }
  })

  test('watch activity during a slow refresh queues work without starving the current result', async () => {
    const h = host()
    let started!: () => void
    let finish!: (snapshot: typeof SNAPSHOT) => void
    const ready = new Promise<void>(resolve => { started = resolve })
    h.rpc.snapshot.mockImplementationOnce(async () => {
      started()
      return new Promise(resolve => { finish = resolve })
    })
    try {
      const watch = h.command('pane')
      await ready
      for (let i = 0; i < 10; i++) h.listeners.get('changed')!({ data: { sessionID: 'ses_current' } })
      await Bun.sleep(450)
      const snapshot = structuredClone(SNAPSHOT)
      snapshot.counts.assistant_steps = 42
      finish(snapshot)
      await watch
      const state = [...h.memory.values()][0] as { snapshots: Record<string, typeof SNAPSHOT> }
      expect(state.snapshots.ses_current?.counts.assistant_steps).toBe(42)
      expect(h.rpc.snapshot).toHaveBeenCalledTimes(1)
    } finally { h.cleanup() }
  })

  test('cancellation during collection stops before any backend model request', async () => {
    const h = host()
    let started!: () => void
    const ready = new Promise<void>(resolve => { started = resolve })
    h.messageList.mockImplementationOnce(async (_input, options) => {
      started()
      return new Promise((_resolve, reject) => options?.signal?.addEventListener('abort', () => reject(new Error('Aborted')), { once: true }))
    })
    try {
      const running = h.command('analyze why did this fail?')
      await ready
      await h.command('cancel')
      await running
      expect(h.rpc.cancel).toHaveBeenCalledTimes(1)
      expect(h.rpc.run).toHaveBeenCalledTimes(0)
    } finally { h.cleanup() }
  })

  test('the automatic footer follows live events after first use and stops on opt-out', async () => {
    const h = host()
    const changed = () => h.listeners.get('changed')!({ data: { sessionID: 'ses_current' } })
    try {
      changed()
      await Bun.sleep(420)
      expect(h.rpc.snapshot).not.toHaveBeenCalled()
      await h.command('')
      await h.command('pane close')
      changed()
      await Bun.sleep(420)
      expect(h.rpc.snapshot).toHaveBeenCalledTimes(2)
      await h.command('statusline off')
      await h.command('')
      await h.command('pane close')
      changed()
      await Bun.sleep(420)
      expect(h.rpc.snapshot).toHaveBeenCalledTimes(3)
      expect(h.persisted.get('settings')).toEqual({ watch: true, statusline: false })
    } finally { h.cleanup() }
  })

  test('watch events debounce, watch off stops automatic refresh, and cleanup detaches resources', async () => {
    const h = host({ statusline: true })
    try {
      await h.command('pane')
      const initial = h.rpc.snapshot.mock.calls.length
      for (let i = 0; i < 20; i++) h.listeners.get('changed')!({ data: { sessionID: 'ses_current' } })
      await Bun.sleep(450)
      expect(h.rpc.snapshot).toHaveBeenCalledTimes(initial + 1)
      await h.command('watch off')
      h.listeners.get('changed')!({ data: { sessionID: 'ses_current' } })
      await Bun.sleep(450)
      expect(h.rpc.snapshot).toHaveBeenCalledTimes(initial + 1)
      expect(h.persisted.get('settings')).toEqual({ watch: false, statusline: true })
      await h.command('pane close')
    } finally { h.cleanup() }
    expect(h.unsubscribed).toEqual(expect.arrayContaining(['changed', 'progress', 'native', 'slot']))
  })

  test('progress is safe to render and reload clears persisted busy claims while cancelling work', async () => {
    const h = host()
    let started!: () => void
    const ready = new Promise<void>(resolve => { started = resolve })
    h.rpc.run.mockImplementationOnce(async (_input, options) => {
      started()
      return new Promise((_resolve, reject) => (options as { signal: AbortSignal }).signal.addEventListener('abort', () => reject(new Error('Aborted')), { once: true }))
    })
    const running = h.command('analyze check timing')
    await ready
    const state = [...h.memory.values()][0] as { running: Record<string, string>; jobs: Record<string, { pending: boolean; text: string }> }
    const runID = state.running.ses_current!
    h.listeners.get('progress')!({ data: { runID, text: '\u001b[31mPlan: one call\u001b[0m' } })
    expect(state.jobs[runID]?.text).toBe('Plan: one call')
    h.cleanup()
    await running
    expect(state.running).toEqual({})
    expect(state.jobs[runID]?.pending).toBe(false)
    expect(state.jobs[runID]?.text).toContain('reload')
    expect(h.rpc.cancel).toHaveBeenCalledTimes(1)
  })
})

test('a pending capture result cannot silently reclaim the current TUI pane', async () => {
  const h = host()
  try {
    h.rpc.run.mockResolvedValueOnce({ text: 'Other session', sessionID: 'ses_other', tab: 'issues' })
    const prior = h.command('issues --session ses_other')
    await h.command('/obs')
    await prior
    const state = h.memory.get('ui-v1') as { tab: number; selected: Record<string, string> }
    expect(state.tab).toBe(0)
    expect(state.selected.ses_current).toBeUndefined()
  } finally { h.cleanup() }
})

test('bare /obs returns to the live current TUI panel, last restores a prior result without RPC', async () => {
  const h = host()
  try {
    h.rpc.run.mockResolvedValueOnce({ text: 'Other session', sessionID: 'ses_other' })
    await h.command('overview --session ses_other')
    await h.command('/obs')
    expect(h.rpc.snapshot.mock.calls.at(-1)?.[0]).toEqual({ progressID: expect.any(String), sessionID: 'ses_current', useSynced: true })
    expect(h.dialogShow).toHaveBeenCalledTimes(1)
    await h.command('last')
    expect(h.dialogShow).toHaveBeenCalledTimes(2)
    expect(h.rpc.run).toHaveBeenCalledTimes(1)
    h.rpc.run.mockResolvedValueOnce({ text: 'private prompt', data: { secret: 'private prompt' } })
    await h.command('auto_fix --retry')
    expect(h.rpc.run.mock.calls.at(-1)?.[0].args).toBe('auto_fix --retry')
    expect(JSON.stringify([...h.memory.values()])).not.toContain('private prompt')
    await h.command('last')
    expect(h.rpc.run).toHaveBeenCalledTimes(2)
    expect(h.dialogShow).toHaveBeenCalledTimes(4)
  } finally { h.cleanup() }
})

test('dismissing a pending result dialog notifies when the result finishes', async () => {
  const h = host(), entered = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>()
  h.rpc.run.mockImplementationOnce(async () => {
    entered.resolve(); await resume.promise
    return { text: 'Analysis ready', sessionID: 'ses_current' }
  })
  try {
    const pending = h.command('issues')
    await entered.promise
    h.dialogClear()
    resume.resolve()
    await pending
    expect(h.toast.mock.calls.some(([value]) => JSON.stringify(value).includes('Obs result ready. Press l or run /obs last.'))).toBe(true)
  } finally { h.cleanup() }
})
