import { helpText, tr, type Language } from '../../shared/language.js'
import { fileURLToPath } from 'node:url'
import { CANCELLED } from '../../hooks/lib/display.js'
import { LocalCheckoutUpdater, type LocalUpdatePlan, type LocalUpdateResult } from '../../shared/local-update.js'
import { cellWidth, clipCells, sectionRule } from '../../shared/tui-widgets.js'
import manifest from '../package.json' with { type: 'json' }
import { Backend } from './backend.js'
import { optionsSchema } from './options.js'
import { diagnose, doctor, terminalClient, TUI_HELP, type Diagnostic, type TuiSession } from './tui-session.js'

type Dialog = { title: string; message: string; onConfirm: () => void }
type TuiCommand = { name: string; namespace: 'palette'; title: string; slashName: string; run: () => void }
type TuiApi = {
  renderer?: { readonly width: number }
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
  let language: Language = 'en'

  // DevEco's alert is capped at 60 cells with three cells of padding per side.
  const dialogWidth = () => Math.max(1, Math.min(60, api.renderer?.width || process.stdout.columns || 60) - 6)
  const isAscii = () => process.env.TERM === 'dumb'
  const cleanLine = (value: string) => Bun.stripANSI(value).replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, ' ').replace(/\s+/g, ' ').trim()

  // The native dialog cannot scroll. Shorten the label before the command
  // so users can still find all eleven commands in a narrow terminal.
  function help() {
    const width = dialogWidth()
    const ascii = isAscii()
    return helpText(language, TUI_HELP).split('\n').map(line => {
      if (cellWidth(line) <= width) return line
      if (!line.startsWith('/')) return clipCells(language === 'zh-CN' ? 'Esc 关闭' : 'Esc to close', width, ascii)
      const [command = '', label] = line.split(/ {2,}/)
      const room = width - command.length - 1
      return room < 4 || !label ? clipCells(command, width, ascii) : command + ' ' + clipCells(label, room, ascii)
    }).join('\n')
  }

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
      const message = language === 'zh-CN'
        ? inspection ? '正在检查。运行 /obs-cancel 可取消检查。' : '正在检查或安装更新。'
        : inspection ? 'Obs is busy. Use /obs-cancel to stop the inspection.' : 'An Obs update check or build is already running.'
      api.ui.toast({ title: 'TrajViz Obs', message })
      return
    }
    busy = true
    void action().catch(error => {
      const ascii = isAscii()
      const mark = ascii ? 'x ' : '× '
      const text = Bun.stripANSI(error instanceof Error ? error.message : String(error))
        .replace(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, ' ').trim()
      show(title, text.startsWith(mark) || text.startsWith('× ') ? text : `${mark}${text}`)
    }).finally(() => {
      busy = false
      if (inspection?.signal.aborted && !lifetime.signal.aborted) {
        api.ui.toast({ title: 'TrajViz Obs', message: language === 'zh-CN' ? '已取消检查。' : 'Inspection cancelled.', duration: 2500 })
      }
      inspection = undefined
    })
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
    const title = 'TrajViz Obs · ' + tr(language, action === 'obs' ? 'Session'
      : action === 'obs-issues' ? 'Issues' : action === 'obs-patterns' ? 'Patterns' : 'Dashboard')
    perform(async () => {
      const id = current(), directory = api.state.path.directory
      if (!id || !directory) return show(title, language === 'zh-CN' ? '! 请先打开会话，等待助手完成一次回复。' : '! Open a session and complete a response first.')
      const host = ensureBackend(directory)
      if (host.directory !== directory) return show(title, language === 'zh-CN' ? '! 项目已切换，请在此项目中重新打开 DevEco Code。' : '! The project changed. Reopen DevEco Code in this project.')
      const controller = new AbortController()
      inspection = controller
      const signal = AbortSignal.any([lifetime.signal, controller.signal])
      const visible = () => !signal.aborted && current() === id && api.state.path.directory === directory
      const progress = (message: string, duration = 6500) => {
        if (visible()) api.ui.toast({ title: 'TrajViz Obs', message: (isAscii() ? '... ' : '⏳ ') + tr(language, message), duration })
      }
      try {
        if (action === 'obs-dashboard') progress('Opening the dashboard…', 4500)
        else if (action !== 'obs-dashboard-stop') progress('Inspecting session…', 2500)
        const message = await host.runtime.withSetupProgress(msg => progress(msg, 6500), () => diagnose(host, id, action, signal, dialogWidth(), language))
        if (visible()) show(title, message)
      } catch (error) {
        if (visible()) throw error
      }
    }, title)
  }

  function checkDoctor() {
    const title = 'TrajViz Obs · ' + tr(language, 'Doctor')
    perform(async () => {
      const directory = api.state.path.directory || process.cwd()
      const host = api.state.path.directory ? ensureBackend(directory) : (backend ?? new Backend(terminalClient(api.client.session, directory), directory, settings))
      const controller = new AbortController()
      inspection = controller
      const signal = AbortSignal.any([lifetime.signal, controller.signal])
      api.ui.toast({ title: 'TrajViz Obs', message: (isAscii() ? '... ' : '⏳ ') + tr(language, 'Checking the TrajViz runtime…'), duration: 2500 })
      try {
        const message = await doctor(host, signal, dialogWidth())
        if (!signal.aborted) show(title, message)
      } catch (error) {
        if (!signal.aborted) throw error
      } finally {
        if (host !== backend) void host.close()
      }
    }, title)
  }

  function confirm(plan: LocalUpdatePlan) {
    const width = dialogWidth()
    const ascii = isAscii()
    const arrow = ascii ? '->' : '→'
    const zh = language === 'zh-CN'
    const message = [
      sectionRule(tr(language, 'Update plan'), width, '', ascii),
      clipCells(`${zh ? '目录      ' : 'Checkout   '}${cleanLine(plan.root)}`, width, ascii),
      clipCells(`${zh ? '提交      ' : 'Revision   '}${plan.current.slice(0, 12)} ${arrow} ${plan.available.slice(0, 12)}`, width, ascii),
      clipCells(`${zh ? '版本      ' : 'Version    '}${cleanLine(plan.currentVersion)} ${arrow} ${cleanLine(plan.availableVersion)}`, width, ascii),
      ...(plan.effectiveRemote === plan.remote ? [] : [clipCells(`${zh ? '来源      ' : 'Source     '}${cleanLine(plan.effectiveRemote)}`, width, ascii)]),
      '',
      sectionRule(tr(language, 'Before applying'), width, '', ascii),
      clipCells(tr(language, 'Finish work in sessions that share this checkout.'), width, ascii),
      clipCells(tr(language, 'Obs will pull, install locked deps, and rebuild.'), width, ascii),
      clipCells(tr(language, 'Restart DevEco Code to load the update.'), width, ascii),
    ].join('\n')
    api.ui.dialog.replace(() => api.ui.DialogConfirm({
      title: tr(language, 'Update TrajViz Obs?'),
      message,
      initialActive: 'cancel',
      onCancel() {
        api.ui.dialog.clear()
        api.ui.toast({ title: 'TrajViz Obs', message: tr(language, CANCELLED), duration: 2500 })
      },
      onConfirm() {
        api.ui.dialog.clear()
        perform(async () => {
          await idle()
          api.ui.toast({ title: 'TrajViz Obs', message: (isAscii() ? '... ' : '⏳ ') + tr(language, 'Updating and building TrajViz Obs…') })
          const result = await updater.apply(plan.token, { signal: lifetime.signal, beforeApply: idle })
          show('TrajViz Obs · ' + tr(language, 'Update'), result.text)
        }, 'TrajViz Obs · ' + tr(language, 'Update'))
      },
    }))
  }

  function checkDetails(result: LocalUpdateResult): string {
    const width = dialogWidth()
    const ascii = isAscii()
    const zh = language === 'zh-CN'
    const ok = ascii ? '+' : '✓'
    const loaded = zh ? `已加载 Obs TUI 版本：${manifest.version}。` : `Loaded Obs TUI version: ${manifest.version}.`
    if (result.plan) return [
      sectionRule(tr(language, 'Update available'), width, '', ascii),
      ...(result.plan.currentVersion !== manifest.version ? [clipCells(loaded, width, ascii)] : []),
      clipCells(`${zh ? '已安装    ' : 'Installed  '}${cleanLine(result.plan.currentVersion)} · ${result.plan.current.slice(0, 12)}`, width, ascii),
      clipCells(`${zh ? '可用版本  ' : 'Available  '}${cleanLine(result.plan.availableVersion)} · ${result.plan.available.slice(0, 12)}`, width, ascii),
      '',
      clipCells(tr(language, 'Next: /obs-update to review the update.'), width, ascii),
    ].join('\n')
    if (result.state === 'current' && result.installedVersion) return [
      sectionRule(tr(language, 'Up to date'), width, '', ascii),
      ...(result.installedVersion !== manifest.version ? [clipCells(loaded, width, ascii)] : []),
      clipCells(zh ? `${ok} 已安装 Obs 版本：${cleanLine(result.installedVersion)}。` : `${ok} Installed Obs version: ${cleanLine(result.installedVersion)}.`, width, ascii),
      clipCells(tr(language, 'The checkout is current.'), width, ascii),
      ...(result.restartRequired ? [clipCells(tr(language, 'Restart DevEco Code to load the rebuilt plugin.'), width, ascii)]
        : result.installedVersion !== manifest.version ? [clipCells(tr(language, 'Rebuild the DevEco adapter, then restart DevEco Code.'), width, ascii)] : []),
    ].join('\n')
    return `${loaded}\n${result.text}`
  }

  function check(apply: boolean) {
    const title = 'TrajViz Obs · ' + tr(language, 'Update check')
    perform(async () => {
      api.ui.toast({ title: 'TrajViz Obs', message: (isAscii() ? '... ' : '⏳ ') + tr(language, 'Checking for updates…'), duration: 4000 })
      const result = await updater.check(lifetime.signal)
      if (lifetime.signal.aborted) return
      if (apply && result.plan) {
        await idle()
        if (!lifetime.signal.aborted) confirm(result.plan)
      } else show(title, checkDetails(result))
    }, title)
  }

  const unregister = api.keymap.registerLayer({ commands: [
    { name: 'trajviz.obs', namespace: 'palette', title: 'TrajViz Obs: Session overview', slashName: 'obs', run: () => inspect('obs') },
    { name: 'trajviz.obs.issues', namespace: 'palette', title: 'TrajViz Obs: Session issues', slashName: 'obs-issues', run: () => inspect('obs-issues') },
    { name: 'trajviz.obs.patterns', namespace: 'palette', title: 'TrajViz Obs: Session patterns', slashName: 'obs-patterns', run: () => inspect('obs-patterns') },
    { name: 'trajviz.obs.dashboard', namespace: 'palette', title: 'TrajViz Obs: Open dashboard', slashName: 'obs-dashboard', run: () => inspect('obs-dashboard') },
    { name: 'trajviz.obs.dashboard-stop', namespace: 'palette', title: 'TrajViz Obs: Stop dashboard', slashName: 'obs-dashboard-stop', run: () => inspect('obs-dashboard-stop') },
    { name: 'trajviz.obs.doctor', namespace: 'palette', title: 'TrajViz Obs: Runtime health', slashName: 'obs-doctor', run: () => checkDoctor() },
    { name: 'trajviz.obs.help', namespace: 'palette', title: 'TrajViz Obs: Help', slashName: 'obs-help', run: () => show('TrajViz Obs · ' + tr(language, 'Help'), help()) },
    { name: 'trajviz.obs.language', namespace: 'palette', title: 'TrajViz Obs: English / 简体中文', slashName: 'obs-language', run: () => {
      language = language === 'en' ? 'zh-CN' : 'en'
      api.ui.toast({ title: 'TrajViz Obs', message: language === 'zh-CN' ? '已切换到简体中文 · /obs-help' : 'Switched to English · /obs-help' })
    } },
    { name: 'trajviz.obs.cancel', namespace: 'palette', title: 'TrajViz Obs: Cancel inspection', slashName: 'obs-cancel', run: () => {
      const message = language === 'zh-CN'
        ? inspection ? '正在取消检查…' : busy ? '此处无法取消插件更新。' : '当前没有进行中的检查。'
        : inspection ? 'Cancelling Obs inspection…' : busy ? 'An Obs update cannot be cancelled here.' : 'No Obs inspection is running.'
      api.ui.toast({ title: 'TrajViz Obs', message })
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
