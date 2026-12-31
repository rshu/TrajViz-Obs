import { expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import { SNAPSHOT } from '../../hooks/testdata/snapshot.js'
import type { CommandResult, RunInput } from '../src/rpc.js'

const source = readFileSync(new URL('../dist/gui/init.js', import.meta.url), 'utf8')
const tick = () => new Promise(resolve => setTimeout(resolve, 0))
function signal() {
  const listeners = new Set<Function>()
  return {
    Connect(fn: Function) { listeners.add(fn); return { Disconnect: () => listeners.delete(fn) } },
    Fire(...args: unknown[]) { listeners.forEach(fn => fn(...args)) }, Version: () => 0,
  }
}

// Exercise the actual published entry with just the two modules exposed by the host.
function windowHost(width = 460) {
  const ui = {
    text: (text: string, props: object) => ({ kind: 'text', text, ...props }),
    ...Object.fromEntries([
      'canvas', 'row', 'col', 'box', 'frame', 'field', 'table', 'button', 'iconButton',
      'tabs', 'loader', 'divider', 'dialogHeader', 'markdown', 'collapsible',
    ].map(kind => [kind, (props: object = {}, children?: unknown[]) => ({ kind, ...props, children })])),
  }
  const module = { exports: {} as Function }
  const jobs: Promise<void>[] = []
  const task = { defer: queueMicrotask, spawn: (fn: () => Promise<void>) => jobs.push(fn()), signal: new AbortController().signal }
  // Rune lacks browser-only services, including Intl.Segmenter.
  runInNewContext(source, { Intl: {}, AbortController, setTimeout, clearTimeout, setInterval, clearInterval, task, module, require(id: string) {
    if (id === '@opencode/plugin') return { defineWindow: (fn: Function) => fn }
    if (id === '@opencode/ui') return ui
    throw Error('Unexpected module in Desktop bundle: ' + id)
  } })
  let session = { id: 'ses_main', serverId: 'local', directory: '/project', messagesVersion: 5 }
  const results: CommandResult[] = [], requests: RunInput[] = [], methods: string[] = [], notices: string[] = []
  const dialogs: Record<string, any> = {}, prefs = new Map<string, boolean>(), menuItems: any[] = []
  let open = '', text = '', focus = '', panel: any, command: any, pill: any, closeCount = 0, packageNotice: { target: string } | undefined
  let deferredResolve: (() => void) | undefined
  const events = signal()
  const sessions = { Routed: () => session, Changed: signal(), RoutedChanged: signal(),
    Get: (id: string) => id === 'ses_child' ? { parentId: 'ses_main' } : undefined }
  const editor = {
    Changed: signal(), KeyPressed: signal(), Version: () => 0, Text: () => text,
    Focus() { focus = 'editor' },
    SetText(value: string) { text = value; editor.Changed.Fire(value) },
  }
  const services = {
    Sessions: sessions, Dialog: {
      Open: (id: string) => { open = id }, IsOpen: (id: string) => open === id, AnyOpen: () => !!open,
      Close() { closeCount++; const id = open; open = ''; dialogs[id]?.onDismiss?.() },
    },
    Server: {
      Connected: signal(), OnEvent: (type: string) => type === 'rpc.trajviz-obs.' ? events : signal(),
      async RpcAsync(_: string, method: string, input: RunInput) {
        methods.push(method)
        if (method === 'start') requests.push(input)
        if (method === 'poll' && deferredResolve) {
          await new Promise<void>(resolve => { const prev = deferredResolve!; deferredResolve = () => { prev(); resolve() } })
        }
        const output = method === 'poll' ? { state: 'finished', result: results.shift() }
          : method === 'snapshot' ? results.shift()?.snapshot
            : method === 'updateNotice' ? { enabled: true, ...(packageNotice ? { package: packageNotice } : {}) }
              : {}
        return { ok: true, json: { output } }
      },
    },
    Store: { Value: (key: string, fallback: boolean) => ({ Changed: signal(), Get: () => prefs.get(key) ?? fallback,
      Set: (value: boolean) => prefs.set(key, value) }) },
    System: { RandomId: () => 'test', CopyText: () => {} },
    Composer: { Focus: () => { focus = 'composer' } },
    Layout: {
      Focus: (key: string) => { focus = key }, PanelState: () => 'visible',
      OpenPanel: () => panel.onFocus({ sessionId: session.id }), ClosePanel: () => {}, ResizeSide: () => {},
    },
    Toast: {
      Info: (s: string) => notices.push(s), Success: (s: string) => notices.push(s),
      Error: (...s: string[]) => notices.push(s.join(' ')),
    },
  }
  module.exports({
    options: {}, GetService: (name: keyof typeof services) => services[name],
    CreateSignal: signal, CreateEditor: () => editor,
    AddDialog: (spec: any) => { dialogs[spec.id] = spec }, AddPanel: (spec: object) => { panel = spec },
    AddMenuItem: (spec: object) => { menuItems.push(spec) },
    AddComposerPill: (spec: object) => { pill = spec }, AddCommand: (spec: object) => { command = spec },
  })
  function items() {
    const nodes: any[] = []
    function visit(node: any) { if (!node) return; nodes.push(node); node.children?.forEach(visit) }
    visit(open ? dialogs[open].render() : panel.render({ Memo: (_: string, __: string, render: Function) => render() },
      { sessionId: session.id, width, height: 720 }))
    return nodes
  }
  const find = (title: string) => items().find(n => n.text === title || n.label === title)
  return {
    requests, results, methods, command, prefs, notices, editor, items, find, panel: () => panel, menuItems,
    focus: () => focus, closeCount: () => closeCount,
    setPackageNotice(target: string) { packageNotice = { target } },
    holdNextPoll() {
      let release!: () => void
      const gate = new Promise<void>(resolve => { release = resolve })
      deferredResolve = () => {}
      const orig = services.Server.RpcAsync
      services.Server.RpcAsync = async (plugin: string, method: string, input: RunInput) => {
        if (method === 'poll') {
          services.Server.RpcAsync = orig
          deferredResolve = undefined
          await gate
        }
        return orig(plugin, method, input)
      }
      return release
    },
    changed(sessionID: string, serverId = 'local') {
      events.Fire({ type: 'rpc.trajviz-obs.changed', serverId, directory: '/project', data: { sessionID } })
    },
    press(title: string) {
      const node = find(title)
      if (node?.onPress) return node.onPress()
      const tabs = items().find(n => n.kind === 'tabs')
      const tabItem = tabs?.items?.find((it: any) => it.label === title)
      if (tabItem) return tabs.onChange({ value: tabItem.id })
      throw new Error('Control not found: ' + title)
    },
    submit(value: string) { editor.SetText(value); items().find(n => n.kind === 'field').onSubmit() },
    pill: () => pill.show({ sessionId: session.id }),
    clickPill: () => pill.run(),
    dialog: () => open,
    turn() {
      session = { ...session, messagesVersion: session.messagesVersion + 1 }
      sessions.Changed.Fire({ id: session.id, directory: session.directory, version: session.messagesVersion })
    },
    route(id: string) { session = { ...session, id }; sessions.RoutedChanged.Fire({ id }) },
    async settle() { while (jobs.length) await Promise.all(jobs.splice(0)) },
  }
}

test('native /obs opens once, remembers controls and isolates a draft, status and results by route', async () => {
  const h = windowHost()
  expect(h.command.slash).toEqual({ name: 'obs', arguments: true })
  expect(h.panel().mobile).toMatchObject({ title: 'Obs', kind: 'tab', icon: 'window-analytics' })
  expect(h.menuItems.find(m => m.menu === 'session.panel' && m.id === 'obs')).toBeDefined()
  h.results.push({ text: 'Ready', snapshot: SNAPSHOT }, { text: 'Local diagnosis' })
  h.command.run()
  await h.settle()
  expect(h.requests.map(r => r.args)).toEqual(['overview'])
  expect(h.requests[0]?.surface).toBe('rune')
  expect(h.pill().label).toBeTruthy()
  h.press('Watch: On')
  h.command.run('statusline off')
  expect(h.prefs.get('watch')).toBe(false)
  expect(h.prefs.get('statusline')).toBe(false)
  expect(h.pill()).toBeUndefined()
  h.submit('doctor')
  await h.settle()
  expect(h.items().find(n => n.kind === 'dialogHeader')).toMatchObject({ title: 'TrajViz Obs', badge: 'doctor' })
  expect(h.find('Local diagnosis')).toBeDefined()
  h.press('Close')
  h.submit('misspelled')
  expect(h.editor.Text()).toBe('misspelled')
  expect(h.items().find(n => n.kind === 'field').invalid).toBe(true)
  h.route('ses_other')
  expect(h.editor.Text()).toBe('')
  expect(h.find('Last result')).toBeUndefined()
  h.route('ses_main')
  expect(h.editor.Text()).toBe('misspelled')
  h.press('Last result')
  expect(h.find('Local diagnosis')).toBeDefined()
  expect(h.requests).toHaveLength(2)
})

test('native disclosures follow the chosen finding across refreshes and stay local to the viewed session', async () => {
  const h = windowHost()
  const disclosures = () => h.items().filter(n => n.kind === 'collapsible')
  const ordered = { ...SNAPSHOT, issues: [...SNAPSHOT.issues.slice(1), SNAPSHOT.issues[0]!] }
  h.results.push({ text: '', snapshot: SNAPSHOT }, { text: '', snapshot: ordered },
    { text: '', snapshot: SNAPSHOT }, { text: '', snapshot: SNAPSHOT, sessionID: 'ses_saved' })
  h.command.run()
  await h.settle()
  const panel = h.items().find(n => n.key === 'obs-panel')
  // Desktop reserves this shortcut for switching sessions.
  expect(panel.keys).not.toContain('alt+ArrowDown')
  disclosures()[0].onToggle({ open: true })
  expect(h.find(SNAPSHOT.health[0]!.detail)).toBeDefined()
  h.press('Issues')
  disclosures()[2].onToggle({ open: true })
  expect(disclosures().map(n => n.open)).toEqual([false, false, true])
  expect(h.methods.filter(m => m === 'snapshot')).toHaveLength(0)
  h.press('Refresh')
  await h.settle()
  expect(disclosures().map(n => n.open)).toEqual([false, true, false])
  expect(h.find(SNAPSHOT.issues[2]!.evidence)).toBeDefined()
  disclosures()[1].onToggle({ open: false })
  h.route('ses_other')
  h.command.run()
  await h.settle()
  expect(disclosures()[0].open).toBe(false)
  h.press('Issues')
  expect(disclosures()[0].open).toBe(true)
  h.route('ses_main')
  expect(disclosures().some(n => n.open)).toBe(false)
  h.press('Overview')
  expect(disclosures()[0].open).toBe(true)
  h.command.run('pane --session ses_saved')
  await h.settle()
  expect(disclosures()[0].open).toBe(false)
  h.press('Issues')
  expect(disclosures()[0].open).toBe(true)
})

test.each([['run.json', '134678909812345678901234', 'run.json'], ['ses_sa', 'ses_saved', 'ses_saved']])(
  'saved panel retains the correct target for %s across refreshes and refuses live auto-fix', async (selector, id, expected) => {
    const h = windowHost()
    h.results.push({ text: '', snapshot: SNAPSHOT, sessionID: id }, { text: '', snapshot: SNAPSHOT, sessionID: id })
    h.command.run('/obs pane --session ' + selector)
    await h.settle()
    expect(h.pill()).toBeUndefined()
    h.press('Refresh')
    await h.settle()
    expect(h.requests[1]!.args).toContain(expected)
    h.submit('/obs /obs auto_fix')
    expect(h.requests).toHaveLength(2)
    expect(h.notices.at(-1)).toContain("Unknown subcommand '/obs'")
    h.submit('/obs auto_fix')
    expect(h.requests).toHaveLength(2)
    expect(h.notices.at(-1)).toContain('live session')
    h.results.push({ text: '', snapshot: SNAPSHOT })
    h.press('Back to live')
    await h.settle()
    expect(h.requests[2]!.args).toBe('overview')
    expect(h.pill()).toBeDefined()
  })

test.each(['Cancel', 'route', 'Run'])('approval defaults to Cancel and is scoped to its route · %s', async action => {
  const h = windowHost()
  h.results.push({ text: '', confirmation: { id: 'plan', title: 'Confirm', message: '5 calls' } }, { text: 'Finished' })
  h.command.run('label --max-steps 5')
  await tick()
  expect(h.dialog()).toBe('review')
  expect(h.items().find(n => n.kind === 'dialogHeader')).toMatchObject({ title: 'Confirm' })
  expect(h.find('Cancel').autofocus).toBe(true)
  const accept = h.find('Run').onPress
  if (action === 'route') h.route('ses_other')
  else h.press(action)
  accept() // A stale click must neither approve a dismissed plan nor double-submit.
  await h.settle()
  expect(h.requests).toHaveLength(action === 'Run' ? 2 : 1)
  if (action === 'Run') expect(h.requests[1]?.confirmationID).toBe('plan')
  else {
    expect(h.methods).toContain('cancel')
    expect(h.dialog()).toBe('')
  }
})

test('result paging keeps the selector, stays in place without closing dialog, and renders tables', async () => {
  const h = windowHost()
  const table = '| Step | Title |\n|---|---|\n| 5 | Retry |\n| 8 | ' + 'Evidence '.repeat(20) + ' |'
  const data = { rows_total: 2, inline: { table }, page: { unit: 'rows', offset: 0, count: 2, total: 2 } }
  h.results.push({ text: 'Findings\n' + table, data })
  h.command.run('issues --limit 1 --session ses_saved')
  await h.settle()
  expect(h.requests[0]?.prefetchView).toBe(true)
  expect(h.items().find(n => n.kind === 'table').rows[0]['0']).toBe('5')
  const closesBefore = h.closeCount()
  h.press('Next')
  await h.settle()
  // Served from local ViewPages('desktop') cache without closing dialog or firing another RPC!
  expect(h.closeCount()).toBe(closesBefore)
  expect(h.requests).toHaveLength(1)
  expect(h.find('Step · 8')).toBeDefined()
  expect(h.find('Previous')).toBeDefined()
})

test('ComposerPill opens and focuses panel without resetting active tab or disclosures', async () => {
  const h = windowHost()
  h.results.push({ text: '', snapshot: SNAPSHOT })
  h.command.run()
  await h.settle()
  h.press('Issues')
  expect(h.items().find(n => n.kind === 'tabs').value).toBe('2')
  h.clickPill()
  await h.settle()
  expect(h.requests).toHaveLength(1)
  expect(h.focus()).toBe('obs-panel')
  expect(h.items().find(n => n.kind === 'tabs').value).toBe('2')
})

test('Rune localizes result pages, actions and confirmations without translating the payload', async () => {
  const h = windowHost()
  const table = '| Step | Title |\n|---|---|\n| 5 | Close |\n| 8 | Previous |'
  h.results.push(
    { text: table, data: { rows_total: 2, inline: { table }, page: { unit: 'rows', offset: 0, count: 2, total: 2 } } },
    { text: 'Output', data: { reply: 'Reply' } },
    { text: 'URL', url: 'http://127.0.0.1:7860/' },
    { text: 'Plan', confirmation: { id: 'approval', title: 'Apply fix?', message: '5 calls · custom-model' } },
  )
  h.command.run('language zh-CN')
  h.command.run('issues --limit 1')
  await h.settle()
  expect(h.find('第 1–1 行 · 共 2 行')).toBeDefined()
  expect(h.items().find(n => n.kind === 'table').rows[0]['1']).toBe('Close')
  h.press('下一页')
  expect(h.find('第 2–2 行 · 共 2 行')).toBeDefined()
  expect(h.items().find(n => n.kind === 'table').rows[0]['1']).toBe('Previous')
  h.press('上一页')
  expect(h.requests).toHaveLength(1)
  h.press('复制结果')
  expect(h.notices.at(-1)).toBe('已复制')
  h.press('关闭')
  h.command.run('analyze example')
  await h.settle()
  expect(h.find('复制回答')).toBeDefined()
  h.press('关闭')
  h.command.run('dashboard')
  await h.settle()
  expect(h.find('打开仪表盘')).toBeDefined()
  expect(h.find('复制网址')).toBeDefined()
  h.press('关闭')
  h.command.run('label --max-steps 5')
  await tick()
  expect(h.find('取消').autofocus).toBe(true)
  expect(h.find('运行')).toBeDefined()
  expect(h.find('5 calls · custom-model')).toBeDefined()
  h.press('取消')
  await h.settle()
  expect(h.requests).toHaveLength(4)
})

test('background read-only job survives route change and marks Last result unread', async () => {
  const h = windowHost()
  h.results.push({ text: 'Session brief markdown' })
  const release = h.holdNextPoll()
  h.command.run('brief')
  await tick()
  h.route('ses_other')
  release()
  await h.settle()
  expect(h.dialog()).toBe('')
  expect(h.notices.some(n => n.includes('another session'))).toBe(true)
  h.route('ses_main')
  expect(h.find('Last result')).toMatchObject({ color: 'text-interactive' })
  h.press('Last result')
  expect(h.items().find(n => n.kind === 'markdown')?.source).toBe('Session brief markdown')
})

test('structured error results stay out of Last result and expose Retry and Run /obs doctor', async () => {
  const h = windowHost()
  h.results.push({ text: 'obs: bridge timed out', error: true })
  h.command.run('doctor')
  await h.settle()
  expect(h.dialog()).toBe('result')
  expect(h.items().find(n => n.kind === 'dialogHeader')).toMatchObject({ description: 'Command failed' })
  expect(h.find('Retry')).toBeDefined()
  expect(h.find('Run /obs doctor')).toBeDefined()
  h.press('Close')
  expect(h.find('Last result')).toBeUndefined()
  expect(h.find('Retry')).toBeDefined()
})

test('command field supports Tab completion, history cycling, and clickable typo chips', async () => {
  const h = windowHost()
  h.results.push({ text: '', snapshot: SNAPSHOT }, { text: 'OK' })
  h.command.run()
  await h.settle()
  h.editor.SetText('doc')
  h.editor.KeyPressed.Fire('Tab')
  expect(h.editor.Text()).toBe('doctor ')
  h.submit('doctor')
  await h.settle()
  h.press('Close')
  h.editor.KeyPressed.Fire('ArrowUp')
  expect(h.editor.Text()).toBe('doctor')
  h.submit('doctro')
  expect(h.items().find(n => n.kind === 'field').invalid).toBe(true)
  expect(h.find('Did you mean:')).toBeDefined()
  h.press('doctor')
  expect(h.editor.Text()).toBe('doctor')
})

test('a restored visible panel seeds one snapshot even without an initial focus event', async () => {
  const h = windowHost()
  h.results.push({ text: '', snapshot: SNAPSHOT })
  h.items()
  h.items()
  await tick()
  await h.settle()
  expect(h.requests.map(r => [r.args, r.paneSnapshot])).toEqual([['overview', true]])
  expect(h.pill()).toBeDefined()
})

test('Watch coalesces summary events without retaining jobs and stops when disabled', async () => {
  const h = windowHost()
  h.results.push({ text: '', snapshot: SNAPSHOT },
    { text: '', snapshot: { ...SNAPSHOT, context: { ...SNAPSHOT.context, current_pct: 93 } } })
  h.command.run('')
  await h.settle()
  h.turn()
  h.turn()
  await new Promise(resolve => setTimeout(resolve, 550))
  await h.settle()
  expect(h.requests.map(r => r.paneSnapshot)).toEqual([undefined])
  expect(h.methods.filter(method => method === 'snapshot')).toHaveLength(1)
  expect(h.pill().label).toContain('93%')
  h.press('Watch: On')
  h.turn()
  await new Promise(resolve => setTimeout(resolve, 550))
  await h.settle()
  expect(h.methods.filter(method => method === 'snapshot')).toHaveLength(1)
  expect(h.requests).toHaveLength(1)
})

test('Watch follows only the linked children on the active server without needing a new parent message', async () => {
  const h = windowHost()
  const snapshot = { ...SNAPSHOT, agents: [{ ...SNAPSHOT.agents[0]!, id: 'ses_known' }] }
  h.results.push({ text: '', snapshot }, { text: '', snapshot }, { text: '', snapshot })
  h.command.run('')
  await h.settle()
  for (const id of ['ses_known', 'ses_child']) {
    h.changed(id)
    h.changed(id)
    await new Promise(resolve => setTimeout(resolve, 550))
    await h.settle()
  }
  expect(h.methods.filter(method => method === 'snapshot')).toHaveLength(2)
  h.changed('ses_child', 'other-server')
  h.changed('ses_unrelated')
  await new Promise(resolve => setTimeout(resolve, 550))
  await h.settle()
  expect(h.methods.filter(method => method === 'snapshot')).toHaveLength(2)
})

test('Rune keeps the last tab reachable in restored and narrow panels', async () => {
  for (const width of [360, 460, 820]) {
    const h = windowHost(width)
    h.results.push({ text: '', snapshot: SNAPSHOT })
    h.command.run()
    await h.settle()
    const tabs = h.items().find(n => n.kind === 'tabs')
    expect(tabs.items).toHaveLength(7)
    expect(tabs.items[6].label).toBe(width === 820 ? 'Timeline' : 'Log')
    h.press(tabs.items[6].label)
    expect(h.find('Errors only')).toBeDefined()
  }
})

test('cross-tab keyboard actions keep a stable focus target outside the command field', async () => {
  const h = windowHost()
  h.results.push({ text: '', snapshot: SNAPSHOT })
  h.command.run()
  await h.settle()
  const key = (keyName: string) => h.items().find(n => n.key === 'obs-panel').onKey({ keyName })
  key('7')
  expect(h.focus()).toBe('obs-tabs')
  expect(h.find('Errors only')).toBeDefined()
  key('e')
  expect(h.find('Show all')).toBeDefined()
  expect(h.editor.Text()).toBe('')
})

test('e, i and a follow the visible finding and timeline keeps its own e filter', async () => {
  const h = windowHost()
  const panel = () => h.items().find(n => n.key === 'obs-panel')
  const key = (keyName: string) => panel().onKey({ keyName })
  const snapshot = structuredClone(SNAPSHOT)
  Object.assign(snapshot.issues[0]!, { category: 'recovered_error', issue_id: 7, steps: [6] })
  Object.assign(snapshot.issues[1]!, { category: 'bash_read', issue_id: 23, auto_fix_id: 23, steps: [0, 4] })
  h.results.push({ text: '', snapshot }, { text: 'Evidence' }, { text: 'Preview' }, { text: 'Evidence 6' })
  h.command.run()
  await h.settle()
  key('e')
  await h.settle()
  expect(h.requests.at(-1)?.args).toBe('step 0')
  h.press('Close')
  key('a')
  await h.settle()
  expect(h.requests.at(-1)?.args).toBe('auto_fix --issue 23')
  h.press('Close')
  key('3')
  const details = () => h.items().filter(n => n.kind === 'collapsible')
  details()[1].onToggle({ open: false })
  expect(panel().keys).not.toContain('e')
  expect(panel().keys).not.toContain('a')
  details()[0].onToggle({ open: true })
  key('e')
  await h.settle()
  expect(h.requests.at(-1)?.args).toBe('step 6')
  h.press('Close')
  key('i')
  await tick()
  h.press('Cancel')
  await h.settle()
  expect(h.requests).toHaveLength(4)
  key('7')
  key('e')
  expect(h.find('Show all')).toBeDefined()
})

test('saved sessions use manual refresh and activity keys open original steps on the selected target', async () => {
  const h = windowHost()
  const snapshot = structuredClone(SNAPSHOT)
  snapshot.series.durations = { steps: [1, 490], seconds: [1, 40], outliers: [] }
  snapshot.series.tokens = { steps: [12, 490], fresh: [99, 1], cache_read: [0, 0], cache_write: [0, 0], output: [0, 1] }
  h.results.push({ text: '', snapshot, sessionID: 'ses_saved' }, { text: 'Time' }, { text: 'Tokens' })
  h.command.run('pane --session ses_sa')
  await h.settle()
  expect(h.find('Manual refresh')).toMatchObject({ pressed: false, disabled: true })
  for (const [keyName, step] of [['t', 490], ['u', 12]]) {
    const panel = h.items().find(n => n.key === 'obs-panel')
    expect(panel.keys).not.toContain('a')
    panel.onKey({ keyName })
    await h.settle()
    expect(h.requests.at(-1)?.args).toBe('step --session "ses_saved" ' + step)
    h.press('Close')
  }
})

test('retrying Ask AI requires confirmation again even from an error dialog', async () => {
  const h = windowHost()
  h.results.push({ text: '', snapshot: SNAPSHOT }, { text: 'Offline', error: true })
  h.command.run()
  await h.settle()
  h.press('Ask AI')
  await tick()
  h.press('Ask AI')
  await h.settle()
  expect(h.requests[1]?.args).toStartWith('analyze --once --')
  h.press('Retry')
  await tick()
  expect(h.dialog()).toBe('review')
  h.press('Cancel')
  await h.settle()
  expect(h.requests).toHaveLength(2)
})

test('cancelled commands preserve Last result, and history never restores arguments', async () => {
  const h = windowHost()
  h.results.push({ text: '', snapshot: SNAPSHOT }, { text: 'Cancelled calls were reviewed.' },
    { text: 'Check', confirmation: { id: 'plan', title: 'Confirm', message: '5 calls' } })
  h.command.run()
  await h.settle()
  h.submit('analyze private question')
  await h.settle()
  h.press('Close')
  h.submit('label --max-steps 5')
  await tick()
  h.press('Cancel')
  await h.settle()
  h.editor.KeyPressed.Fire('ArrowUp')
  expect(h.editor.Text()).toBe('')
  h.press('Last result')
  expect(h.items().find(n => n.kind === 'markdown')?.source).toBe('Cancelled calls were reviewed.')
})

test('Desktop language button and slash command redraw the current pane without a server request', async () => {
  const h = windowHost()
  h.results.push({ text: 'Ready', snapshot: SNAPSHOT })
  h.command.run()
  await h.settle()
  h.press('中文')
  expect(h.pill().label).toContain('上下文')
  expect(h.find('仪表盘')).toBeDefined()
  expect(h.items().find(n => n.title === '健康状况')).toBeDefined()
  for (const name of ['工具', '问题', '模式', '智能体', '上下文', '时间线']) {
    h.press(name)
    expect(h.items().some(item => item.kind === 'tabs')).toBe(true)
  }
  expect(h.find('仅看错误')).toBeDefined()
  h.command.run('language bad-option')
  expect(h.find('仅看错误')).toBeDefined()
  h.submit('language en')
  expect(h.find('Errors only')).toBeDefined()
  h.command.run('lang zh')
  expect(h.find('仅看错误')).toBeDefined()
  h.press('EN')
  expect(h.find('Errors only')).toBeDefined()
  await h.settle()
  expect(h.requests.map(r => r.args)).toEqual(['overview'])
})
