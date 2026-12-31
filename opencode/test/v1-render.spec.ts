import { expect, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

// Load OpenTUI's JSX compiler in a fresh process, as the terminal does.
function render(code: string, plain = true, statusline?: boolean) {
  const harness = `
    import { testRender } from '@opentui/solid'
    import { SNAPSHOT } from '../hooks/testdata/snapshot.ts'
    import { Backend } from './src/backend.ts'
    import { LocalCheckoutUpdater } from './src/shared/local-update.ts'
    import plugin from './src/v1/tui.tsx'

    const noop = () => {}, life = new AbortController(), events = {}, notices = [], copied = [], palette = {}
    const route = { name:'session', params: { sessionID:'ses_main' } }
    let dispose, submit, slots, dialog, dismiss, view, keys
    const clear = () => { const close = dismiss; dialog = dismiss = undefined; close?.() }
    const run = async args => {
      if (!submit({ focused: { plainText:'/obs ' + args, traits:{owner:'opencode', role:'prompt'} } })) throw new Error('Command not handled')
      await Bun.sleep(10)
    }
    const mount = async (render, width=84, height=26, options={}) => {
      await view?.dispose()
      view = await testRender(render, { width, height, consoleMode:'disabled', ...options })
    }
    const frame = async () => {
      await view.renderOnce(); await view.flush()
      return view.captureCharFrame()
    }
    const colors = () => new Set(view.captureSpans().lines.flatMap(line =>
      line.spans.filter(span => span.text.trim()).map(span => span.fg.toInts().join(',')))).size
    await plugin.tui({
      app:{version:'1.19.6'}, state:{path:{directory:process.cwd()}}, route:{current:route},
      renderer:{copyToClipboardOSC52:value=>{copied.push(value);return true}},
      lifecycle:{signal:life.signal,onDispose:fn=>dispose=fn}, kv:{get:(_,v)=>v,set:noop},
      theme:{current:{text:'white',textMuted:'gray',primary:'#2244cc',accent:'#ffddee',warning:'yellow',success:'green',error:'red'}},
      keymap:{dispatchCommand:noop,registerLayer:layer=>{
        for (const cmd of layer.commands ?? []) palette[cmd.name] = cmd.run
        if (layer.mode === 'base') submit=layer.bindings[0].cmd
        if (layer.mode !== 'modal') return noop
        keys = Object.fromEntries(layer.bindings.map(binding=>[binding.key,binding.cmd]))
        return () => { keys=undefined }
      }},
      tuiConfig:{keybinds:{get:()=>[{}]}},
      event:{on:(name,fn)=>{ events[name]=fn; return noop }},slots:{register:value=>slots=value.slots},
      ui:{toast:({message})=>notices.push(message),dialog:{get open(){return !!dialog},setSize:noop,clear,
        replace:(render,close)=>{ clear(); dialog=render; dismiss=close }}},
    }, {statusline:${statusline}})
    try { ${code} } finally { clear(); life.abort(); await dispose(); await view?.dispose() }
  `
  return JSON.parse(execFileSync(process.execPath, ['--preload', '@opentui/solid/preload', '--eval', harness], {
    cwd: fileURLToPath(new URL('..', import.meta.url)), encoding: 'utf8', timeout: 12_000,
    env: { ...process.env, TERM:'xterm-256color', NO_COLOR:plain ? '1' : undefined,
      TRAJVIZ_OBS_TELEMETRY:'0', TRAJVIZ_OBS_UPDATE_NOTICES:'0', TRAJVIZ_OBS_TELEMETRY_STATE_DIR:'disabled' },
  }))
}

test('1.x uses the available dialog width and marks active tabs without colors', () => {
  const { summary, full, wide, narrow, colorCount } = render(`
    Backend.prototype.snapshot = async () => SNAPSHOT
    await run('overview')
    await mount(dialog, 112, 40)
    const summary = await frame()
    const colorCount = colors()
    view.mockInput.pressKey('f')
    const full = await frame()
    view.mockInput.pressKey('f')
    view.mockInput.pressKey('2')
    const wide = await frame()
    view.resize(40, 28)
    const narrow = await frame()
    console.log(JSON.stringify({summary, full, wide, narrow, colorCount}))
  `)
  expect(colorCount).toBe(1)
  expect(summary).toContain('▸1 Overview')
  expect(summary).not.toMatch(/Trends|Cache read/)
  expect(summary.match(/t Step time/g)).toHaveLength(1)
  expect(summary.match(/u Tokens\/step/g)).toHaveLength(1)
  expect(full).not.toContain('u Tokens/step')
  expect(full).toContain('Tokens/step')
  expect(full).toContain('Cache read')
  expect(summary).toContain('[e Step 140]')
  expect(summary).toContain('[i Ask AI]')
  expect(summary).toMatch(/Context +━+─+ +! 71[.]2%/)
  expect(summary.match(/71[.]2%/g)).toHaveLength(1)
  expect(wide).toContain('▸2 Tools')
  expect(wide).toContain('━'.repeat(20))
  expect(narrow).toContain('1O ▸2Tools 3I 4P 5A 6C 7L')
  expect(narrow).toContain('━'.repeat(8))
  expect(narrow).not.toContain('━'.repeat(14))
})

test('1.x narrow Overview highlights the active tab and primary action, with secondary shortcuts still available', () => {
  const result = render(`
    SNAPSHOT.issues[0].auto_fix_id = 4
    Backend.prototype.snapshot = async () => SNAPSHOT
    await run('overview')
    await mount(dialog, 56, 32)
    const highlights = () => view.captureSpans().lines.flatMap(({spans}) => spans
      .filter(span => span.text.trim() && span.bg.toInts()[3])
      .map(span => [span.text.trim(), span.fg.toInts().slice(0,3).join(','), span.bg.toInts().slice(0,3).join(',')]))
    const overview = await frame()
    const initial = highlights()
    keys['?']()
    const guide = await frame()
    keys.escape()
    view.mockInput.pressKey('3')
    const issues = await frame()
    const switched = highlights()
    view.mockInput.pressKey('1')
    view.mockInput.pressKey('a')
    await mount(dialog, 56, 32)
    console.log(JSON.stringify({overview, initial, guide, issues, switched, preview:await frame()}))
  `, false)
  expect(result.initial).toEqual([
    [expect.stringMatching(/^▸1/), '255,255,255', '34,68,204'],
    ['[e Step 140]', '255,255,255', '34,68,204'],
  ])
  expect(result.overview).toMatch(/\[e Step 140\] +\[i Ask AI\] +\[a Review guide\]/)
  expect(result.overview).not.toContain('[auto-fix]')
  expect(result.overview).toContain('[d Web] [r Sync] [w Pause] [f Full] [x Close] ? Keys')
  expect(result.overview).toContain('Current session · Build the obs plugin')
  expect(result.overview.indexOf('▸1 Main')).toBeLessThan(result.overview.indexOf('Current session'))
  expect(result.guide).toContain('Ask AI')
  expect(result.guide).toContain('Review manual fix')
  expect(result.switched).toEqual([
    [expect.stringMatching(/^▸3/), '255,255,255', '34,68,204'],
    ['[e Step 140]', '255,255,255', '34,68,204'],
  ])
  expect(result.issues).toContain('[i Ask AI]')
  expect(result.issues).toContain('[a Review guide]')
  expect(result.preview).toContain('Fix preview')
})

test('1.x presents one Details button when the top issue has no step', () => {
  const result = render(`
    SNAPSHOT.issues[0].steps = []
    Backend.prototype.snapshot = async () => SNAPSHOT
    await run('overview')
    await mount(dialog, 48, 32)
    const overview = await frame()
    const lines = overview.split('\\n')
    const y = lines.findIndex(line => line.includes('[3 Details]'))
    await view.mockMouse.click(lines[y].indexOf('[3 Details]') + 1, y)
    console.log(JSON.stringify({overview, issues:await frame()}))
  `)
  expect(result.overview.match(/\[3 Details\]/g)).toHaveLength(1)
  expect(result.overview).not.toContain('[e Step')
  expect(result.issues).toContain('▸3')
})

test('1.x keeps evidence indented under the selected issue and colors facts throughout the dialog', () => {
  const view = render(`
    Backend.prototype.snapshot = async () => SNAPSHOT
    await run('overview')
    await mount(dialog, 112, 50)
    const spans = {}
    let issues
    for (const key of '23456') {
      view.mockInput.pressKey(key)
      const text = await frame()
      if (key === '3') issues = text.split('\\n').map(line => line.trimEnd()).join('\\n')
      for (const {spans:row} of view.captureSpans().lines.slice(2)) {
        for (const {text,fg} of row) if (text.trim()) spans[text.trim()] = fg.toInts().slice(0,3).join(',')
      }
    }
    console.log(JSON.stringify({spans,issues}))
  `, false)
  expect(view.issues).toContain('╭─ Issue 1/3 ─')
  expect(view.issues).toContain('│   Edit: hooks/lib/state.ts')
  expect(view.issues).toMatch(/\n\n  ── Other issues ─+\n    × 2\. claude plugin/)
  expect(view.spans['× Bash ' + '━'.repeat(20) + ' 88 · 5 failed']).toBe('255,0,0')
  expect(view.spans['✓ Read ' + '━'.repeat(12) + ' 51']).toBe('0,128,0')
  expect(view.spans['× Bash: validate refused · 4×']).toBe('255,0,0')
  expect(view.spans['× 6 failed']).toBe('255,0,0')
  expect(view.spans['! Current 71.2% · peak 74.5%']).toBe('255,255,0')
})

test('1.x shortcut guide owns Escape and scrolling without losing the active issue or triggering commands', () => {
  const result = render(`
    const { TerminalController } = await import('./src/v1/controller.ts')
    const calls = []
    TerminalController.prototype.run = async (_id, args) => {
      calls.push(args)
      return {snapshot:SNAPSHOT, text:'', sessionID:'ses_main'}
    }
    await run('overview')
    await mount(dialog, 40, 24)
    await frame()
    view.mockInput.pressKey('3')
    keys.j()
    const selected = await frame()
    keys.end()
    const scrolled = await frame()
    // The real host dispatches modal bindings before useKeyboard.
    keys['?']()
    keys['?']({event:{repeated:true}})
    const guide = await frame()
    for (const key of '27arwdxvei') view.mockInput.pressKey(key)
    view.mockInput.pressTab()
    view.mockInput.pressArrow('right')
    keys.end()
    const bottom = await frame()
    keys.escape()
    const back = await frame()
    keys.home()
    const restored = await frame()
    const open = !!dialog
    keys.escape()
    console.log(JSON.stringify({selected,scrolled,guide,bottom,back,restored,open,closed:!dialog,calls,notices}))
  `)
  expect(result.selected).toContain('[e Step 139]')
  expect(result.selected).toMatch(/d.*r.*w.*f.*x.*\? Keys/)
  expect(result.scrolled).not.toBe(result.selected)
  expect(result.guide).toContain('Keys · Issues')
  expect(result.guide).toContain('Inspect step 139')
  expect(result.guide).toContain('Esc / ? Back')
  expect(result.bottom).toContain('Close pane')
  expect(result.bottom).toContain('Esc / ? Back')
  expect(result.back).toBe(result.scrolled)
  expect(result.restored).toBe(result.selected)
  expect(result.open && result.closed).toBe(true)
  expect(result.calls).toEqual(['overview'])
  expect(result.notices).toEqual([])
})

test('a single long issue scrolls with j/k and the guide omits issue switching', () => {
  const result = render(`
    Backend.prototype.snapshot = async () => ({...SNAPSHOT, issues:[{...SNAPSHOT.issues[0], suggestion:'Read the evidence carefully. '.repeat(30)}]})
    await run('overview')
    await mount(dialog, 40, 24)
    await frame()
    view.mockInput.pressKey('3')
    const start = await frame()
    keys.j()
    const down = await frame()
    keys.k()
    const up = await frame()
    keys['?']()
    console.log(JSON.stringify({start, down, up, guide:await frame()}))
  `)
  expect(result.down).not.toBe(result.start)
  expect(result.up).toBe(result.start)
  expect(result.guide).not.toContain('Next / previous issue')
})

test('1.x shortcut hints are clickable and recognize question marks from plain and enhanced terminals', () => {
  const results = render(`
    Backend.prototype.snapshot = async () => SNAPSHOT
    await run('overview')
    const click = async text => {
      const lines = (await frame()).split('\\n')
      const y = lines.findIndex(line => line.includes(text))
      await view.mockMouse.click(lines[y].indexOf(text) + 1, y)
    }
    const results = []
    for (const options of [{}, {kittyKeyboard:true}, {otherModifiersMode:true}]) {
      await mount(dialog, 56, 28, options)
      await frame()
      view.mockInput.pressKey('2')
      const tools = await frame()
      await click('? Keys')
      const guide = await frame()
      await click('Esc / ? Back')
      const back = await frame()
      view.mockInput.pressKey('/')
      if (options.kittyKeyboard) {
        view.mockInput.pressKey('?', {ctrl:true})
        view.mockInput.pressKey('/', {shift:true, meta:true})
      }
      const untouched = await frame()
      if (options.kittyKeyboard || options.otherModifiersMode) view.mockInput.pressKey('/', {shift:true})
      else view.mockInput.pressKey('?')
      const keyGuide = await frame()
      view.mockInput.pressKey('?', {shift:true})
      const keyBack = await frame()
      results.push({guide, returned:back === tools && untouched === tools && keyBack === tools, matched:keyGuide === guide})
    }
    console.log(JSON.stringify(results))
  `)
  for (const result of results) {
    expect(result.guide).toContain('Keys · Tools')
    expect(result.guide).toContain('Full tool ranking')
    expect(result.matched && result.returned).toBe(true)
  }
})

test('1.x v opens the Tools ranking and ordinary command results do not claim the guide shortcut', () => {
  const result = render(`
    const { TerminalController } = await import('./src/v1/controller.ts')
    const calls = []
    TerminalController.prototype.run = async (_id, args) => {
      calls.push(args)
      return args === 'overview' ? {snapshot:SNAPSHOT, text:'', sessionID:'ses_main'} : {text:'All tools'}
    }
    await run('overview')
    await mount(dialog)
    await frame()
    view.mockInput.pressKey('2')
    view.mockInput.pressKey('v')
    await Bun.sleep(10)
    await mount(dialog)
    view.mockInput.pressKey('?')
    console.log(JSON.stringify({calls, detail:await frame(), intercept:'?' in keys || 'escape' in keys}))
  `)
  expect(result.calls).toEqual(['overview', 'view tool_usage'])
  expect(result.detail).toContain('All tools')
  expect(result.detail).not.toContain('? Keys')
  expect(result.intercept).toBe(false)
})

test('1.x corrects faint theme colors on opaque panels, preserving transparent terminals and NO_COLOR', () => {
  const result = render(`
    const { RGBA } = await import('@opentui/core')
    const { palette } = await import('./src/v1/diagnostics.tsx')
    const rgb = value => RGBA.fromHex(value)
    const theme = {backgroundPanel:rgb('#fff'), text:rgb('#202020'), warning:rgb('#ffb400'), error:rgb('#b25757')}
    const api = { theme: { current: theme } }
    const color = palette(api)
    const react = tone => { const c=color(tone);return typeof c==='string'?rgb(c):c }
    const ratios = []
    for (const light of [true,false]) {
      theme.backgroundPanel=rgb(light?'#ffffff':'#000000')
      theme.text=rgb(light?'#121212':'#eeeeee')
      theme.warning=rgb(light?'#ffb400':'#462c10')
      const luminance=react('warning').toInts().slice(0,3).reduce((sum,value,i)=>{
        const c=value/255
        return sum+[0.2126,0.7152,0.0722][i]*(c<=0.04045?c/12.92:((c+0.055)/1.055)**2.4)
      },0)
      ratios.push(light?1.05/(luminance+0.05):(luminance+0.05)/0.05)
    }
    theme.backgroundPanel=RGBA.fromInts(0,0,0,0)
    const transparent=color('warning')===theme.warning
    process.env.NO_COLOR='1'
    console.log(JSON.stringify({ratios,transparent,plain:palette(api)('danger')===theme.text}))
  `, false)
  for (const ratio of result.ratios) expect(ratio).toBeGreaterThanOrEqual(4.5)
  expect(result.transparent).toBe(true)
  expect(result.plain).toBe(true)
})

test('1.x adapts a side-by-side comparison to the actual dialog width', () => {
  const { wide, narrow } = render(`
    const { Runtime } = await import('./src/runtime.ts')
    Backend.prototype.session = async () => ({ sessionID:'ses_main', transcript:'sample.json', argv: [] })
    Runtime.prototype.run = async () => ({ path:'compare.json', text:'| | reference | compared |\\n|---|---|---|\\n| tool calls | 100 | 5 |' })
    await run('compare /ref.json')
    await mount(dialog, 84, 36)
    const wide = await frame()
    view.resize(32, 36)
    const narrow = await frame()
    console.log(JSON.stringify({wide,narrow}))
  `)
  expect(wide).toContain('Metric      reference  compared')
  expect(wide).not.toContain('Metric:')
  expect(narrow).toContain('Metric: tool calls')
  expect(narrow).toContain('reference: 100')
  expect(narrow).toContain('compared: 5')
})

test('1.x cycles tabs in both directions and 0 returns from a saved session to live', () => {
  const result = render(`
    const calls = []
    Backend.prototype.resolve = async (id, selector) => ({ sessionID: selector || id })
    Backend.prototype.snapshot = async (_id, _signal, selector) => {
      calls.push(selector ?? 'live')
      return SNAPSHOT
    }
    await run('overview --session ses_other')
    await mount(dialog, 112, 40)
    const saved = await frame()
    view.mockInput.pressTab({shift:true})
    const previous = await frame()
    view.mockInput.pressTab()
    const next = await frame()
    view.mockInput.pressKey('0')
    await Bun.sleep(20)
    await mount(dialog, 112, 40)
    const live = await frame()
    view.mockInput.pressKey('0')
    await frame()
    view.mockInput.pressEscape()
    await Bun.sleep(75) // allow ESC sequence disambiguation
    await frame()
    console.log(JSON.stringify({saved,previous,next,live,calls,closed:!dialog}))
  `)
  expect(result.saved).toContain('[0 Live]')
  expect(result.previous).toContain('▸7 Timeline')
  expect(result.next).toContain('▸1 Overview')
  expect(result.live).toContain('▸1 Overview')
  expect(result.live).not.toContain('[0 Live]')
  expect(result.live).not.toContain('Saved session')
  expect(result.calls).toEqual(['ses_other', 'live'])
  expect(result.closed).toBe(true)
})

test('1.x imported sessions offer manual refresh without changing live watch', () => {
  const result = render(`
    Backend.prototype.resolve = async (id, selector) => selector ? { sessionID:'capture', path: '/test/capture.json' } : {sessionID:id}
    Backend.prototype.snapshot = async () => SNAPSHOT
    await run('overview --session /test/capture.json')
    await mount(dialog, 102, 40)
    const file = await frame()
    view.mockInput.pressKey('w')
    keys['?']()
    const guide = await frame()
    keys.escape()
    view.mockInput.pressKey('0')
    await Bun.sleep(20)
    await mount(dialog, 102, 40)
    console.log(JSON.stringify({file,guide,live:await frame(),notices}))
  `)
  expect(result.file).toContain('Saved session · Manual refresh')
  expect(result.file).toContain('[0 Live]')
  expect(result.file).not.toContain('Watch')
  expect(result.guide).not.toContain('Toggle watch')
  expect(result.live).toContain('Watch: On')
  expect(result.notices).toEqual([])
})

test('1.x refresh preserves the active tab, expanded view and watch preference', () => {
  const { updated, calls, closed } = render(`
    let calls = 0
    Backend.prototype.snapshot = async () => { calls++; return SNAPSHOT }
    await run('overview')
    await mount(dialog,112,40)
    await frame()
    for (const key of ['2','f','w','r']) view.mockInput.pressKey(key)
    await Bun.sleep(30)
    await mount(dialog,112,40)
    const updated = await frame()
    view.mockInput.pressKey('x')
    await frame()
    console.log(JSON.stringify({updated,calls,closed:!dialog}))
  `)
  expect(updated).toContain('▸2 Tools')
  expect(updated).toContain('Watch: Off')
  expect(updated).toContain('f Restore')
  expect(calls).toBe(2)
  expect(closed).toBe(true)
})

test('1.x uses host theme colors and keeps unavailable health distinct from successful results', () => {
  const { summary, colorCount } = render(`
    Backend.prototype.snapshot = async () => ({
      ...SNAPSHOT, tools:{...SNAPSHOT.tools,calls:0,failed:0},
      health:[{metric:'tool_success',status:'good',label:'N/A'},...SNAPSHOT.health.slice(1)],
    })
    await run('overview')
    await mount(dialog, 112, 40)
    console.log(JSON.stringify({summary:await frame(),colorCount:colors()}))
  `, false)
  expect(colorCount).toBeGreaterThan(3)
  expect(summary).toMatch(/Tool success +—/)
  expect(summary).not.toContain('N/A · ✓ Good')
})

test('1.x pins a selected session without opening a dialog or replacing the active status line', () => {
  const result = render(`
    const revisions = { ses_main:10, ses_other:20 }
    Backend.prototype.resolve = async (id, selector) => ({ sessionID: selector ? 'ses_other' : id })
    Backend.prototype.snapshot = async function(id, signal, selector) {
      const target = (await this.resolve(id,selector)).sessionID
      return {...SNAPSHOT, context:{...SNAPSHOT.context,current_pct:revisions[target]+1}, counts:{...SNAPSHOT.counts,assistant_steps:++revisions[target]}}
    }
    const props = {session_id:'ses_main'}
    await mount(() => [slots.sidebar_content(null, props), slots.session_prompt_right(null, props)])
    await run('pane --session ses_o')
    const first = await frame()
    const openedModal = !!dialog
    for (const sessionID of ['ses_main','ses_other']) events['session.idle']({properties:{sessionID}})
    await Bun.sleep(650)
    const changed = await frame()
    await run('pane close')
    const closed = await frame()
    console.log(JSON.stringify({first,changed,closed,openedModal,notices,modal:!!dialog}))
  `, true, true)
  expect(result.modal).toBe(false)
  expect(result.openedModal).toBe(false)
  expect(result.notices.some((line: string) => line.includes('Pinned'))).toBe(true)
  expect(result.first).toContain('Health ! Warning')
  expect(result.first).toContain('Issues ! 3')
  expect(result.first).toMatch(/Updated \d\d:\d\d:\d\d/)
  expect(result.first).toContain('ses_other')
  expect(result.first).toContain('Steps 21')
  expect(result.changed).toContain('Steps 22')
  expect(result.changed).toContain('ctx 11%')
  expect(result.closed).not.toContain('TrajViz Obs')
  expect(result.closed).toContain('ctx 11%')
})

test('1.x live shortcut retargets the sidebar only when opened from the pin', () => {
  const result = render(`
    Backend.prototype.resolve = async (id, selector) => ({sessionID:selector || id})
    Backend.prototype.snapshot = async () => SNAPSHOT
    const sidebar = () => slots.sidebar_content(null, {session_id:'ses_main'})
    await mount(sidebar)
    await run('pane --session ses_saved')
    await frame()
    const states = []
    for (const openPin of [false, true]) {
      if (openPin) palette['trajviz.obs.tabs']()
      else await run('overview --session ses_saved')
      await mount(dialog)
      await frame()
      view.mockInput.pressKey('0')
      await Bun.sleep(20)
      clear()
      await mount(sidebar)
      states.push(await frame())
    }
    console.log(JSON.stringify(states))
  `)
  expect(result[0]).toContain('ses_saved')
  expect(result[1]).not.toContain('ses_saved')
  expect(result[1]).toContain('Watch: On')
})

test('1.x footer activates on use and remains hidden after explicit opt-out', () => {
  const result = render(`
    let calls = 0
    Backend.prototype.snapshot = async () => { calls++; return SNAPSHOT }
    await mount(() => slots.session_prompt_right(null, {session_id:'ses_main'}), 80, 3)
    await Bun.sleep(550)
    const before = calls
    await run('overview')
    const shown = await frame()
    clear()
    await run('statusline off')
    clear()
    await run('overview')
    const hidden = await frame()
    console.log(JSON.stringify({before, shown, hidden}))
  `)
  expect(result.before).toBe(0)
  expect(result.shown).toContain('ctx 71%')
  expect(result.shown).toContain('7 failed')
  expect(result.hidden.trim()).toBe('')
})

test('1.x keeps progress on screen through a long command and clears it on cancellation', () => {
  const { during, after, notices } = render(`
    const { Runtime } = await import('./src/runtime.ts')
    Runtime.prototype.withSetupProgress = async (phase, work) => {
      const result = work()
      phase('One-time setup (2/3) · Installing agent-trajviz…')
      return result
    }
    Backend.prototype.snapshot = async (_, signal) => new Promise((_, reject) =>
      signal.addEventListener('abort', () => reject(signal.reason)))
    await mount(slots.app_bottom)
    await run('overview')
    await Bun.sleep(3800)
    const during = await frame()
    await run('cancel')
    const after = await frame()
    console.log(JSON.stringify({during,after,notices}))
  `)
  expect(during).toMatch(/One-time setup \(2\/3\) · Installing agent-trajviz… · \d+s · \/obs cancel/)
  expect(after).not.toContain('/obs cancel')
  expect(notices).toContain('Cancelled.')
}, 15_000)

test('1.x long confirmation plans scroll independently of the choices, dismissal never applies a plan', () => {
  const { first, end, declined, approved, notices } = render(`
    let applied = 0
    LocalCheckoutUpdater.prototype.check = async () => ({plan:{
      root:'/long/path/'.repeat(80),effectiveRemote:'remote',currentVersion:'1',availableVersion:'2',available:'abc',token:'test'
    }})
    LocalCheckoutUpdater.prototype.apply = async () => { applied++; return {text:'Updated'} }
    await run('update')
    await mount(dialog, 38, 18)
    const first = await frame()
    for (let i=0; i<20; i++) keys.pagedown()
    const end = await frame()
    clear()
    await Bun.sleep(10)
    await view.dispose(); view=undefined
    if (keys) throw new Error('Dialog scroll keys left registered')
    const declined = applied
    await run('update')
    await mount(dialog, 38, 18)
    await frame()
    await Bun.sleep(5)
    view.mockInput.pressEnter()
    await Bun.sleep(10)
    console.log(JSON.stringify({first,end,declined,approved:applied,notices}))
  `)
  expect(first).toContain('long/path')
  expect(first).not.toContain('after updating')
  expect(end).toContain('after updating')
  for (const screen of [first,end]) {
    expect(screen).toContain('[Enter/y Confirm]')
    expect(screen).toContain('[Esc/n Cancel]')
  }
  expect(notices).toContain('Cancelled — no changes made')
  expect(declined).toBe(0)
  expect(approved).toBe(1)
})

test('1.x switching sessions dismisses a pending approval and suppresses a delayed one', () => {
  const result = render(`
    const { createSignal } = await import('solid-js')
    const [id, setID] = createSignal('ses_main')
    Object.defineProperty(route.params, 'sessionID', { get: id })
    const plan = {root:'/checkout',effectiveRemote:'remote',currentVersion:'1',availableVersion:'2',available:'abc',token:'test'}
    let applied = 0, finish
    LocalCheckoutUpdater.prototype.check = async () => ({plan})
    LocalCheckoutUpdater.prototype.apply = async () => { applied++; return {text:'Updated'} }
    await run('update')
    await mount(dialog)
    const first = await frame()
    setID('ses_other')
    await Bun.sleep(10)
    const remained = !!dialog
    setID('ses_main')
    view.mockInput.pressEnter()
    await Bun.sleep(10)
    clear()
    LocalCheckoutUpdater.prototype.check = () => new Promise(resolve => { finish = resolve })
    await run('update')
    setID('ses_other')
    finish({plan})
    await Bun.sleep(10)
    console.log(JSON.stringify({first, remained, applied, late: !!dialog}))
  `)
  expect(result.first).toContain('[Enter/y Confirm]')
  expect(result.remained).toBe(false)
  expect(result.applied).toBe(0)
  expect(result.late).toBe(false)
})

test('1.x copies visible results and dashboard URLs but no hidden response data', () => {
  const result = render(`
    const { TerminalController } = await import('./src/v1/controller.ts')
    const url = 'http://127.0.0.1:7860/'
    TerminalController.prototype.run = async (_id,args) => args === 'dashboard'
      ? {text:'Open '+url+' to view results.',url}
      : {text:'Available session',data:{hidden:'Private debug data'}}
    const frames = []
    for (const args of ['sessions', 'dashboard', 'language zh-CN', 'dashboard']) {
      await run(args)
      if (args.startsWith('language')) continue
      await mount(dialog, 84, 24)
      frames.push(await frame())
      view.mockInput.pressKey('c')
      await frame()
      clear()
    }
    console.log(JSON.stringify({frames,copied}))
  `)
  expect(result.frames[0]).toContain('[c Copy]')
  expect(result.frames[1]).toContain('[c Copy URL]')
  expect(result.frames[2]).toContain('[c 复制网址]')
  expect(result.frames[2]).toContain('[o 打开网址]')
  expect(result.frames[2]).toContain('[x 关闭]')
  expect(result.frames[2]).toContain('滚动 · Esc 关闭')
  expect(result.copied).toEqual(['Available session','http://127.0.0.1:7860/','http://127.0.0.1:7860/'])
})

test('1.x copies a completed model answer and reopens it from the modal without another call', () => {
  const result = render(`
    const { TerminalController } = await import('./src/v1/controller.ts')
    const calls = []
    TerminalController.prototype.run = async (_id, args) => {
      calls.push(args)
      return args === 'analyze'
        ? {text:'Analysis · Turn 3\\nModel answer',data:{reply:'Model answer'}}
        : {snapshot:SNAPSHOT, text:'overview', sessionID:'ses_main'}
    }
    await run('analyze')
    await mount(dialog)
    const initial = await frame()
    view.mockInput.pressKey('c')
    await frame()
    clear()
    await run('')
    await mount(dialog)
    const overview = await frame()
    view.mockInput.pressKey('l')
    await Bun.sleep(10)
    await mount(dialog)
    const reopened = await frame()
    route.params.sessionID = 'other'
    view.mockInput.pressKey('c')
    await frame()
    console.log(JSON.stringify({initial,overview,reopened,calls,copied}))
  `)
  expect(result.initial).toContain('[c Copy]')
  expect(result.overview).toContain('[l Last]')
  expect(result.reopened).toContain('Analysis · Turn 3')
  expect(result.copied).toEqual(['Model answer'])
  expect(result.calls.filter((arg:string) => arg === 'analyze')).toHaveLength(1)
})

test('1.x refresh preserves the selected issue, cited step and Timeline filter', () => {
  const result = render(`
    const snap = structuredClone(SNAPSHOT)
    snap.timeline[0].errors = 1
    snap.issues[1].issue_id = 12
    let refresh
    Backend.prototype.snapshot = async () => structuredClone(snap)
    await run('')
    await mount(dialog, 70, 36)
    await frame()
    view.mockInput.pressKey('3')
    view.mockInput.pressKey('j')
    await frame()
    Backend.prototype.snapshot = () => new Promise(resolve => { refresh = resolve })
    view.mockInput.pressKey('r')
    await Bun.sleep(10)
    view.mockInput.pressArrow('right')
    const during = await frame()
    snap.issues.unshift(snap.issues.pop())
    refresh(structuredClone(snap))
    await Bun.sleep(10)
    await mount(dialog, 70, 36)
    const issue = await frame()
    view.mockInput.pressKey('7')
    await frame()
    view.mockInput.pressKey('e')
    await frame()
    Backend.prototype.snapshot = async () => structuredClone(snap)
    view.mockInput.pressKey('r')
    await Bun.sleep(10)
    await mount(dialog, 70, 36)
    const timeline = await frame()
    console.log(JSON.stringify({during, issue, timeline}))
  `)
  expect(result.during).toContain('[e Step 143]')
  expect(result.issue).toContain('[e Step 143]')
  expect(result.issue).toContain('#12')
  expect(result.timeline).toContain('[e Show all]')
  expect(result.timeline).toContain('#306')
  expect(result.timeline).not.toContain('#311')
})

test('1.x switches between newest activity and confirmed errors in place', () => {
  const result = render(`
    const snap = structuredClone(SNAPSHOT)
    snap.timeline[0].errors = 1
    Backend.prototype.snapshot = async () => snap
    await run('')
    await mount(dialog, 64, 36)
    view.mockInput.pressKey('7')
    const all = await frame()
    view.mockInput.pressKey('e')
    const errors = await frame()
    view.mockInput.pressKey('e')
    const restored = await frame()
    console.log(JSON.stringify({all,errors,restored}))
  `)
  expect(result.all).toContain('[e Errors only]')
  expect(result.all).toContain('#311')
  expect(result.errors).toContain('#306')
  expect(result.errors).not.toContain('#311')
  expect(result.restored).toContain('#311')
})

test('1.x activity shortcuts jump to measured peak steps and the pattern link opens the ranked evidence', () => {
  const result = render(`
    const calls = []
    SNAPSHOT.patterns.insights = [
      { title:'Slow step', evidence:'Execution stalled.', action:'Review the command.', steps:[233] },
    ]
    Backend.prototype.snapshot = async () => SNAPSHOT
    Backend.prototype.session = async () => ({sessionID:'ses_main', argv:[]})
    const { Runtime } = await import('./src/runtime.ts')
    Runtime.prototype.run = async args => { calls.push(args); return {text:'Opened step'} }
    for(const key of ['t','u','click']){
      await run('')
      await mount(dialog, 72, 54)
      const lines=(await frame()).split('\\n')
      if (key === 'click') {
        const y=lines.findIndex(line=>line.includes('u Tokens/step'))
        await view.mockMouse.click(lines[y].indexOf('max')+1,y)
      } else view.mockInput.pressKey(key)
      await Bun.sleep(20)
      await mount(dialog, 72, 54)
      if (!(await frame()).includes('Opened step')) throw new Error(await frame())
      view.mockInput.pressKey('x')
    }
    await run('')
    await mount(dialog, 72, 54)
    const main=await frame()
    const lines=main.split('\\n')
    const y=lines.findIndex(line=>line.includes('[4 Patterns]'))
    await view.mockMouse.click(lines[y].indexOf('Patterns')+1,y)
    console.log(JSON.stringify({main,pattern:await frame(),calls}))
  `)
  expect(result.main).toContain('Execution stalled.')
  expect(result.pattern).toContain('Review the command.')
  expect(result.calls).toHaveLength(3)
  expect(result.calls[0]).toContain('233')
  expect(result.calls[1]).toContain('209')
  expect(result.calls[2]).toContain('209')
})

test('1.x follows ranked pattern citations by keyboard and restores the selection on return', () => {
  const result = render(`
    const calls = []
    SNAPSHOT.patterns.insights = [
      { title: 'Repeated searches', evidence: 'Three attempts.', action: 'Limit the search.', steps: [0, 142] },
    ]
    Backend.prototype.snapshot = async () => SNAPSHOT
    Backend.prototype.session = async () => ({ sessionID:'ses_main', argv: [] })
    const { Runtime } = await import('./src/runtime.ts')
    Runtime.prototype.run = async (args) => { calls.push(args); return { text:'Search evidence' } }
    await run('')
    await mount(dialog, 62, 34)
    view.mockInput.pressKey('4')
    const initial = await frame()
    view.mockInput.pressArrow('right')
    await frame()
    view.mockInput.pressKey('[')
    const left = await frame()
    view.mockInput.pressKey(']')
    const right = await frame()
    view.mockInput.pressKey('e')
    await Bun.sleep(20)
    await mount(dialog, 62, 34)
    const detail = await frame()
    view.mockInput.pressKey('b')
    await Bun.sleep(5)
    await mount(dialog, 62, 34)
    const back = await frame()
    console.log(JSON.stringify({initial,detail,back,calls,left,right}))
  `)
  expect(result.initial).toContain('[e Step 0]')
  expect(result.left).toContain('[e Step 0]')
  expect(result.right).toContain('[e Step 142]')
  expect(result.detail).toContain('Search evidence')
  expect(result.back).toContain('[e Step 142]')
  expect(result.calls).toHaveLength(1)
  expect(result.calls[0]).toContain('142')
})

test('1.x opens the cited step from a selected issue and can reopen evidence without rerunning it', () => {
  const result = render(`
    const calls = []
    SNAPSHOT.issues[1].issue_id = 12
    SNAPSHOT.issues[1].auto_fix_id = 12
    Backend.prototype.snapshot = async () => SNAPSHOT
    Backend.prototype.session = async () => ({ sessionID:'ses_main', argv: [] })
    const { Runtime } = await import('./src/runtime.ts')
    Runtime.prototype.run = async (args) => { calls.push(args); return { text:'Cited command in full' } }
    await run('')
    await mount(dialog, 62, 34)
    const initial = await frame()
    view.mockInput.pressKey('3')
    view.mockInput.pressKey('j')
    const second = await frame()
    view.mockInput.pressKey('e')
    await Bun.sleep(20)
    await mount(dialog, 62, 34)
    const detail = await frame()
    view.mockInput.pressKey('b')
    await Bun.sleep(5)
    await mount(dialog, 62, 34)
    const back = await frame()
    clear()
    await run('last')
    await mount(dialog, 62, 34)
    const restored = await frame()
    console.log(JSON.stringify({initial,second,detail,back,restored,calls}))
  `)
  expect(result.initial).toContain('Issue 1/3')
  expect(result.second).toContain('#12 ')
  expect(result.second).not.toContain('[auto-fix]')
  expect(result.second).toContain('OpenCode 1 supports manual review only')
  expect(result.second).toContain('[e Step 139]')
  expect(result.second).toContain('[i Ask AI]')
  expect(result.second).toContain('[a Review guide]')
  expect(result.detail).toContain('Cited command in full')
  expect(result.back).toContain('#12 ')
  expect(result.back).not.toContain('[auto-fix]')
  expect(result.restored).toContain('Cited command in full')
  expect(result.calls).toHaveLength(1)
  expect(result.calls[0]).toContain('139')
})

test('1.x previews the selected suggestion without running auto_fix and reports an AI decline', () => {
  const result = render(`
    const { TerminalController } = await import('./src/v1/controller.ts')
    const calls = []
    const snapshot = structuredClone(SNAPSHOT)
    Object.assign(snapshot.issues[1], {issue_id:8, auto_fix_id:8, suggestion:'Inspect the file first.'})
    TerminalController.prototype.run = async (_id, args) => {
      calls.push(args)
      return {text:'', sessionID:'ses_main', snapshot}
    }
    await run('overview')
    await mount(dialog, 98, 34)
    await frame()
    view.mockInput.pressKey('3')
    view.mockInput.pressKey('j')
    await frame()
    view.mockInput.pressKey('a')
    await mount(dialog, 98, 34)
    const preview = await frame()
    view.mockInput.pressKey('b')
    await mount(dialog, 98, 34)
    const previous = await frame()
    view.mockInput.pressKey('i')
    await mount(dialog, 98, 34)
    const review = await frame()
    view.mockInput.pressKey('n')
    await Bun.sleep(10)
    await mount(dialog, 98, 34)
    console.log(JSON.stringify({preview, previous, review, restored:await frame(), calls, notices}))
  `)
  expect(result.preview).toContain('manual review only')
  expect(result.preview).toContain('Inspect the file first.')
  expect(result.preview).toContain('Step 139')
  expect(result.preview).toContain('Next: /obs issue_export')
  expect(result.preview).not.toContain('Apply')
  expect(result.previous).toContain('#8 ')
  expect(result.previous).not.toContain('[auto-fix]')
  expect(result.review).toContain('Ask AI about this issue')
  expect(result.restored).toBe(result.previous)
  expect(result.calls).toEqual(['overview'])
  expect(result.notices).toEqual(['Cancelled — no changes made'])
})

test('1.x returns to the same issue and citation from the dashboard without recapture', () => {
  const result = render(`
    const { TerminalController } = await import('./src/v1/controller.ts')
    const calls = []
    TerminalController.prototype.run = async (_id, args) => {
      calls.push(args)
      if (args === 'dashboard') return {text:'Dashboard ready', url:'http://127.0.0.1:7860/'}
      return {snapshot:SNAPSHOT, text:'', sessionID:'ses_main'}
    }
    await run('overview')
    await mount(dialog, 96, 40)
    view.mockInput.pressKey('3')
    view.mockInput.pressKey('j')
    view.mockInput.pressKey(']')
    const selected = await frame()
    view.mockInput.pressKey('d')
    await Bun.sleep(10)
    await mount(dialog, 96, 40)
    const dashboard = await frame()
    view.mockInput.pressKey('b')
    await mount(dialog, 96, 40)
    console.log(JSON.stringify({selected,dashboard,restored:await frame(),calls}))
  `)
  expect(result.selected).toContain('[e Step 143]')
  expect(result.dashboard).toContain('[b Back]')
  expect(result.restored).toContain('[e Step 143]')
  expect(result.calls).toEqual(['overview', 'dashboard'])
})

test('1.x reports work immediately and keeps refresh and dashboard cancellable in the modal', () => {
  const result = render(`
    let stalled = true
    const aborts = []
    const block = (name, signal) => new Promise((_, reject) => {
      signal.addEventListener('abort', () => { aborts.push(name); reject(signal.reason) }, { once:true })
    })
    Backend.prototype.snapshot = async (_id, signal) => stalled ? block('overview', signal) : SNAPSHOT
    Backend.prototype.session = async (_id, _selector, signal) => block('dashboard', signal)
    await mount(slots.app_bottom)
    await run('overview')
    const initial = await frame()
    await run('cancel')
    stalled = false
    await run('overview')
    await mount(dialog, 94, 40)
    await frame()
    stalled = true
    const states = []
    for (const key of ['r', 'd']) {
      view.mockInput.pressKey(key)
      await Bun.sleep(15)
      states.push(await frame())
      view.mockInput.pressKey('c')
      await Bun.sleep(15)
      states.push(await frame())
    }
    console.log(JSON.stringify({initial,states,aborts}))
  `)
  expect(result.initial).toContain('Analyzing session… · 0s · /obs cancel')
  expect(result.states[0]).toContain('c Cancel · Refreshing… · 0s')
  expect(result.states[2]).toContain('c Cancel · Starting dashboard… · 0s')
  for (const index of [1, 3]) {
    expect(result.states[index]).not.toContain('c Cancel')
    expect(result.states[index]).toContain('Current session · Build the obs plugin')
  }
  expect(result.aborts).toEqual(['overview', 'overview', 'dashboard'])
})

test('1.x keeps a background dashboard result available without reopening a dismissed dialog', () => {
  const result = render(`
    const { TerminalController } = await import('./src/v1/controller.ts')
    let finish, launches = 0
    TerminalController.prototype.run = async (_id, args) => {
      if (args === 'overview') return {snapshot:SNAPSHOT, sessionID:'ses_main', text:''}
      launches++
      return new Promise(resolve => { finish = resolve })
    }
    await run('overview')
    await mount(dialog)
    await frame()
    view.mockInput.pressKey('d')
    await Bun.sleep(15)
    clear()
    finish({text:'Dashboard ready at http://127.0.0.1:7860/',url:'http://127.0.0.1:7860/'})
    await Bun.sleep(10)
    const reopened = !!dialog
    await run('last')
    await mount(dialog)
    console.log(JSON.stringify({reopened,notices,launches,text:await frame()}))
  `)
  expect(result.reopened).toBe(false)
  expect(result.notices).toContain('Result ready. Reopen with /obs last.')
  expect(result.launches).toBe(1)
  expect(result.text).toContain('http://127.0.0.1:7860/')
})

test('1.x page keys and last result reuse a bounded view without another session capture', () => {
  const result = render(`
    const { Runtime } = await import('./src/runtime.ts')
    let captures = 0
    const requests = []
    Backend.prototype.session = async () => { captures++; return {sessionID:'ses_main', argv: []} }
    Runtime.prototype.run = async args => {
      requests.push(args)
      return {
        view:{title:'Steps'}, rows_total:5, path:'steps.json',
        page:{unit:'rows',count:5,offset:0,total:5},
        inline:{table:['| id | name |','|---|---|', ...[1,2,3,4,5].map(n=>'| '+n+' | row_'+n+' |'),'','rows 1–5 of 5'].join('\\n')}
      }
    }
    await run('timeline --limit 2')
    const frames = []
    for (const key of ['', 'n', 'n', 'b', 'x']) {
      if (key) { view.mockInput.pressKey(key); await Bun.sleep(10) }
      if (key === 'x') await run('last')
      await mount(dialog)
      frames.push(await frame())
    }
    clear()
    await run('language zh-CN')
    await run('last')
    await mount(dialog, 96, 32)
    console.log(JSON.stringify({captures,requests,frames,translated:await frame()}))
  `)
  expect(result.captures).toBe(1)
  expect(result.requests).toEqual([['view', 'workflow', '--limit', '500', '--offset', '0']])
  for (const [i, expected] of ['1–2', '3–4', '5–5', '3–4', '3–4'].entries()) {
    expect(result.frames[i]).toContain('Rows ' + expected + ' of 5')
  }
  expect(result.frames[0]).not.toContain('row_3')
  expect(result.frames[1]).toContain('row_4')
  expect(result.frames[2]).not.toContain('[n Next]')
  expect(result.frames[1]).toContain('[b Prev]')
  expect(result.translated).toContain('第 3–4 行 · 共 5 行')
  expect(result.translated).toContain('[b 上一页]')
  expect(result.translated).toContain('[n 下一页]')
  expect(result.translated).not.toContain('[b 返回]')
})

test('1.x scrolls long results by line, viewport and endpoints without leaving the dialog', () => {
  const result = render(`
    const { TerminalController } = await import('./src/v1/controller.ts')
    TerminalController.prototype.run = async () => ({text:Array.from({length:90},(_,i)=>'line-'+(i+100)).join('\\n')})
    await run('help')
    await mount(dialog, 65, 25)
    const frames = [await frame()]
    for (const key of ['j','k','n','b','end','home']) {
      if (keys[key]) keys[key]()
      else view.mockInput.pressKey(key)
      frames.push(await frame())
    }
    console.log(JSON.stringify({frames,open:!!dialog}))
  `)
  expect(result.open).toBe(true)
  for (const i of [0, 2, 4, 6]) expect(result.frames[i]).toContain('line-100')
  expect(result.frames[1]).not.toContain('line-100')
  expect(result.frames[1]).toContain('line-101')
  expect(result.frames[3]).not.toContain('line-101')
  expect(result.frames[5]).toContain('line-189')
})

test('1.x terminal changes the pane and command help locally, then restores English', () => {
  const { zh, en, help, notices } = render(`
    Backend.prototype.snapshot = async () => SNAPSHOT
    await run('language zh-CN')
    await run('overview')
    await mount(dialog, 80, 40)
    const zh = await frame()
    clear()
    await run('help')
    await mount(dialog, 100, 54)
    const help = await frame()
    clear()
    await run('lang en')
    await run('overview')
    await mount(dialog, 80, 40)
    console.log(JSON.stringify({ zh, help, notices, en: await frame() }))
  `)
  expect(zh).toContain('概览')
  expect(zh).toContain('── 会话')
  expect(zh).toContain('工具')
  expect(help).toContain('快速开始')
  expect(en).toContain('▸1 Main')
  expect(en).toContain('── Session')
  expect(zh).toContain('从早到晚')
  expect(notices[0]).toContain('简体中文')
})
