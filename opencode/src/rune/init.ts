import plugin from '@opencode/plugin'
import ui from '@opencode/ui'
import { registerReview, resultBody } from './dialogs.js'
import { connectEvents } from './events.js'
import { validateArguments } from '../command-args.js'
import { followTarget } from '../gui-target.js'
import type { CommandResult, RunInput } from '../rpc.js'
import { parseArgs, SUBCOMMANDS } from '../shared/args.js'
import { canCheckForUpdates, formatUpdateNotice, type UpdateNotice } from '../shared/update-notice.js'
import {
  ASK_ISSUE, canReopen, commandDisplay, errorMessage, fixCopyAction, modelCopyAction, privateRetry,
  resultNavigation, safeText, statusLine, TABS, type PageRequest,
} from '../tui-model.js'
import { renderPane, type PaneDetails } from './pane.js'
import { execute, keyFor, refreshLive, rpc, update, type Job, type Origin } from './transport.js'

type Result = CommandResult & PageRequest
type State = {
  tab: number; errorsOnly: boolean; target?: Parameters<typeof followTarget>[2]; snapshot?: CommandResult['snapshot']
  details?: PaneDetails
  initialized?: boolean; job?: Job; controller?: AbortController; progress?: string; error?: string
  last?: Result; version?: string; childRevision?: number; timer?: ReturnType<typeof setTimeout>; draft?: string
}
const snapshotVersion = (s: Session, v: State) => s.messagesVersion + '/' + (v.childRevision ?? 0)
const button = (text: string, onPress: () => void, props: UiButtonProps = {}) =>
  ui.button({ text, size: 'small', onPress, ...props })
const row = (children: UiNode[]) => ui.row({ w: 'full', align: 'center', gap: 5, wrap: true }, children)
const note = (text: string, color: ui.Color = 'text-weak') =>
  ui.text(safeText(text), { w: 'full', color, size: 12, wrap: true, selectable: true })
const commandText = (raw: string) => raw.trim().replace(/^\/obs(?:\s+|$)/i, '')

export = plugin.defineWindow(ctx => {
  const sessions = ctx.GetService('Sessions'), server = ctx.GetService('Server')
  const dialog = ctx.GetService('Dialog'), layout = ctx.GetService('Layout')
  const system = ctx.GetService('System'), toast = ctx.GetService('Toast')
  const changed = ctx.CreateSignal(), editor = ctx.CreateEditor('')
  const states = new Map<string, State>()
  const routed = () => sessions.Routed()
  const current = (s: Origin) => {
    const active = routed()
    return !!active && keyFor(active) === keyFor(s)
  }
  const review = registerReview(ctx)
  const store = ctx.GetService('Store')
  const watch = store.Value('watch', ctx.options.watch !== false)
  const status = store.Value('statusline', ctx.options.statusline !== false)
  watch.Changed.Connect(() => changed.Fire())
  status.Changed.Connect(() => changed.Fire())
  let showing: Result | undefined, checking = false, expanded = false
  const state = (s: Origin): State => {
    const key = keyFor(s)
    let value = states.get(key)
    if (!value) {
      value = { tab: 0, errorsOnly: false }
      states.set(key, value)
      if (states.size > 16) for (const [id, old] of states) {
        if (id !== key && !old.job) { clearTimeout(old.timer); states.delete(id); break }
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
        const data = await rpc<{ notice?: UpdateNotice }>(server, s, 'updateNotice', {})
        if (data.notice && current(s)) toast.Info(formatUpdateNotice(data.notice))
      } catch { checking = false }
    })
  }
  function show(result: Result) {
    showing = result
    if (!dialog.IsOpen('result')) dialog.Open('result')
    changed.Fire()
  }
  function copy(text: string) { system.CopyText(text); toast.Success('Copied') }
  ctx.AddDialog({
    id: 'result', size: 'large', title: 'TrajViz Obs',
    onDismiss: () => { showing = undefined },
    render: () => {
      const item = showing
      if (!item) return null
      const { sub } = parseArgs(item.args)
      const page = resultNavigation(item.args, item.data, item.back)
      const action = modelCopyAction(item) ?? fixCopyAction({ ...item, pending: false })
      const controls = [button('Copy result', () => copy(item.text))]
      if (action) controls.push(button('Copy ' + action.label.toLowerCase(), () => copy(action.value)))
      const url = item.url
      if (url && /^https?:\/\/[^\s]+$/i.test(url)) {
        controls.unshift(button('Open dashboard', () => system.OpenExternal(url), { variant: 'primary' }),
          button('Copy URL', () => copy(url)))
      }
      const pageButton = (label: string, dest: PageRequest) => button(label, () => {
        dialog.Close(); start(dest.args, false, dest.back)
      })
      if (page?.previous) controls.push(pageButton('Previous', page.previous))
      if (page?.next) controls.push(pageButton('Next', page.next))
      controls.push(button('Close', () => dialog.Close()))
      const text = safeText(item.text).slice(0, 64000)
      return ui.col({ w: 'full', maxH: 620, pad: 16, gap: 12 }, [
        ui.text('TrajViz Obs  /  ' + sub, { size: 16, weight: 'semibold' }),
        ui.col({ key: 'result-' + sub, w: 'full', scrollY: true, shrink: true, gap: 8 }, [
          ...resultBody(sub, text),
          ...(item.text.length > 64000 ? [note('Display clipped. Copy result for the complete text.')] : []),
        ]),
        ...(page ? [note(page.label)] : []), row(controls),
      ])
    },
  })

  function select(s: Session, tab: number) {
    const v = state(s)
    v.tab = (tab + TABS.length) % TABS.length
    changed.Fire()
    layout.Focus('obs-tab-' + v.tab)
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
    for (const v of states.values()) if (v.job && (!s || keyFor(v.job.origin) !== keyFor(s))) v.controller?.abort()
    if (dialog.IsOpen('result')) dialog.Close()
    editor.SetText(s ? state(s).draft ?? '' : '')
    if (s) scheduled(s)
    changed.Fire()
  })
  server.Connected.Connect(connected => {
    if (!connected) for (const v of states.values()) v.controller?.abort()
  })
  task.signal.addEventListener('abort', () => {
    for (const v of states.values()) { clearTimeout(v.timer); v.controller?.abort() }
  })

  function start(raw: string, refreshing = false, back?: PageRequest, ask = false) {
    const s = routed()
    if (!s) { toast.Info('Open a session first.'); return false }
    const args = raw || 'overview'
    const parsed = parseArgs(args), { sub, flags, positional } = parsed
    const invalid = validateArguments(args, parsed)
    if (invalid) { toast.Error(invalid); return false }
    const v = state(s)
    if (sub === 'cancel') {
      if (v.controller) v.controller.abort()
      else toast.Info('No Obs command is running.')
      return true
    }
    if (sub === 'last') {
      if (v.last) show(v.last)
      else toast.Info('No previous result for this session.')
      return true
    }
    if (sub === 'pane' && positional[0] === 'close') { layout.ClosePanel('main'); return true }
    if (sub === 'watch' || sub === 'statusline') {
      const pref = sub === 'watch' ? watch : status
      const enabled = positional.length ? positional[0] === 'on' : !pref.Get()
      pref.Set(enabled)
      toast.Info((sub === 'watch' ? 'Watch' : 'Status line') + (enabled ? ' on' : ' off'))
      changed.Fire(); gesture(s, sub)
      if (watch.Get() && enabled) scheduled(s)
      return true
    }
    if (v.job) { toast.Info('Obs is working. Cancel it before starting another command.'); return false }
    if (canCheckForUpdates(sub)) notice(s)
    const pane = sub === 'pane' || sub === 'overview'
    const controller = new AbortController(), signal = controller.signal
    const job: Job = {
      origin: s, runID: system.RandomId(), signal, forking: false,
      current: () => current(s) && v.job === job,
      progress: text => { if (v.job === job) { v.progress = text; changed.Fire() } },
      confirm: (title, body, label) => review(signal, title, body, label),
    }
    clearTimeout(v.timer)
    v.initialized = true; v.job = job; v.controller = controller; v.error = undefined
    if (!refreshing) layout.OpenPanel('main', { sessionId: s.id })
    job.progress(pane ? 'Analyzing session…' : 'Running /obs ' + sub + '…')
    const input: RunInput = { sessionID: s.id, args, runID: job.runID }
    if (s.providerId && s.modelId) input.model = { providerID: s.providerId, id: s.modelId, ...(s.variant ? { variant: s.variant } : {}) }
    if (refreshing) input.paneSnapshot = true
    const version = snapshotVersion(s, v)
    task.spawn(async () => {
      try {
        if (ask && !await job.confirm(ASK_ISSUE.title, ASK_ISSUE.message, 'Ask AI')) {
          toast.Info('Cancelled. No model call was made.'); return
        }
        signal.throwIfAborted()
        if (!job.current()) return
        // Keep the first load (potentially a long setup) and saved selections
        // on the command path. Subsequent live refreshes need just one read.
        const result: CommandResult = refreshing && v.snapshot && !v.target ? await refreshLive(server, job)
          : sub === 'update' ? { text: await update(ctx, job, !!flags.check) } : await execute(server, job, input)
        signal.throwIfAborted()
        if (!job.current()) return
        if (result.snapshot) {
          if (!refreshing) { v.tab = 0; v.errorsOnly = false; v.details = undefined }
          v.snapshot = result.snapshot
          v.version = version
          // File captures have opaque hashed IDs. Keep their original path,
          // even for a single relative filename. Pin native prefixes to the full ID.
          v.target = typeof flags.session === 'string' ? {
            id: result.sessionID ?? s.id,
            selector: result.sessionID?.startsWith('ses_') ? result.sessionID : flags.session,
            captureSessionID: typeof flags['session-id'] === 'string' ? flags['session-id'] : undefined,
          } : undefined
          return
        }
        if (pane) { v.error = result.text; return }
        const visible = { ...result, ...commandDisplay(result, 'desktop'), args, back }
        if (canReopen(args, result.data)) v.last = visible
        if (result.url && ctx.options.openBrowser === true && /^https?:\/\/[^\s]+$/i.test(result.url)) system.OpenExternal(result.url)
        if (result.text.startsWith('Cancelled')) toast.Info(result.text)
        else if (privateRetry(args) || !dialog.AnyOpen()) show(visible)
        else if (v.last === visible) toast.Info('Result ready. Choose Last result or run /obs last.')
      } catch (error) {
        if (signal.aborted) { if (job.current()) toast.Info(sub === 'update' && !flags.check ? 'Stopped waiting. Run /obs update --check before retrying.' : 'Obs command cancelled.') }
        else if (job.current()) { v.error = errorMessage(error); toast.Error('TrajViz Obs', v.error) }
      } finally {
        if (v.job === job) {
          v.job = undefined; v.controller = undefined; v.progress = undefined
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
  ctx.AddComposerPill({
    id: 'status', show: props => {
      const s = routed()
      if (!status.Get() || !s || s.id !== props.sessionId) return
      const v = states.get(keyFor(s))
      if (!v?.snapshot || v.target) return
      const line = statusLine(v.snapshot, 52)
      return { label: line.text, title: 'TrajViz Obs', icon: 'window-analytics', tone: line.tone ?? 'accent' }
    }, run: () => { start('') },
  })
  editor.Changed.Connect(text => { const s = routed(); if (s) state(s).draft = text })
  ctx.AddPanel({
    id: 'main', title: 'TrajViz Obs', icon: 'window-analytics', width: 460,
    description: 'Session health and recent activity',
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
        const pick = (tab: number) => select(s, tab)
        const toggleErrors = () => { v.errorsOnly = !v.errorsOnly; changed.Fire() }
        const setDetails = (change: PaneDetails) => { v.details = { ...v.details, ...change }; changed.Fire() }
        const run = (args: string) => {
          if (!current(s) || !args) return false
          if (v.target && parseArgs(args).sub === 'auto_fix') {
            toast.Info('Return to the live session before running auto-fix.')
            return false
          }
          return start(v.target ? followTarget(args, s.id, v.target) : args, false, undefined, args.startsWith('analyze --once --'))
        }
        const expand = () => {
          expanded = !expanded; layout.ResizeSide(expanded ? 820 : 460); gesture(s, 'pane.expand'); changed.Fire()
        }
        const refreshNow = () => { if (!v.job) { refresh(s); gesture(s, 'pane.refresh') } }
        const controls = [
          button('Dashboard', () => run('dashboard'), { variant: 'primary', disabled: busy, help: 'Open dashboard · D' }),
          button('Refresh', refreshNow, { disabled: busy, help: 'Refresh · R' }),
          button(watch.Get() ? 'Watch on' : 'Watch off', () => start('watch'), { pressed: watch.Get(), disabled: !!v.target, help: 'Toggle watch · W' }),
          button(expanded ? 'Restore' : 'Expand', expand, { help: 'Resize panel · F' }),
        ]
        if (v.last) controls.push(button('Last result', () => start('last')))
        const tabs = TABS.map((name, i) => button(name, () => pick(i), {
          key: 'obs-tab-' + i, variant: v.tab === i ? 'contrast' : 'ghost', pressed: v.tab === i, help: (i + 1) + ' · ' + name,
        }))
        const submit = () => {
          const args = commandText(editor.Text())
          const tab = TABS.findIndex(name => name.toLowerCase() === args.toLowerCase())
          if (tab >= 0) pick(tab)
          else if (!run(args)) return
          editor.SetText('')
        }
        const contents: UiNode[] = []
        if (v.target) contents.push(row([note('Saved session · Watch paused'), button('Back to live', () => start(''), { disabled: busy })]))
        if (v.progress) contents.push(row([note(v.progress, 'text-interactive'), button('Cancel', () => start('cancel'))]))
        if (v.error) contents.push(note(v.error, 'status-danger-strong'))
        if (v.snapshot && !v.snapshot.empty) contents.push(...renderPane(v.snapshot, v.tab, {
          width, live: !v.target, busy, errorsOnly: v.errorsOnly, toggleErrors, run,
          details: v.details, setDetails,
          openIssues() { v.details = { ...v.details, issue: undefined }; pick(2) },
        }))
        else if (!busy && !v.error) contents.push(note(v.snapshot?.empty ? 'Complete a response and refresh to inspect this session.' : 'Choose Refresh to inspect this session.'))
        const shortcuts: Record<string, () => void> = {
          r: refreshNow, d: () => run('dashboard'), f: expand, x: () => layout.ClosePanel('main'),
          Escape: () => ctx.GetService('Composer').Focus(), Tab: () => pick(v.tab + 1), 'shift+Tab': () => pick(v.tab - 1),
        }
        if (v.tab === 0 && v.snapshot && !v.snapshot.empty && v.snapshot.health.length) {
          shortcuts['alt+ArrowDown'] = () => setDetails({ health: !v.details?.health })
        }
        if (v.tab === 6) shortcuts.e = toggleErrors
        if (v.target) shortcuts['0'] = () => start('')
        else shortcuts.w = () => start('watch')
        TABS.forEach((_, i) => { shortcuts[String(i + 1)] = () => pick(i) })
        const needle = commandText(editor.Text())
        const suggestions = needle && !needle.includes(' ') ? SUBCOMMANDS.filter(c => c.startsWith(needle) && c !== needle).slice(0, 4) : []
        // Keep focus on a stable parent when the keyed scroll area changes.
        // Native frames leave command-field keystrokes to the editor.
        return ui.frame({ key: 'obs-panel', direction: 'col', focusable: true, w: 'full', h: 'full', pad: 12, gap: 9,
          keys: Object.keys(shortcuts), onKey: e => { if (e.keyName) shortcuts[e.keyName]?.() } }, [
          row(controls), row(tabs),
          ui.frame({ direction: 'col', key: 'obs-' + v.tab, w: 'full', grow: 1, minH: 0, scrollY: true, gap: 10 }, contents),
          ...(suggestions.length ? [row(suggestions.map(c => button(c, () => { editor.SetText(c + ' '); editor.Focus() })))] : []),
          ui.row({ w: 'full', gap: 6 }, [
            ui.field({ editor, grow: 1, minW: 0, label: 'Obs command', placeholder: 'Command or tab name', onSubmit: submit }),
            button('Run', submit, { disabled: busy }),
          ]),
        ])
      })
    },
  })
})
