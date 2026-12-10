import { fileURLToPath } from 'node:url'
import { LocalCheckoutUpdater, type LocalUpdatePlan, type LocalUpdateResult } from '../../shared/local-update.js'
import manifest from '../package.json' with { type: 'json' }

type Dialog = { title: string; message: string; onConfirm: () => void }
type TuiCommand = { name: string; namespace: 'palette'; title: string; slashName: string; run: () => void }
type TuiApi = {
  client: {
    session: { status(input: { directory: string }, options: { signal: AbortSignal; throwOnError: true }): Promise<{ data?: Record<string, { type: string }> }> }
  }
  state: { path: { directory: string } }
  keymap: { registerLayer(layer: { commands: TuiCommand[] }): () => void }
  lifecycle: { onDispose(cleanup: () => void): void }
  ui: {
    toast(options: { message: string }): void
    dialog: { replace(render: () => unknown): void; clear(): void }
    DialogAlert(options: Dialog): unknown
    DialogConfirm(options: Dialog & { initialActive: 'cancel' }): unknown
  }
}

/** Native DevEco palette commands. The agent's obs tool only checks versions. */
export async function tui(api: TuiApi): Promise<void> {
  const lifetime = new AbortController()
  const updater = new LocalCheckoutUpdater({ adapter: 'deveco', entryURL: import.meta.url,
    workerSource: fileURLToPath(new URL('../../shared/local-update.ts', import.meta.url)) })
  let busy = false

  function show(title: string, message: string) {
    if (lifetime.signal.aborted) return
    api.ui.dialog.replace(() => api.ui.DialogAlert({ title, message, onConfirm: () => api.ui.dialog.clear() }))
  }

  async function idle() {
    const directory = api.state.path.directory
    if (!directory) throw new Error('Open a DevEco Code project before updating Obs.')
    const signal = AbortSignal.any([lifetime.signal, AbortSignal.timeout(5000)])
    const status = await api.client.session.status({ directory }, { signal, throwOnError: true })
    if (!status.data || typeof status.data !== 'object' || Array.isArray(status.data)) throw new Error('DevEco Code could not verify that the project is idle. Finish current work and try again.')
    if (Object.values(status.data).some(session => session?.type !== 'idle')) {
      throw new Error('Wait for running DevEco Code tasks to finish before updating Obs.')
    }
  }

  function perform(action: () => Promise<void>) {
    if (lifetime.signal.aborted) return
    if (busy) {
      api.ui.toast({ message: 'An Obs update check or build is already running.' })
      return
    }
    busy = true
    void action().catch(error => {
      show('TrajViz Obs update', error instanceof Error ? error.message : String(error))
    }).finally(() => { busy = false })
  }

  function confirm(plan: LocalUpdatePlan) {
    const message = [
      `Checkout: ${plan.root}`,
      `Revision: ${plan.current.slice(0, 12)} → ${plan.available.slice(0, 12)}`,
      `Version: ${plan.currentVersion} → ${plan.availableVersion}`,
      ...(plan.effectiveRemote === plan.remote ? [] : [`Source: ${plan.effectiveRemote}`]),
      '',
      'Finish work in sessions that share this checkout.',
      'Obs will fast-forward, install locked dependencies, and rebuild.',
      'Restart DevEco Code to load the update.',
    ].join('\n')
    api.ui.dialog.replace(() => api.ui.DialogConfirm({
      title: 'Update TrajViz Obs?',
      message,
      initialActive: 'cancel',
      onConfirm() {
        api.ui.dialog.clear()
        perform(async () => {
          await idle()
          api.ui.toast({ message: 'Updating and building TrajViz Obs…' })
          const result = await updater.apply(plan.token, { signal: lifetime.signal, beforeApply: idle })
          show('TrajViz Obs update', result.text)
        })
      },
    }))
  }

  function checkDetails(result: LocalUpdateResult): string {
    const loaded = `Loaded Obs TUI version: ${manifest.version}.`
    if (result.plan) return [
      loaded,
      `Installed: ${result.plan.currentVersion} · ${result.plan.current}`,
      `Available: ${result.plan.availableVersion} · ${result.plan.available}`,
      '',
      'Run /obs-update to review and apply the update.',
    ].join('\n')
    if (result.state === 'current' && result.installedVersion) return [
      loaded,
      `Installed Obs version: ${result.installedVersion}.`,
      'The checkout is current.',
      ...(result.restartRequired ? ['Restart DevEco Code to load the rebuilt plugin.']
        : result.installedVersion !== manifest.version ? ['Rebuild the DevEco adapter, then restart DevEco Code.'] : []),
    ].join('\n')
    return `${loaded}\n${result.text}`
  }

  function check(apply: boolean) {
    perform(async () => {
      const result = await updater.check(lifetime.signal)
      if (lifetime.signal.aborted) return
      if (apply && result.plan) {
        await idle()
        if (!lifetime.signal.aborted) confirm(result.plan)
      } else show('TrajViz Obs update check', checkDetails(result))
    })
  }

  const unregister = api.keymap.registerLayer({ commands: [
    { name: 'trajviz.obs.update', namespace: 'palette', title: 'TrajViz Obs: Update', slashName: 'obs-update', run: () => check(true) },
    { name: 'trajviz.obs.update-check', namespace: 'palette', title: 'TrajViz Obs: Check for updates', slashName: 'obs-update-check', run: () => check(false) },
  ] })
  api.lifecycle.onDispose(() => { lifetime.abort(); unregister() })
}

export default { id: 'trajviz-obs-tui', tui }
