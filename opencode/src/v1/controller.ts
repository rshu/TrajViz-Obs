import { randomUUID } from 'node:crypto'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Backend } from '../backend.js'
import { runCommand } from '../commands.js'
import { validateArguments } from '../command-args.js'
import { cancelModel } from '../llm.js'
import type { CommandResult } from '../rpc.js'
import { parseArgs } from '../shared/args.js'
import { CANCELLED, statusLineLabel } from '../shared/display.js'
import { LocalCheckoutUpdater } from '../shared/local-update.js'
import { checkFileUpdateNotice } from '../shared/update-notice-store.js'
import { canCheckForUpdates, formatUpdateNotice, newerRelease, UPDATE_TOAST_MS, updateNoticeDue, updateNoticesEnabled } from '../shared/update-notice.js'
import { commandUsageOutcome, createUsageReporter, usageOutcome, type UsageOutcome } from '../telemetry.js'
import { usageFeature } from '../usage-features.js'
import { errorMessage, watchLabel } from '../tui-model.js'
import manifest from '../../package.json' with { type: 'json' }

// The controller is constructed lazily, possibly after another host rebuilt the checkout.
const loadedAt = Date.now()

type Actions = {
  currentSession(): string
  confirm(title: string, message: string, signal: AbortSignal): Promise<boolean>
  notify(text: string, duration?: number): void
  progress?(text: string): void
  preference(name: 'watch' | 'statusline', value?: boolean): boolean
  closePane(): void
}

export class TerminalController {
  private active?: { controller: AbortController; sub: string }
  private readonly updater = new LocalCheckoutUpdater({ loadedAt, entryURL: import.meta.url,
    workerSource: path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../src/shared/local-update.ts') })
  private readonly usage: ReturnType<typeof createUsageReporter>
  private lastCheck?: { checkedAt: number }
  constructor(readonly backend: Backend, private readonly actions: Actions, private readonly lifetime: AbortSignal) {
    this.usage = createUsageReporter(backend.runtime, backend.ctx.app.version)
    this.track('activation')
    backend.progress = async (_id, text) => (actions.progress ?? actions.notify)(text)
  }

  track(feature: string, outcome: UsageOutcome = 'success', durationMs = 0) {
    this.usage({ feature, outcome, durationMs, surface: 'terminal' })
  }

  private async notice() {
    const now = Date.now()
    if (!updateNoticeDue(this.lastCheck, now) || !updateNoticesEnabled(process.env.TRAJVIZ_OBS_UPDATE_NOTICES)) return
    this.lastCheck = { checkedAt: now }
    const notice = await checkFileUpdateNotice({
      directory: path.join(this.backend.runtime.cache, 'update-notices'), key: 'opencode:' + import.meta.url.split(/[?#]/, 1)[0],
      signal: AbortSignal.any([this.lifetime, AbortSignal.timeout(10_000)]),
      check: async signal => {
        const release = await this.updater.checkReleaseVersion(signal)
        return release && newerRelease(release.installed, release.available)
      },
    })
    if (notice && !this.lifetime.aborted && updateNoticesEnabled(process.env.TRAJVIZ_OBS_UPDATE_NOTICES)) {
      this.actions.notify(formatUpdateNotice(notice), UPDATE_TOAST_MS)
    }
  }

  // Planning is asynchronous. A delayed plan must never open in, or be
  // approved by, the conversation a user navigated to in the meantime.
  private async confirm(sessionID: string, title: string, message: string, signal: AbortSignal) {
    const current = () => !signal.aborted && this.actions.currentSession() === sessionID
    return current() && await this.actions.confirm(title, message, signal) && current()
  }

  private async update(sessionID: string, check: boolean, signal: AbortSignal): Promise<CommandResult> {
    const status = await this.updater.check(signal)
    signal.throwIfAborted()
    const expected = status.installedVersion ?? status.plan?.currentVersion
    const header = manifest.version === expected ? '' : `Loaded plugin: ${manifest.version}\n`
    const plan = status.plan
    if (check || !plan) return { text: header + status.text }
    // Keep the decision and its effects together even on a narrow terminal.
    const detail = [
      plan.root, 'From ' + plan.effectiveRemote,
      `main · ${plan.currentVersion}${plan.currentVersion === plan.availableVersion ? '' : ' → ' + plan.availableVersion}`, plan.available.slice(0, 12),
      'Close this terminal’s dashboards, fast-forward the shared checkout and rebuild with locked dependencies.',
      'Restart the terminal and Desktop after updating.',
    ].join('\n')
    if (!await this.confirm(sessionID, 'Update TrajViz Obs?', detail, signal)) return usageOutcome({ text: CANCELLED }, 'cancelled')
    const result = await this.updater.apply(plan.token, { signal, progress: this.actions.notify,
      beforeApply: async () => { await this.backend.stop('dashboard'); await this.backend.stop('converge') } })
    return { text: result.text }
  }

  get busy() { return !!this.active }

  async run(sessionID: string, args: string, prefetchView = false): Promise<CommandResult> {
    const parsed = parseArgs(args), { sub, positional, flags } = parsed
    const feature = usageFeature(args)
    const invalid = validateArguments(args, parsed)
    if (invalid) {
      if (feature) this.track(feature, 'rejected')
      return usageOutcome({ text: invalid }, 'rejected')
    }
    if (sub === 'cancel') {
      if (!this.active) return { text: 'No active Obs command.' }
      const { controller, sub: pending } = this.active
      controller.abort()
      return { text: pending === 'update' ? 'Cancellation requested. An update already being applied will finish.' : 'Cancelling Obs command…' }
    }
    if (this.active) return { text: 'Obs is busy. Run /obs cancel to stop the current command.' }
    const controller = new AbortController()
    this.active = { controller, sub }
    const signal = AbortSignal.any([controller.signal, this.lifetime])
    const runID = randomUUID(), started = performance.now()
    const execute = async (): Promise<CommandResult> => {
      if (sub === 'update') return this.update(sessionID, flags.check === true, signal)
      if (sub === 'watch' || sub === 'statusline') {
        const value = this.actions.preference(sub, positional.length ? positional[0] === 'on' : !this.actions.preference(sub))
        return { text: sub === 'watch' ? watchLabel(value) : statusLineLabel(value) }
      }
      if (sub === 'pane' && positional[0] === 'close') {
        this.actions.closePane()
        return { text: 'Obs pane closed.' }
      }
      if (sub === 'pane' && sessionID === 'home') {
        return usageOutcome({ text: 'Open a session to pin the Obs sidebar. Use /obs overview --session <id> for a summary here.' }, 'rejected')
      }
      const command = (confirmationID?: string) => this.backend.withSources(false, () =>
        runCommand(this.backend, { args, sessionID, runID, surface: 'terminal', confirmationID, prefetchView: prefetchView || undefined }, signal))
      const result = await command()
      if (!result.confirmation) return result
      const { title, message, id } = result.confirmation
      if (!await this.confirm(sessionID, title, message, signal)) return usageOutcome({ text: CANCELLED }, 'cancelled')
      return command(id)
    }
    let outcome: UsageOutcome = 'error'
    try {
      if (feature && canCheckForUpdates(sub)) void this.notice().catch(() => {})
      const result = await execute()
      // The worker finishes an in-progress checkout change even after a cancellation request.
      if (sub !== 'update') signal.throwIfAborted()
      outcome = commandUsageOutcome(result)
      return result
    } catch (error) {
      if (signal.aborted) outcome = 'cancelled'
      return usageOutcome({ text: signal.aborted ? 'Cancelled.' : errorMessage(error) }, outcome)
    } finally {
      this.active = undefined
      cancelModel(this.backend, runID)
      if (feature) this.track(feature, outcome, performance.now() - started)
    }
  }

  async close() {
    this.active?.controller.abort()
    await Promise.all([this.usage.flush(), this.backend.close()])
  }
}
