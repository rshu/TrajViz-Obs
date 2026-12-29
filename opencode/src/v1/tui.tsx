import { helpText, languageCommand, localizedIssue, localizedPageLabel, type Language } from '../shared/language.js'
import { caption, keyLabel } from '../ui-language.js'
import type { TuiPluginApi, TuiPluginModule } from '@opencode-ai/plugin/tui'
import type { ScrollBoxRenderable } from '@opentui/core'
import { useKeyboard, useTerminalDimensions } from '@opentui/solid'
import { createEffect, createMemo, createSignal, For, on, onCleanup, onMount, Show } from 'solid-js'
import { z } from 'zod'
import { StatusFooter } from '../tui-status.js'
import { Backend } from '../backend.js'
import { openDashboard } from '../open-dashboard.js'
import { healthRowTone, metricTone, resultFragments } from '../presentation.js'
import { palette, DiagnosticTabs, Diagnostics } from './diagnostics.js'
import { CANCELLED, fmtSecs, issueLabel, statusIcon, UNKNOWN } from '../shared/display.js'
import { horizontalRule, lineGaugeParts, panePercent } from '../shared/tui-widgets.js'
import { scrollbarOptions } from '../tui-frame.js'
import { terminalCopyAction } from '../tui-copy.js'
import { ViewPages } from '../tui-pages.js'
import type { CommandResult } from '../rpc.js'
import { parseArgs, quoteOption } from '../shared/args.js'
import { commandUsageOutcome } from '../telemetry.js'
import { issueNavigation, type IssueCursor } from '../tui-issues.js'
import { detailActions, ShortcutGuide, TerminalToolbar } from '../tui-shortcuts.js'
import {
  ASK_ISSUE, PAGED_COMMANDS, TABS, canReopen, commandDisplay, copyInTerminal, errorMessage, localTime,
  metrics, modelCopyAction, resultNavigation, resultText, safeText, statusEnabled, watchLabel, withTarget, type DisplayResult, type PageRequest,
} from '../tui-model.js'
import { currentSession, registerCommands, terminalHost } from './host.js'
import { TerminalController } from './controller.js'

const options = z.object({
  python: z.string().min(1).optional(), trajvizSource: z.string().min(1).optional(), cacheRoot: z.string().min(1).optional(),
  llm: z.literal('env').optional(), labelMaxSteps: z.number().int().min(1).max(10000).optional(), openBrowser: z.boolean().optional(),
  watch: z.boolean().optional(), statusline: z.boolean().optional(), dashboardPort: z.number().int().min(0).max(65535).optional(),
}).strict()

type Summary = NonNullable<CommandResult['snapshot']>
type Pin = { selection: string; path?: string; owner: string; sessionID: string; snapshot: Summary; saved: boolean }

const scrollKeys = ['up', 'down', 'j', 'k', 'pageup', 'pagedown', 'home', 'end']
function scrollDialog(box: ScrollBoxRenderable | undefined, key: string) {
  if (!box) return
  if (key === 'home' || key === 'end') box.scrollTo(key === 'home' ? 0 : box.scrollHeight)
  else if (key === 'up' || key === 'down' || key === 'j' || key === 'k') box.scrollBy(key === 'up' || key === 'k' ? -1 : 1)
  else box.scrollBy(key === 'pageup' ? -1 : 1, 'viewport')
}

function dialogScroll(api: TuiPluginApi, scroll: () => ScrollBoxRenderable | undefined,
  snapshotKey?: (key: string, repeated?: boolean) => boolean) {
  // Otherwise OpenCode's page keys can dismiss a confirmation and scroll
  // the underlying conversation. Own them only while this dialog is mounted.
  onCleanup(api.keymap.registerLayer({
    mode: 'modal', priority: 100,
    // Keymaps run before useKeyboard. Intercept Escape here so it can
    // dismiss a shortcut guide without closing the containing dialog.
    bindings: [...scrollKeys, ...(snapshotKey ? ['?', 'shift+/', 'shift+?', 'escape'] : [])].map(key => ({ key, cmd: ctx => {
      if (!snapshotKey?.(key, ctx?.event?.repeated)) scrollDialog(scroll(), key)
    } })),
  }))
}

function textRows(text: string, columns: number) {
  return text.split('\n').reduce((n, line) => n + Math.max(1, Math.ceil(Bun.stringWidth(line) / columns)), 0)
}

// The host's DialogConfirm clips long plans. Scroll the review text only so
// both choices remain visible, and let the dialog stack handle Escape.
function confirm(api: TuiPluginApi, title: string, message: string, signal: AbortSignal, lang: Language): Promise<boolean> {
  return new Promise(resolve => {
    const owner = currentSession(api)
    let settled = false
    const cancel = () => finish(false)
    function finish(accepted: boolean, close = true) {
      if (settled) return
      settled = true
      signal.removeEventListener('abort', cancel)
      resolve(accepted && owner === currentSession(api))
      if (close) api.ui.dialog.clear()
    }
    if (signal.aborted) return resolve(false)
    const Review = () => {
      createEffect(() => { if (currentSession(api) !== owner) cancel() })
      const size = useTerminalDimensions()
      const color = palette(api)
      const text = safeText(message)
      const rows = () => {
        const available = Math.floor(size().height * 0.75) - 9
        return Math.max(2, Math.min(18, available, textRows(text, Math.max(12, Math.min(90, size().width - 10)))))
      }
      let scroll: ScrollBoxRenderable | undefined
      dialogScroll(api, () => scroll)
      // The submit key that opened this dialog must never approve it.
      let ready = false
      onMount(() => {
        const timer = setTimeout(() => { ready = true }, 0)
        onCleanup(() => clearTimeout(timer))
      })
      useKeyboard(event => {
        if (event.ctrl || event.meta || event.shift) return
        if (event.name === 'n' || event.name === 'x' || event.name === 'escape') {
          event.preventDefault()
          cancel()
        } else if (event.name === 'y' || event.name === 'return') {
          event.preventDefault()
          if (ready && !event.repeated) finish(true)
        }
      })
      const ruleW = () => Math.max(12, Math.min(90, size().width - 10))
      const ascii = process.env.TERM === 'dumb'
      return <box flexDirection="column" paddingX={2} paddingBottom={1} gap={1}>
        <box flexDirection="column" flexShrink={0}>
          <text fg={color('info')}><b>{caption(lang, safeText(title))}</b></text>
          <text fg={color('muted')} wrapMode="none" truncate>{horizontalRule(ruleW(), ascii)}</text>
        </box>
        <scrollbox ref={scroll} height={rows()} scrollX={false}
          verticalScrollbarOptions={scrollbarOptions(color('info'))}>
          <text fg={color()}>{text}</text>
        </scrollbox>
        <box flexDirection="column" flexShrink={0}>
          <text fg={color('muted')} wrapMode="none" truncate>{horizontalRule(ruleW(), ascii)}</text>
          <box flexDirection="row" flexWrap="wrap" columnGap={2}>
            <text fg={color('muted')} onMouseDown={cancel}>[Esc/n {caption(lang, 'Cancel')}]</text>
            <text fg={color('agent')} onMouseDown={() => finish(true)}><b>[Enter/y {lang === 'zh-CN' ? '确认' : 'Confirm'}]</b></text>
            <text fg={color('muted')}>↑↓ j/k PgUp/PgDn {lang === 'zh-CN' ? '滚动' : 'scroll'}</text>
          </box>
        </box>
      </box>
    }
    signal.addEventListener('abort', cancel, { once: true })
    api.ui.dialog.replace(() => <Review />, () => finish(false, false))
    api.ui.dialog.setSize('xlarge')
  })
}

const plugin: TuiPluginModule = {
  id: 'trajviz-obs',
  async tui(api, config) {
    const settings = options.parse(config ?? {})
    const { signal } = api.lifecycle
    const [lang, setLangState] = createSignal<Language>(api.kv.get<string>('obs.language', 'en') === 'zh-CN' ? 'zh-CN' : 'en')
    const setLang = (value: Language) => { api.kv.set('obs.language', value); setLangState(value) }
    const t = (label: string) => caption(lang(), label)
    const [watch, setWatch] = createSignal(api.kv.get('obs.watch', settings.watch ?? true))
    const [status, setStatus] = createSignal(api.kv.get('obs.statusline', settings.statusline))
    const [pane, setPane] = createSignal<Pin>()
    const [latest, setLatest] = createSignal<CommandResult>()
    const [working, setWorking] = createSignal('')
    let modelProgress: ((text: string) => void) | undefined
    const [refreshPhase, setRefreshPhase] = createSignal('')
    const pending = () => working() || refreshPhase()
    const color = palette(api)
    const notify = (message: string, duration = 3500) => api.ui.toast({ title: 'TrajViz Obs', message: safeText(message), duration })
    const preference = (name: 'watch' | 'statusline', value?: boolean) => {
      if (value !== undefined) {
        api.kv.set('obs.' + name, value)
        if (name === 'watch') setWatch(value)
        else setStatus(value)
        if (value) scheduleRefresh(currentSession(api), 'initial', 0)
      }
      return name === 'watch' ? watch() : showStatus(currentSession(api))
    }
    // OpenCode fills state.path during initial sync, after loading plugins.
    let host: TerminalController | undefined
    function controller() {
      const directory = api.state.path.directory || process.cwd()
      if (!host) host = new TerminalController(new Backend(terminalHost(api, directory), settings), {
        currentSession: () => currentSession(api),
        confirm: (title, message, signal) => confirm(api, title, message, signal, lang()), notify, preference,
        progress: text => modelProgress?.(text),
        closePane: () => setPane(undefined),
      }, signal)
      if (host.backend.ctx.location.directory !== directory) throw new Error('The OpenCode directory changed. Reopen the terminal to use Obs here.')
      return host
    }
    function selection(result: CommandResult, args: string) {
      if (!result.sessionID) return ''
      const { flags } = parseArgs(args)
      if (typeof flags.session !== 'string') return ''
      const capture = typeof flags['session-id'] === 'string' ? ' ' + quoteOption('session-id', flags['session-id']) : ''
      return ' ' + quoteOption('session', result.path ?? flags.session) + capture
    }
    type Position = { cursor?: IssueCursor; citation?: number; errorsOnly?: boolean }
    type Origin = Position & { pinID?: string; back?(): void; page?: PageRequest; pages?: ViewPages }
    const results = new Map<string, { result: CommandResult; args: string; pages?: ViewPages; page?: PageRequest }>()
    function show(result: CommandResult, args: string, initialTab = 0, expanded = false, origin?: Origin, reopen = false, cachedPage?: DisplayResult) {
      const [tab, setTab] = createSignal(initialTab)
      const [full, setFull] = createSignal(expanded)
      const owner = currentSession(api), target = selection(result, args)
      let visible = true
      let scroll: ScrollBoxRenderable | undefined
      const select = (index: number) => { setTab(index); scroll?.scrollTo(0); host?.track('pane.tab') }
      const displayed = cachedPage ?? origin?.pages?.read(args) ?? commandDisplay(result)
      const page = resultNavigation(args, displayed.data, origin?.page)
      const fullText = safeText(parseArgs(args).sub === 'help' ? helpText(lang(), displayed.text) : displayed.text)
      const text = fullText.length <= 64000 ? fullText : fullText.slice(0, 64000) +
        (modelCopyAction({ args, data: displayed.data }) ? '\nDisplay clipped. Press c to copy the full response.' : '\nDisplay clipped. Use /obs json for full session data.')
      const snapshot = result.snapshot
      const copy = snapshot ? undefined : terminalCopyAction({ args, data: displayed.data, text, url: result.url })
      const copyResult = () => {
        if (!copy || !visible || signal.aborted || pending() || owner !== currentSession(api)) return
        notify(copyInTerminal(api.renderer, copy.value))
      }
      const saved = !!snapshot && !!target && owner !== 'home'
      const manual = !!snapshot && !!target && !!result.path
      const facts = snapshot && !snapshot.empty ? snapshot : undefined
      const jump = (args: string, from: Origin) => {
        if (!visible || host?.busy || owner !== currentSession(api)) return
        api.ui.dialog.clear()
        void run(args, undefined, from).catch(error => notify(errorMessage(error)))
      }
      const open = () => { if (result.url) void openDashboard(result.url, text => notify(text)) }
      if (!reopen && settings.openBrowser) open()
      const Result = () => {
        const size = useTerminalDimensions()
        const position = () => ({ cursor: nav.selection(), citation: nav.citation(), errorsOnly: nav.errorsOnly() })
        const back = () => {
          const saved = { ...position(), pinID: origin?.pinID }
          return () => show(result, args, tab(), full(), saved, true)
        }
        const nav = issueNavigation({
          snapshot: () => facts, tab, selectTab: select, initial: origin?.cursor, initialCitation: origin?.citation,
          initialErrorsOnly: origin?.errorsOnly, resetScroll: () => scroll?.scrollTo(0),
          // OpenCode 1 cannot fork in another worktree. Offer read-only
          // guidance from this snapshot, never dispatch auto_fix or --apply.
          canFix: () => true,
          reviewOnly: (issue, step) => {
            if (!visible || host?.busy || owner !== currentSession(api)) return
            const idx = facts ? Math.max(0, facts.issues.indexOf(issue)) : 0
            const display = localizedIssue(lang(), issue)
            const lines = [
              t('Fix preview · OpenCode 1 supports manual review only.'),
              issueLabel(display, idx, false), step === undefined ? '' : t('Step') + ' ' + step,
              display.evidence && step !== undefined && display.steps[0] !== step
                ? t('First occurrence') + ' · ' + display.evidence : display.evidence,
              display.detail, display.suggestion || display.why,
              (lang() === 'zh-CN' ? '下一步：/obs issue_export' : 'Next: /obs issue_export') + target,
            ]
            show({ text: lines.filter(Boolean).join('\n') }, 'issues', 0, full(), { back: back() }, true)
          },
          run: async command => {
            const request = withTarget(command, target), from = { back: back() }
            if (!command.startsWith('analyze ')) return jump(request, from)
            if (!visible || host?.busy || owner !== currentSession(api)) return
            const accepted = await confirm(api, ASK_ISSUE.title, ASK_ISSUE.message, signal, lang())
            if (signal.aborted || currentSession(api) !== owner) return
            if (!accepted) {
              notify(CANCELLED)
              // The 1.x confirmation replaces the pane. Recover its cursor
              // unless another dialog has taken over in the meantime.
              if (!api.ui.dialog.open) from.back()
              return
            }
            void run(request, undefined, from).catch(error => notify(errorMessage(error)))
          },
        })
        const [guide, setGuide] = createSignal(false)
        let guideScroll: ScrollBoxRenderable | undefined
        const snapshotKey = (key: string, repeated = false) => {
          if (!visible || currentSession(api) !== owner) return true
          if (key === 'escape') {
            if (!repeated) {
              if (guide()) setGuide(false)
              else api.ui.dialog.clear()
            }
          } else if (key === '?' || key === 'shift+/' || key === 'shift+?') {
            if (!repeated) setGuide(open => !open)
          } else return !guide() && nav.handle(key)
          return true
        }
        dialogScroll(api, () => guide() ? guideScroll : scroll, snapshot ? snapshotKey : undefined)
        const [width, setWidth] = createSignal(0)
        const columns = () => Math.max(12, width() || size().width - 18)
        const bodyText = createMemo(() => displayed.tableSource ? resultText({ ...displayed, text }, columns(), Bun.stringWidth) : text)
        const backLabel = () => !page?.previous ? t('Back') : lang() === 'zh-CN' ? t('Previous page') : 'Prev'
        // The native dialog reserves a quarter of the terminal above its content.
        const overview = () => !!facts && tab() === 0
        // The modal already names the active tab. Reserve a separate title
        // for saved sessions, command results and roomier terminals.
        const titleVisible = () => !facts || !!target || size().height >= 28
        const showRules = () => size().height >= (overview() ? 30 : 24)
        const topRule = () => showRules() && !overview()
        const rows = () => {
          const chrome = (snapshot ? (columns() < 82 ? 10 : 9) : 6) + Number(topRule()) + Number(showRules()) - Number(!titleVisible())
          const available = Math.floor(size().height * 0.75) - chrome
          const max = full() ? available : 25
          return Math.max(3, Math.min(max, available, snapshot ? max : textRows(bodyText(), columns())))
        }
        const changePage = (request?: PageRequest) => {
          if (!visible || host?.busy || owner !== currentSession(api)) return
          if (!request) return origin?.back?.()
          const next = { ...origin, page: request.back }
          const local = origin?.pages?.read(request.args)
          if (local) {
            results.set(owner, { result, args: request.args, pages: origin?.pages, page: request.back })
            return show(result, request.args, 0, full(), next, true, local)
          }
          void run(request.args, { visible: () => visible, tab, full }, next).catch(error => notify(errorMessage(error)))
        }
        const last = () => {
          if (!pending() && results.has(owner)) jump('last', { back: back() })
        }
        const live = () => {
          if (!visible || !saved || host?.busy || owner !== currentSession(api)) return
          void run('overview', { visible: () => visible, tab: () => 0, full }, { pinID: origin?.pinID })
            .catch(error => notify(errorMessage(error)))
        }
        const footerAction = (key: string) => {
          if (!visible || currentSession(api) !== owner || guide()) return
          if (key === '?') snapshotKey(key)
          else if (key === 'l') last()
          else if (key === 'c' && pending()) void run('cancel')
          else if (key === 'x') api.ui.dialog.clear()
          else if (key === 'w' && !manual) {
            const value = preference('watch', !watch())
            host?.track('watch')
            notify(t(watchLabel(value)))
          } else if (key === 'f') {
            setFull(value => !value)
            api.ui.dialog.setSize(full() ? 'xlarge' : 'large')
            host?.track('pane.expand')
          } else if (key === 'r' || key === 'd') {
            if (host?.busy) return
            if (key === 'r' && result.sessionID && !result.path) host?.backend.invalidate(result.sessionID)
            const next = (key === 'r' ? 'overview' : 'dashboard') + target
            void run(next, { visible: () => visible, tab, full, position, back }, { pinID: origin?.pinID }).catch(error => notify(errorMessage(error)))
          }
        }
        useKeyboard(event => {
          if (event.defaultPrevented || event.ctrl || event.meta || event.super || event.hyper || event.option ||
            !visible || currentSession(api) !== owner) return
          // Legacy terminals send a literal '?'. Kitty and modifyOtherKeys
          // may instead report Shift+/ or Shift+?.
          if (snapshot && (event.name === '?' || event.sequence === '?' || (event.shift && event.name === '/'))) {
            event.preventDefault()
            snapshotKey('?', event.repeated)
            return
          }
          if (guide()) {
            event.preventDefault()
            if (event.shift) return
            if (event.name === 'escape') snapshotKey('escape', event.repeated)
            else if (scrollKeys.includes(event.name)) scrollDialog(guideScroll, event.name)
            return
          }
          if (event.name === 'tab' && snapshot) {
            event.preventDefault()
            select((tab() + TABS.length + (event.shift ? -1 : 1)) % TABS.length)
            return
          }
          if (event.shift) return
          if (event.repeated && !['j', 'k'].includes(event.name)) return
          const key = event.name
          if (key === 'x' || key === 'escape') api.ui.dialog.clear()
          else if (key === '0' && saved) live()
          else if (key === 'c' && pending()) void run('cancel')
          else if (key === 'c' && copy) copyResult()
          else if (key === 'o') open()
          else if (key === 'b' && (page?.previous || origin?.back)) changePage(page?.previous)
          else if (key === 'n' && page?.next) changePage(page.next)
          else if (key === 'b' || key === 'n') scroll?.scrollBy(key === 'b' ? -1 : 1, 'viewport')
          else if (snapshot && nav.handle(key)) { event.preventDefault(); return }
          else if (key === 'j' || key === 'k') scroll?.scrollBy(key === 'j' ? 1 : -1)
          else if (!snapshot) return
          else if (key === 'l') last()
          else if (/^[1-7]$/.test(key)) select(Number(key) - 1)
          else if (['r', 'w', 'd', 'f'].includes(key)) footerAction(key)
          else {
            const action = detailActions(facts, tab()).find(action => action.key === key)
            if (!action) return
            nav.run(action.command)
          }
          event.preventDefault()
        })
        const ascii = process.env.TERM === 'dumb'
        const issueCount = facts ? (facts.counts.issues ?? facts.issues.length) : 0
        const frags = createMemo(() => resultFragments(bodyText(), snapshot, displayed.data))
        const measure = (box?: ScrollBoxRenderable) => { if (box && box.width > 2) setWidth(box.width - 2) }
        // Keep the diagnostics mounted so the guide has its own scroll
        // position without disturbing the selected issue or cited step.
        const Content = () => <box visible={!guide()} flexDirection="column" paddingX={2} paddingBottom={1}>
          <Show when={snapshot}>
            <DiagnosticTabs lang={lang()} tab={tab()} width={columns()} color={color} issues={issueCount} select={select} />
          </Show>
          <Show when={titleVisible()}>
            <Show when={snapshot} fallback={
              <text fg={color('info')}><b>TrajViz Obs · {safeText(args.trim() || parseArgs(args).sub)}</b></text>
            }>
              <text fg={color(target ? 'warning' : 'muted')} wrapMode="none" truncate>
                {t(target ? 'Saved session' : 'Current session')}{manual ? ' · ' + t('Manual refresh') : ''}{facts?.title ? ' · ' + safeText(facts.title).replace(/\s+/g, ' ').trim() : ''}
              </text>
            </Show>
          </Show>
          <Show when={pending()}><text fg={color('info')} onMouseDown={() => {
            if (!visible || currentSession(api) !== owner) return
            void run('cancel').catch(error => notify(errorMessage(error)))
          }}>{statusIcon('pending')} c {t('Cancel')} · {pending()}</text></Show>
          <Show when={topRule()}>
            <text fg={color('muted')} wrapMode="none" truncate>{horizontalRule(columns(), ascii)}</text>
          </Show>
          <scrollbox ref={scroll} height={rows()} scrollX={false} contentOptions={{ gap: overview() && size().height < 32 ? 0 : 1 }}
            verticalScrollbarOptions={scrollbarOptions(color('info'))}
            onSizeChange={() => measure(scroll)}>
            <Show when={snapshot} fallback={<text fg={color()} wrapMode="word">
              <For each={frags()}>{frag => <span style={{ fg: color(frag.tone) }}><Show when={frag.emphasis} fallback={frag.text}><b>{frag.text}</b></Show></span>}</For>
            </text>}>
              <Diagnostics lang={lang()} snapshot={snapshot!} tab={tab()} summary={!full()} width={columns()} rows={rows()} color={color} nav={nav} />
            </Show>
          </scrollbox>
          <Show when={showRules()}>
            <text fg={color('muted')} wrapMode="none" truncate>{horizontalRule(columns(), ascii)}</text>
          </Show>
          <box flexDirection="row" flexWrap="wrap" flexShrink={0}>
            <Show when={page?.previous || page?.next}><text fg={color('muted')}>{localizedPageLabel(lang(), page!.label)} </text></Show>
            <Show when={!pending() && copy}>{action => <text fg={color('info')} onMouseDown={copyResult}>[{keyLabel(lang(), action().label)}] </text>}</Show>
            <Show when={saved}><text fg={color('info')} onMouseDown={live}>{columns() < 36 ? '0 ' : '[0 ' + t('Live') + '] '}</text></Show>
            <Show when={page?.previous || origin?.back}><text fg={color('info')} onMouseDown={() => changePage(page?.previous)}>[b {backLabel()}] </text></Show>
            <Show when={page?.next}><text fg={color('info')} onMouseDown={() => changePage(page?.next)}>[n {lang() === 'zh-CN' ? t('Next page') : 'Next'}] </text></Show>
            <Show when={result.url}><text fg={color('agent')} onMouseDown={open}>[o {t('Open URL')}] </text></Show>
            <Show when={snapshot} fallback={<>
              <text fg={color('muted')} onMouseDown={() => { if (visible && currentSession(api) === owner) api.ui.dialog.clear() }}>[x {t('Close')}] </text>
              <text fg={color('muted')}>{lang() === 'zh-CN' ? '↑↓ j/k PgUp/PgDn 滚动 · Esc 关闭' : '↑↓ j/k PgUp/PgDn scroll · Esc close'}</text>
            </>}>
              {/* The two cells reserved for the scroll gutter are available below it. */}
              <TerminalToolbar width={columns() + 2 - (saved ? columns() < 36 ? 2 : 9 : 0)} lang={lang()} watch={watch()}
                manual={manual} pending={!!pending()} expanded={full()} hasLast={results.has(owner)} guide color={color} run={footerAction} />
            </Show>
          </box>
        </box>
        return <box flexDirection="column">
          <Content />
          <Show when={guide()}>
            <box flexDirection="column" paddingX={2} paddingBottom={1}>
              <scrollbox ref={guideScroll} height={rows() + 1 + Number(titleVisible()) + Number(topRule()) + Number(showRules())}
                scrollX={false} contentOptions={{ gap: 1 }}
                verticalScrollbarOptions={scrollbarOptions(color('info'))} onSizeChange={() => measure(guideScroll)}>
                <ShortcutGuide lang={lang()} version={1} nav={nav} tab={tab()} width={columns()} ascii={ascii} color={color}
                  snapshot={facts} saved={saved} manual={manual} hasLast={results.has(owner)} pending={!!pending()} />
              </scrollbox>
              <text fg={color('info')} onMouseDown={() => snapshotKey('escape')}>Esc / ? {t('Back')}</text>
            </box>
          </Show>
        </box>
      }
      api.ui.dialog.replace(() => <Result />, () => { visible = false })
      api.ui.dialog.setSize(snapshot && !full() ? 'large' : 'xlarge')
    }
    let progress: ReturnType<typeof setInterval> | undefined
    const refreshing = new Map<string, { owner: string; controller: AbortController }>()
    async function run(args: string, parent?: { visible(): boolean; tab(): number; full(): boolean; position?(): Position; back?(): () => void }, origin?: Origin) {
      const id = currentSession(api)
      const choice = languageCommand(args, lang())
      if (choice) { setLang(choice.language); notify(choice.text); return }
      if (args.trim() === 'last') {
        const cached = results.get(id)
        if (!cached) return notify('No completed Obs result in this session.')
        return show(cached.result, cached.args, 0, false, { ...origin, pages: cached.pages, page: cached.page }, true)
      }
      const active = controller()
      const { sub, flags, positional } = parseArgs(args)
      if (sub === 'cancel' && !active.busy && refreshing.size) {
        const local = [...refreshing].filter(([, request]) => request.owner === id)
        if (!local.length) return notify('No active Obs command.')
        for (const [target, request] of local) {
          clearTimeout(refresh.get(target)); refresh.delete(target)
          request.controller.abort()
        }
        setRefreshPhase('')
        return notify('Refresh cancelled.')
      }
      // The prompt stays usable for /obs cancel. A concurrent cancel or busy
      // reply must not take ownership of the running command's indicator.
      const started = performance.now()
      let activity = sub === 'overview' ? t(parent ? 'Refreshing…' : 'Analyzing session…')
        : sub === 'dashboard' && positional[0] !== 'stop' ? (lang() === 'zh-CN' ? '正在启动仪表盘…' : 'Starting dashboard…')
        : 'Obs · ' + safeText(sub)
      const tick = () => {
        const elapsed = Math.floor((performance.now() - started) / 1000)
        setWorking(`${activity} · ${elapsed < 60 ? elapsed + 's' : fmtSecs(elapsed)}`)
      }
      const timer = active.busy ? undefined : setInterval(tick, 1000)
      const phase = (text: string) => {
        if (timer && !signal.aborted && id === currentSession(api)) { activity = safeText(text); tick() }
      }
      if (timer) { progress = timer; modelProgress = phase; tick() }
      try {
        const prefetch = PAGED_COMMANDS.includes(sub) && flags.json === undefined
        const result = await active.backend.runtime.withSetupProgress(phase, () => active.run(id, args, prefetch))
        if (signal.aborted || currentSession(api) !== id) return
        const dismissed = parent && !parent.visible()
        if (result.snapshot && result.sessionID) {
          accept(result.sessionID, result.snapshot)
          // Only a modal opened from this pin may retarget the sidebar.
          if (!dismissed && origin?.pinID && pinned(id)?.sessionID === origin.pinID && result.sessionID === id && !flags.session)
            setPane({ owner: id, selection: '', sessionID: id, snapshot: result.snapshot, saved: false })
          if (sub === 'pane') {
            setPane({ path: result.path, selection: selection(result, args), owner: id, sessionID: result.sessionID, snapshot: result.snapshot, saved: !!result.path })
            notify('Pinned. Widen the terminal if the sidebar is hidden.', 2000)
            return
          }
        }
        // A closed or superseded review must never reopen over the next dialog.
        if (sub === 'pane' || sub === 'cancel' || commandUsageOutcome(result) === 'cancelled') return notify(result.text)
        if (prefetch) {
          const pages = origin?.pages ?? new ViewPages()
          if (pages.add(result)) origin = { ...origin, pages }
          else if (origin?.pages) origin = { back: origin.back }
        }
        if (!result.snapshot && !active.busy && canReopen(args, result.data)) {
          results.delete(id)
          results.set(id, { result, args, pages: origin?.pages, page: origin?.page })
          if (results.size > 8) results.delete(results.keys().next().value!)
        }
        if (dismissed) {
          if (results.get(id)?.result === result) notify('Result ready. Reopen with /obs last.')
          return
        }
        // Keep navigation responsive while a refresh is running. Restore the
        // position from the moment the new snapshot replaces the old one.
        if (result.snapshot && parent?.position) origin = { ...origin, ...parent.position() }
        if (!result.snapshot && parent?.back) origin = { ...origin, back: parent.back() }
        show(result, args, parent?.tab(), parent?.full(), origin)
      } finally {
        if (timer) {
          clearInterval(timer)
          progress = undefined
          modelProgress = undefined
          setWorking('')
        }
      }
    }
    const unregister = registerCommands(api, args => {
      void run(args).catch(error => { if (!signal.aborted) notify(errorMessage(error)) })
    })
    const pinned = (id: string) => pane()?.owner === id ? pane() : undefined
    const selected = (id: string) => latest()?.sessionID === id ? latest()?.snapshot : undefined
    const showStatus = (id: string) => statusEnabled(status(), selected(id))
    api.slots.register({ slots: {
      app_bottom: () => <Show when={pending() && !api.ui.dialog.open}><text fg={color('info')} wrapMode="none" truncate>{statusIcon('pending')} {pending()} · /obs cancel</text></Show>,
      sidebar_content: (_ctx, props) => <Show when={pinned(props.session_id)}>{pin => {
        const isCurrent = () => pin().owner === currentSession(api) && !signal.aborted
        const open = () => {
          if (!isCurrent() || host?.busy) return
          const { selection, ...selected } = pin()
          show({ ...selected, text: '' }, 'overview' + selection, 0, false, { pinID: selected.sessionID })
        }
        const close = () => {
          if (!isCurrent()) return
          setPane(undefined)
          host?.track('pane.close')
        }
        // Keep these actions out of the composer's key bindings. The palette
        // exposes the same snapshot and selector as the sidebar buttons.
        onCleanup(api.keymap.registerLayer({ commands: [
          { name: 'trajviz.obs.tabs', namespace: 'palette', category: 'Session', title: 'Open pinned Obs tabs', run: open },
          { name: 'trajviz.obs.unpin', namespace: 'palette', category: 'Session', title: 'Close Obs sidebar', run: close },
        ] }))
        const snapshot = () => { const value = pin().snapshot; return value.empty ? undefined : value }
        const ascii = process.env.TERM === 'dumb'
        return <box flexDirection="column">
          <text fg={color('info')}><b>TrajViz Obs</b> · <span style={{ fg: color(pin().saved ? 'warning' : watch() ? 'success' : 'muted') }}>{t(pin().saved ? 'Saved' : watchLabel(watch()))}</span></text>
          <Show when={pin().owner !== pin().sessionID}><text fg={color('muted')}>{safeText(pin().sessionID)}</text></Show>
          <Show when={snapshot()} fallback={<text fg={color('muted')}>{t('Awaiting first turn')}</text>}>{snap => <>
            <For each={sidebarMetrics(snap())}>{row =>
              <text fg={color('muted')}>{t(row.label)} <span style={{ fg: color(row.tone) }}><b>{safeText(t(row.value))}</b></span></text>
            }</For>
            <Show when={typeof snap().context.current_pct === 'number' && Number.isFinite(snap().context.current_pct!)}>
              <text wrapMode="none" truncate>
                <span style={{ fg: color('muted') }}>{t('Context') + ' '}</span>
                <span style={{ fg: color(metricTone(snap(), 'Context')) }}>{lineGaugeParts((snap().context.current_pct ?? 0) / 100, 10, ascii).filled}</span>
                <span style={{ fg: color('muted') }}>{lineGaugeParts((snap().context.current_pct ?? 0) / 100, 10, ascii).unfilled}</span>
                <span style={{ fg: color(metricTone(snap(), 'Context')) }}>{` ${panePercent(snap().context.current_pct)}`}</span>
              </text>
            </Show>
          </>}</Show>
          <text fg={color('muted')} wrapMode="none" truncate>{horizontalRule(18, ascii)}</text>
          <box flexDirection="row" columnGap={1}>
            <text fg={color('info')} onMouseDown={() => { if (!api.ui.dialog.open) open() }}>[{t('Open tabs')}]</text>
            <text fg={color('muted')} onMouseDown={close}>[{t('Close')}]</text>
          </box>
        </box>
      }}</Show>,
      session_prompt_right: (_ctx, props) => {
        // Opening a saved session need not emit session.idle. A fast initial
        // turn can also finish before the terminal switches away from home.
        createEffect(on(() => props.session_id, id => scheduleRefresh(id, 'initial')))
        return <Show when={showStatus(props.session_id) && selected(props.session_id)}>
          <StatusFooter lang={lang()} snapshot={selected(props.session_id)} color={tone => color(tone ?? 'info')} />
        </Show>
      },
    } })
    // The status line always follows the active conversation. A pinned sidebar
    // can instead follow a different native session or show a saved capture.
    const refresh = new Map<string, ReturnType<typeof setTimeout>>()
    function accept(id: string, snapshot: Summary) {
      clearTimeout(refresh.get(id))
      refresh.delete(id)
      if (id === currentSession(api)) setLatest({ sessionID: id, snapshot, text: '' })
      setPane(pin => pin?.sessionID === id ? { ...pin, snapshot } : pin)
    }
    const invalidated = api.event.on('message.updated', e => host?.backend.invalidate(e.properties.info.sessionID))
    const idle = api.event.on('session.idle', e => scheduleRefresh(e.properties.sessionID, 'idle'))
    function scheduleRefresh(id: string, reason: 'initial' | 'idle', delay = 500) {
      const target = pinned(id)
      if (reason === 'initial' && target && target.sessionID !== id && !target.saved) {
        queueRefresh(target.sessionID, reason, delay)
      }
      queueRefresh(id, reason, delay)
    }
    function queueRefresh(id: string, reason: 'initial' | 'idle', delay: number) {
      const visible = () => {
        const owner = currentSession(api), pin = pinned(owner)
        if (signal.aborted || owner === 'home') return false
        return id === owner && showStatus(id) && (watch() || reason === 'initial')
          || watch() && pin?.sessionID === id && !pin.saved
      }
      if (!visible()) return
      clearTimeout(refresh.get(id))
      const timer = setTimeout(async () => {
        const request = new AbortController()
        try {
          if (!visible()) return
          if (host?.busy || refreshing.has(id)) return queueRefresh(id, reason, 500)
          const backend = controller().backend
          refreshing.set(id, { owner: currentSession(api), controller: request })
          backend.invalidate(id)
          const snapshot = await backend.runtime.withSetupProgress(phase => {
            if (!request.signal.aborted && visible()) setRefreshPhase(safeText(phase))
          }, () => backend.withSources(false, () => backend.snapshot(id, AbortSignal.any([request.signal, signal]))))
          if (refresh.get(id) === timer && visible()) accept(id, snapshot)
        } catch (error) {
          if (!request.signal.aborted && refresh.get(id) === timer && visible()) notify(errorMessage(error))
        } finally {
          if (refreshing.get(id)?.controller === request) refreshing.delete(id)
          if (!refreshing.size) setRefreshPhase('')
          if (refresh.get(id) === timer) refresh.delete(id)
        }
      }, delay)
      refresh.set(id, timer)
    }
    api.lifecycle.onDispose(async () => {
      clearInterval(progress)
      for (const timer of refresh.values()) clearTimeout(timer)
      refresh.clear()
      unregister(); invalidated(); idle()
      await host?.close()
    })
  },
}

function sidebarMetrics(snapshot: Exclude<Summary, { empty: true }>) {
  const tones = snapshot.health.map(row => healthRowTone(snapshot, row))
  const issues = snapshot.counts.issues ?? snapshot.issues.length
  const unavailable = snapshot.availability?.issues?.status === 'unavailable'
  const health = tones.includes('danger') ? { value: 'Needs attention', tone: 'danger' as const }
    : tones.includes('warning') ? { value: 'Warning', tone: 'warning' as const }
    : tones.length && tones.every(tone => tone === 'success') ? { value: 'Good', tone: 'success' as const }
    : { value: '', tone: 'neutral' as const }
  return [
    { label: 'Health', tone: health.tone, value: health.value ? statusIcon(health.tone) + ' ' + health.value : UNKNOWN },
    { label: 'Issues', value: unavailable ? UNKNOWN : issues ? '! ' + issues : '0', tone: issues && !unavailable ? 'warning' as const : 'neutral' as const },
    ...metrics(snapshot).filter(item => item.label !== 'Context' || !Number.isFinite(snapshot.context.current_pct)).map(item => ({ ...item, tone: metricTone(snapshot, item.label) })),
    { label: 'Updated', value: localTime(snapshot.generated_at), tone: 'muted' as const },
  ]
}

export default plugin
