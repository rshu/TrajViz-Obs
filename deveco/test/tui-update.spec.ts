import { afterEach, expect, spyOn, test } from 'bun:test'
import { LocalCheckoutUpdater, type LocalUpdatePlan, type LocalUpdateResult } from '../../shared/local-update.js'
import { tui } from '../src/tui.js'

type Api = Parameters<typeof tui>[0]
type Dialog = Parameters<Api['ui']['DialogConfirm']>[0]
const restores: (() => void)[] = []
afterEach(() => { restores.splice(0).reverse().forEach(restore => restore()) })

const plan: LocalUpdatePlan = {
  token: 'fixture-plan', root: '/fixture/checkout', branch: 'main', remote: 'https://github.com/rshu/TrajViz-Obs.git', effectiveRemote: 'https://github.com/rshu/TrajViz-Obs.git',
  current: 'a'.repeat(40), available: 'b'.repeat(40), version: '0.1.2', currentVersion: '0.1.2', availableVersion: '0.1.3',
  expiresAt: Date.now() + 300_000, steps: ['Fast-forward and build'],
}

async function until(check: () => boolean) {
  for (let attempt = 0; attempt < 100; attempt++) {
    if (check()) return
    await new Promise(resolve => setTimeout(resolve, 1))
  }
  expect(check()).toBe(true)
}

async function fixture(initial: unknown, result: LocalUpdateResult = { state: 'available', text: 'Fixture update', plan }) {
  const checked = spyOn(LocalCheckoutUpdater.prototype, 'check').mockResolvedValue(result)
  const applied = spyOn(LocalCheckoutUpdater.prototype, 'apply').mockResolvedValue({ state: 'updated', text: 'Fixture updated' })
  restores.push(() => checked.mockRestore(), () => applied.mockRestore())
  let status = initial, modal: Dialog | undefined, confirmations = 0, calls = 0
  const commands: Parameters<Api['keymap']['registerLayer']>[0]['commands'] = []
  const api = {
    client: { session: { status: async (input: { directory: string }, options: { signal: AbortSignal; throwOnError: boolean }) => {
      expect(input).toEqual({ directory: '/fixture/project' })
      expect(options.signal).toBeInstanceOf(AbortSignal); expect(options.throwOnError).toBe(true)
      calls++; return { data: status }
    } } },
    state: { path: { directory: '/fixture/project' } },
    keymap: { registerLayer: (layer: { commands: typeof commands }) => { commands.push(...layer.commands); return () => {} } },
    lifecycle: { onDispose: (dispose: () => void) => restores.push(dispose) },
    ui: { toast() {}, dialog: { replace: (render: () => unknown) => { render() }, clear: () => { modal = undefined } },
      DialogAlert: (dialog: Dialog) => { modal = dialog },
      DialogConfirm: (dialog: Dialog & { initialActive: string }) => { expect(dialog.initialActive).toBe('cancel'); confirmations++; modal = dialog },
    },
  } as unknown as Api
  await tui(api)
  return { run: (slash = 'obs-update') => commands.find(command => command.slashName === slash)!.run(),
    dialog: () => modal, confirmations: () => confirmations, calls: () => calls, status: (value: unknown) => { status = value }, applied }
}

test('native updates fail closed for malformed primitive and array idle responses', async () => {
  for (const status of [undefined, null, true, false, 123, 0, 'idle', [], ['idle']]) {
    const h = await fixture(status)
    h.run()
    await until(() => Boolean(h.dialog()))
    expect(h.dialog()!.message).toContain('could not verify that the project is idle')
    expect(h.confirmations()).toBe(0)
    expect(h.applied).not.toHaveBeenCalled()
    // Restore before the next independent native command registration.
    restores.splice(0).reverse().forEach(restore => restore())
  }
})

test('native updates reject busy or unrecognized session states before confirmation', async () => {
  for (const status of [{ session: { type: 'busy' } }, { session: { type: 'retry' } }, { session: null }, { session: true }]) {
    const h = await fixture(status)
    h.run()
    await until(() => Boolean(h.dialog()))
    expect(h.dialog()!.message).toContain('Wait for running DevEco Code tasks')
    expect(h.confirmations()).toBe(0)
    expect(h.applied).not.toHaveBeenCalled()
    restores.splice(0).reverse().forEach(restore => restore())
  }
})

test('a native confirmation rechecks idle status before dispatching the updater', async () => {
  const h = await fixture({ session: { type: 'idle' } })
  h.run()
  await until(() => h.confirmations() === 1)
  expect(h.applied).not.toHaveBeenCalled()
  h.status(true)
  h.dialog()!.onConfirm()
  await until(() => h.calls() === 2 && Boolean(h.dialog()))
  expect(h.dialog()!.message).toContain('could not verify that the project is idle')
  expect(h.applied).not.toHaveBeenCalled()
})

test('the final native pre-apply guard rejects activity that starts after confirmation', async () => {
  const h = await fixture({})
  let mutations = 0
  h.applied.mockImplementation(async (_token, options) => {
    h.status({ session: { type: 'busy' } })
    await options?.beforeApply?.()
    mutations++
    return { state: 'updated', text: 'Fixture updated' }
  })
  h.run()
  await until(() => h.confirmations() === 1)
  h.dialog()!.onConfirm()
  await until(() => h.calls() === 3 && Boolean(h.dialog()))
  expect(mutations).toBe(0)
  expect(h.dialog()!.message).toContain('Wait for running DevEco Code tasks')
})

test('current-checkout guidance distinguishes a built receipt from a stale shared-checkout build', async () => {
  for (const restartRequired of [false, true]) {
    const h = await fixture({}, { state: 'current', text: 'Current', installedVersion: '99.0.0', ...(restartRequired ? { restartRequired: true } : {}) })
    h.run('obs-update-check')
    await until(() => Boolean(h.dialog()))
    expect(h.dialog()!.message).toContain(restartRequired ? 'Restart DevEco Code to load the rebuilt plugin.' : 'Rebuild the DevEco adapter, then restart DevEco Code.')
    expect(h.calls()).toBe(0)
    expect(h.applied).not.toHaveBeenCalled()
    restores.splice(0).reverse().forEach(restore => restore())
  }
})
