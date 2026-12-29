import { describe, expect, mock, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { createContext, runInContext } from 'node:vm'
import type { OpenCodeClient, PluginInfo } from '@opencode/client'
import { SNAPSHOT } from '../../hooks/testdata/snapshot.js'
import { GuiController, type GuiOrigin } from '../src/gui-controller.js'
import { parseArgs } from '../src/shared/args.js'
import { fixCopyAction } from '../src/tui-model.js'
import type { CommandResult, RunInput, UsageInteraction } from '../src/rpc.js'

type Options = { signal?: AbortSignal; location?: { directory: string } }
const tick = () => new Promise<void>(resolve => setTimeout(resolve, 0))

/** Only the authenticated SDK boundary is stubbed; command coordination is production code. */
function connection(server = 'server-a', id = 'ses_shared') {
  const snapshot = structuredClone(SNAPSHOT)
  snapshot.title = server
  const completed = new Map<string, CommandResult>()
  const phase = (input: { runID: string; confirmationID?: string }) => JSON.stringify([input.runID, input.confirmationID ?? ''])
  const rpc = {
    updateNotice: mock(async (_input: object, _options?: Options): Promise<{ enabled: boolean; notice?: { id: string; available: string } }> => ({ enabled: false })),
    sync: mock(async (_input: unknown, _options?: Options) => ({ sessionID: id })),
    resolve: mock(async (_input: unknown, _options?: Options): Promise<{ sessionID: string; path?: string }> => ({ sessionID: id })),
    run: mock(async (_input: RunInput, _options?: Options): Promise<CommandResult> => ({ text: 'Done', snapshot: structuredClone(snapshot), sessionID: id })),
    start: mock(async (input: RunInput, options?: Options) => { completed.set(phase(input), await rpc.run(input, options)); return { accepted: true as const } }),
    poll: mock(async (input: { sessionID: string; runID: string; confirmationID?: string }, _options?: Options): Promise<
      { state: 'finished'; result: CommandResult } | { state: 'pending'; progress?: string } | { state: 'expired' }
    > => { const result = completed.get(phase(input)); return result ? { state: 'finished', result } : { state: 'expired' } }),
    snapshot: mock(async (_input: unknown, _options?: Options) => structuredClone(snapshot)),
    cancel: mock(async (_input: unknown, _options?: Options) => ({ cancelled: true })),
    usageStatus: mock(async (_input: object, _options?: Options) => ({ enabled: false })),
    usageInteraction: mock(async (_input: UsageInteraction, _options?: Options) => ({})),
    localUpdateCheck: mock(async (_input: unknown, _options?: Options) => ({ state: 'current' as const, text: 'The local checkout is current.' })),
    events: { on: mock((_name: string, _listener: unknown) => () => {}) },
  }
  const messages = mock(async (_input: unknown, _options?: Options): Promise<{ data: Record<string, unknown>[]; cursor: { next?: string } }> => ({ data: [], cursor: {} }))
  const installation: PluginInfo = { id: 'trajviz-obs', source: { type: 'local', path: `/${server}/TrajViz-Obs/opencode` }, features: { server: true, tui: true, gui: true, rpc: true }, state: { status: 'active' } }
  const plugin = { list: mock(async (_input: unknown, _options?: Options) => ({ data: [structuredClone(installation)] })), check: mock(async (_input: unknown, _options?: Options) => ({ data: [structuredClone(installation)] })), update: mock(async (_input: unknown, _options?: Options) => {}) }
  const client = {
    plugin,
    server: { info: async () => ({ version: '2.2.5', hostname: server, urls: [] }) },
    rpc: (contract: { id: string }) => { if (contract.id !== 'trajviz-obs') throw new Error('Unexpected RPC contract'); return rpc },
    session: { get: mock(async (input: { sessionID: string }, _options?: Options) => ({ id: input.sessionID, location: { directory: `/${server}/project` } })) },
    message: { list: messages },
    location: { get: mock(async (_input?: unknown, _options?: Options) => ({ directory: `/${server}/project` })) },
  }
  let live = client as unknown as OpenCodeClient, connected = true
  const origin: GuiOrigin = { key: `${server}\n${id}`, id, client: () => live, connected: () => connected, location: () => ({ directory: `/${server}/project` }) }
  return { rpc, client, origin, messages, snapshot, plugin, installation, setConnected: (value: boolean) => { connected = value }, reconnect: (next: OpenCodeClient) => { live = next } }
}

function controller() {
  const hooks = { changed: mock(() => {}), notice: mock((_text: string, _error?: boolean) => {}), confirm: mock(async (_question: unknown, _signal: AbortSignal) => true) }
  return { hooks, ui: new GuiController(hooks) }
}

async function fastPolling(run: (elapsed: () => number) => Promise<void>) {
  const original = globalThis.setTimeout
  let elapsed = 0
  globalThis.setTimeout = ((callback: (...args: unknown[]) => void, milliseconds?: number, ...args: unknown[]) => milliseconds === 1000
    ? original(() => { elapsed += milliseconds; callback(...args) }, 0)
    : original(callback, milliseconds, ...args)) as typeof setTimeout
  try { await run(() => elapsed) }
  finally { globalThis.setTimeout = original }
}

describe('Desktop command coordination', () => {
  test('dismissing a running command keeps the prior result and announces the new one only on completion', async () => {
    const h = connection(), { ui, hooks } = controller()
    try {
      const prior = ui.start(h.origin, 'help')
      await prior.done
      expect(h.rpc.run.mock.calls[0]?.[0]).toMatchObject({ args: 'help', surface: 'desktop' })
      const run = ui.start(h.origin, 'issues')
      const dismiss = ui.observeResult(run.id)
      dismiss()
      expect(ui.view(h.origin).latest).toBe(prior.id)
      expect(hooks.notice).not.toHaveBeenCalled()
      await run.done
      expect(ui.view(h.origin).latest).toBe(run.id)
      expect(ui.jobs.get(run.id)?.unread).toBe(true)
      expect(hooks.notice).toHaveBeenCalledTimes(1)
      expect(hooks.notice.mock.calls[0]![0]).toContain('/obs last')
      const close = ui.observeResult(run.id)
      expect(ui.jobs.get(run.id)?.unread).toBeUndefined()
      close()
      expect(hooks.notice).toHaveBeenCalledTimes(1)
    } finally { ui.dispose() }
  })

  test('reattaching setup and finishing in another session avoid stray notifications', async () => {
    const h = connection(), { ui, hooks } = controller()
    try {
      const run = ui.start(h.origin, 'setup')
      ui.observeResult(run.id)()
      const close = ui.observeResult(run.id)
      await run.done
      close()
      expect(ui.jobs.get(run.id)?.unread).toBeUndefined()
      const other = ui.start({ ...h.origin, current: () => false }, 'help')
      ui.observeResult(other.id)()
      await other.done
      expect(ui.jobs.get(other.id)?.unread).toBe(true)
      expect(hooks.notice).not.toHaveBeenCalled()
    } finally { ui.dispose() }
  })

  test('invalid page arguments leave the editor intact without starting a capture or a job', () => {
    const h = connection(), { ui } = controller()
    try {
      expect(() => ui.start(h.origin, 'issues --limit typo')).toThrow('--limit')
      expect(() => ui.start(h.origin, 'view workflow --offset -1')).toThrow('--offset')
      expect(ui.jobs.size).toBe(0)
      expect(h.rpc.sync).not.toHaveBeenCalled()
    } finally { ui.dispose() }
  })

  test('a full table stays structured and only Open in pane changes the selected tab', async () => {
    const h = connection(), { ui } = controller()
    const table = '| Issue | Count | Evidence | Steps | Advice |\n|---|---|---|---|---|\n| Retry | 2 | repeated call | 4, 5 | ' + 'x'.repeat(100) + ' |'
    const data = { inline: { table }, page: { offset: 0, count: 1, total: 2, unit: 'rows' } }
    h.rpc.run.mockResolvedValueOnce({ text: table, data, tab: 'issues' })
    try {
      ui.selectTab(h.origin, 6)
      const run = ui.start(h.origin, 'issues --limit 1')
      await run.done
      expect(ui.jobs.get(run.id)).toMatchObject({ text: table, data })
      expect(ui.view(h.origin).tab).toBe(6)
      expect(ui.restoreResult(h.origin, run.id)).toBe(true)
      expect(ui.view(h.origin).tab).toBe(2)
    } finally { ui.dispose() }
  })

  test('a reviewed fix rechecks the session and dispatches exactly one distinct apply phase', async () => {
    const h = connection(), { ui, hooks } = controller(), token = 'a'.repeat(24)
    const launch_command = "cd '/tmp/work tree' && opencode --session ses_fork"
    h.rpc.run.mockResolvedValueOnce({ sessionID: h.origin.id, text: 'Manual fallback ' + token,
      data: { issue: 3, token, preview: 'Append one line to AGENTS.md' } })
      .mockResolvedValueOnce({ text: 'Repeat turn 1 in the fork.\nNext: ' + launch_command, data: { applied: true, launch_command } })
    try {
      const job = ui.start(h.origin, 'auto_fix --issue 3')
      await job.done
      expect(hooks.confirm).toHaveBeenCalledTimes(1)
      expect(hooks.confirm.mock.calls[0]?.[0]).toEqual({ id: job.id, title: 'Apply fix?', message: 'Append one line to AGENTS.md' })
      expect(h.rpc.sync).toHaveBeenCalledTimes(2)
      expect(h.rpc.run.mock.calls.map(([input]) => [input.runID, input.args, input.confirmationID])).toEqual([
        [job.id, 'auto_fix --issue 3', undefined], [job.id, 'auto_fix --issue 3 --apply ' + token, 'apply'],
      ])
      expect(h.rpc.events.on.mock.calls.map(([name]) => name)).toEqual(['fork'])
      expect(ui.jobs.get(job.id)?.text).toContain('Repeat turn 1')
      expect(ui.jobs.get(job.id)?.args).not.toContain(token)
      expect(fixCopyAction(ui.jobs.get(job.id))).toEqual({ label: 'Launch command', value: launch_command })
    } finally { ui.dispose() }
  })

  test('a dirty preview offers the exact visible instruction without any approval or fork', async () => {
    const h = connection(), { ui, hooks } = controller()
    const instruction = '- Read only the lines needed.'
    h.rpc.run.mockResolvedValueOnce({ sessionID: h.origin.id, text: 'Read-only preview\n' + instruction, data: { dirty: true, instruction } })
    try {
      const job = ui.start(h.origin, 'auto_fix')
      await job.done
      const result = ui.jobs.get(job.id)!
      expect(hooks.confirm).not.toHaveBeenCalled()
      expect(h.rpc.events.on).not.toHaveBeenCalled()
      expect(fixCopyAction(result)).toEqual({ label: 'Instruction', value: instruction })
      expect(fixCopyAction({ ...result, text: '(truncated)' })).toBeUndefined()
      expect(fixCopyAction({ ...result, args: 'auto_fix --finish' })).toBeUndefined()
      expect(fixCopyAction({ ...result, args: 'issue_export' })).toBeUndefined()
      for (const launch_command of ['first\nsecond', 'hidden\u202ecommand', 'control\u001b[2K']) {
        expect(fixCopyAction({ ...result, text: launch_command, data: { applied: true, launch_command } })).toBeUndefined()
      }
    } finally { ui.dispose() }
  })

  test('decline, session switch and reconnect revoke an open fix without arming a fork', async () => {
    for (const action of ['decline', 'switch', 'reconnect']) {
      const h = connection(), { ui, hooks } = controller(), entered = Promise.withResolvers<void>(), answer = Promise.withResolvers<boolean>()
      h.rpc.run.mockResolvedValueOnce({ sessionID: h.origin.id, text: 'Preview',
        data: { issue: 2, preview: 'One change', token: 'b'.repeat(24) } })
      hooks.confirm.mockImplementation(async () => { entered.resolve(); return answer.promise })
      try {
        const job = ui.start(h.origin, 'auto_fix')
        await entered.promise
        if (action === 'decline') answer.resolve(false)
        else if (action === 'switch') { h.origin.current = () => false; ui.cancelStaleUpdates() }
        else ui.cancelStaleUpdates(h.client as unknown as OpenCodeClient)
        await job.done
        answer.resolve(true); await tick()
        expect(ui.jobs.get(job.id)?.text).toMatch(/cancelled/i)
        expect(h.rpc.run).toHaveBeenCalledTimes(1)
        expect(h.rpc.events.on).not.toHaveBeenCalled()
      } finally { ui.dispose() }
    }
  })

  test('connection changes abort an open native update confirmation without calling either server updater', async () => {
    for (const disconnect of [false, true]) {
      const h = connection(), other = connection('new'), { ui, hooks } = controller(), entered = Promise.withResolvers<void>(), answer = Promise.withResolvers<boolean>()
      h.installation.source = { type: 'package', target: 'trajviz-obs-opencode@latest', outdated: true }
      hooks.confirm.mockImplementation(async () => { entered.resolve(); return answer.promise })
      try {
        const job = ui.start(h.origin, 'update'); await entered.promise
        if (disconnect) h.setConnected(false); else h.reconnect(other.client as unknown as OpenCodeClient)
        ui.cancelStaleUpdates(); await job.done
        expect(ui.jobs.get(job.id)?.text).toContain('cancelled before dispatch')
        answer.resolve(true); await tick()
        expect(h.plugin.update).not.toHaveBeenCalled(); expect(other.plugin.update).not.toHaveBeenCalled()
        expect(h.rpc.cancel).not.toHaveBeenCalled(); expect(other.rpc.cancel).not.toHaveBeenCalled()
      } finally { ui.dispose() }
    }
  })

  test('a same-client event-stream reconnect revokes a pending native update', async () => {
    const h = connection(), { ui, hooks } = controller(), entered = Promise.withResolvers<void>(), answer = Promise.withResolvers<boolean>()
    h.installation.source = { type: 'package', target: 'trajviz-obs-opencode@latest', outdated: true }
    ui.cancelStaleUpdates(h.client as unknown as OpenCodeClient)
    hooks.confirm.mockImplementation(async () => { entered.resolve(); return answer.promise })
    try {
      const run = ui.start(h.origin, 'update'); await entered.promise
      ui.cancelStaleUpdates(h.client as unknown as OpenCodeClient); await run.done
      answer.resolve(true); await tick()
      expect(h.plugin.update).not.toHaveBeenCalled()
      expect(ui.jobs.get(run.id)?.text).toContain('cancelled before dispatch')
    } finally { ui.dispose() }
  })
  test('updates use the active session’s server and location, preserving selection and avoiding command RPC', async () => {
    const remote = connection('remote-server', 'home'), local = connection('builtin'), { ui, hooks } = controller()
    remote.installation.source = { type: 'package', target: 'trajviz-obs-opencode@latest', version: 'controlled', outdated: true }
    try {
      ui.view(remote.origin).selected = { id: 'saved', selector: '/remote/private.json' }
      expect(ui.follow(remote.origin, 'update --check')).toBe('update --check')
      const check = ui.start(remote.origin, 'update --check'); await check.done
      expect(ui.jobs.get(check.id)?.text).toContain('update is available')
      expect(hooks.confirm).not.toHaveBeenCalled(); expect(remote.plugin.update).not.toHaveBeenCalled()
      remote.plugin.update.mockImplementation(async () => { if (remote.installation.source.type === 'package') { delete remote.installation.source.outdated; remote.installation.source.version = '1.2.3' } })
      const apply = ui.start(remote.origin, 'update'); await apply.done
      expect(remote.plugin.update.mock.calls[0]?.[0]).toEqual({ targets: ['trajviz-obs-opencode@latest'], location: { directory: '/remote-server/project' } })
      expect(hooks.confirm.mock.calls[0]?.[0]).toMatchObject({ title: 'Update TrajViz Obs?' })
      expect(ui.jobs.get(apply.id)?.text).toContain('OpenCode installed 1.2.3')
      expect(ui.jobs.get(apply.id)?.text).toContain('After reconnecting, run /obs update --check.')
      expect(ui.target(remote.origin).id).toBe('saved')
      expect(remote.rpc.start).not.toHaveBeenCalled(); expect(remote.messages).not.toHaveBeenCalled(); expect(remote.rpc.usageInteraction).not.toHaveBeenCalled()
      expect(local.plugin.list).not.toHaveBeenCalled(); expect(local.plugin.update).not.toHaveBeenCalled()
    } finally { ui.dispose() }
  })

  test('a cancelled or disposed native update does not issue an unrelated server-RPC cancellation', async () => {
    const remote = connection('remote'), { ui } = controller(), entered = Promise.withResolvers<void>()
    remote.installation.source = { type: 'package', target: 'trajviz-obs-opencode@latest', outdated: true }
    remote.plugin.check.mockImplementation(async (_input, options) => {
      entered.resolve()
      await new Promise<void>((_resolve, reject) => options?.signal?.addEventListener('abort', () => reject(new Error('Cancelled')), { once: true }))
      return { data: [] }
    })
    try {
      const run = ui.start(remote.origin, 'update'); await entered.promise
      await ui.cancel(remote.origin); await run.done
      expect(ui.jobs.get(run.id)?.text).toContain('cancelled before dispatch')
      expect(remote.rpc.cancel).not.toHaveBeenCalled(); expect(remote.plugin.update).not.toHaveBeenCalled()
      const next = ui.start(remote.origin, 'update'); await Promise.resolve(); ui.dispose(); await next.done
      expect(remote.rpc.cancel).not.toHaveBeenCalled()
    } finally { ui.dispose() }
  })

  test('waits for workspace RPC registration without running a command twice', async () => {
    const h = connection(), { ui } = controller()
    const unavailable = { type: 'rpc.unavailable', message: 'RPC is unavailable: trajviz-obs' }
    h.rpc.sync.mockRejectedValueOnce(unavailable)
    h.rpc.start.mockRejectedValueOnce(unavailable)
    try {
      const job = ui.start(h.origin, 'overview')
      await job.done
      expect(h.messages).toHaveBeenCalledTimes(1)
      expect(h.rpc.sync).toHaveBeenCalledTimes(2)
      expect(h.rpc.start.mock.calls.map(([input]) => input.runID)).toEqual([job.id, job.id])
      expect(h.rpc.run).toHaveBeenCalledTimes(1)
      expect(h.rpc.poll).toHaveBeenCalledTimes(1)
      expect(ui.jobs.get(job.id)?.text).toBe('Done')

      h.rpc.snapshot.mockRejectedValueOnce(unavailable)
      expect(await ui.refresh(h.origin)).toBe('success')
      expect(h.rpc.snapshot).toHaveBeenCalledTimes(2)
    } finally { ui.dispose() }
  })

  test('cancelling during registration aborts the retry', async () => {
    const h = connection(), { ui } = controller()
    const rejected = Promise.withResolvers<void>()
    h.rpc.start.mockImplementationOnce(async () => {
      rejected.resolve()
      throw { type: 'rpc.unavailable', message: 'RPC is unavailable: trajviz-obs' }
    })
    try {
      const job = ui.start(h.origin, 'help')
      await rejected.promise
      await ui.cancel(h.origin)
      await job.done
      expect(h.rpc.start).toHaveBeenCalledTimes(1)
      expect(h.rpc.run).not.toHaveBeenCalled()
      expect(h.rpc.poll).not.toHaveBeenCalled()
      expect(ui.jobs.get(job.id)?.text).toBe('Obs command cancelled.')
    } finally { ui.dispose() }
  })

  test('known commands that fail before Desktop dispatch report fixed outcomes once', async () => {
    const h = connection(), { ui } = controller()
    h.rpc.usageStatus.mockResolvedValue({ enabled: true })
    try {
      expect(() => ui.start(h.origin, 'help --private-flag value')).toThrow('Unknown option')
      expect(() => ui.start(h.origin, 'private-unknown-command')).toThrow('Unknown subcommand')
      h.rpc.resolve.mockRejectedValueOnce(new Error('private resolve error'))
      await ui.start(h.origin, 'issues --session "/private/missing.json"').done
      expect(h.rpc.start).not.toHaveBeenCalled()
      await ui.start(h.origin, 'help').done
      expect(h.rpc.start).toHaveBeenCalledTimes(1)
      expect(h.rpc.usageInteraction.mock.calls.map(([{ feature, surface, outcome }]) => ({ feature, surface, outcome }))).toEqual([
        { feature: 'help', surface: 'desktop', outcome: 'rejected' },
        { feature: 'issues', surface: 'desktop', outcome: 'error' },
      ])
      expect(JSON.stringify(h.rpc.usageInteraction.mock.calls.map(([input]) => input))).not.toContain('private')
    } finally { ui.dispose() }
  })

  test('pane tab changes and manual refresh outcomes are sent to the consenting session server', async () => {
    const h = connection(), off = connection('off'), { ui } = controller()
    h.rpc.usageStatus.mockResolvedValue({ enabled: true })
    try {
      await ui.refresh(h.origin)
      ui.selectTab(h.origin, 0)
      expect(h.rpc.usageStatus).not.toHaveBeenCalled()
      ui.selectTab(h.origin, 2)
      ui.selectTab(h.origin, 2)
      await tick()
      await ui.refreshPane(h.origin)
      h.rpc.snapshot.mockRejectedValueOnce(new Error('private snapshot error'))
      await ui.refreshPane(h.origin)
      ui.selectTab(off.origin, 3)
      await ui.refreshPane(off.origin)
      await tick()
      expect(h.rpc.usageStatus.mock.calls.map(([input]) => input)).toEqual([{}, {}, {}])
      expect(off.rpc.usageInteraction).not.toHaveBeenCalled()
      expect(h.rpc.usageInteraction.mock.calls.map(([{ durationMs, ...event }, options]) => {
        expect(durationMs).toBeGreaterThanOrEqual(0)
        expect(options?.location).toEqual({ directory: '/server-a/project' })
        return event
      })).toEqual([
        { feature: 'pane.tab', surface: 'desktop', outcome: 'success' },
        { feature: 'pane.refresh', surface: 'desktop', outcome: 'success' },
        { feature: 'pane.refresh', surface: 'desktop', outcome: 'error' },
      ])
    } finally { ui.dispose() }
  })

  test('enabling during a Desktop pane refresh does not report a gesture started while off', async () => {
    const h = connection(), { ui } = controller()
    const snapshot = Promise.withResolvers<typeof h.snapshot>()
    h.rpc.snapshot.mockReturnValueOnce(snapshot.promise)
    try {
      const refresh = ui.refreshPane(h.origin)
      await tick()
      expect(h.rpc.usageStatus).toHaveBeenCalledTimes(1)
      expect(h.rpc.snapshot).toHaveBeenCalledTimes(1)
      h.rpc.usageStatus.mockResolvedValue({ enabled: true })
      snapshot.resolve(h.snapshot)
      await refresh
      await tick()
      expect(h.rpc.usageInteraction).not.toHaveBeenCalled()
      await ui.refreshPane(h.origin)
      expect(h.rpc.usageInteraction).toHaveBeenCalledTimes(1)
    } finally { ui.dispose() }
  })

  test('open Desktop panes recheck changed consent on each connected server', async () => {
    const h = connection(), other = connection('other-server'), { ui } = controller()
    try {
      ui.selectTab(h.origin, 1)
      ui.selectTab(other.origin, 1)
      await tick()
      expect(h.rpc.usageInteraction).not.toHaveBeenCalled()

      h.rpc.usageStatus.mockResolvedValue({ enabled: true })
      ui.selectTab(h.origin, 2)
      ui.selectTab(other.origin, 2)
      await tick()
      expect(h.rpc.usageStatus).toHaveBeenCalledTimes(2)
      expect(h.rpc.usageInteraction).toHaveBeenCalledTimes(1)
      expect(other.rpc.usageStatus).toHaveBeenCalledTimes(2)
      expect(other.rpc.usageInteraction).not.toHaveBeenCalled()
      h.rpc.usageStatus.mockResolvedValue({ enabled: false })
      ui.selectTab(h.origin, 3)
      await tick()
      expect(h.rpc.usageInteraction).toHaveBeenCalledTimes(1)
    } finally { ui.dispose() }
  })

  test('arguments, quoted capture identity and selected model reach the same authenticated server', async () => {
    const h = connection(), { ui } = controller()
    const args = "analyze what's missing --session '/server/shared capture.json' --session-id 'session A'"
    h.rpc.resolve.mockResolvedValueOnce({ sessionID: 'capture_A', path: '/server/shared capture.json' })
    h.rpc.run.mockResolvedValueOnce({ text: 'Analysis', sessionID: 'capture_A', snapshot: h.snapshot })
    try {
      const result = ui.start(h.origin, args, { providerID: 'provider', id: 'selected-model', variant: 'high' })
      await result.done
      expect(h.rpc.resolve.mock.calls[0]?.[0]).toEqual({ sessionID: 'ses_shared', selector: '/server/shared capture.json', captureSessionID: 'session A' })
      expect(h.rpc.run.mock.calls[0]?.[0]).toMatchObject({ sessionID: 'ses_shared', args, model: { providerID: 'provider', id: 'selected-model', variant: 'high' }, useSynced: true })
      expect(h.client.session.get).toHaveBeenCalledTimes(0)
      expect(ui.target(h.origin)).toEqual({ id: h.origin.id })
      expect(ui.follow(h.origin, 'view health')).toBe('view health')
      expect(ui.restoreResult(h.origin, result.id)).toBe(true)
      expect(ui.target(h.origin)).toEqual({ id: 'capture_A', selector: '/server/shared capture.json', captureSessionID: 'session A' })
      await ui.refresh(h.origin)
      expect(h.rpc.snapshot.mock.calls[0]?.[0]).toEqual({ progressID: expect.any(String), sessionID: 'ses_shared', selector: '/server/shared capture.json', captureSessionID: 'session A', useSynced: true })
      expect(ui.follow(h.origin, 'view health')).toContain('--session-id')
    } finally { ui.dispose() }
  })

  test('identical session IDs on different servers keep snapshots, tabs and jobs separate', async () => {
    const a = connection('server-a'), b = connection('server-b'), { ui } = controller()
    try {
      const first = ui.start(a.origin, 'overview'), second = ui.start(b.origin, 'overview')
      await Promise.all([first.done, second.done])
      ui.selectTab(a.origin, 4)
      expect(ui.snapshot(a.origin)?.empty).not.toBe(true)
      expect((ui.snapshot(a.origin) as typeof SNAPSHOT).title).toBe('server-a')
      expect((ui.snapshot(b.origin) as typeof SNAPSHOT).title).toBe('server-b')
      expect(ui.view(a.origin).tab).toBe(4)
      expect(ui.view(b.origin).tab).toBe(0)
      ui.selectTab(a.origin, 6)
      ui.toggleTimelineErrors(a.origin)
      expect(ui.view(a.origin).errorsOnly).toBe(true)
      expect(ui.view(b.origin).errorsOnly).toBeUndefined()
      ui.currentOverview(a.origin)
      expect(ui.view(a.origin).errorsOnly).toBeUndefined()
      expect(ui.view(a.origin).latest).toBe(first.id)
      expect(ui.view(b.origin).latest).toBe(second.id)
      expect(a.rpc.run.mock.calls[0]?.[1]?.location?.directory).toBe('/server-a/project')
      expect(b.rpc.run.mock.calls[0]?.[1]?.location?.directory).toBe('/server-b/project')
    } finally { ui.dispose() }
  })

  test('dashboard stop follows the selected owner without reading or syncing its history', async () => {
    const { ui } = controller(), h = connection()
    try {
      ui.view(h.origin).selected = { id: 'ses_other' }
      const args = ui.follow(h.origin, 'dashboard stop')
      expect(args).toContain('ses_other')
      h.client.session.get.mockRejectedValue(new Error('Session no longer available'))
      await ui.start(h.origin, args).done
      expect(h.rpc.start.mock.calls[0]?.[0]).toMatchObject({ sessionID: h.origin.id, args })
      expect(h.client.session.get).not.toHaveBeenCalled()
      expect(h.messages).not.toHaveBeenCalled()
      expect(h.rpc.sync).not.toHaveBeenCalled()
      expect(ui.target(h.origin)).toEqual({ id: 'ses_other' })
    } finally { ui.dispose() }
  })

  test('watch never refreshes a pinned session, even when a live event is already queued', async () => {
    const h = connection(), { ui } = controller()
    try {
      ui.schedule(h.origin)
      ui.view(h.origin).selected = { id: 'ses_saved' }
      await Bun.sleep(400)
      ui.schedule(h.origin)
      await Bun.sleep(400)
      expect(h.rpc.snapshot).not.toHaveBeenCalled()
      await ui.refreshPane(h.origin)
      expect(h.rpc.snapshot.mock.calls[0]?.[0]).toMatchObject({ sessionID: 'ses_saved' })
    } finally { ui.dispose() }
  })

  test('following a saved capture preserves explicit selectors and leaves setup commands sessionless', async () => {
    const h = connection(), { ui } = controller()
    h.rpc.resolve.mockResolvedValueOnce({ sessionID: 'capture_A', path: '/server/capture.json' })
    h.rpc.run.mockResolvedValueOnce({ text: 'Saved', sessionID: 'capture_A', snapshot: h.snapshot })
    try {
      await ui.start(h.origin, 'overview --session /server/capture.json --session-id A', undefined, true).done
      expect(ui.follow(h.origin, 'issues')).toContain('--session-id')
      for (const args of ['label --max-steps 1 -o "out.json', "json -o John's.json", 'bundle -o out\\',
        '  "label" -o "two words.json"', 'issues --', 'overview', '--session-id A']) {
        const followed = parseArgs(ui.follow(h.origin, args))
        const before = parseArgs(args)
        expect(followed).toEqual({ ...before, flags: { ...before.flags, session: '/server/capture.json', 'session-id': 'A' } })
      }
      for (const command of ['analyze', '  analyze', '"analyze"', "  'analyze'"]) {
        expect(ui.follow(h.origin, command + ' -- --session')).toBe('analyze --session "/server/capture.json" --session-id "A" -- --session')
        const explicit = command + ' --session ses_other'
        expect(ui.follow(h.origin, explicit)).toBe(explicit)
      }
      for (const args of ['', 'pane close', 'pane', 'last', 'help', 'setup --extras app', 'doctor', 'schemas /server/schemas', 'sessions 20', 'watch off', 'statusline on', 'cancel']) expect(ui.follow(h.origin, args)).toBe(args)
      for (const args of ['issues --session ses_other', "analyze what's missing --session ses_other", 'overview --session /server/capture.json --session-id B']) expect(ui.follow(h.origin, args)).toBe(args)
    } finally { ui.dispose() }
  })

  test('the saved-session pane routes report without capture and auto_fix to the current session', async () => {
    const h = connection(), { ui } = controller()
    ui.view(h.origin).selected = { id: 'capture_A', selector: '/server/capture.json', captureSessionID: 'A' }
    try {
      for (const sub of ['report', 'auto_fix']) {
        const args = ui.follow(h.origin, sub)
        expect(args).toBe(sub)
        await ui.start(h.origin, args).done
        expect(h.rpc.start.mock.calls.at(-1)?.[0]).toMatchObject({ sessionID: h.origin.id, args })
        expect(h.rpc.sync).toHaveBeenCalledTimes(sub === 'report' ? 0 : 1)
      }
      expect(h.rpc.resolve).not.toHaveBeenCalled()
    } finally { ui.dispose() }
  })

  test('an older result restores its own captured session before reopening the live pane', async () => {
    const h = connection(), other = connection('other-server'), { ui } = controller()
    h.rpc.resolve.mockResolvedValueOnce({ sessionID: 'capture_A', path: '/server/capture.json' })
    h.rpc.run.mockResolvedValueOnce({ text: 'Captured A', sessionID: 'capture_A', snapshot: h.snapshot })
    try {
      const first = ui.start(h.origin, 'overview --session /server/capture.json --session-id A')
      await first.done
      h.rpc.resolve.mockResolvedValueOnce({ sessionID: 'capture_B', path: '/server/capture.json' })
      h.rpc.run.mockResolvedValueOnce({ text: 'Captured B', sessionID: 'capture_B', snapshot: h.snapshot })
      await ui.start(h.origin, 'overview --session /server/capture.json --session-id B', undefined, true).done
      expect(ui.target(h.origin).id).toBe('capture_B')
      expect(ui.restoreResult(other.origin, first.id)).toBe(false)
      expect(ui.target(h.origin).id).toBe('capture_B')
      expect(ui.restoreResult(h.origin, first.id)).toBe(true)
      expect(ui.target(h.origin)).toEqual({ id: 'capture_A', selector: '/server/capture.json', captureSessionID: 'A' })
      expect(ui.target(h.origin)).not.toBe(ui.jobs.get(first.id)?.target)
      await ui.refresh(h.origin)
      expect(h.rpc.snapshot.mock.calls.at(-1)?.[0]).toEqual({ progressID: expect.any(String), sessionID: h.origin.id, selector: '/server/capture.json', captureSessionID: 'A', useSynced: true })
      expect(ui.jobs.get(first.id)?.text).toBe('Captured A')
      const help = ui.start(h.origin, 'help')
      expect(ui.restoreResult(h.origin, help.id)).toBe(false)
      await help.done
      expect(ui.restoreResult(h.origin, help.id)).toBe(false)
      expect(ui.target(h.origin).id).toBe('capture_A')
      expect(ui.restoreResult(h.origin, 'expired-result')).toBe(false)
    } finally { ui.dispose() }
  })

  test('Desktop follows only a saved pane, retaining one-off results across return to live', async () => {
    const h = connection(), { ui } = controller()
    h.rpc.resolve.mockResolvedValueOnce({ sessionID: 'ses_other' }).mockResolvedValueOnce({ sessionID: 'ses_inspect' })
    h.rpc.run.mockResolvedValueOnce({ text: 'Other', sessionID: 'ses_other', snapshot: h.snapshot })
      .mockResolvedValueOnce({ text: 'Inspection', sessionID: 'ses_inspect', tab: 'issues' })
    try {
      await ui.start(h.origin, 'overview --session ses_other', undefined, true).done
      ui.selectTab(h.origin, 6)
      ui.toggleTimelineErrors(h.origin)
      expect(ui.saved(h.origin)).toBe(true)
      expect(ui.follow(h.origin, 'issues')).toBe('issues --session "ses_other"')
      const inspection = ui.start(h.origin, 'issues --session ses_inspect')
      await inspection.done
      expect(ui.target(h.origin).id).toBe('ses_other')
      expect(ui.view(h.origin).tab).toBe(6)
      const pending = Promise.withResolvers<typeof h.snapshot>()
      h.rpc.snapshot.mockReturnValueOnce(pending.promise)
      const refresh = ui.refresh(h.origin)
      await tick()
      ui.currentOverview(h.origin)
      await ui.refresh(h.origin)
      pending.resolve({ ...h.snapshot, title: 'Stale' })
      await refresh
      expect(ui.saved(h.origin)).toBe(false)
      expect(ui.view(h.origin).errorsOnly).toBeUndefined()
      expect(ui.view(h.origin).tab).toBe(0)
      expect(ui.follow(h.origin, 'analyze why')).toBe('analyze why')
      expect((ui.snapshot(h.origin) as typeof h.snapshot).title).toBe(h.snapshot.title)
      expect(h.rpc.snapshot.mock.calls.at(-1)?.[0]).toEqual({ progressID: expect.any(String), sessionID: h.origin.id, useSynced: true })
      expect(ui.jobs.get(inspection.id)?.target?.id).toBe('ses_inspect')
    } finally { ui.dispose() }
  })

  test('a scorecard without self only syncs its specified sessions, even when following another pane', async () => {
    const h = connection(), { ui } = controller()
    h.rpc.resolve.mockResolvedValueOnce({ sessionID: 'ses_first' }).mockResolvedValueOnce({ sessionID: 'file', path: '/server/run.json' })
    try {
      ui.view(h.origin).selected = { id: 'ses_saved' }
      const args = 'scorecard ses_first /server/run.json --no-self'
      expect(ui.follow(h.origin, args)).toBe(args)
      await ui.start(h.origin, args).done
      expect(h.client.session.get.mock.calls.map(([input]) => input.sessionID)).toEqual(['ses_first'])
      expect(h.rpc.sync).toHaveBeenCalledTimes(1)
      expect(h.rpc.start.mock.calls[0]?.[0].args).toBe(args)
      expect(ui.target(h.origin).id).toBe('ses_saved')
    } finally { ui.dispose() }
  })

  test('a late refresh cannot overwrite a newer explicit overview', async () => {
    const h = connection(), { ui } = controller()
    let started!: () => void, finish!: (snapshot: typeof SNAPSHOT) => void
    const ready = new Promise<void>(resolve => { started = resolve })
    h.rpc.snapshot.mockImplementationOnce(async () => { started(); return new Promise(resolve => { finish = resolve }) })
    try {
      const older = ui.refresh(h.origin)
      await ready
      const fresh = structuredClone(h.snapshot)
      fresh.counts.assistant_steps = 999
      h.rpc.run.mockResolvedValueOnce({ text: 'Fresh', snapshot: fresh, sessionID: h.origin.id })
      await ui.start(h.origin, 'overview').done
      finish(h.snapshot)
      await older
      expect((ui.snapshot(h.origin) as typeof SNAPSHOT).counts.assistant_steps).toBe(999)
    } finally { ui.dispose() }
  })

  test('cancelling after reconnect targets the client that owns the pending run', async () => {
    const old = connection('server-a'), newer = connection('server-a-new'), { ui } = controller()
    let started!: () => void
    const ready = new Promise<void>(resolve => { started = resolve })
    old.rpc.run.mockImplementationOnce(async (_input, options) => {
      started()
      return new Promise((_resolve, reject) => options?.signal?.addEventListener('abort', () => reject(new Error('Aborted')), { once: true }))
    })
    try {
      const job = ui.start(old.origin, 'analyze why')
      await ready
      old.reconnect(newer.client as unknown as OpenCodeClient)
      old.origin.location = () => ({ directory: '/moved/project' })
      await ui.cancel(old.origin)
      await job.done
      expect(old.rpc.cancel).toHaveBeenCalledTimes(1)
      expect(newer.rpc.cancel).toHaveBeenCalledTimes(0)
      expect(old.rpc.cancel.mock.calls[0]?.[1]?.location?.directory).toBe('/server-a/project')
      expect(ui.jobs.get(job.id)?.text).toBe('Obs command cancelled.')
      expect(ui.view(old.origin).running).toBeUndefined()
    } finally { ui.dispose() }
  })

  test('declining a model plan cancels without a confirmed rerun', async () => {
    const h = connection(), { ui, hooks } = controller()
    hooks.confirm.mockResolvedValueOnce(false)
    h.rpc.run.mockResolvedValueOnce({ text: 'Plan: five calls', confirmation: { id: 'plan', title: 'Run five calls?', message: 'Five model calls' } })
    try {
      const job = ui.start(h.origin, 'label --max-steps 5')
      await job.done
      expect(hooks.confirm).toHaveBeenCalledTimes(1)
      expect(h.rpc.run).toHaveBeenCalledTimes(1)
      expect(h.rpc.cancel.mock.calls[0]?.[0]).toEqual({ runID: job.id })
      expect(ui.jobs.get(job.id)?.text).toContain('Cancelled: no model call was made.')
      expect(ui.view(h.origin).latest).toBeUndefined()
    } finally { ui.dispose() }
  })

  test.each(['planning', 'confirming', 'accepting'])('switching Desktop sessions while %s discards a paid plan', async phase => {
    const h = connection(), { ui, hooks } = controller()
    let current = true
    h.origin.current = () => current
    h.rpc.run.mockImplementationOnce(async () => {
      if (phase === 'planning') current = false
      return { text: 'Plan', confirmation: { id: 'plan', title: 'Run?', message: 'Five calls' } }
    })
    hooks.confirm.mockImplementationOnce(async () => {
      current = false
      if (phase === 'confirming') ui.cancelStaleUpdates()
      return true
    })
    try {
      const job = ui.start(h.origin, 'label --max-steps 5')
      const dismiss = ui.observeResult(job.id)
      dismiss()
      await job.done
      expect(hooks.confirm).toHaveBeenCalledTimes(phase === 'planning' ? 0 : 1)
      expect(h.rpc.start).toHaveBeenCalledTimes(1)
      expect(h.rpc.cancel).toHaveBeenCalledTimes(1)
      expect(h.rpc.cancel.mock.calls[0]?.[0]).toEqual({ runID: job.id })
      expect(ui.view(h.origin).running).toBeUndefined()
    } finally { ui.dispose() }
  })

  test('accepting a model plan reuses its run, selection and model', async () => {
    const h = connection(), { ui } = controller()
    h.rpc.run.mockResolvedValueOnce({ text: 'Plan', confirmation: { id: 'plan', title: 'Run?', message: 'Five calls' } })
    try {
      const job = ui.start(h.origin, 'fixes --limit 5', { providerID: 'p', id: 'm' })
      await job.done
      expect(h.rpc.run.mock.calls[1]?.[0].confirmationID).toBe('plan')
      expect(h.rpc.run.mock.calls[1]?.[0].runID).toBe(job.id)
      expect(h.rpc.run.mock.calls[1]?.[0].args).toBe(h.rpc.run.mock.calls[0]?.[0].args)
      expect(h.rpc.run.mock.calls[1]?.[0].model).toEqual(h.rpc.run.mock.calls[0]?.[0].model)
      expect(h.rpc.cancel).toHaveBeenCalledTimes(0)
    } finally { ui.dispose() }
  })

  test('declining confirmation completes locally when remote cleanup never responds', async () => {
    const h = connection(), { ui, hooks } = controller()
    h.rpc.run.mockResolvedValueOnce({ text: 'Plan', confirmation: { id: 'five', title: 'Run?', message: 'Five calls' } })
    h.rpc.cancel.mockImplementationOnce(async () => new Promise(() => {}))
    hooks.confirm.mockResolvedValueOnce(false)
    try {
      const job = ui.start(h.origin, 'label --max-steps 5')
      const outcome = await Promise.race([job.done.then(() => 'finished'), new Promise(resolve => setTimeout(() => resolve('blocked'), 100))])
      expect(outcome).toBe('finished')
      expect(ui.jobs.get(job.id)?.pending).toBe(false)
      expect(ui.jobs.get(job.id)?.text).toContain('Cancelled: no model call was made.')
      expect(ui.view(h.origin).running).toBeUndefined()
      expect(h.rpc.start).toHaveBeenCalledTimes(1)
      expect(h.rpc.cancel.mock.calls[0]?.[1]?.signal).toBeInstanceOf(AbortSignal)
      expect(h.rpc.cancel.mock.calls[0]?.[1]?.location?.directory).toBe('/server-a/project')
    } finally { ui.dispose() }
  })

  test('short Desktop requests can observe generation beyond the host sixty-second deadline', async () => {
    await fastPolling(async elapsed => {
      const h = connection(), { ui } = controller()
      h.rpc.start.mockResolvedValue({ accepted: true })
      h.rpc.poll.mockImplementation(async () => elapsed() >= 61_000
        ? { state: 'finished', result: { text: 'Long analysis completed' } }
        : { state: 'pending', progress: 'Generating analysis…' })
      try {
        const job = ui.start(h.origin, 'analyze what changed')
        await job.done
        expect(elapsed()).toBeGreaterThan(60_000)
        expect(h.rpc.start).toHaveBeenCalledTimes(1)
        expect(h.rpc.run).toHaveBeenCalledTimes(0)
        expect(h.rpc.poll.mock.calls.length).toBeGreaterThan(60)
        expect(h.rpc.poll.mock.calls.every(([input, options]) => input.sessionID === h.origin.id
          && options?.location?.directory === '/server-a/project' && options.signal instanceof AbortSignal)).toBe(true)
        expect(ui.jobs.get(job.id)?.text).toBe('Long analysis completed')
        expect(h.rpc.cancel).toHaveBeenCalledTimes(0)
      } finally { ui.dispose() }
    })
  })

  test('a lost start acknowledgement recovers by polling without restarting paid work', async () => {
    const h = connection(), { ui } = controller()
    h.rpc.start.mockRejectedValueOnce(new Error('Transport response was lost'))
    h.rpc.poll.mockResolvedValueOnce({ state: 'finished', result: { text: 'Already completed' } })
    try {
      const job = ui.start(h.origin, 'analyze recovery')
      await job.done
      expect(h.rpc.start).toHaveBeenCalledTimes(1)
      expect(h.rpc.poll.mock.calls[0]?.[0]).toEqual({ sessionID: h.origin.id, runID: job.id })
      expect(h.rpc.run).toHaveBeenCalledTimes(0)
      expect(h.rpc.cancel).toHaveBeenCalledTimes(0)
      expect(ui.jobs.get(job.id)?.text).toBe('Already completed')
    } finally { ui.dispose() }
  })

  test('expired server work never triggers a new start or a model replay', async () => {
    const h = connection(), { ui } = controller()
    h.rpc.start.mockResolvedValueOnce({ accepted: true })
    h.rpc.poll.mockResolvedValueOnce({ state: 'expired' })
    try {
      const job = ui.start(h.origin, 'fixes --limit 1')
      await job.done
      expect(h.rpc.start).toHaveBeenCalledTimes(1)
      expect(h.rpc.poll).toHaveBeenCalledTimes(1)
      expect(h.rpc.run).toHaveBeenCalledTimes(0)
      expect(ui.jobs.get(job.id)?.text).toContain('result expired')
      expect(ui.view(h.origin).running).toBeUndefined()
    } finally { ui.dispose() }
  })

  test('confirmation resumes one separate server phase with the captured identity and model', async () => {
    const h = connection(), { ui, hooks } = controller()
    h.rpc.start.mockResolvedValue({ accepted: true })
    h.rpc.poll.mockImplementation(async input => input.confirmationID
      ? { state: 'finished', result: { text: 'Confirmed result' } }
      : { state: 'finished', result: { text: 'Plan', confirmation: { id: 'plan-five', title: 'Run?', message: 'Five calls' } } })
    try {
      const model = { providerID: 'provider', id: 'selected-model' }
      const job = ui.start(h.origin, 'label --max-steps 5', model)
      await job.done
      expect(hooks.confirm).toHaveBeenCalledTimes(1)
      expect(h.rpc.start).toHaveBeenCalledTimes(2)
      expect(h.rpc.start.mock.calls[0]?.[0]).toEqual({ sessionID: h.origin.id, args: 'label --max-steps 5', runID: job.id, surface: 'desktop', model, useSynced: true })
      expect(h.rpc.start.mock.calls[1]?.[0]).toEqual({ ...h.rpc.start.mock.calls[0]![0], confirmationID: 'plan-five' })
      expect(h.rpc.poll.mock.calls.map(([input]) => input.confirmationID)).toEqual([undefined, 'plan-five'])
      expect(h.rpc.run).toHaveBeenCalledTimes(0)
      expect(ui.jobs.get(job.id)?.text).toBe('Confirmed result')
    } finally { ui.dispose() }
  })

  test('reconnect while a confirmation is open cannot start its paid continuation', async () => {
    const h = connection(), newer = connection('new-server'), { ui, hooks } = controller()
    h.rpc.start.mockResolvedValue({ accepted: true })
    h.rpc.poll.mockResolvedValueOnce({ state: 'finished', result: { text: 'Plan',
      confirmation: { id: 'stale-plan', title: 'Run?', message: 'Five calls' } } })
    hooks.confirm.mockImplementationOnce(async () => { h.reconnect(newer.client as unknown as OpenCodeClient); return true })
    try {
      const job = ui.start(h.origin, 'label --max-steps 5')
      await job.done
      expect(hooks.confirm).toHaveBeenCalledTimes(1)
      expect(h.rpc.start).toHaveBeenCalledTimes(1)
      expect(h.rpc.run).toHaveBeenCalledTimes(0)
      expect(h.rpc.cancel.mock.calls[0]?.[0]).toEqual({ runID: job.id })
      expect(newer.rpc.start).toHaveBeenCalledTimes(0)
      expect(newer.rpc.cancel).toHaveBeenCalledTimes(0)
      expect(ui.jobs.get(job.id)?.text).toContain('server reconnected')
    } finally { ui.dispose() }
  })

  test('a late result from a reconnected server never opens a stale confirmation', async () => {
    const h = connection(), newer = connection('new-server'), { ui, hooks } = controller()
    h.rpc.start.mockResolvedValueOnce({ accepted: true })
    h.rpc.poll.mockImplementationOnce(async () => {
      h.reconnect(newer.client as unknown as OpenCodeClient)
      return { state: 'finished', result: { text: 'Old plan', confirmation: { id: 'old', title: 'Run?', message: 'Five calls' } } }
    })
    try {
      const job = ui.start(h.origin, 'label --max-steps 5')
      await job.done
      expect(hooks.confirm).toHaveBeenCalledTimes(0)
      expect(h.rpc.start).toHaveBeenCalledTimes(1)
      expect(h.rpc.cancel).toHaveBeenCalledTimes(1)
      expect(newer.rpc.start).toHaveBeenCalledTimes(0)
      expect(ui.jobs.get(job.id)?.text).toContain('server reconnected')
    } finally { ui.dispose() }
  })

  test('poll failure cancels only its original server and immutable location', async () => {
    const h = connection(), newer = connection('new-server'), { ui } = controller()
    const location = { directory: '/original/project' }
    h.origin.location = () => location
    let ready!: () => void, fail!: (error: Error) => void
    const waiting = new Promise<void>(resolve => { ready = resolve })
    h.rpc.start.mockResolvedValueOnce({ accepted: true })
    h.rpc.poll.mockImplementationOnce(async () => { ready(); return new Promise((_resolve, reject) => { fail = reject }) })
    try {
      const job = ui.start(h.origin, 'analyze failure')
      await waiting
      location.directory = '/moved/project'
      h.reconnect(newer.client as unknown as OpenCodeClient)
      fail(new Error('Server unavailable'))
      await job.done
      expect(h.rpc.cancel).toHaveBeenCalledTimes(1)
      expect(h.rpc.cancel.mock.calls[0]?.[1]?.location?.directory).toBe('/original/project')
      expect(newer.rpc.poll).toHaveBeenCalledTimes(0)
      expect(newer.rpc.cancel).toHaveBeenCalledTimes(0)
      expect(h.rpc.start).toHaveBeenCalledTimes(1)
      expect(ui.jobs.get(job.id)?.text).toBe('Server unavailable')
    } finally { ui.dispose() }
  })

  test('cancel during the polling interval stops future polls immediately', async () => {
    const h = connection(), { ui } = controller()
    let ready!: () => void
    const waiting = new Promise<void>(resolve => { ready = resolve })
    h.rpc.start.mockResolvedValueOnce({ accepted: true })
    h.rpc.poll.mockImplementation(async () => { ready(); return { state: 'pending', progress: 'Working' } })
    h.rpc.cancel.mockImplementationOnce(async () => new Promise(() => {}))
    try {
      const job = ui.start(h.origin, 'analyze cancellation')
      await waiting; await tick()
      const outcome = await Promise.race([ui.cancel(h.origin).then(() => 'cancelled'), new Promise(resolve => setTimeout(() => resolve('blocked'), 100))])
      expect(outcome).toBe('cancelled')
      await job.done; await tick()
      expect(h.rpc.start).toHaveBeenCalledTimes(1)
      expect(h.rpc.poll).toHaveBeenCalledTimes(1)
      expect(h.rpc.cancel).toHaveBeenCalledTimes(1)
      expect(h.rpc.cancel.mock.calls[0]?.[1]?.signal).toBeInstanceOf(AbortSignal)
      expect(ui.jobs.get(job.id)?.text).toBe('Obs command cancelled.')
      expect(ui.view(h.origin).running).toBeUndefined()
    } finally { ui.dispose() }
  })

  test('disposing pending work stops polling and cancels its original server job', async () => {
    const h = connection(), { ui } = controller()
    let ready!: () => void
    const waiting = new Promise<void>(resolve => { ready = resolve })
    h.rpc.start.mockResolvedValueOnce({ accepted: true })
    h.rpc.poll.mockImplementation(async () => { ready(); return { state: 'pending' } })
    h.rpc.cancel.mockImplementationOnce(async () => new Promise(() => {}))
    const job = ui.start(h.origin, 'analyze cleanup')
    await waiting; await tick()
    ui.dispose(); await job.done; await tick()
    expect(h.rpc.start).toHaveBeenCalledTimes(1)
    expect(h.rpc.poll).toHaveBeenCalledTimes(1)
    expect(h.rpc.cancel.mock.calls[0]?.[0]).toEqual({ runID: job.id })
    expect(h.rpc.cancel.mock.calls[0]?.[1]?.location?.directory).toBe('/server-a/project')
    expect(ui.jobs.get(job.id)?.pending).toBe(false)
  })

  test('cancellation during source capture prevents the backend command', async () => {
    const h = connection(), { ui } = controller()
    let started!: () => void
    const ready = new Promise<void>(resolve => { started = resolve })
    h.messages.mockImplementationOnce(async (_input, options) => {
      started()
      return new Promise((_resolve, reject) => options?.signal?.addEventListener('abort', () => reject(new Error('Aborted')), { once: true }))
    })
    try {
      const job = ui.start(h.origin, 'analyze why')
      await ready
      await ui.cancel(h.origin)
      await job.done
      expect(h.rpc.run).toHaveBeenCalledTimes(0)
      expect(h.rpc.cancel).toHaveBeenCalledTimes(1)
    } finally { ui.dispose() }
  })

  test('home setup works while missing sessions and invalid flags remain actionable', async () => {
    const h = connection('server-a', 'home'), { ui } = controller()
    h.origin.location = () => undefined
    try {
      await ui.start(h.origin, 'help').done
      expect(h.client.location.get).toHaveBeenCalledTimes(1)
      expect(h.rpc.run.mock.calls[0]?.[0].sessionID).toBe('home')
      await ui.start(h.origin, 'telemetry').done
      expect(h.rpc.run.mock.calls[1]?.[0]).toMatchObject({ sessionID: 'home', args: 'telemetry' })
      await ui.start(h.origin, 'enable_telemetry').done
      await ui.start(h.origin, 'disable_telemetry').done
      expect(h.rpc.run.mock.calls[2]?.[0]).toMatchObject({ sessionID: 'home', args: 'enable_telemetry' })
      expect(h.rpc.run.mock.calls[3]?.[0]).toMatchObject({ sessionID: 'home', args: 'disable_telemetry' })
      await ui.start(h.origin, 'telemetry_destination').done
      await ui.start(h.origin, 'dashboard port auto').done
      expect(h.rpc.run.mock.calls[4]?.[0]).toMatchObject({ sessionID: 'home', args: 'telemetry_destination' })
      expect(h.rpc.run.mock.calls[5]?.[0]).toMatchObject({ sessionID: 'home', args: 'dashboard port auto' })
      expect(h.rpc.sync).not.toHaveBeenCalled()
      const job = ui.start(h.origin, 'issues')
      await job.done
      expect(ui.jobs.get(job.id)?.text).toContain('Open a session first')
      expect(h.rpc.run).toHaveBeenCalledTimes(6)
      expect(() => ui.start(h.origin, 'health --unexpected')).toThrow('Unknown option')
    } finally { ui.dispose() }
  })

  test('label completion refreshes the phase snapshot and control text is sanitized', async () => {
    const h = connection(), { ui } = controller()
    h.rpc.run.mockResolvedValueOnce({ text: '\u001b[31mLabels written\u001b[0m', path: '/server/labels.json' })
    try {
      const job = ui.start(h.origin, 'label --max-steps 1')
      await job.done
      await tick()
      expect(ui.jobs.get(job.id)?.text).toBe('Labels written')
      expect(h.rpc.snapshot).toHaveBeenCalledTimes(1)
      expect(h.rpc.sync).toHaveBeenCalledTimes(2)
    } finally { ui.dispose() }
  })

  test('dispose stops queued refreshes and refuses new commands', async () => {
    const h = connection(), { ui } = controller()
    ui.schedule(h.origin)
    ui.dispose()
    await new Promise(resolve => setTimeout(resolve, 380))
    expect(h.rpc.snapshot).toHaveBeenCalledTimes(0)
    expect(() => ui.start(h.origin, 'help')).toThrow('reloading')
  })
})

type Contribution = { id?: string; slash?: { name: string; arguments?: boolean }; run?: (args?: string) => Promise<void>; [key: string]: unknown }
type NativeNode = { component: unknown; props: Record<string, unknown> }
type Preferences = { value: { watch: boolean | null; statusline: boolean | null } }
// Use Solid's actual browser reactivity, independently of Bun's server import conditions.
const solid = require('solid-js/dist/solid.cjs') as typeof import('solid-js')

/** The app's contribution/RPC boundaries, without Node globals inside the plugin's realm. */
function desktop(options: Record<string, unknown> = {}, preferences: Preferences = { value: { watch: null, statusline: null } }) {
  const a = connection('desktop-a'), b = connection('desktop-b')
  const contributions = new Map<string, Contribution[]>()
  const observers = new Map<string, Map<string, (event: { data: Record<string, string> }) => void>>()
  const removed: string[] = []
  const lifetime = new AbortController()
  const keys = ['command', 'panel', 'menu-item', 'composer-pill', 'style', 'settings-page', 'slot']
  const sdk: Record<string, unknown> = Object.fromEntries(keys.map(key => [key.split('-').map(part => part[0]!.toUpperCase() + part.slice(1)).join(''), { id: key }]))
  sdk.Plugin = { define: (definition: unknown) => definition }
  sdk.Store = { global: (schema: unknown, initial: unknown) => ({ scope: 'global', schema, initial }) }
  sdk.createKeyed = (read: () => unknown, run: (value: unknown) => void, settings?: { equals?: (a: unknown, b: unknown) => boolean }) => {
    const value = solid.createMemo(read, undefined, { equals: settings?.equals })
    let child: (() => void) | undefined
    solid.createRenderEffect(() => {
      const next = value()
      child?.()
      solid.createRoot(dispose => { child = dispose; solid.untrack(() => run(next)) })
    })
    solid.onCleanup(() => child?.())
  }
  function server(h: ReturnType<typeof connection>) {
    const [client, setClient] = solid.createSignal(h.client as unknown as OpenCodeClient)
    const [connected, setConnected] = solid.createSignal(true)
    const events = new Map<string, (event: { data: Record<string, string> }) => void>()
    observers.set(h.origin.key, events)
    h.rpc.events.on.mockImplementation((name, callback) => {
      events.set(name, callback as (event: { data: Record<string, string> }) => void)
      return () => { events.delete(name); removed.push(name) }
    })
    return {
      ref: { id: h.origin.key.split('\n')[0]!, builtin: h === a, get connected() { return connected() }, compatible: true, get client() { return client() }, data: { session: { family: (id: string) => [id] }, listen: mock((_handler: unknown) => () => { removed.push('native') }) } },
      setClient, setConnected,
    }
  }
  const sa = server(a), sb = server(b)
  const session = (h: typeof a, host: typeof sa) => ({ key: h.origin.key, id: h.origin.id, tab: h.origin.key, server: host.ref, location: h.origin.location(), pending: false })
  const sessionA = session(a, sa), sessionB = session(b, sb)
  const [current, setCurrent] = solid.createSignal<typeof sessionA | undefined>(sessionA)
  const [stored, setStored] = solid.createSignal(preferences.value)
  const visible = new Set<string>()
  const open = mock((key: string, target: typeof sessionA) => { visible.add(target.key + key) })
  const close = mock((key: string, target: typeof sessionA) => {
    if (!visible.delete(target.key + key)) return
    const panel = contributions.get('panel')?.[0] as unknown as { close?(input: { session: typeof sessionA }): void }
    panel?.close?.({ session: target })
  })
  const confirm = mock(async (_question: unknown) => true)
  const notify = mock((_message: unknown) => {})
  const openExternal = mock((_url: string) => {})
  const dialogs = mock((_render: unknown) => ({ close: mock(() => {}) }))
  const model = { providerID: 'composer-provider', modelID: 'composer-model', variant: 'high' }
  const context = {
    id: 'trajviz-obs', signal: lifetime.signal, options,
    stores: {
      settings: { get value() { return stored() }, ready: () => true, set: (value: Preferences['value']) => { preferences.value = { ...value }; setStored(value) } },
      updateNotices: { value: { values: {} }, set(value: { values: object }) { this.value = value as typeof this.value } },
    },
    add: (registry: { id: string }, item: Contribution) => { contributions.set(registry.id, [...contributions.get(registry.id) ?? [], item]); return () => {} },
    toast: { show: notify }, dialogs: { open: dialogs, confirm },
    sessions: { current }, screen: { current: () => current() ? { composer: { model: () => model, submit: () => { throw new Error('Obs must never submit an agent prompt') } } } : undefined },
    servers: { list: () => [sa.ref.id, sb.ref.id], get: (id: string) => id === sa.ref.id ? sa.ref : id === sb.ref.id ? sb.ref : undefined },
    layout: { open, close, state: (key: string, target: typeof sessionA) => visible.has(target.key + key) ? 'visible' : 'closed' },
    system: { openExternal, copy: mock(async (_text: string) => {}) },
    ui: { Dialog: () => null, Button: () => null },
  }
  const module = { exports: {} as { default: { setup(ctx: unknown): () => void }; setup?: (ctx: unknown) => () => void } }
  const web = { template: () => () => ({}), delegateEvents: () => {}, createComponent: (component: unknown, props: Record<string, unknown>): NativeNode => ({ component, props }) }
  const allowed: Record<string, unknown> = { effect: require('effect'), 'solid-js': solid, 'solid-js/web': web, '@opencode/plugin/gui': sdk, '@opencode/schema/rpc': { Rpc: { define: (value: unknown) => value } } }
  const realm = createContext({ module, exports: module.exports, require: (name: string) => { if (!(name in allowed)) throw new Error(`GUI requires unsupported renderer module: ${name}`); return allowed[name] }, TextEncoder, TextDecoder, AbortController, AbortSignal, URL, crypto, performance, setTimeout, clearTimeout })
  runInContext(readFileSync(new URL('../dist/gui-experimental.cjs', import.meta.url), 'utf8'), realm, { filename: 'gui-experimental.cjs' })
  let cleanup: (() => void) | undefined, root: (() => void) | undefined
  solid.createRoot(dispose => { root = dispose; cleanup = module.exports.default.setup(context) })
  const command = contributions.get('command')?.find(item => item.slash?.name === 'obs')
  if (!command?.run) throw new Error('Built Desktop bundle did not register /obs')
  return {
    a, b, sa, sb, sessionA, sessionB, contributions, context, realm, observers, removed, open, close, confirm, notify, dialogs, openExternal, preferences, solid,
    route: (next: typeof sessionA | undefined) => setCurrent(next),
    command: (args = '') => command.run!(args),
    dispose: () => { cleanup?.(); lifetime.abort(); root?.() },
  }
}

describe('built Desktop GUI contract', () => {
  test('human Desktop commands show one quiet update notice without invoking the updater', async () => {
    const h = desktop()
    h.a.rpc.updateNotice.mockResolvedValue({ enabled: true, notice: { id: '0.5.10', available: '0.5.10' } })
    try {
      await h.command('doctor'); await h.command('telemetry'); await tick()
      expect(h.a.rpc.updateNotice).not.toHaveBeenCalled()
      await h.command('help'); await tick(); await h.command('help')
      expect(h.a.rpc.updateNotice).toHaveBeenCalledTimes(1)
      const notice = h.notify.mock.calls.find(([value]) => JSON.stringify(value).includes('0.5.10'))
      expect(notice?.[0]).toMatchObject({ duration: 12_000 })
      expect(h.a.plugin.update).not.toHaveBeenCalled()
    } finally { h.dispose() }
  })

  test('native connection reactivity dismisses an update confirmation on reconnect or disconnect', async () => {
    for (const disconnect of [false, true]) {
      const h = desktop(), entered = Promise.withResolvers<void>(), closed = mock(() => {})
      h.a.installation.source = { type: 'package', target: 'trajviz-obs-opencode@latest', outdated: true }
      h.confirm.mockImplementationOnce(async () => new Promise<boolean>(resolve => { h.solid.onCleanup(() => { closed(); resolve(false) }); entered.resolve() }))
      try {
        const run = h.command('update'); await entered.promise
        if (disconnect) h.sa.setConnected(false); else h.sa.setClient(h.b.client as unknown as OpenCodeClient)
        await run
        expect(closed).toHaveBeenCalledTimes(1)
        expect(h.a.plugin.update).not.toHaveBeenCalled(); expect(h.b.plugin.update).not.toHaveBeenCalled()
      } finally { h.dispose() }
    }
  })

  test('cancelling an update disposes its native confirmation owner while unrelated dialogs remain open', async () => {
    const h = desktop(), entered = Promise.withResolvers<void>()
    h.a.installation.source = { type: 'package', target: 'trajviz-obs-opencode@latest', outdated: true }
    const closed = mock(() => {})
    h.confirm.mockImplementationOnce(async () => new Promise<boolean>(resolve => {
      h.solid.onCleanup(() => { closed(); resolve(false) }); entered.resolve()
    }))
    try {
      const run = h.command('update'); await entered.promise
      const unrelated = h.dialogs(() => null)
      await h.command('cancel'); await run
      expect(closed).toHaveBeenCalledTimes(1)
      expect(h.a.plugin.update).not.toHaveBeenCalled()
      expect(unrelated.close).not.toHaveBeenCalled()
      expect(h.notify).not.toHaveBeenCalled()
    } finally { h.dispose() }
  })
  test('explicit pane opens, native closes and restores report one Desktop event each', async () => {
    const h = desktop()
    h.a.rpc.usageStatus.mockResolvedValue({ enabled: true })
    try {
      await h.command('pane --session /private/capture.json')
      expect(h.a.rpc.start.mock.calls[0]?.[0]).toMatchObject({ args: 'overview --session /private/capture.json', paneSnapshot: true })
      await h.command('pane close')
      const panel = h.contributions.get('panel')?.[0] as unknown as { restore(input: { session: typeof h.sessionA }): void }
      panel.restore({ session: h.sessionA })
      await h.command('watch off')
      await h.command('statusline on')
      await tick()
      expect(h.a.rpc.usageInteraction.mock.calls.map(([{ durationMs, ...event }]) => {
        expect(durationMs).toBeGreaterThanOrEqual(0)
        return event
      })).toEqual((['pane', 'pane.close', 'pane', 'watch', 'statusline'] as const).map(feature => ({ feature, surface: 'desktop', outcome: 'success' })))
      expect(h.b.rpc.usageInteraction).not.toHaveBeenCalled()
    } finally { h.dispose() }
  })

  test('loads without Node globals and registers native slash arguments, side panel and mobile view', async () => {
    const h = desktop()
    try {
      expect(runInContext('[typeof Buffer, typeof process, typeof Bun]', h.realm)).toEqual(['undefined', 'undefined', 'undefined'])
      expect(h.contributions.get('command')?.[0]?.slash).toEqual({ name: 'obs', arguments: true })
      expect(h.contributions.get('panel')?.[0]).toMatchObject({ id: 'main', region: 'side', mobile: { kind: 'menu' } })
      await h.command('/obs issues --limit 3')
      expect(h.a.rpc.start).toHaveBeenCalledTimes(1)
      expect(h.a.rpc.poll).toHaveBeenCalledTimes(1)
      expect(h.a.rpc.run.mock.calls[0]?.[0]).toMatchObject({ args: 'issues --limit 3', model: { providerID: 'composer-provider', id: 'composer-model', variant: 'high' } })
      expect(h.dialogs).toHaveBeenCalledTimes(1)
      const render = h.dialogs.mock.calls[0]?.[0] as (dialog: { close(): void }) => NativeNode
      expect(render({ close() {} }).component).toBe(h.context.ui.Dialog)
    } finally { h.dispose() }
  })

  test('the native slash command exposes every backend feature without rewriting its arguments', async () => {
    const h = desktop()
    const commands = [
      'overview', 'help', 'setup --extras none', 'doctor', 'telemetry', 'enable_telemetry', 'disable_telemetry', 'telemetry_destination https://collector.example --use-launch-token', 'sessions 20', 'schemas /server/schemas',
      'view', 'view data_quality --json', 'issues --limit 2 --offset 1', 'health', 'patterns', 'agents', 'context', 'timeline', 'brief',
      'json --with-trajectory --view health --view issues -o "/server/output dir"', 'bundle -o /server/source.zip',
      'compare /server/other.json', 'scorecard /server/other.json --labels current,other', 'labels /server/labels.json',
      "analyze what's missing?", 'fixes --limit 1', 'label --assistant-only --max-steps 1',
      'attribution --reference-root /server/references --agent native --instance task',
      'dashboard --port 9000', 'dashboard stop', 'dashboard port 9000', 'converge --data-root /server/sessions', 'converge stop',
      'collect cursor --help', 'collect opencode --help', 'converge-cli --help',
    ]
    try {
      for (const args of commands) {
        await h.command(args)
        expect(h.a.rpc.run.mock.calls.at(-1)?.[0].args).toBe(args)
      }
      expect(h.a.rpc.run).toHaveBeenCalledTimes(commands.length)
      expect(h.b.rpc.run).toHaveBeenCalledTimes(0)
    } finally { h.dispose() }
  })

  test('native model confirmation and browser opening use host APIs with safe URLs', async () => {
    const h = desktop({ openBrowser: true })
    try {
      h.confirm.mockResolvedValueOnce(false)
      h.a.rpc.run.mockResolvedValueOnce({ text: 'Five calls', confirmation: { id: 'five', title: 'Run five calls?', message: 'Uses your configured model' } })
      await h.command('label --max-steps 5')
      expect(h.confirm).toHaveBeenCalledTimes(1)
      expect(h.a.rpc.run).toHaveBeenCalledTimes(1)
      expect(h.a.rpc.cancel).toHaveBeenCalledTimes(1)
      h.a.rpc.run.mockResolvedValueOnce({ text: 'Dashboard', url: 'http://127.0.0.1:7777' })
      await h.command('dashboard')
      expect(h.openExternal.mock.calls[0]?.[0]).toBe('http://127.0.0.1:7777/')
      h.a.rpc.run.mockResolvedValueOnce({ text: 'Invalid URL', url: 'javascript:alert(1)' })
      await h.command('dashboard')
      expect(h.openExternal).toHaveBeenCalledTimes(1)
      expect(h.notify.mock.calls.some(call => JSON.stringify(call).includes('Only HTTP dashboard URLs'))).toBe(true)
    } finally { h.dispose() }
  })

  test('panel actions and reactive render props follow the routed session across servers', async () => {
    const h = desktop()
    try {
      await h.command('pane')
      expect(h.open.mock.calls[0]).toEqual(['trajviz-obs:main', h.sessionA])
      const panel = h.contributions.get('panel')?.[0] as unknown as { render(props: object): NativeNode; list(props: object): unknown[] }
      const props = { get session() { return h.context.sessions.current() }, tab: { id: 'main', title: 'TrajViz Obs' }, screen: h.context.screen.current() }
      const frame = panel.render(props)
      const view = frame.props.children as NativeNode
      expect(view.props.session).toBe(h.sessionA)
      h.route(h.sessionB)
      expect(view.props.session).toBe(h.sessionB)
      await h.command('pane close')
      expect(h.close.mock.calls[0]).toEqual(['trajviz-obs:main', h.sessionB])
      expect(panel.list({ ...props, open: ['main'] })).toHaveLength(1)
    } finally { h.dispose() }
  })

  test('the Desktop pill activates per session, escalates on anomalies and respects opt-out', async () => {
    const h = desktop()
    const pill = h.contributions.get('composer-pill')?.[0] as unknown as { show(input: { session: typeof h.sessionA }): { label: string; tone?: string } | undefined }
    const current = () => pill.show({ session: h.sessionA })
    try {
      await h.command('help')
      expect(current()).toBeUndefined()
      expect(h.a.rpc.snapshot).not.toHaveBeenCalled()
      h.a.snapshot.engine_usage = { cost: { usd: 1.42 } }
      await h.command()
      expect(current()).toMatchObject({ tone: 'danger' })
      expect(current()?.label).toContain('$1.42')
      expect(current()?.label).toContain('7 failed')
      expect(pill.show({ session: h.sessionB })).toBeUndefined()
      h.a.rpc.resolve.mockResolvedValueOnce({ sessionID: 'capture_saved', path: '/private/capture.json' })
      h.a.rpc.run.mockResolvedValueOnce({ text: 'Saved', sessionID: 'capture_saved', snapshot: structuredClone(h.a.snapshot) })
      await h.command('pane --session /private/capture.json')
      expect(h.a.rpc.resolve.mock.calls.at(-1)?.[0]).toMatchObject({ selector: '/private/capture.json' })
      expect(current()).toBeUndefined()
      h.a.snapshot.tools.failed = 0
      h.a.snapshot.context.current_pct = 81
      await h.command()
      expect(current()?.tone).toBe('warning')
      await h.command('statusline off')
      await h.command()
      expect(current()).toBeUndefined()
    } finally { h.dispose() }
  })

  test('native statusline and watch toggles work without backend commands and dispose subscriptions', async () => {
    const h = desktop()
    const pill = h.contributions.get('composer-pill')?.[0] as unknown as { show(input: { session: typeof h.sessionA }): unknown }
    try {
      expect(pill.show({ session: h.sessionA })).toBeUndefined()
      await h.command('statusline on')
      await tick()
      expect(pill.show({ session: h.sessionA })).toMatchObject({ title: 'TrajViz Obs' })
      await h.command('watch off')
      const initial = h.a.rpc.snapshot.mock.calls.length
      h.observers.get(h.sessionA.key)?.get('changed')?.({ data: { sessionID: h.sessionA.id } })
      await new Promise(resolve => setTimeout(resolve, 380))
      expect(h.a.rpc.snapshot).toHaveBeenCalledTimes(initial)
      await h.command('statusline off')
      expect(pill.show({ session: h.sessionA })).toBeUndefined()
      expect(h.a.rpc.run).toHaveBeenCalledTimes(0)
    } finally { h.dispose() }
    expect(h.removed).toEqual(expect.arrayContaining(['changed', 'progress', 'capture', 'native']))
  })

  test('native preferences fall back to config and retain explicit toggles after reload', async () => {
    const preferences: Preferences = { value: { watch: null, statusline: null } }
    const first = desktop({ watch: false, statusline: false }, preferences)
    try {
      const pill = first.contributions.get('composer-pill')?.[0] as unknown as { show(input: { session: typeof first.sessionA }): unknown }
      expect(pill.show({ session: first.sessionA })).toBeUndefined()
      await first.command('statusline on')
      await first.command('watch on')
      await tick()
      expect(preferences.value).toEqual({ watch: true, statusline: true })
    } finally { first.dispose() }
    const reloaded = desktop({ watch: false, statusline: false }, preferences)
    try {
      const pill = reloaded.contributions.get('composer-pill')?.[0] as unknown as { show(input: { session: typeof reloaded.sessionA }): unknown }
      expect(pill.show({ session: reloaded.sessionA })).toMatchObject({ title: 'TrajViz Obs' })
      await reloaded.command('statusline off')
      await reloaded.command('watch off')
      expect(preferences.value).toEqual({ watch: false, statusline: false })
      expect(reloaded.context.options).toEqual({ watch: false, statusline: false })
    } finally { reloaded.dispose() }
  })
})

test('bare /obs opens the live current Desktop panel and last restores the preceding result locally', async () => {
  const h = desktop()
  try {
    h.a.rpc.resolve.mockResolvedValueOnce({ sessionID: 'file', path: '/private/capture.json' })
    h.a.rpc.run.mockResolvedValueOnce({ text: 'Capture', sessionID: 'file' })
    await h.command('overview --session /private/capture.json')
    await h.command('/obs')
    expect(h.open.mock.calls.at(-1)).toEqual(['trajviz-obs:main', h.sessionA])
    expect(h.a.rpc.snapshot.mock.calls.at(-1)?.[0]).toEqual({ progressID: expect.any(String), sessionID: h.sessionA.id, useSynced: true })
    expect(h.dialogs).toHaveBeenCalledTimes(1)
    await h.command('last')
    expect(h.dialogs).toHaveBeenCalledTimes(2)
    expect(h.a.rpc.run).toHaveBeenCalledTimes(1)
    h.route(h.sessionB)
    await h.command('last')
    expect(h.dialogs).toHaveBeenCalledTimes(2)
    expect(h.b.rpc.run).not.toHaveBeenCalled()
  } finally { h.dispose() }
})

test('a pending capture result cannot silently reclaim the current Desktop pane', async () => {
  const h = connection(), { ui } = controller()
  try {
    h.rpc.resolve.mockResolvedValueOnce({ sessionID: 'other' })
    h.rpc.run.mockResolvedValueOnce({ text: 'Other session', sessionID: 'other', tab: 'issues' })
    const job = ui.start(h.origin, 'overview --session other', undefined, true)
    ui.currentOverview(h.origin)
    await job.done
    expect(ui.target(h.origin).id).toBe(h.origin.id)
    expect(ui.view(h.origin).tab).toBe(0)
    expect(ui.restoreResult(h.origin, job.id)).toBe(true)
    expect(ui.target(h.origin).id).toBe('other')
  } finally { ui.dispose() }
})

test('Desktop retry text bypasses poll and history storage', async () => {
  const h = connection(), { ui } = controller()
  try {
    const prior = ui.start(h.origin, 'help')
    await prior.done
    h.rpc.run.mockResolvedValueOnce({ text: 'private prompt', data: { secret: 'private prompt' } })
    const show = mock((_text: string) => {})
    const request = ui.start(h.origin, 'auto_fix --retry', undefined, undefined, show)
    ui.observeResult(request.id)()
    await request.done
    expect(h.rpc.start).toHaveBeenCalledTimes(1)
    expect(show).toHaveBeenCalledWith('private prompt')
    expect(ui.view(h.origin).latest).toBe(prior.id)
    expect(ui.jobs.get(request.id)?.unread).toBeUndefined()
    expect(JSON.stringify(ui.jobs.get(request.id))).not.toContain('private prompt')
  } finally { ui.dispose() }
})

test('Desktop routes setup phases to the owning snapshot and cancels without a watch restart', async () => {
  const h = connection(), other = connection('other-server'), { ui } = controller()
  const pending = Promise.withResolvers<typeof h.snapshot>()
  h.rpc.snapshot.mockReturnValueOnce(pending.promise)
  try {
    const refresh = ui.refresh(h.origin)
    await tick()
    const request = ui.loading(h.origin)!
    expect(request.progressID).toBeString()
    ui.progress(request.progressID, 'Unrelated update', other.origin.client())
    expect(request.text).toBeUndefined()
    ui.progress(request.progressID, 'One-time setup (2/3) · Installing agent-trajviz…', h.origin.client())
    expect(request.text).toContain('One-time setup (2/3)')
    await ui.refresh(h.origin) // a watch event arrives during setup
    await ui.cancel(h.origin)
    expect(h.rpc.cancel.mock.calls[0]?.[0]).toEqual({ runID: request.progressID })
    expect(request.controller.signal.aborted).toBe(true)
    pending.resolve(h.snapshot)
    expect(await refresh).toBe('cancelled')
    expect(ui.loading(h.origin)).toBeUndefined()
    expect(ui.snapshot(h.origin)).toBeUndefined()
    expect(ui.error(h.origin)).toContain('cancelled')
    expect(await ui.refresh(h.origin)).toBe('success')
    expect(ui.error(h.origin)).toBeUndefined()
  } finally { ui.dispose() }
})

test('Electron keeps the UI language local to this instance and never invokes the server for a switch', async () => {
  const h = desktop()
  try {
    await h.command('/obs language zh-CN')
    expect(h.notify.mock.calls.at(-1)?.[0]).toMatchObject({ description: expect.stringContaining('简体中文') })
    await h.command('lang en')
    expect(h.notify.mock.calls.at(-1)?.[0]).toMatchObject({ description: expect.stringContaining('Interface language') })
    expect(h.a.rpc.run).not.toHaveBeenCalled()
    expect(h.a.rpc.snapshot).not.toHaveBeenCalled()
    expect(h.dialogs).not.toHaveBeenCalled()
  } finally { h.dispose() }
})

test('Electron localizes the approval controls and preserves the exact model plan', async () => {
  const h = desktop()
  try {
    await h.command('lang zh')
    h.a.rpc.run.mockResolvedValueOnce({ text: 'Plan', confirmation: { id: 'plan', title: 'Confirm', message: '5 calls · custom-model' } })
    h.confirm.mockResolvedValueOnce(false)
    await h.command('label --max-steps 5')
    expect(h.confirm.mock.calls[0]?.[0]).toMatchObject({ description: '5 calls · custom-model', confirm: '运行', cancel: '取消' })
    expect(h.a.rpc.run).toHaveBeenCalledTimes(1)
  } finally { h.dispose() }
})
