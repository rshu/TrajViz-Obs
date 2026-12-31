import { languageCommand, commandResultText, localizedPageLabel, type Language } from './shared/language.js'
import { caption, pageButtonLabel } from './ui-language.js'
import { Command, ComposerPill, MenuItem, Panel, Plugin, Store, Style, createKeyed, type SessionRef, type PanelProps } from '@opencode/plugin/gui'
import { Schema } from 'effect'
import { ErrorBoundary, For, Show, createEffect, createRoot, createSignal, getOwner, onCleanup, onMount, runWithOwner } from 'solid-js'
import { CANCELLED, statusLineLabel } from './shared/display.js'
import { claim, issueTarget, scrollKey, shortcut, tabTarget } from './gui-keys.js'
import { CommandBar, paneTab } from './gui-command.js'
import { DesktopResult, resultStyles } from './gui-result.js'
import { chartStyles } from './gui-charts.js'
import { DesktopDiagnostics, FixReview, diagnosticsStyles } from './gui-diagnostics.js'
import { captureSession } from './collect.js'
import { GuiController, type GuiOrigin } from './gui-controller.js'
import { Obs } from './rpc.js'
import { parseArgs } from './shared/args.js'
import { validateArguments } from './command-args.js'
import { canCheckForUpdates } from './shared/update-notice.js'
import { usageFeature } from './usage-features.js'
import { ASK_ISSUE, COMPACT_TABS, detailActions, fixCopyAction, modelCopyAction, privateRetry, errorMessage as errorText, resultNavigation, localTime, watchLabel, type PageRequest, safeText, TABS, statusEnabled, statusLine } from './tui-model.js'
import { elapsedLabel } from './activity.js'

const PANEL = 'main'
const declaration = Plugin.define({ stores: {
  settings: Store.global(Schema.Struct({ watch: Schema.NullOr(Schema.Boolean), statusline: Schema.NullOr(Schema.Boolean), language: Schema.optionalKey(Schema.NullOr(Schema.String)) }), { watch: null, statusline: null, language: null }),
  updateNotices: Store.global(Schema.Struct({ values: Schema.Record(Schema.String, Schema.Struct({ checkedAt: Schema.Number, shown: Schema.optionalKey(Schema.String), shownAt: Schema.optionalKey(Schema.Number) })) }), { values: {} }),
} })
type GuiContext = Parameters<Plugin.Setup<typeof declaration>>[0]
const css = `
.obs-ui{--obs-danger:color-mix(in srgb,var(--v2-state-fg-danger,var(--text-diff-delete-base,var(--text-on-critical-base,var(--icon-critical-base,light-dark(#b82d35,#f17471))))) 70%,var(--text-strong));--obs-success:color-mix(in srgb,var(--v2-state-fg-success,var(--text-diff-add-base,var(--text-on-success-base,var(--icon-success-base,light-dark(#198b43,#6bd586))))) 55%,var(--text-strong));--obs-warning:light-dark(#995000,#ffc363);--obs-agent:color-mix(in srgb,var(--icon-agent-plan-base) 85%,var(--text-strong));--obs-info:color-mix(in srgb,var(--text-interactive-base) 90%,var(--text-strong));--obs-neutral:color-mix(in srgb,var(--text-base) 85%,var(--text-strong));font:inherit;font-size:13px;line-height:1.5;color:inherit;min-width:0;box-sizing:border-box}
.obs-ui *{box-sizing:border-box}.obs-ui button,.obs-ui input{font:inherit;color:inherit}
.obs-pane{container:obs-pane / inline-size;height:100%;min-height:0;display:flex;flex-direction:column;overflow:hidden}
.obs-header{padding:6px 10px 0;flex:none;border-bottom:1px solid color-mix(in srgb,currentColor 14%,transparent)}
.obs-source{display:flex;gap:8px;align-items:center;white-space:nowrap}
.obs-source>span{overflow:hidden;text-overflow:ellipsis;flex:1}
.obs-source time{font-variant-numeric:tabular-nums}
.obs-muted{color:var(--obs-neutral)}.obs-small{font-size:12px}
.obs-row{display:flex;align-items:center;flex-wrap:wrap;gap:8px}
.obs-button{appearance:none;border:1px solid color-mix(in srgb,currentColor 20%,transparent);border-radius:6px;padding:5px 9px;background:transparent;cursor:pointer;min-height:30px;white-space:normal;text-align:center}
.obs-button:hover{background:color-mix(in srgb,currentColor 7%,transparent)}
.obs-button:focus-visible,.obs-input:focus-visible,.obs-scroll:focus-visible{outline:2px solid var(--border-interactive-focus,var(--text-interactive-base));outline-offset:1px}
.obs-button:disabled{opacity:.5;cursor:default}.obs-step{max-width:100%;overflow-wrap:anywhere;text-align:left}
.obs-actions,.obs-tabs{display:flex;align-items:center;gap:3px;margin-top:4px}
.obs-header .obs-button{position:relative;min-width:28px;font-size:12px;white-space:nowrap;min-height:28px;border:0;padding:3px 6px;display:inline-flex;align-items:center;justify-content:center;gap:5px}
.obs-header [data-hint]:hover::after,.obs-actions [data-hint]:focus-visible::after{content:attr(data-hint);position:absolute;top:calc(100% + 4px);left:0;z-index:3;pointer-events:none;background:light-dark(#242730,#f1f2f4);color:light-dark(white,#181a21);font:12px/1.5 system-ui;padding:4px 8px;border-radius:5px;box-shadow:0 2px 6px #0002}
.obs-header [data-hint]:nth-last-child(-n+3)::after{left:auto;right:0}
.obs-header .obs-tab[data-hint]:hover::after{top:auto;bottom:calc(100% + 3px)}
.obs-actions .obs-button[aria-pressed=true]{background:color-mix(in srgb,currentColor 8%,transparent)}
.obs-new{font-size:11px;color:var(--obs-info)}
@container obs-pane (min-width:507px){.obs-new{display:none}}
.obs-actions .obs-button[data-unread=true]::before{content:'';position:absolute;right:1px;top:0;width:7px;height:7px;border-radius:50%;background:var(--obs-info)}
.obs-actions .obs-spacer{flex:1}
.obs-actions svg{flex:none}
.obs-header .obs-tabs{gap:0;justify-content:space-between}
.obs-header .obs-tab{border-radius:4px 4px 0 0;border-bottom:2px solid transparent;flex:auto;padding:4px 3px}
.obs-tab[aria-selected=true]{color:var(--obs-info);font-weight:600;background:color-mix(in srgb,currentColor 7%,transparent);border-bottom-color:currentColor}
.obs-header kbd{font:11px/1.3 ui-monospace,monospace;text-transform:uppercase;color:var(--obs-neutral);padding:0 3px;border:1px solid color-mix(in srgb,currentColor 20%,transparent);border-radius:4px}
.obs-header .obs-back{color:var(--obs-info);padding:0;min-height:20px}
@container obs-pane (max-width:669px){.obs-actions kbd,.obs-tabs kbd{display:none}}
@container obs-pane (max-width:535px){.obs-actions .obs-secondary{display:none}}
@container obs-pane (max-width:389px){
  .obs-header{padding-inline:6px}
  .obs-actions .obs-primary,.obs-tabs .obs-tab span{display:none}
  .obs-tabs .obs-tab::before{content:attr(data-short)}
  .obs-source time{display:none}
}
.obs-scroll{container:obs-content / inline-size;overflow:auto;min-height:0;flex:1;padding:16px;overscroll-behavior:contain;overflow-wrap:anywhere}
.obs-tone-neutral{color:var(--obs-neutral)}.obs-tone-info{color:var(--obs-info)}.obs-tone-success{color:var(--obs-success)}.obs-tone-warning{color:var(--obs-warning)}.obs-tone-danger{color:var(--obs-danger)}.obs-tone-agent{color:var(--obs-agent)}.obs-key,.obs-emphasis{font-weight:600}.obs-label{font-weight:500;color:var(--obs-neutral)}.obs-agent-name{font-weight:600}.obs-button[aria-pressed=true]{color:var(--obs-info);border-color:var(--obs-info)}
.obs-section{margin:0 0 20px}.obs-section h3{font-size:13px;font-weight:600;margin:0 0 7px;text-transform:none}.obs-line{margin:0 0 6px;white-space:pre-wrap;overflow-wrap:anywhere}.obs-verdict{padding:10px 12px;border-inline-start:3px solid currentColor;border-radius:5px;background:color-mix(in srgb,currentColor 7%,transparent);margin-bottom:14px}
.obs-verdict h3{margin:0 0 3px}.obs-verdict p{margin:0;color:var(--text-strong)}
.obs-diff{padding:8px 12px;font:12px/1.5 ui-monospace,monospace;border-inline-start:3px solid currentColor;background:color-mix(in srgb,currentColor 8%,transparent)}
.obs-quality{font-size:12px;margin:0 0 10px;padding:2px 8px;border:1px solid currentColor;border-radius:6px;width:fit-content;max-width:100%;box-sizing:border-box}
.obs-issues details{padding:6px 0;border-bottom:1px solid color-mix(in srgb,currentColor 14%,transparent)}.obs-issues summary{cursor:pointer}.obs-issues summary:focus-visible{outline:2px solid var(--obs-info)}.obs-issues .obs-row{gap:5px}.obs-issues .obs-evidence{font:12px/1.5 ui-monospace,monospace;white-space:pre-wrap;overflow-wrap:anywhere}.obs-issues .obs-button{margin:2px 0 4px;font-size:12px;padding:3px 7px;min-height:24px}
.obs-charts{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,310px),1fr));gap:12px;margin-bottom:18px}.obs-charts>.obs-chart:last-child:nth-child(odd){grid-column:1/-1}.obs-chart{border:1px solid color-mix(in srgb,currentColor 14%,transparent);border-radius:8px;padding:10px;min-width:0}.obs-chart h4{font-size:13px;font-weight:600;color:var(--obs-info);margin:0 0 6px}.obs-chart-plot{min-width:0;width:100%}.obs-chart svg{display:block;fill:var(--obs-neutral);font-size:10px;overflow:visible}.obs-chart-grid{stroke:color-mix(in srgb,currentColor 15%,transparent);stroke-width:1}.obs-chart-legend{display:flex;flex-wrap:wrap;gap:4px 10px;font-size:11px;margin-top:5px}.obs-chart-legend>span{display:inline-flex;align-items:center;gap:4px}.obs-chart-swatch{width:9px;height:9px;border-radius:2px;display:inline-block;flex-shrink:0}.obs-chart-caption{font-size:11px;color:var(--obs-neutral);margin:7px 0 0}.obs-chart-caption summary{cursor:pointer;width:fit-content}.obs-chart-caption summary:hover{text-decoration:underline}.obs-chart-caption p{margin:5px 0 0}.obs-chart-empty{font-size:12px;color:var(--obs-neutral);padding:20px 0}
.obs-footer{padding:9px 16px;border-top:1px solid color-mix(in srgb,currentColor 14%,transparent);flex-shrink:0;overflow-wrap:anywhere}.obs-error{padding:12px;color:var(--obs-danger);border:1px solid color-mix(in srgb,var(--obs-danger) 60%,transparent);border-radius:6px;margin-bottom:12px}
.obs-result{width:100%;max-height:min(82vh,100vh - 120px);display:flex;flex-direction:column;min-height:0}.obs-result .obs-scroll{flex:auto}
.obs-pane>.obs-footer{padding:7px 10px}
.obs-command{display:flex;align-items:center;gap:6px}
.obs-command .obs-button{padding:3px 8px;font-size:12px}
.obs-field{position:relative;min-width:0;flex:1}
.obs-input{border:1px solid color-mix(in srgb,currentColor 25%,transparent);background:transparent;border-radius:6px;padding:4px 8px;width:100%;height:30px}
.obs-options{position:absolute;bottom:100%;left:0;z-index:2;width:max(100%,180px);margin:0 0 5px;padding:4px;border:1px solid color-mix(in srgb,currentColor 18%,transparent);border-radius:8px;background:var(--background-base,Canvas);box-shadow:0 3px 16px #0002;list-style:none}
.obs-options li{padding:4px 8px;cursor:pointer;border-radius:4px}
.obs-options li:hover,.obs-options li[aria-selected=true]{background:color-mix(in srgb,var(--obs-info) 10%,transparent);color:var(--obs-info)}
.obs-path{font-family:ui-monospace,monospace;font-size:11px;overflow-wrap:anywhere}.obs-pending{margin-bottom:12px;white-space:pre-wrap}.obs-expanded{height:min(82vh,100vh - 120px);width:100%}.obs-result-actions{padding:12px 0;border-top:1px solid color-mix(in srgb,currentColor 14%,transparent);flex-shrink:0}
@container obs-pane (max-width:490px){.obs-pane>.obs-scroll{padding:12px}}
@media(max-height:610px){.obs-pane,.obs-result{overflow-y:auto}.obs-pane .obs-scroll,.obs-result .obs-scroll{min-height:120px}}
`
const icons = {
  refresh: 'M21 10a9 9 0 1 0-2 8M21 4v6h-6',
  watch: 'M2 12Q12-3 22 12Q12 27 2 12ZM15 12a3 3 0 1 0-6 0 3 3 0 1 0 6 0',
  dashboard: 'M3 3h18v18H3zM7 16v-3M12 16V7M17 16v-6',
  last: 'M3 5v6h6M3 11a9 9 0 1 1 2 7M12 7v5l3 2',
  expand: 'M3 9V3h6M15 3h6v6M21 15v6h-6M9 21H3v-6',
  collapse: 'M9 3v6H3M21 9h-6V3M15 21v-6h6M3 15h6v6',
  close: 'M5 5l14 14M19 5 5 19',
}
function Action(props: {
  label: string; icon: keyof typeof icons; shortcut: string; run(): void; lang?: Language
  pressed?: boolean; disabled?: boolean; unread?: boolean; primary?: boolean
}) {
  const t = (key: string) => caption(props.lang, key)
  return <button class="obs-button" type="button" disabled={props.disabled} aria-pressed={props.pressed}
    aria-label={props.label} data-unread={props.unread} aria-keyshortcuts={props.shortcut}
    data-hint={props.label + ' (' + props.shortcut.toUpperCase().replace(' ', ' or ') + ')' + (props.unread ? ' · ' + t('Unread') : '')} onClick={props.run}>
    <svg aria-hidden="true" viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
      <path d={icons[props.icon]} />
      <Show when={props.pressed === false}><path d="M3 3 21 21" /></Show>
    </svg>
    <span class={props.primary ? 'obs-primary' : 'obs-secondary'}>{props.label}</span>
    <kbd>{props.shortcut.split(' ')[0]}</kbd>
    <Show when={props.unread}><span class="obs-new" role="status">{t('New')}</span></Show>
  </button>
}

/** Native Desktop commands do not submit prompts or alter the conversation. */
export function setup(ctx: GuiContext): () => void {
  const confirmationOwner = getOwner()
  const confirm = (plan: { title: string; message: string; confirmLabel?: string; kind?: 'model' | 'install' | 'cleanup' }, signal: AbortSignal): Promise<boolean> => new Promise(resolve => {
    if (signal.aborted) { resolve(false); return }
    runWithOwner(confirmationOwner, () => createRoot(dispose => {
      let settled = false
      const finish = (accepted: boolean) => {
        if (settled) return
        settled = true; signal.removeEventListener('abort', abort); resolve(accepted); dispose()
        if (!accepted && !signal.aborted && !ctx.signal.aborted) notice(t(CANCELLED))
      }
      const abort = () => finish(false)
      onCleanup(() => { signal.removeEventListener('abort', abort); if (!settled) { settled = true; resolve(false) } })
      signal.addEventListener('abort', abort, { once: true })
      const title = safeText(plan.title), description = safeText(plan.message)
      const action = plan.confirmLabel ?? (title === 'Apply fix?' ? 'Apply fix' : title === 'Update TrajViz Obs?' ? 'Update' : 'Run')
      try {
        if (typeof document === 'undefined') {
          void ctx.dialogs.confirm({ title: t(title), description, confirm: t(action), cancel: t('Cancel') }).then(finish, abort)
          return
        }
        // Keep shortcuts local to the review. Never listen on the composer or
        // accept a repeated Enter from the command that opened this dialog.
        const Review = () => {
          const fix = action === 'Apply fix'
          let body: HTMLDivElement | undefined
          // Focus the review text, never an action. An Enter held across the
          // command that opened this dialog cannot confirm the review.
          onMount(() => body?.focus())
          onCleanup(() => { if (!settled) abort() })
          const key = (event: KeyboardEvent) => {
            if (!shortcut(event) || !['Enter', 'Escape', 'y', 'n'].includes(event.key)) return
            const button = (event.target as HTMLElement)?.closest('button')
            if (button && event.key === 'Enter' && !event.repeat) return
            event.stopPropagation()
            event.preventDefault()
            if (!event.repeat) finish(event.key === 'Enter' || event.key === 'y')
          }
          return <ctx.ui.Dialog title={t(title)} size="large">
            <div class="obs-ui obs-result" ref={body} tabIndex={-1} onKeyDown={key} aria-keyshortcuts="Enter y Escape n">
              {fix ? <FixReview lang={lang()} message={description} cancel={abort} apply={() => finish(true)} /> : <>
                <div class="obs-scroll"><div class="obs-line">{description}</div></div>
                <footer class="obs-footer obs-row">
                  <button class="obs-button" onClick={abort}>{t('Cancel')}</button>
                  <button class={plan.kind === 'cleanup' ? 'obs-button obs-tone-danger' : 'obs-button obs-tone-info'} onClick={() => finish(true)}>{t(action)}</button>
                  <span class="obs-small obs-muted">{t('Enter/y confirm · Esc/n cancel')}</span>
                </footer>
              </>}
            </div>
          </ctx.ui.Dialog>
        }
        const dialog = ctx.dialogs.open(() => <Review />)
        onCleanup(() => dialog.close())
      } catch { abort() }
    }))
  })
  const [langSignal, setLangSignal] = createSignal<Language>(ctx.stores.settings.value?.language === 'zh-CN' ? 'zh-CN' : 'en')
  const lang = (): Language => ctx.stores.settings.value?.language === 'zh-CN' ? 'zh-CN' : ctx.stores.settings.value?.language === 'en' ? 'en' : langSignal()
  const setLang = (value: Language) => {
    setLangSignal(value)
    try { ctx.stores.settings.set({ ...ctx.stores.settings.value, language: value }) } catch {}
  }
  const t = (label: string) => caption(lang(), label)
  const [revision, setRevision] = createSignal(0)
  const settings = () => ({ watch: ctx.stores.settings.value.watch ?? (ctx.options.watch !== false), statusline: ctx.stores.settings.value.statusline ?? (typeof ctx.options.statusline === 'boolean' ? ctx.options.statusline : null) })
  const notice = (text: string, error = false, duration?: number) => { ctx.toast.show({ ...(duration ? { duration } : {}), title: 'TrajViz Obs', description: safeText(text), variant: error ? 'error' : 'default' }) }
  const controller = new GuiController({
    changed: () => setRevision(value => value + 1), notice,
    updateNoticeStorage: { read: key => ctx.stores.updateNotices.value.values[key], write: (key, value) => ctx.stores.updateNotices.set({ values: { ...ctx.stores.updateNotices.value.values, [key]: value } }) },
    confirm,
  }, ctx.signal)
  const key = `${ctx.id}:${PANEL}`
  const origin = (session: SessionRef): GuiOrigin => ({ key: session.key, id: session.id, client: () => session.server.client, connected: () => session.server.connected, current: () => ctx.sessions.current()?.key === session.key, location: () => session.location, server: session.server.name })
  const read = <T,>(get: () => T): T => { revision(); return get() }
  const active = () => ctx.sessions.current()
  const showStatus = (source: GuiOrigin) => statusEnabled(settings().statusline, read(() => controller.snapshot(source)))
  const currentOrigin = async (): Promise<GuiOrigin> => {
    const session = active()
    if (session) return origin(session)
    const server = ctx.servers.list().map(id => ctx.servers.get(id)).find(server => server?.builtin)
    if (!server) throw new Error('Open a project or connect a server first.')
    return { key: `${server.id}\nhome`, id: 'home', client: () => server.client, connected: () => server.connected, current: () => !active(), location: () => undefined, server: server.name }
  }
  const openPane = (session?: SessionRef, feature: 'pane' | 'overview' = 'pane') => {
    const target = session ?? active()
    if (!target) { notice('Open a session before opening the live pane.', true); return }
    const started = performance.now()
    let outcome: 'success' | 'error' = 'error'
    try { ctx.layout.open(key, target); outcome = 'success' }
    finally { controller.interaction(origin(target), feature, outcome, started) }
  }
  const openURL = (value: string) => {
    try {
      const url = new URL(value)
      if (!['http:', 'https:'].includes(url.protocol)) throw new Error('Only HTTP dashboard URLs can be opened.')
      ctx.system.openExternal(url.href)
    } catch (error) { notice(errorText(error), true) }
  }
  const copy = async (text: string, label: string) => {
    try { await ctx.system.copy(text); notice(lang() === 'zh-CN' ? t('Copied') : `${label} copied.`) }
    catch (error) { notice((lang() === 'zh-CN' ? '复制失败。' : 'Copy failed. ') + errorText(error), true) }
  }
  const selectedModel = () => {
    const model = ctx.screen.current()?.composer.model()
    return model ? { providerID: model.providerID, id: model.modelID, ...(model.variant === undefined ? {} : { variant: model.variant }) } : undefined
  }
  function showResult(id: string, back?: PageRequest, retry?: () => string) {
    const args = controller.jobs.get(id)?.args ?? ''
    const sub = parseArgs(args).sub
    // A question can be several pages long. Keep the title to a single command.
    const title = ['analyze', 'auto_fix'].includes(sub) || args.length > 64 ? sub : args
    ctx.dialogs.open(dialog => <ctx.ui.Dialog title={'TrajViz Obs · ' + (safeText(title) || t('Overview'))} size="x-large">
      <Result id={id} back={back} retry={retry} close={() => dialog.close()} />
    </ctx.ui.Dialog>)
  }
  async function command(raw = '', session?: SessionRef, follow = false, accepted?: () => void): Promise<void> {
    try {
      let args = raw.trim().replace(/^\/obs(?:\s+|$)/, '')
      const choice = languageCommand(args, lang())
      if (choice) { setLang(choice.language); notice(choice.text); accepted?.(); return }
      const invalid = validateArguments(args)
      if (invalid) {
        const feature = usageFeature(args), started = performance.now()
        if (feature) void (session ? Promise.resolve(origin(session)) : currentOrigin())
          .then(source => controller.interaction(source, feature, 'rejected', started)).catch(() => {})
        throw new Error(invalid)
      }
      const source = session ? origin(session) : await currentOrigin(), parsed = parseArgs(args)
      if (parsed.sub === 'last') {
        const id = controller.view(source).latest
        const previous = id ? controller.jobs.get(id) : undefined
        if (!previous || previous.pending) notice('No completed Obs result in this session.')
        else showResult(previous.id)
        accepted?.()
        return
      }
      if (canCheckForUpdates(parsed.sub)) controller.checkUpdateNotice(source)
      if (parsed.sub === 'cancel') { await controller.cancel(source); accepted?.(); return }
      if (parsed.sub === 'watch' || parsed.sub === 'statusline') {
        const option = parsed.positional[0]
        if (parsed.positional.length > 1 || option && !['on', 'off'].includes(option) || Object.keys(parsed.flags).length || parsed.passthrough.length) throw new Error(`Usage: /obs ${parsed.sub} [on|off]`)
        const enabled = option ? option === 'on' : !(parsed.sub === 'statusline' ? showStatus(source) : settings().watch)
        const started = performance.now()
        let outcome: 'success' | 'error' = 'error'
        try { ctx.stores.settings.set({ ...ctx.stores.settings.value, [parsed.sub]: enabled }); outcome = 'success' }
        finally { controller.interaction(source, parsed.sub, outcome, started) }
        accepted?.()
        notice(t(parsed.sub === 'watch' ? watchLabel(enabled) : statusLineLabel(enabled)))
        if (enabled && source.id !== 'home' && !controller.saved(source) && !controller.refreshing(source)) void controller.refresh(source)
        return
      }
      if (follow) {
        if (parsed.sub === 'auto_fix' && controller.saved(source)) throw new Error('Saved sessions are read-only. Choose Back to live session to preview a fix.')
        args = controller.follow(source, args)
      }
      if (!args && source.id !== 'home') {
        const target = session ?? active()
        if (!target || target.key !== source.key) return
        accepted?.()
        controller.currentOverview(source)
        openPane(target, 'overview')
        if (!controller.view(source).running && !controller.refreshing(source)) await controller.refresh(source)
        return
      }
      if (parsed.sub === 'pane') {
        if (parsed.positional[0] === 'close') { const target = session ?? active(); if (target) ctx.layout.close(key, target); accepted?.(); return }
        const target = session ?? active()
        if (!target) {
          controller.interaction(source, 'pane', 'rejected', performance.now())
          throw new Error('Open a session before opening the live pane.')
        }
        openPane(target)
        if (parsed.flags.session) {
          const run = controller.start(source, args.replace(/^\S+/, 'overview'), selectedModel(), true)
          accepted?.()
          await run.done
          const job = controller.jobs.get(run.id)
          if (job && !job.target && source.current?.() !== false) notice(job.text, true)
        }
        else { accepted?.(); if (!controller.refreshing(source)) await controller.refresh(source) }
        return
      }
      const running = controller.view(source).running
      if (parsed.sub === 'setup' && running && controller.jobs.get(running)?.args === args) {
        accepted?.()
        showResult(running)
        return
      }
      const retry = privateRetry(args) ? createSignal('') : undefined
      const run = controller.start(source, args, selectedModel(), undefined, retry?.[1])
      accepted?.()
      showResult(run.id, undefined, retry?.[0])
      await run.done
      const job = controller.jobs.get(run.id)
      if (job?.url && ctx.options.openBrowser === true) openURL(job.url)
    } catch (error) { notice(errorText(error), true) }
  }

  function Result(props: { id: string; back?: PageRequest; retry?: () => string; close(): void }) {
    const job = () => read(() => controller.jobs.get(props.id))
    const elapsed = elapsedLabel(() => job()?.pending ? job()?.started : undefined)
    onCleanup(controller.observeResult(props.id))
    const text = () => {
      const current = job()
      return props.retry?.() || (current ? commandResultText(lang(), parseArgs(current.args).sub, current.text, current.data) : '')
    }
    const page = () => resultNavigation(job()?.args ?? '', job()?.data, props.back)
    const go = (request?: PageRequest) => {
      const current = job()
      if (!current || current.pending || !request) return
      try { const run = controller.start(current.origin, request.args, selectedModel()); props.close(); showResult(run.id, request.back) }
      catch (error) { notice(errorText(error), true) }
    }
    const overview = () => {
      const current = job()
      return current?.snapshot && !current.snapshot.empty && parseArgs(current.args).sub === 'overview' ? current.snapshot : undefined
    }
    const [issues, setIssues] = createSignal(false)
    let scroll: HTMLDivElement | undefined
    const toggleIssues = () => { setIssues(value => !value); scroll?.scrollTo({ top: 0 }); scroll?.focus() }
    const livePane = () => {
      const current = job(), session = active()
      if (!current || !session || current.origin.key !== session.key) { notice('Return to the result’s session to open its live pane.'); return }
      if (current.target && !controller.restoreResult(origin(session), current.id)) { notice('This result is no longer available. Run its command again.'); return }
      props.close(); openPane(session); void controller.refresh(origin(session))
    }
    const copyResult = () => {
      const current = job()
      if (!current || current.pending || !text()) return
      if (current.origin.current?.() === false) return notice('Return to the result’s session to copy it.')
      const action = modelCopyAction(current) ?? fixCopyAction(current)
      if (current.url) void copy(current.url, 'Dashboard URL')
      else if (action) void copy(action.value, action.label)
      else void copy(text(), 'Result')
    }
    const onKey = (event: KeyboardEvent) => {
      const key = shortcut(event)
      if (!key || scrollKey(event, scroll)) return
      if (key !== 'c' && key !== 'n' && key !== 'b') return
      claim(event)
      if (event.repeat || job()?.pending) return
      if (key === 'c') copyResult()
      else go(key === 'b' ? page()?.previous : page()?.next)
    }
    onMount(() => scroll?.focus())
    return <div class="obs-ui obs-result" onKeyDown={onKey} aria-keyshortcuts="b n c">
      <Show when={job()?.pending}><div class="obs-tone-info obs-small" role="status">⏳ {t('Working…')}{elapsed()}</div></Show>
      <div class="obs-scroll" ref={scroll} tabIndex={0} aria-label={t('Command result. Press c to copy, b or n to change page.')}>
        <Show when={overview()} fallback={
          <DesktopResult lang={lang()} text={text() || t('Loading…')} args={job()?.args ?? ''} data={job()?.data} snapshot={job()?.snapshot}
            currentSessionID={job()?.origin.id}
            onOpenSession={cmd => {
              const current = job(), session = active()
              if (!current || !session || current.origin.key !== session.key || current.pending || controller.view(origin(session)).running) return
              props.close()
              void command(cmd, session)
            }} />
        }>{snapshot => <>
          <Show when={issues()}><button type="button" class="obs-button obs-section" onClick={toggleIssues}>← {t('Back to overview')}</button></Show>
          <DesktopDiagnostics lang={lang()} snapshot={snapshot()} tab={issues() ? 2 : 0} openIssues={toggleIssues} />
        </>}</Show>
        <Show when={job()?.path && !job()?.text.includes(job()!.path!)}><p class="obs-path obs-muted">{t('Saved on the server:')} {job()?.path}</p></Show>
      </div>
      <footer class="obs-result-actions obs-row">
        <Show when={job()?.pending}><ctx.ui.Button onClick={() => { const current = job(); if (current) void controller.cancel(current.origin) }}>{t('Cancel')}</ctx.ui.Button></Show>
        <Show when={job()?.url}><ctx.ui.Button onClick={() => openURL(job()!.url!)}>{t('Open dashboard')}</ctx.ui.Button><ctx.ui.Button onClick={() => { void copy(job()!.url!, 'Dashboard URL') }}>{t('Copy URL')}</ctx.ui.Button></Show>
        <Show when={fixCopyAction(job())}>{action =>
          <ctx.ui.Button onClick={() => { void copy(action().value, action().label) }}>{t('Copy ' + action().label.toLowerCase())}</ctx.ui.Button>
        }</Show>
        <Show when={page()}>{current => <>
          <Show when={current().previous || current().next}><ctx.ui.Button disabled={!current().previous} aria-keyshortcuts="b" onClick={() => go(current().previous)}>{pageButtonLabel(lang(), 'Previous')} (b)</ctx.ui.Button></Show>
          <span class="obs-small obs-muted">{localizedPageLabel(lang(), current().label)}</span>
          <Show when={current().previous || current().next}><ctx.ui.Button disabled={!current().next} aria-keyshortcuts="n" onClick={() => go(current().next)}>{pageButtonLabel(lang(), 'Next')} (n)</ctx.ui.Button></Show>
        </>}</Show>
        <ctx.ui.Button disabled={job()?.pending} onClick={livePane}>{t(job()?.target ? 'Open in pane' : 'Open pane')}</ctx.ui.Button>
        <Show when={modelCopyAction(job())} fallback={
          <ctx.ui.Button disabled={job()?.pending || !text()} onClick={() => { void copy(text(), 'Result') }}>
            {t(issues() ? 'Copy overview' : 'Copy result')}
          </ctx.ui.Button>
        }>{action =>
          <ctx.ui.Button onClick={() => {
            if (job()?.origin.current?.() === false) return notice('Return to the result’s session to copy it.')
            void copy(action().value, action().label)
          }}>{t('Copy ' + action().label.toLowerCase())}</ctx.ui.Button>
        }</Show>
        <ctx.ui.Button onClick={props.close}>{t('Close')}</ctx.ui.Button>
      </footer>
    </div>
  }

  function PaneView(props: { session: SessionRef; expanded?: boolean; close?(): void }) {
    const source = () => origin(props.session)
    const view = () => read(() => controller.view(source()))
    const snapshot = () => read(() => controller.snapshot(source()))
    const error = () => read(() => controller.error(source()))
    const refreshing = () => read(() => controller.refreshing(source()))
    const job = () => read(() => { const id = controller.view(source()).running; return id ? controller.jobs.get(id) : undefined })
    const loading = () => read(() => controller.loading(source()))
    const elapsed = elapsedLabel(() => job()?.started ?? loading()?.started)
    const updated = () => { const snap = snapshot(); return snap && !snap.empty ? `${t('Updated')} ${localTime(snap.generated_at)}` : t('Waiting for session data') }
    let scroll: HTMLDivElement | undefined
    onMount(() => { if (props.expanded) scroll?.focus() })
    const refresh = () => { if (!refreshing()) void controller.refreshPane(source()) }
    const toggleWatch = () => { if (!saved()) void command('watch', props.session) }
    const dashboard = () => { if (!job()) void command('dashboard', props.session, true) }
    const latest = () => read(() => controller.jobs.get(view().latest ?? ''))
    const last = () => { if (active()?.key === props.session.key) void command('last', props.session) }
    const inspect = async (args: string) => {
      const session = props.session, client = session.server.client, target = controller.target(source()).id
      if (job() || active()?.key !== session.key) return
      if (args.startsWith('analyze ')) {
        if (!await confirm(ASK_ISSUE, ctx.signal)) return
        if (active()?.key !== session.key || props.session.key !== session.key || client !== session.server.client ||
            !session.server.connected || controller.target(source()).id !== target) return
      }
      await command(args, session, true)
    }
    const toggleErrors = () => { controller.toggleTimelineErrors(source()); scroll?.scrollTo({ top: 0 }) }
    const selectTab = (index: number) => { controller.selectTab(source(), index); scroll?.scrollTo({ top: 0 }) }
    const expand = () => {
      const session = props.session, started = performance.now()
      let outcome: 'success' | 'error' = 'error'
      try {
        ctx.dialogs.open(dialog => <ctx.ui.Dialog title="TrajViz Obs" size="x-large"><div class="obs-expanded"><PaneView session={session} expanded close={() => dialog.close()} /></div></ctx.ui.Dialog>)
        outcome = 'success'
      } finally { controller.interaction(origin(session), 'pane.expand', outcome, started) }
    }
    createEffect(() => {
      const current = source()
      if (!snapshot() && !error() && !refreshing() && !job()) void controller.refresh(current)
    })
    const close = () => props.close ? props.close() : ctx.layout.close(key, props.session)
    const closePane = () => {
      const session = props.session
      props.close?.()
      ctx.layout.close(key, session)
    }
    const title = () => { const snap = snapshot(); return snap && !snap.empty && snap.title ? safeText(snap.title) : '' }
    const saved = () => read(() => controller.saved(source()))
    const targetLabel = () => {
      const selected = view().selected
      if (!selected || !saved()) return t('Current session')
      return selected.selector ? t('Saved capture') + ' · ' + safeText(selected.captureSessionID || selected.selector.split(/[\\/]/).pop() || selected.id)
        : t('Saved session') + ' · ' + safeText(selected.id)
    }
    const backToLive = () => {
      if (active()?.key !== props.session.key) return
      controller.currentOverview(source())
      scroll?.scrollTo({ top: 0 })
      refresh()
    }
    const focusTab = (event: KeyboardEvent, index: number) => {
      selectTab(index)
      ;(event.currentTarget as HTMLElement).querySelectorAll<HTMLButtonElement>('[role="tab"]')[index]?.focus()
    }
    const prompt = () => {
      const session = props.session.key
      if (props.expanded) close()
      queueMicrotask(() => {
        if (active()?.key === session) ctx.screen.current()?.composer.focus()
      })
    }
    const issueKey = (event: KeyboardEvent) => {
      const target = view().tab === 0 ? scroll?.querySelector('.obs-finding') : issueTarget(event.target as HTMLElement, scroll)
      if (!target) return notice(lang() === 'zh-CN' ? '请先打开并选中一个问题。' : 'Open and focus an issue first.')
      const action = target.querySelector<HTMLButtonElement>(`[aria-keyshortcuts="${event.key}"]`)
      if (action) action.click()
      else if (!job()) notice(event.key === 'e' ? (lang() === 'zh-CN' ? '此问题未关联步骤。' : 'No step is linked to this issue.')
        : t('No automatic fix is available for this issue.'))
    }
    const selectKey = (event: KeyboardEvent) => {
      const key = shortcut(event)
      if (!key) return
      const index = tabTarget(event, view().tab, TABS.length)
      if (index !== undefined) {
        claim(event)
        focusTab(event, index)
        return
      }
      if ((key === 'ArrowDown' || key === 'ArrowUp') && (event.target as HTMLElement).getAttribute('role') === 'tab') {
        claim(event)
        const pane = event.currentTarget as HTMLElement
        const first = key === 'ArrowUp' ? pane.querySelector<HTMLElement>('.obs-actions button:enabled')
          : scroll?.querySelector<HTMLElement>('summary,button:enabled,[tabindex="0"]') ?? pane.querySelector('input')
        first?.focus()
        return
      }
      if (scrollKey(event, scroll)) return
      const actions: Record<string, () => void> = {
        r: refresh, w: toggleWatch, d: dashboard, l: last, f: props.expanded ? close : expand,
        '/': () => (event.currentTarget as HTMLElement).querySelector<HTMLInputElement>('.obs-command input')?.focus(),
        '?': () => { void command('help pane', props.session) },
        x: closePane, Escape: prompt,
      }
      if (job() || loading()) actions.c = () => { void controller.cancel(source()) }
      if (saved()) actions['0'] = backToLive
      if (view().tab === 6) actions.e = toggleErrors
      const snap = snapshot()
      if (snap && !snap.empty && !job()) {
        if ((view().tab === 0 || view().tab === 2) && snap.issues.length) actions.e = actions.a = actions.i = () => issueKey(event)
        const action = detailActions(snap, view().tab, lang()).find(item => item.key === key)
        if (action) actions[key] = () => { void inspect(action.command) }
      }
      if (!Object.hasOwn(actions, key)) return
      claim(event)
      if (!event.repeat) actions[key]!()
    }
    return <div class="obs-ui obs-pane" onKeyDown={selectKey} aria-keyshortcuts="1 2 3 4 5 6 7 r w d l f x e 0 a i Escape j k">
      <header class="obs-header">
        <div class="obs-source obs-small obs-muted">
          <span title={targetLabel() + (title() ? ' · ' + title() : '')}>{targetLabel()}{title() && title() !== targetLabel() ? ' · ' + title() : ''}</span>
          <Show when={saved()} fallback={<time>{updated()}</time>}>
            <button type="button" class="obs-button obs-back" aria-keyshortcuts="0" onClick={backToLive}>← {t('Back to live session')} (0)</button>
          </Show>
        </div>
        <div class="obs-actions" role="group" aria-label={t('Session actions')}>
          <Action icon="dashboard" label={t('Dashboard')} primary shortcut="d" disabled={!!job()} run={dashboard} />
          <Action icon="refresh" label={t(refreshing() ? 'Refreshing…' : 'Refresh')} shortcut="r" disabled={refreshing()} run={refresh} />
          <Action icon="watch" label={t(saved() ? 'Manual refresh' : watchLabel(settings().watch))} primary
            shortcut="w" pressed={!saved() && settings().watch} disabled={saved()} run={toggleWatch} />
          <Show when={latest()}>
            <Action lang={lang()} icon="last" label={t('Last result')} shortcut="l" unread={latest()?.unread} run={last} />
          </Show>
          <span class="obs-spacer" />
          <Show when={!props.expanded}><Action lang={lang()} icon="expand" label={t('Expand')} shortcut="f" run={expand} /></Show>
          <Action lang={lang()} icon={props.expanded ? 'collapse' : 'close'} label={t(props.expanded ? 'Collapse' : 'Close')}
            shortcut={props.expanded ? 'f' : 'x'} run={close} />
        </div>
        <nav class="obs-tabs" role="tablist" aria-label="Diagnostic views. Tab cycles views, Down enters content, Up opens controls.">
          <For each={TABS}>{(tab, index) =>
            <button class="obs-button obs-tab" role="tab" aria-selected={view().tab === index()} tabIndex={view().tab === index() ? 0 : -1}
              data-short={lang() === 'zh-CN' ? ['概览', '工具', '问题', '模式', '代理', '窗口', '时序'][index()] : COMPACT_TABS[index()]} data-hint={t(tab) + ' (' + (index() + 1) + ')'} aria-label={t(tab)} aria-keyshortcuts={String(index() + 1)}
              aria-controls={`obs-${props.expanded ? 'expanded-' : ''}${props.session.id}-content`} onClick={() => selectTab(index())}>
              <kbd>{index() + 1}</kbd><span>{t(tab)}</span>
            </button>}
          </For>
        </nav>
      </header>
      <div class="obs-scroll" ref={scroll} tabIndex={0} role="tabpanel" id={`obs-${props.expanded ? 'expanded-' : ''}${props.session.id}-content`} aria-label={t(TABS[view().tab]!)}>
        <Show when={error() && !refreshing()}><div class="obs-error" role="alert">× {error()} <ctx.ui.Button onClick={refresh}>{t('Retry')}</ctx.ui.Button></div></Show>
        <Show when={job() || loading()}>
          <div class="obs-pending obs-row"><span role="status" class="obs-tone-info">⏳ {job()?.text ?? loading()?.text ?? t('Loading session data…')}</span>{elapsed()}
            <ctx.ui.Button onClick={() => { void controller.cancel(source()) }}>{t('Cancel')}</ctx.ui.Button>
          </div>
        </Show>
        <Show when={snapshot()}><DesktopDiagnostics lang={lang()} snapshot={snapshot()} tab={view().tab} openIssues={() => selectTab(2)}
          errorsOnly={view().errorsOnly} toggleErrors={toggleErrors}
          actions={job() ? undefined : inspect}
          canFix={!saved() && !error()} /></Show>
      </div>
      <footer class="obs-footer">
        <Show when={JSON.stringify([props.session.key, view().selected?.id])} keyed>{_key =>
          <CommandBar lang={lang()} toggleLanguage={() => { void command(lang() === 'zh-CN' ? 'language en' : 'language zh-CN') }} saved={saved()} help={() => { void command('help', props.session) }}
            run={(args, accepted) => {
              const tab = paneTab(args, lang())
              if (tab < 0) void command(args, props.session, true, accepted)
              else { selectTab(tab); accepted() }
            }} />
        }</Show>
      </footer>
    </div>
  }

  ctx.add(Style, css + diagnosticsStyles + chartStyles + resultStyles)
  ctx.add(Command, { id: 'obs', title: 'TrajViz Obs', description: 'Inspect session health, tools, agents, and context', group: 'TrajViz Obs', slash: { name: 'obs', arguments: true }, run: args => command(args) })
  const panelTab = { id: PANEL, title: 'TrajViz Obs', closable: 'compact' as const, tabbable: true }
  ctx.add(Panel, { id: PANEL, region: 'side', wide: true, mobile: { title: 'TrajViz Obs', order: 50, kind: 'menu', icon: 'window-analytics' }, list: input => input.open.includes(PANEL) ? [panelTab] : [],
    close: ({ session }) => controller.interaction(origin(session), 'pane.close', 'success', performance.now()),
    restore: ({ session }) => openPane(session),
    render: (props: PanelProps) => <ErrorBoundary fallback={(_, reset) => <div class="obs-ui obs-scroll" role="alert"><p>Unable to draw the pane.</p><ctx.ui.Button onClick={reset}>{t('Retry')}</ctx.ui.Button><ctx.ui.Button onClick={() => ctx.layout.close(key, props.session)}>{t('Close')}</ctx.ui.Button></div>}><PaneView session={props.session} /></ErrorBoundary> })
  ctx.add(MenuItem, { menu: 'session.panel', id: 'open', title: 'TrajViz Obs', icon: 'window-analytics', run: () => openPane() })
  ctx.add(ComposerPill, { id: 'status', show: input => {
    const source = origin(input.session)
    // The composer belongs to the live session even while the panel is pinned.
    if (!showStatus(source) || controller.saved(source)) return
    const status = statusLine(controller.snapshot(source), 72, false, lang())
    const loading = controller.loading(source)?.text
    return { label: loading ? '⏳ ' + loading : status.text, tone: loading ? undefined : status.tone,
      title: 'TrajViz Obs', icon: 'window-analytics', run: () => openPane(input.session) }
  } })

  // Keep a responder on every authenticated host, including while the pane/watch is closed.
  createEffect(() => { revision(); controller.cancelStaleUpdates() })
  createKeyed(() => ctx.servers.list().map(id => ctx.servers.get(id)).filter((server): server is NonNullable<typeof server> => !!server).map(server => ({ server, client: server.client })), hosts => {
    for (const { server, client } of hosts) {
      const rpc = client.rpc(Obs)
      const changed = (id: string) => {
        const session = active()
        if (!settings().watch || !session || session.server.client !== client) return
        const source = origin(session), target = controller.target(source)
        if (controller.saved(source)) return
        if ((ctx.layout.state(key, session) === 'visible' || showStatus(source)) && (target.id === id || server.data.session.family(target.id).includes(id))) controller.schedule(source)
      }
      const stopChanged = rpc.events.on('changed', event => changed(event.data.sessionID))
      const stopProgress = rpc.events.on('progress', event => controller.progress(event.data.runID, event.data.text, client))
      const requests = new Map<string, AbortController>()
      const stopCapture = rpc.events.on('capture', event => {
        if (server.client !== client || requests.has(event.data.requestID)) return
        const request = new AbortController(); requests.set(event.data.requestID, request)
        const signal = AbortSignal.any([ctx.signal, request.signal, AbortSignal.timeout(15_000)])
        void (async () => {
          try {
            const source = await captureSession(client, event.data.sessionID, signal)
            if (server.client !== client) return
            await rpc.sync({ source, requestID: event.data.requestID }, { location: { directory: source.directory }, signal })
          } catch { /* A closed session or another window can finish this request first. */ }
          finally { requests.delete(event.data.requestID) }
        })()
      })
      const stopNative = server.data.listen(({ details }) => {
        if (details.type === 'server.connected') {
          controller.cancelStaleUpdates(client)
          controller.resetInteractionConsent(client)
        } else if (/^session\.(?:step\.|execution\.|compaction\.|tool\.|usage\.|revert\.|deleted|moved)/.test(details.type)) {
          const data = details.data as { sessionID?: unknown }
          if (typeof data.sessionID === 'string') changed(data.sessionID)
        }
      })
      onCleanup(() => { stopChanged(); stopProgress(); stopCapture(); stopNative(); for (const request of requests.values()) request.abort() })
    }
    const session = active()
    if (session && (showStatus(origin(session)) || ctx.layout.state(key, session) === 'visible')) controller.schedule(origin(session))
  }, { equals: (before, after) => before.length === after.length && before.every((host, index) => host.client === after[index]?.client) })
  createEffect(() => {
    const session = active()
    if (settings().statusline && session) {
      const source = origin(session)
      if (!read(() => controller.snapshot(source)) && !read(() => controller.error(source)) && !controller.refreshing(source)) void controller.refresh(source)
    }
  })
  return () => controller.dispose()
}

export default Plugin.define({ ...declaration, setup })
