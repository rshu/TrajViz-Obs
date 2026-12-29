import { fileURLToPath } from 'node:url'
import { CANCELLED } from '../../hooks/lib/display.js'
import { LocalCheckoutUpdater, type LocalUpdatePlan, type LocalUpdateResult } from '../../shared/local-update.js'
import { sectionRule } from '../../shared/tui-widgets.js'
import manifest from '../package.json' with { type: 'json' }
import { Backend } from './backend.js'
import { optionsSchema } from './options.js'
import { diagnose, doctor, terminalClient, TUI_HELP, type Diagnostic, type TuiSession } from './tui-session.js'

type Dialog = { title: string; message: string; onConfirm: () => void }
type TuiCommand = { name: string; namespace: 'palette'; title: string; slashName: string; run: () => void }
type TuiApi = {
  client: {
    session: TuiSession & { status(input: { directory: string }, options: { signal: AbortSignal; throwOnError: true }): Promise<{ data?: Record<string, { type: string }> }> }
  }
  state: { path: { directory: string } }
  route: { current: { name: string; params?: { sessionID?: string } } }
  event: { on(type: string, callback: () => void): () => void }
  keymap: { registerLayer(layer: { commands: TuiCommand[] }): () => void }
  lifecycle: { onDispose(cleanup: () => void): void }
  ui: {
    toast(options: { message: string; title?: string; duration?: number }): void
    dialog: { replace(render: () => unknown): void; clear(): void }
    DialogAlert(options: Dialog): unknown
    DialogConfirm(options: Dialog & { initialActive: 'cancel'; onCancel: () => void }): unknown
  }
}

/** Native palette commands run directly in the terminal, without submitting a chat prompt. */
export async function tui(api: TuiApi, config?: Record<string, unknown>): Promise<void> {
  const lifetime = new AbortController()
  const settings = optionsSchema.parse(config ?? {})
  let backend: Backend | undefined
  let inspection: AbortController | undefined
  const subscriptions: (() => void)[] = []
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

  function perform(action: () => Promise<void>, title = 'TrajViz Obs · Update') {
    if (lifetime.signal.aborted) return
    if (busy) {
      api.ui.toast({ title: 'TrajViz Obs', message: inspection ? 'Obs is busy. Use /obs-cancel to stop the inspection.' : 'An Obs update check or build is already running.' })
      return
    }
    busy = true
    void action().catch(error => {
      const text = Bun.stripANSI(error instanceof Error ? error.message : String(error))
        .replace(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, ' ').trim()
      show(title, text.startsWith('× ') ? text : `× ${text}`)
    }).finally(() => { busy = false })
  }

  function current() {
    const route = api.route.current
    return route.name === 'session' ? route.params?.sessionID : undefined
  }

  function ensureBackend(directory: string): Backend {
    if (!backend) {
      backend = new Backend(terminalClient(api.client.session, directory), directory, settings)
      for (const type of ['message.updated', 'message.removed', 'message.part.updated', 'message.part.removed', 'session.idle']) {
        subscriptions.push(api.event.on(type, () => backend?.changed()))
      }
    }
    return backend
  }

  function inspect(action: Diagnostic) {
    const title = action === 'obs' ? 'TrajViz Obs · Session'
      : action === 'obs-issues' ? 'TrajViz Obs · Issues'
      : action === 'obs-patterns' ? 'TrajViz Obs · Patterns'
      : 'TrajViz Obs · Dashboard'
    perform(async () => {
      const id = current(), directory = api.state.path.directory
      if (!id || !directory) return show(title, '! Open a session and complete a response first.')
      const host = ensureBackend(directory)
      if (host.directory !== directory) return show(title, '! The project changed. Reopen DevEco Code in this project.')
      const controller = new AbortController()
      inspection = controller
      const signal = AbortSignal.any([lifetime.signal, controller.signal])
      const visible = () => !signal.aborted && current() === id && api.state.path.directory === directory
      const progress = (message: string, duration = 6500) => {
        if (visible()) api.ui.toast({ title: 'TrajViz Obs', message: '⏳ ' + message, duration })
      }
      try {
        if (action === 'obs-dashboard') progress('Opening the dashboard…', 4500)
        else if (action !== 'obs-dashboard-stop') progress('Inspecting session…', 2500)
        const message = await host.runtime.withSetupProgress(msg => progress(msg, 6500), () => diagnose(host, id, action, signal))
        if (visible()) show(title, message)
      } catch (error) {
        if (visible()) throw error
      } finally { inspection = undefined }
    }, title)
  }

  function checkDoctor() {
    perform(async () => {
      const directory = api.state.path.directory || process.cwd()
      const host = api.state.path.directory ? ensureBackend(directory) : (backend ?? new Backend(terminalClient(api.client.session, directory), directory, settings))
      const controller = new AbortController()
      inspection = controller
      const signal = AbortSignal.any([lifetime.signal, controller.signal])
      api.ui.toast({ title: 'TrajViz Obs', message: '⏳ Checking runtime…', duration: 2500 })
      try {
        const message = await doctor(host, signal)
        if (!signal.aborted) show('TrajViz Obs · Doctor', message)
      } catch (error) {
        if (!signal.aborted) throw error
      } finally {
        if (host !== backend) void host.close()
        inspection = undefined
      }
    }, 'TrajViz Obs · Doctor')
  }

  function confirm(plan: LocalUpdatePlan) {
    const message = [
      sectionRule('Update plan', 54),
      `Checkout   ${plan.root}`,
      `Revision   ${plan.current.slice(0, 12)} → ${plan.available.slice(0, 12)}`,
      `Version    ${plan.currentVersion} → ${plan.availableVersion}`,
      ...(plan.effectiveRemote === plan.remote ? [] : [`Source     ${plan.effectiveRemote}`]),
      '',
      sectionRule('Before applying', 54),
      'Finish work in sessions that share this checkout.',
      'Obs will pull, install locked deps, and rebuild.',
      'Restart DevEco Code to load the update.',
    ].join('\n')
    api.ui.dialog.replace(() => api.ui.DialogConfirm({
      title: 'Update TrajViz Obs?',
      message,
      initialActive: 'cancel',
      onCancel() {
        api.ui.dialog.clear()
        api.ui.toast({ title: 'TrajViz Obs', message: CANCELLED, duration: 2500 })
      },
      onConfirm() {
        api.ui.dialog.clear()
        perform(async () => {
          await idle()
          api.ui.toast({ title: 'TrajViz Obs', message: '⏳ Updating and building TrajViz Obs…' })
          const result = await updater.apply(plan.token, { signal: lifetime.signal, beforeApply: idle })
          show('TrajViz Obs · Update', result.text)
        })
      },
    }))
  }

  function checkDetails(result: LocalUpdateResult): string {
    const loaded = `Loaded Obs TUI version: ${manifest.version}.`
    if (result.plan) return [
      sectionRule('Update available', 54),
      ...(result.plan.currentVersion !== manifest.version ? [loaded] : []),
      `Installed  ${result.plan.currentVersion} · ${result.plan.current.slice(0, 12)}`,
      `Available  ${result.plan.availableVersion} · ${result.plan.available.slice(0, 12)}`,
      '',
      'Next: /obs-update to review the update.',
    ].join('\n')
    if (result.state === 'current' && result.installedVersion) return [
      sectionRule('Up to date', 54),
      ...(result.installedVersion !== manifest.version ? [loaded] : []),
      `✓ Installed Obs version: ${result.installedVersion}.`,
      'The checkout is current.',
      ...(result.restartRequired ? ['Restart DevEco Code to load the rebuilt plugin.']
        : result.installedVersion !== manifest.version ? ['Rebuild the DevEco adapter, then restart DevEco Code.'] : []),
    ].join('\n')
    return `${loaded}\n${result.text}`
  }

  function check(apply: boolean) {
    perform(async () => {
      api.ui.toast({ title: 'TrajViz Obs', message: '⏳ Checking for updates…', duration: 4000 })
      const result = await updater.check(lifetime.signal)
      if (lifetime.signal.aborted) return
      if (apply && result.plan) {
        await idle()
        if (!lifetime.signal.aborted) confirm(result.plan)
      } else show('TrajViz Obs · Update check', checkDetails(result))
    })
  }

  const unregister = api.keymap.registerLayer({ commands: [
    { name: 'trajviz.obs', namespace: 'palette', title: 'TrajViz Obs: Session overview', slashName: 'obs', run: () => inspect('obs') },
    { name: 'trajviz.obs.issues', namespace: 'palette', title: 'TrajViz Obs: Session issues', slashName: 'obs-issues', run: () => inspect('obs-issues') },
    { name: 'trajviz.obs.patterns', namespace: 'palette', title: 'TrajViz Obs: Session patterns', slashName: 'obs-patterns', run: () => inspect('obs-patterns') },
    { name: 'trajviz.obs.dashboard', namespace: 'palette', title: 'TrajViz Obs: Open dashboard', slashName: 'obs-dashboard', run: () => inspect('obs-dashboard') },
    { name: 'trajviz.obs.dashboard-stop', namespace: 'palette', title: 'TrajViz Obs: Stop dashboard', slashName: 'obs-dashboard-stop', run: () => inspect('obs-dashboard-stop') },
    { name: 'trajviz.obs.doctor', namespace: 'palette', title: 'TrajViz Obs: Runtime health', slashName: 'obs-doctor', run: () => checkDoctor() },
    { name: 'trajviz.obs.help', namespace: 'palette', title: 'TrajViz Obs: Help', slashName: 'obs-help', run: () => show('TrajViz Obs · Help', TUI_HELP) },
    { name: 'trajviz.obs.cancel', namespace: 'palette', title: 'TrajViz Obs: Cancel inspection', slashName: 'obs-cancel', run: () => {
      api.ui.toast({ title: 'TrajViz Obs', message: inspection ? 'Cancelling Obs inspection…' : busy ? 'An Obs update cannot be cancelled here.' : 'No Obs inspection is running.' })
      inspection?.abort()
    } },
    { name: 'trajviz.obs.update', namespace: 'palette', title: 'TrajViz Obs: Update', slashName: 'obs-update', run: () => check(true) },
    { name: 'trajviz.obs.update-check', namespace: 'palette', title: 'TrajViz Obs: Check for updates', slashName: 'obs-update-check', run: () => check(false) },
  ] })
  api.lifecycle.onDispose(() => {
    lifetime.abort(); unregister()
    for (const unsubscribe of subscriptions) unsubscribe()
    return backend?.close()
  })
}

export default { id: 'trajviz-obs-tui', tui }
