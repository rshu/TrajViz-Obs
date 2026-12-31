import { languageCommand, commandResultText, localizedPageLabel, type Language } from '../shared/language.js'
import { caption, pageButtonLabel } from '../ui-language.js'
import plugin from '@opencode/plugin'
import ui from '@opencode/ui'
import { registerReview, resultBody, type ReviewOptions } from './dialogs.js'
import { connectEvents } from './events.js'
import { validateArguments } from '../command-args.js'
import { followTarget } from '../gui-target.js'
import type { CommandResult, RunInput } from '../rpc.js'
import { parseArgs, SUBCOMMANDS } from '../shared/args.js'
import { canCheckForUpdates, formatUpdateNotice, type UpdateNotice } from '../shared/update-notice.js'
import {
  ASK_ISSUE, canReopen, commandDisplay, detailActions, errorMessage, fixCopyAction, modelCopyAction, PAGED_COMMANDS,
  privateRetry, chineseTabs, resultNavigation, safeText, statusLine, TABS, COMPACT_TABS, type PageRequest,
} from '../tui-model.js'
import { ViewPages } from '../tui-pages.js'
import { renderPane, type ChartHover, type PaneDetails } from './pane.js'
import { execute, keyFor, refreshLive, rpc, update, type Job, type Origin } from './transport.js'

type Result = CommandResult & PageRequest & { ask?: boolean }
type State = {
  tab: number
  errorsOnly: boolean
  target?: Parameters<typeof followTarget>[2]
  snapshot?: CommandResult['snapshot']
  details?: PaneDetails
  hover?: ChartHover
  initialized?: boolean
  job?: Job
  controller?: AbortController
  progress?: string
  jobStartedAt?: number
  elapsedTimer?: ReturnType<typeof setInterval>
  error?: string
  lastFailed?: { args: string; ask: boolean }
  last?: Result
  unreadLast?: boolean
  updatedAt?: number
  updateNotice?: string
  pages: ViewPages
  version?: string
  childRevision?: number
  timer?: ReturnType<typeof setTimeout>
  draft?: string
  commandError?: string
  history: string[]
  historyIndex: number
  historyDraft: string
}

const MUTATING_SUBS = new Set(['auto_fix', 'update', 'setup', 'enable_telemetry', 'disable_telemetry', 'telemetry_destination'])
const COMMON_FLAGS = ['--session', '--limit', '--offset', '--dark', '--html', '--once', '--new', '--json']
const snapshotVersion = (s: Session, v: State) => s.messagesVersion + '/' + (v.childRevision ?? 0)
const row = (children: UiNode[]) => ui.row({ w: 'full', align: 'center', gap: 5, wrap: true }, children)
const note = (text: string, color: ui.Color = 'text-weak') =>
  ui.text(safeText(text), { w: 'full', color, size: 12, wrap: true, selectable: true })
const commandText = (raw: string) => raw.trim().replace(/^\/obs(?:\s+|$)/i, '')

function formatClock(timestamp: number): string {
  const date = new Date(timestamp)
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
}

function editDistance(a: string, b: string): number {
  const dp = Array.from({ length: a.length + 1 }, (_, i) => i)
  for (let j = 1; j <= b.length; j++) {
    let prev = dp[0]!
    dp[0] = j
    for (let i = 1; i <= a.length; i++) {
      const next = dp[i]!
      dp[i] = a[i - 1] === b[j - 1] ? prev : 1 + Math.min(prev, dp[i]!, dp[i - 1]!)
      prev = next
    }
  }
  return dp[a.length]!
}

const ALL_COMMANDS = [...new Set([...SUBCOMMANDS, ...TABS.map(t => t.toLowerCase())])]

function commandSuggestions(raw: string): string[] {
  const cleaned = commandText(raw)
  if (!cleaned) return []
  const parts = cleaned.split(/\s+/)
  if (parts.length === 1) {
    const lower = parts[0]!.toLowerCase()
    return ALL_COMMANDS.filter(c => c.toLowerCase().startsWith(lower) && c.toLowerCase() !== lower).slice(0, 5)
  }
  const tail = parts.at(-1)!
  if (tail.startsWith('-')) {
    const lower = tail.toLowerCase()
    return COMMON_FLAGS.filter(f => f.startsWith(lower) && f !== lower).slice(0, 4)
  }
  return []
}

function typoSuggestions(raw: string): string[] {
  const cleaned = commandText(raw)
  const head = cleaned.split(/\s+/)[0]?.toLowerCase()
  if (!head || head.startsWith('-')) return []
  return ALL_COMMANDS
    .map(cmd => ({ cmd, dist: editDistance(head, cmd.toLowerCase()) }))
    .filter(({ dist }) => dist > 0 && dist <= 2)
    .sort((a, b) => a.dist - b.dist || a.cmd.localeCompare(b.cmd))
    .slice(0, 3)
    .map(({ cmd }) => cmd)
}

export = plugin.defineWindow(ctx => {
  const sessions = ctx.GetService('Sessions'), server = ctx.GetService('Server')
  const dialog = ctx.GetService('Dialog'), layout = ctx.GetService('Layout')
  const system = ctx.GetService('System'), toast = ctx.GetService('Toast')
  const changed = ctx.CreateSignal(), editor = ctx.CreateEditor('')
  const store = ctx.GetService('Store')
  const watch = store.Value('watch', ctx.options.watch !== false)
  const status = store.Value('statusline', ctx.options.statusline !== false)
  const languageStore = store.Value('language', 'en')
  let lang: Language = languageStore.Get() === 'zh-CN' ? 'zh-CN' : 'en'
  const t = (label: string) => caption(lang, label)
  const button = (text: string, onPress: () => void, props: UiButtonProps = {}) =>
    ui.button({ text: t(text), size: 'small', onPress, ...props })
  const states = new Map<string, State>()
  const routed = () => sessions.Routed()
  const current = (s: Origin) => {
    const active = routed()
    return !!active && keyFor(active) === keyFor(s)
  }
  const review = registerReview(ctx, t)
  watch.Changed.Connect(() => changed.Fire())
  status.Changed.Connect(() => changed.Fire())
  languageStore.Changed.Connect(() => { lang = languageStore.Get() === 'zh-CN' ? 'zh-CN' : 'en'; changed.Fire() })
  let showing: Result | undefined, showingOrigin: Origin | undefined, showingLoading = false
  let checking = false, expanded = false

  const state = (s: Origin): State => {
    const key = keyFor(s)
    let value = states.get(key)
    if (!value) {
      value = { tab: 0, errorsOnly: false, pages: new ViewPages('desktop'), history: [], historyIndex: -1, historyDraft: '' }
      states.set(key, value)
      if (states.size > 16) for (const [id, old] of states) {
        if (id !== key && !old.job) {
          clearTimeout(old.timer)
          if (old.elapsedTimer) clearInterval(old.elapsedTimer)
          states.delete(id)
          break
        }
      }
    }
    return value
  }

  connectEvents(ctx, runID => {
    for (const { job } of states.values()) {
      if (job?.runID === runID && job.forking && !job.signal.aborted && job.current()) return job.origin
    }
  }, (s, id) => {
    // The parent's messagesVersion does not advance on a child's own tool calls.
    // A child can already be in the last snapshot or newly known to Desktop.
    const v = states.get(keyFor(s))
    if (!v?.snapshot || v.snapshot.empty || v.target || !watch.Get()) return
    if (!v.snapshot.agents.some(agent => agent.id === id)) {
      const seen = new Set<string>()
      let cursor: string | undefined = id
      while (cursor && cursor !== s.id && !seen.has(cursor)) {
        seen.add(cursor)
        cursor = sessions.Get(cursor, s.serverId)?.parentId
      }
      if (cursor !== s.id) return
    }
    v.childRevision = (v.childRevision ?? 0) + 1
    scheduled(s)
  })

  function gesture(s: Origin, feature: string) {
    task.spawn(async () => {
      try { await rpc(server, s, 'usageInteraction', { surface: 'desktop', feature, durationMs: 0, outcome: 'success' }) }
      catch { /* Optional usage reporting cannot interfere with the pane. */ }
    })
  }
  function notice(s: Session) {
    if (checking) return
    checking = true
    task.spawn(async () => {
      try {
        const data = await rpc<{ notice?: UpdateNotice; package?: { target: string } }>(server, s, 'updateNotice', {})
        const text = data.notice
          ? formatUpdateNotice(data.notice)
          : data.package?.target
            ? `Package update available (${data.package.target}). Update in Settings → Extensions → Plugins.`
            : undefined
        if (text && current(s)) {
          state(s).updateNotice = text
          toast.Info(text)
          changed.Fire()
        }
      } catch { checking = false }
    })
  }
  function show(result: Result, origin?: Origin) {
    showing = result
    showingOrigin = origin ?? routed() ?? undefined
    showingLoading = false
    if (showingOrigin) {
      const v = state(showingOrigin)
      if (v.last === result) v.unreadLast = false
    }
    if (!dialog.IsOpen('result')) dialog.Open('result')
    changed.Fire()
  }
  function copy(text: string) { system.CopyText(text); toast.Success(t('Copied')) }

  function navigatePage(dest: PageRequest) {
    const s = routed()
    if (!s || showingLoading) return
    const v = state(s)
    const cached = v.pages.read(dest.args)
    if (cached) {
      const visible: Result = { ...showing, ...cached, args: dest.args, back: dest.back }
      if (canReopen(dest.args, visible.data, visible.error)) v.last = visible
      showing = visible
      changed.Fire()
      return
    }
    showingLoading = true
    changed.Fire()
    if (!start(dest.args, false, dest.back, false, true)) {
      showingLoading = false
      changed.Fire()
    }
  }

  ctx.AddDialog({
    id: 'result', size: 'large', title: 'TrajViz Obs',
    onDismiss: () => { showing = undefined; showingOrigin = undefined; showingLoading = false },
    render: () => {
      const item = showing
      if (!item) return null
      const { sub } = parseArgs(item.args)
      const page = item.error ? undefined : resultNavigation(item.args, item.data, item.back)
      const action = item.error ? undefined : modelCopyAction(item) ?? fixCopyAction({ ...item, pending: false })
      const controls: UiNode[] = []
      if (item.error) {
        controls.push(
          button('Retry', () => { dialog.Close(); start(item.args, false, undefined, item.ask) }, { variant: 'primary' }),
          button('Run /obs doctor', () => { dialog.Close(); start('doctor') }),
        )
      }
      const resultText = commandResultText(lang, sub, item.text, item.data)
      controls.push(button('Copy result', () => copy(resultText)))
      if (action) controls.push(button('Copy ' + action.label.toLowerCase(), () => copy(action.value)))
      const url = item.url
      if (url && /^https?:\/\/[^\s]+$/i.test(url)) {
        controls.unshift(button('Open dashboard', () => system.OpenExternal(url), { variant: 'primary' }),
          button('Copy URL', () => copy(url)))
      }
      const pageLabel = page && localizedPageLabel(lang, page.label)
      const pageButton = (label: 'Previous' | 'Next', dest: PageRequest) =>
        button(pageButtonLabel(lang, label), () => navigatePage(dest), { disabled: showingLoading })
      if (page?.previous) controls.push(pageButton('Previous', page.previous))
      if (page?.next) controls.push(pageButton('Next', page.next))
      controls.push(button('Close', () => dialog.Close()))
      const text = safeText(resultText).slice(0, 64000)
      return ui.col({ w: 'full', maxH: 620, pad: 16, gap: 12 }, [
        ui.dialogHeader({
          title: 'TrajViz Obs',
          badge: sub,
          ...(item.error ? { description: t('Command failed') } : page ? { description: pageLabel } : {}),
        }),
        ui.col({ key: 'result-' + sub + '-' + item.args, w: 'full', scrollY: true, shrink: true, gap: 8 }, [
          ...resultBody(sub, text, {
            lang,
            error: item.error,
            data: item.data,
            args: item.args,
            currentSessionID: showingOrigin?.id,
            onSelectSession: cmd => {
              const active = routed()
              if (!active || !showingOrigin || keyFor(active) !== keyFor(showingOrigin) || state(active).job) return
              dialog.Close()
              start(cmd)
            },
          }),
          ...(item.text.length > 64000 ? [note(t('Display clipped. Copy result for the complete text.'))] : []),
        ]),
        ...(showingLoading ? [row([ui.loader({ size: 14 }), note(t('Loading page…'), 'text-interactive')])] : []),
        ...(pageLabel ? [note(pageLabel)] : []),
        row(controls),
      ])
    },
  })

  function select(s: Session, tab: number) {
    const v = state(s)
    v.tab = (tab + TABS.length) % TABS.length
    v.hover = undefined
    changed.Fire()
    layout.Focus('obs-tabs')
    gesture(s, 'pane.tab')
  }
  function refresh(s: Session) {
    const v = state(s)
    if (!v.job && current(s)) start(v.target ? followTarget('overview', s.id, v.target) : 'overview', true)
  }
  function scheduled(s: Session) {
    const v = states.get(keyFor(s))
    if (!v || !current(s) || !watch.Get() || v.target || !v.snapshot || v.version === snapshotVersion(s, v)) return
    clearTimeout(v.timer)
    v.timer = setTimeout(() => {
      const active = routed()
      if (active && current(s) && watch.Get() && !v.target && !v.job && (status.Get() || layout.PanelState('main') === 'visible')) refresh(active)
    }, 450)
  }
  // 2.6.5 emits a summary without serverId or messagesVersion on these
  // signals. Only the routed record is authoritative for scope and freshness.
  sessions.Changed.Connect(event => {
    const s = routed()
    if (s && event?.id === s.id) scheduled(s)
  })
  sessions.RoutedChanged.Connect(() => {
    const s = routed()
    for (const v of states.values()) {
      if (v.job && (!s || keyFor(v.job.origin) !== keyFor(s)) && (v.job.mutating || v.job.awaitingConfirm)) {
        v.controller?.abort()
      }
    }
    if (dialog.IsOpen('result')) dialog.Close()
    const nextState = s ? state(s) : undefined
    editor.SetText(nextState?.draft ?? '')
    if (s) scheduled(s)
    changed.Fire()
  })
  server.Connected.Connect(connected => {
    if (!connected) for (const v of states.values()) v.controller?.abort()
  })
  task.signal.addEventListener('abort', () => {
    for (const v of states.values()) {
      clearTimeout(v.timer)
      if (v.elapsedTimer) clearInterval(v.elapsedTimer)
      v.controller?.abort()
    }
  })

  function start(raw: string, refreshing = false, back?: PageRequest, ask = false, inPlacePage = false) {
    const s = routed()
    if (!s) { toast.Info('Open a session first.'); return false }
    const choice = languageCommand(raw, lang)
    if (choice) {
      lang = choice.language
      languageStore.Set(choice.language)
      state(s).commandError = undefined
      toast.Info(choice.text)
      changed.Fire()
      return true
    }
    const args = raw || 'overview'
    const parsed = parseArgs(args), { sub, flags, positional } = parsed
    const invalid = validateArguments(args, parsed)
    if (invalid) {
      const v = state(s)
      v.commandError = invalid
      toast.Error(invalid)
      changed.Fire()
      return false
    }
    const v = state(s)
    v.commandError = undefined
    if (sub === 'cancel') {
      if (v.controller) v.controller.abort()
      else toast.Info('No Obs command is running.')
      return true
    }
    if (sub === 'last') {
      if (v.last) { v.unreadLast = false; show(v.last, s) }
      else toast.Info('No previous result for this session.')
      return true
    }
    if (sub === 'pane' && positional[0] === 'close') { layout.ClosePanel('main'); return true }
    if (sub === 'watch' || sub === 'statusline') {
      const pref = sub === 'watch' ? watch : status
      const enabled = positional.length ? positional[0] === 'on' : !pref.Get()
      pref.Set(enabled)
      toast.Info((sub === 'watch' ? 'Watch: ' : 'Status line: ') + (enabled ? 'On' : 'Off'))
      changed.Fire(); gesture(s, sub)
      if (watch.Get() && enabled) scheduled(s)
      return true
    }
    if (v.job) { toast.Info('Obs is working. Cancel it before starting another command.'); return false }
    if (canCheckForUpdates(sub)) notice(s)
    const pane = sub === 'pane' || sub === 'overview'
    const mutating = MUTATING_SUBS.has(sub) || ask
    const controller = new AbortController(), signal = controller.signal
    let declined = false
    const job: Job = {
      origin: s, runID: system.RandomId(), signal, mutating, awaitingConfirm: false, forking: false,
      current: () => current(s) && v.job === job,
      progress: text => { if (v.job === job) { v.progress = text; changed.Fire() } },
      confirm: async (title: string, body: string, label: string, opts?: ReviewOptions) => {
        const accepted = await review(signal, title, body, label, opts)
        if (!accepted) declined = true
        return accepted
      },
    }
    clearTimeout(v.timer)
    if (v.elapsedTimer) clearInterval(v.elapsedTimer)
    v.initialized = true; v.job = job; v.controller = controller; v.error = undefined; v.lastFailed = undefined
    v.jobStartedAt = Date.now()
    v.elapsedTimer = setInterval(() => { if (v.job === job && current(s)) changed.Fire() }, 1000)
    if (!refreshing && !inPlacePage) layout.OpenPanel('main', { sessionId: s.id })
    job.progress(pane ? 'Analyzing session…' : 'Running /obs ' + sub + '…')
    const input: RunInput = { sessionID: s.id, args, runID: job.runID, surface: 'rune' }
    if (PAGED_COMMANDS.includes(sub) && flags.json === undefined) input.prefetchView = true
    if (s.providerId && s.modelId) input.model = { providerID: s.providerId, id: s.modelId, ...(s.variant ? { variant: s.variant } : {}) }
    if (refreshing) input.paneSnapshot = true
    const version = snapshotVersion(s, v)
    task.spawn(async () => {
      try {
        if (ask) {
          job.awaitingConfirm = true
          let approved = false
          try { approved = await job.confirm(ASK_ISSUE.title, ASK_ISSUE.message, 'Ask AI') }
          finally { job.awaitingConfirm = false }
          if (!approved) { toast.Info('Cancelled. No model call was made.'); return }
        }
        signal.throwIfAborted()
        if (job.mutating && !job.current()) return
        // Keep the first load (potentially a long setup) and saved selections
        // on the command path. Subsequent live refreshes need just one read.
        const result: CommandResult = refreshing && v.snapshot && !v.target ? await refreshLive(server, job)
          : sub === 'update' ? { text: await update(ctx, job, !!flags.check) } : await execute(server, job, input)
        signal.throwIfAborted()
        if (v.job !== job) return
        const isCurrent = current(s)
        if (declined) {
          if (isCurrent) toast.Info(result.text)
          return
        }
        if (result.snapshot) {
          if (!refreshing) { v.tab = 0; v.errorsOnly = false; v.details = undefined; v.hover = undefined }
          v.snapshot = result.snapshot
          v.version = version
          v.updatedAt = Date.now()
          // File captures have opaque hashed IDs. Keep their original path,
          // even for a single relative filename. Pin native prefixes to the full ID.
          v.target = typeof flags.session === 'string' && result.sessionID !== s.id ? {
            id: result.sessionID ?? s.id,
            selector: result.sessionID?.startsWith('ses_') ? result.sessionID : flags.session,
            captureSessionID: typeof flags['session-id'] === 'string' ? flags['session-id'] : undefined,
          } : undefined
          return
        }
        if (pane || (result.error && !inPlacePage)) {
          v.error = result.text
          v.lastFailed = { args, ask }
          if (isCurrent) {
            if (!pane && !dialog.AnyOpen()) show({ ...result, args, back, ask }, s)
            else toast.Error('TrajViz Obs', v.error)
          }
          return
        }
        if (PAGED_COMMANDS.includes(sub) && flags.json === undefined) {
          if (!inPlacePage) v.pages = new ViewPages('desktop')
          v.pages.add(result)
        }
        const paged = PAGED_COMMANDS.includes(sub) && flags.json === undefined ? v.pages.read(args) : undefined
        const visible: Result = { ...result, ...(paged ?? commandDisplay(result, 'desktop')), args, back }
        if (canReopen(args, result.data, result.error)) v.last = visible
        if (result.url && isCurrent && ctx.options.openBrowser === true && /^https?:\/\/[^\s]+$/i.test(result.url)) system.OpenExternal(result.url)
        if (!isCurrent) {
          if (v.last === visible) {
            v.unreadLast = true
            toast.Info('Obs result ready for another session.')
          }
          return
        }
        if (inPlacePage && dialog.IsOpen('result')) { showing = visible; showingLoading = false; changed.Fire() }
        else if (privateRetry(args) || !dialog.AnyOpen()) show(visible, s)
        else if (v.last === visible) { v.unreadLast = true; toast.Info('Result ready. Choose Last result or run /obs last.') }
      } catch (error) {
        if (signal.aborted) {
          if (current(s)) toast.Info(sub === 'update' && !flags.check ? 'Stopped waiting. Run /obs update --check before retrying.' : 'Obs command cancelled.')
        } else {
          v.error = errorMessage(error)
          v.lastFailed = { args, ask }
          if (current(s)) toast.Error('TrajViz Obs', v.error)
        }
      } finally {
        if (v.job === job) {
          if (v.elapsedTimer) clearInterval(v.elapsedTimer)
          v.elapsedTimer = undefined; v.jobStartedAt = undefined
          v.job = undefined; v.controller = undefined; v.progress = undefined
          if (inPlacePage) showingLoading = false
          changed.Fire()
          if (current(s) && !signal.aborted && !v.error) scheduled(routed()!)
        }
      }
    })
    return true
  }

  ctx.AddCommand({
    id: 'obs', title: 'TrajViz Obs', description: 'Inspect this session or run /obs help',
    section: 'session', slash: { name: 'obs', arguments: true }, requiresSession: true, run: raw => { start(commandText(raw ?? '')) },
  })
  ctx.AddMenuItem?.({
    menu: 'session.panel', id: 'obs', title: 'TrajViz Obs', icon: 'window-analytics',
    description: 'Inspect session health, issues, and charts',
    opened: sessionId => layout.PanelState('main') === 'visible' && routed()?.id === sessionId,
    run: sessionId => {
      const s = routed()
      const targetId = sessionId ?? s?.id
      if (!targetId) return
      layout.OpenPanel('main', { sessionId: targetId })
      layout.Focus('obs-panel')
    },
  })
  ctx.AddComposerPill({
    id: 'status', show: props => {
      const s = routed()
      if (!status.Get() || !s || s.id !== props.sessionId) return
      const v = states.get(keyFor(s))
      if (!v?.snapshot || v.target) return
      const line = statusLine(v.snapshot, 52, false, lang)
      return { label: line.text, title: 'TrajViz Obs', icon: 'window-analytics', tone: line.tone ?? 'accent' }
    },
    run: () => {
      const s = routed()
      if (!s) return
      layout.OpenPanel('main', { sessionId: s.id })
      layout.Focus('obs-panel')
      const v = state(s)
      if (!v.snapshot && !v.job && !v.error) refresh(s)
    },
  })
  editor.Changed.Connect(text => {
    const s = routed()
    if (!s) return
    const v = state(s)
    v.draft = text
    if (v.commandError) { v.commandError = undefined; changed.Fire() }
  })
  editor.KeyPressed?.Connect(keyName => {
    const s = routed()
    if (!s) return
    const v = state(s)
    if (keyName === 'Tab') {
      const matches = commandSuggestions(editor.Text())
      if (!matches.length) return
      const currentText = commandText(editor.Text())
      const parts = currentText.split(/\s+/)
      parts[parts.length - 1] = matches[0]!
      editor.SetText(parts.join(' ') + (parts.length === 1 ? ' ' : ''))
      editor.Focus?.()
    } else if (keyName === 'ArrowUp') {
      if (!v.history.length) return
      if (v.historyIndex === -1) v.historyDraft = editor.Text()
      const next = Math.min(v.history.length - 1, v.historyIndex + 1)
      v.historyIndex = next
      editor.SetText(v.history[v.history.length - 1 - next]!)
    } else if (keyName === 'ArrowDown') {
      if (v.historyIndex < 0) return
      const next = v.historyIndex - 1
      v.historyIndex = next
      editor.SetText(next < 0 ? v.historyDraft : v.history[v.history.length - 1 - next]!)
    } else if (keyName === 'Escape') {
      if (v.commandError) { v.commandError = undefined; changed.Fire() }
      layout.Focus('obs-panel')
    }
  })

  ctx.AddPanel({
    id: 'main', title: 'TrajViz Obs', icon: 'window-analytics', width: 460,
    description: 'Session health and recent activity',
    mobile: { title: 'Obs', order: 40, kind: 'tab', icon: 'window-analytics', cached: true },
    onFocus: props => {
      const s = routed()
      if (s && s.id === props.sessionId && !state(s).snapshot && !state(s).error && !state(s).job) refresh(s)
    },
    onClose: props => { const s = routed(); if (s && s.id === props.sessionId) gesture(s, 'pane.close') },
    render: (view, props) => {
      const s = routed()
      if (!s || s.id !== props.sessionId) return note('Select a session to inspect.')
      const v = state(s)
      // A restored panel can be visible before onFocus is connected.
      // Seed it once outside rendering. Cancelling never starts a new analysis.
      if (!v.initialized) {
        v.initialized = true
        task.defer(() => {
          if (current(s) && !v.job && !v.snapshot && !v.error && layout.PanelState('main') === 'visible') refresh(s)
        })
      }
      return view.Memo('pane', [keyFor(s), changed.Version(), props.width, props.height, editor.Version()].join('/'), () => {
        const busy = !!v.job, width = props.width - 24
        const rendered = v.snapshot
        const pick = (tab: number) => select(s, tab)
        const toggleErrors = () => { v.errorsOnly = !v.errorsOnly; changed.Fire() }
        const setDetails = (change: PaneDetails) => { v.details = { ...v.details, ...change }; changed.Fire() }
        const setHover = (hover?: ChartHover) => { v.hover = hover; changed.Fire() }
        const run = (args: string) => {
          if (!current(s) || !args || v.snapshot !== rendered) return false
          if (v.target && parseArgs(args).sub === 'auto_fix') {
            toast.Info(t('Return to the live session before running auto-fix.'))
            return false
          }
          return start(v.target ? followTarget(args, s.id, v.target) : args, false, undefined, args.startsWith('analyze --once --'))
        }
        const expand = () => {
          expanded = !expanded; layout.ResizeSide(expanded ? 820 : 460); gesture(s, 'pane.expand'); changed.Fire()
        }
        const refreshNow = () => { if (!v.job) { refresh(s); gesture(s, 'pane.refresh') } }
        const watchOn = watch.Get()
        const controls: UiNode[] = [
          button('Dashboard', () => run('dashboard'), { variant: 'primary', disabled: busy, help: t('Open dashboard') + ' · D' }),
          ui.iconButton({ icon: 'refresh', label: t('Refresh'), help: t('Refresh') + ' · R', size: 'small', disabled: busy, onPress: refreshNow }),
          ui.iconButton({
            icon: watchOn ? 'eye' : 'outline-eye-slash',
            label: t(v.target ? 'Manual refresh' : watchOn ? 'Watch: On' : 'Watch: Off'),
            help: v.target ? t('Manual refresh') : t(watchOn ? 'Watch: On' : 'Watch: Off') + ' · W',
            size: 'small', pressed: !v.target && watchOn, disabled: !!v.target, onPress: () => start('watch'),
          }),
          ui.iconButton({
            icon: expanded ? 'collapse' : 'expand',
            label: t(expanded ? 'Restore' : 'Expand'),
            help: t(expanded ? 'Restore' : 'Expand') + (lang === 'zh-CN' ? '面板 · F' : ' panel · F'),
            size: 'small', onPress: expand,
          }),
        ]
        if (v.last) {
          controls.push(ui.iconButton({
            icon: 'clock', label: t('Last result'),
            help: (v.unreadLast ? t('New result ready') + ' · ' : '') + t('Last result') + ' · L',
            size: 'small', ...(v.unreadLast ? { color: 'text-interactive' as const } : {}),
            onPress: () => start('last'),
          }))
        }
        controls.push(ui.iconButton({ icon: 'help', label: t('Help'), help: t('Help & shortcuts') + ' · ?', size: 'small', disabled: busy, onPress: () => run('help') }))

        const issueCount = v.snapshot && !v.snapshot.empty ? (v.snapshot.counts.issues ?? v.snapshot.issues.length) : 0
        // Rune's non-wrapping tab strip clips Timeline at the default 460px dock width.
        const labels = lang === 'zh-CN'
          ? (width >= 430 ? chineseTabs : ['概览', '工具', '问题', '模式', '代理', '窗口', '时序'])
          : width >= 490 ? TABS : width >= 430
          ? ['Overview', 'Tools', 'Issues', 'Patterns', 'Agents', 'Ctx', 'Log'] : COMPACT_TABS
        const tabs = ui.tabs({
          key: 'obs-tabs', value: String(v.tab), variant: 'underline', size: 'small', w: 'full',
          items: labels.map((label, i) => ({
            id: String(i), label, ...(i === 2 && issueCount > 0 && width >= 375 ? { badge: String(issueCount) } : {}),
          })),
          onChange: e => { const idx = Number(e.value); if (Number.isInteger(idx)) pick(idx) },
        })

        const submit = () => {
          const rawInput = editor.Text()
          const args = commandText(rawInput)
          if (!args) return
          const tab = TABS.findIndex((name, i) => name.toLowerCase() === args.toLowerCase() || (lang === 'zh-CN' && chineseTabs[i] === args))
          if (tab >= 0) {
            v.commandError = undefined
            pick(tab)
          } else if (!run(args)) {
            return
          } else if (ALL_COMMANDS.includes(args)) {
            // Match Electron. Never replay questions, approvals, paths or
            // destination arguments from command history.
            const idx = v.history.lastIndexOf(args)
            if (idx >= 0) v.history.splice(idx, 1)
            v.history.push(args)
            if (v.history.length > 12) v.history.shift()
          }
          v.historyIndex = -1
          v.historyDraft = ''
          editor.SetText('')
        }

        const headerBanners: UiNode[] = []
        if (v.target) {
          headerBanners.push(row([
            note(lang === 'zh-CN' ? `历史会话 · ${v.target.selector} · 已暂停监控` : `Saved: ${v.target.selector} · Watch paused`, 'status-warning'),
            button('Back to live', () => start(''), { disabled: busy }),
          ]))
        }
        if (v.progress) {
          const secs = v.jobStartedAt ? Math.max(0, Math.floor((Date.now() - v.jobStartedAt) / 1000)) : 0
          const timing = secs > 0 ? ` (${secs}s)` : ''
          headerBanners.push(row([
            ui.loader({ size: 14 }),
            ui.text(safeText(v.progress + timing), { color: 'text-interactive', size: 12, wrap: true, grow: 1, minW: 0 }),
            button('Cancel', () => start('cancel')),
          ]))
        }
        if (v.error) {
          const errorActions: UiNode[] = []
          const retry = v.lastFailed
          if (retry) errorActions.push(button('Retry', () => start(retry.args, false, undefined, retry.ask), { variant: 'primary', disabled: busy }))
          errorActions.push(button('Run /obs doctor', () => start('doctor'), { disabled: busy }))
          errorActions.push(ui.iconButton({ icon: 'close', label: t('Dismiss error'), size: 'small', onPress: () => { v.error = undefined; v.lastFailed = undefined; changed.Fire() } }))
          headerBanners.push(ui.col({ w: 'full', pad: 8, radius: 6, gap: 6, fill: 'status-danger-bg' }, [
            note(v.error, 'status-danger-strong'),
            row(errorActions),
          ]))
        }
        if (v.updateNotice) {
          headerBanners.push(row([
            ui.text(safeText(v.updateNotice), { color: 'text-interactive', size: 12, wrap: true, grow: 1, minW: 0 }),
            ui.iconButton({ icon: 'close', label: t('Dismiss update notice'), size: 'small', onPress: () => { v.updateNotice = undefined; changed.Fire() } }),
          ]))
        }
        if (v.updatedAt && !v.target) {
          headerBanners.push(note(`${t('Updated')} ${formatClock(v.updatedAt)} · ${t(watchOn ? 'Watch: On' : 'Watch: Off')}`))
        }

        const contents: UiNode[] = []
        const shortcuts: Record<string, () => void> = {}
        if (v.snapshot && !v.snapshot.empty) {
          try {
            contents.push(...renderPane(v.snapshot, v.tab, {
              lang, width, live: !v.target && !v.error, busy, errorsOnly: v.errorsOnly, toggleErrors, run,
              bindIssue({ evidence, analyze, preview }) {
                if (evidence) shortcuts.e = () => run(evidence)
                shortcuts.i = () => run(analyze)
                if (preview) shortcuts.a = () => run(preview)
              },
              details: v.details, setDetails, hover: v.hover, setHover,
              openIssues() { v.details = { ...v.details, issue: undefined }; pick(2) },
            }))
            if (!busy) for (const action of detailActions(v.snapshot, v.tab, lang)) {
              shortcuts[action.key] = () => run(action.command)
            }
          } catch (renderErr) {
            contents.push(ui.col({ w: 'full', pad: 10, radius: 8, gap: 6, fill: 'status-danger-bg' }, [
              note('Panel view failed to render: ' + errorMessage(renderErr), 'status-danger-strong'),
              row([button('Refresh', refreshNow, { disabled: busy }), button('Run /obs doctor', () => start('doctor'), { disabled: busy })]),
            ]))
          }
        } else if (!busy && !v.error) {
          contents.push(note(t(v.snapshot?.empty ? 'Complete a response and refresh to inspect this session.' : 'Choose Refresh to inspect this session.')))
        }

        Object.assign(shortcuts, {
          r: refreshNow, d: () => run('dashboard'), f: expand, x: () => layout.ClosePanel('main'),
          l: () => start('last'), c: () => { if (v.job) start('cancel') }, '?': () => run('help pane'),
          '/': () => editor.Focus?.(),
          Escape: () => ctx.GetService('Composer').Focus(), Tab: () => pick(v.tab + 1), 'shift+Tab': () => pick(v.tab - 1),
        })
        if (v.tab === 6) shortcuts.e = toggleErrors
        if (v.target) shortcuts['0'] = () => start('')
        else shortcuts.w = () => start('watch')
        TABS.forEach((_, i) => { shortcuts[String(i + 1)] = () => pick(i) })

        const suggestions = commandSuggestions(editor.Text())
        const typos = v.commandError ? typoSuggestions(editor.Text()) : []

        // Keep focus on a stable parent when the keyed scroll area changes.
        // Native frames leave command-field keystrokes to the editor.
        return ui.frame({ key: 'obs-panel', direction: 'col', focusable: true, w: 'full', h: 'full', pad: 12, gap: 8,
          keys: Object.keys(shortcuts), onKey: e => { if (e.keyName) shortcuts[e.keyName]?.() } }, [
          row(controls),
          tabs,
          ui.divider(),
          ...headerBanners,
          ui.frame({ direction: 'col', key: 'obs-' + v.tab, w: 'full', grow: 1, minH: 0, scrollY: true, gap: 10 }, contents),
          ...(v.commandError ? [ui.col({ w: 'full', gap: 4 }, [
            note(v.commandError, 'status-danger-strong'),
            ...(typos.length ? [row([note('Did you mean:'), ...typos.map(cmd => button(cmd, () => {
              const parts = commandText(editor.Text()).split(/\s+/)
              parts[0] = cmd
              editor.SetText(parts.join(' '))
              v.commandError = undefined
              editor.Focus?.()
              changed.Fire()
            }))])] : []),
          ])] : []),
          ...(suggestions.length ? [row(suggestions.map(c => button(c, () => {
            const cleaned = commandText(editor.Text())
            const parts = cleaned.split(/\s+/)
            parts[parts.length - 1] = c
            editor.SetText(parts.join(' ') + (parts.length === 1 ? ' ' : ''))
            editor.Focus?.()
          })))] : []),
          ui.row({ w: 'full', gap: 6 }, [
            ui.field({
              editor, grow: 1, minW: 0, label: t('Obs command'), placeholder: t('Command or tab name'),
              invalid: !!v.commandError, keys: ['Tab', 'ArrowUp', 'ArrowDown', 'Escape'], onSubmit: submit,
            }),
            button('Run', submit, { disabled: busy }),
            button(lang === 'zh-CN' ? 'EN' : '中文', () => start(lang === 'zh-CN' ? 'language en' : 'language zh-CN'), { help: t('Language') }),
          ]),
        ])
      })
    },
  })
})
