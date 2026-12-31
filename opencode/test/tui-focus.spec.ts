import { test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

test('pane navigation respects issue selection, host focus and forced fullscreen', () => {
  const code = String.raw`
    import assert from 'node:assert/strict'
    import { testRender } from '@opentui/solid'
    import { createSignal } from 'solid-js'
    import { createStore, produce } from 'solid-js/store'
    import { setup } from './src/tui.tsx'
    import { SNAPSHOT } from '../hooks/testdata/snapshot.ts'

    const noop = () => {}, layers = []
    const [focused, focus] = createSignal(false)
    const [expanded, expand] = createSignal(false)
    let state, edit, render, forced = false, closed = 0
    const panel = {
      name: 'trajviz-obs', sessionID: 'sid', width: 62, get presentation() { return expanded() ? 'fullscreen' : 'panel' },
      get focused() { return focused() }, focus: () => focus(true), close: () => closed++,
      toggleFullscreen() {
        expand(forced || !expanded())
      },
    }
    const store = (key, { initial }) => {
      if (key === 'ui-v1') initial.snapshots.sid = structuredClone(SNAPSHOT)
      const [value, set] = createStore(initial)
      if (key === 'ui-v1') { state = value; edit = change => set(produce(change)) }
      return [value, change => set(produce(change))]
    }
    const cleanup = setup({
      options: { watch: false }, storage: { store, memory: store }, theme: { text: { base: 'white', muted: 'gray' } },
      client: {
        session: { get: async () => ({ id: 'sid', location: { directory: '/fixture' } }) },
        message: { list: async () => ({ data: [], cursor: {} }) },
        rpc: () => ({ events: { on: () => noop }, sync: noop, snapshot: () => SNAPSHOT }),
      },
      data: { listen: () => noop, session: { get: noop }, location: { default: noop } },
      keymap: {
        layer: factory => layers.push(factory()),
        shortcuts: id => id === 'pane.focus.right' ? ['alt+right'] : [],
        dispatch(id) {
          assert.equal(id, 'pane.focus.left')
          assert.equal(panel.presentation, 'panel')
          focus(false)
        },
      },
      ui: {
        panel: { current: () => panel, open: () => true, close: noop },
        router: { current: () => ({ type: 'session', sessionID: 'sid' }) },
        slot: slot => { if (slot.append === 'session.panel') render = slot.render; return noop },
      },
    })
    const view = await testRender(() => render(panel), {
      width: 62, height: 20, screenMode: 'alternate-screen', consoleMode: 'disabled',
    })
    const flush = async () => { await view.renderOnce(); await view.flush() }
    const active = key => layers.filter(l => !l.enabled || l.enabled()).flatMap(l => l.commands)
      .filter(c => c.bind === key && (!c.enabled || c.enabled()))
    const press = async key => {
      assert.equal(active(key).length, 1, key)
      active(key)[0].run()
      await flush()
    }
    try {
      await flush()
      assert.match(view.captureCharFrame(), /\? Keys.*Esc prompt.*Tab switch/)
      await press('?')
      assert.match(view.captureCharFrame(), /Shift\+Tab +Previous tab/)
      await press('escape')
      assert.equal(focused(), true)
      assert.equal(layers.find(l => l.commands.some(c => c.bind === 'tab')).mode, 'base')
      await press('shift+tab')
      assert.equal(state.tab, 6)
      const body = view.renderer.root.findDescendantById('obs-pane-body')
      await press('j')
      assert.equal(body.scrollTop, 1, 'scrolling tab '+state.tab+' with '+body.scrollHeight+' lines')
      await press('k')
      assert.equal(body.scrollTop, 0)
      await press('tab')
      assert.equal(state.tab, 0)
      edit(draft => { draft.snapshots.sid.patterns.insights = [
        { title: 'Repeated searches', evidence: 'Three attempts.', action: 'Limit the search.', steps: [0, 142] },
      ] })
      await press('4')
      assert.match(view.captureCharFrame(), /\[e Step 0\]/)
      assert.equal(active('e').length, 1)
      assert.equal(active('a').length, 0)
      await press('left')
      assert.match(view.captureCharFrame(), /\[e Step 142\]/)
      await press('right')
      assert.match(view.captureCharFrame(), /\[e Step 0\]/)
      await press(']')
      assert.match(view.captureCharFrame(), /\[e Step 142\]/)
      await press('[')
      assert.match(view.captureCharFrame(), /\[e Step 0\]/)
      await press('1')
      assert.doesNotMatch(view.captureCharFrame(), /Trends|Cache write/)
      await press('f')
      await press('j')
      assert.equal(state.tab, 0)
      assert.match(view.captureCharFrame(), /Trends|Cache read/)
      assert.equal(body.scrollTop, 1, 'scrolling tab '+state.tab+' with '+body.scrollHeight+' lines')
      await press('k')
      assert.equal(body.scrollTop, 0)
      await press('f')
      await press('3')
      await press('j')
      assert.equal(state.tab, 2)
      assert.equal(body.scrollTop, 0)
      await press('escape')
      assert.match(view.captureCharFrame(), /alt\+right to focus/)
      for (const key of ['tab', 'shift+tab', 'j', 'k', 'escape', '1', 'x']) assert.equal(active(key).length, 0, key)
      const command = layers.flatMap(l => l.commands).find(c => c.id === 'trajviz-obs.command')
      await command.run('pane')
      assert.equal(focused(), true)
      assert.equal(state.tab, 2)
      await press('f')
      await press('escape')
      assert.equal(focused(), false)
      assert.equal(closed, 0)
      await command.run('')
      assert.equal(focused(), true)
      assert.equal(state.tab, 0)
      assert.equal(active('0').length, 0)
      edit(draft => {
        draft.snapshots.saved = structuredClone(SNAPSHOT)
        draft.snapshots.saved.issues[1].auto_fix_id = 8
        draft.files.saved = { origin:'sid', selector:'/saved.json' }
        draft.selected.sid = 'saved'
        draft.tab = 6
      })
      await flush()
      assert.match(view.captureCharFrame(), /0 Back to live session/)
      assert.match(view.captureCharFrame(), /Manual refresh/)
      assert.equal(active('w').length, 0)
      await press('3')
      await press('j')
      assert.equal(active('a').length, 0)
      await press(']')
      assert.match(view.captureCharFrame(), /\[e Step 143\]/)
      await press('7')
      await press('e')
      assert.match(view.captureCharFrame(), /\[e Show all\]/)
      await press('end')
      await press('0')
      assert.equal(state.selected.sid, undefined)
      assert.equal(state.tab, 0)
      assert.equal(body.scrollTop, 0)
      assert.equal(active('w').length, 1)
      assert.equal(active('0').length, 0)
      await press('7')
      assert.match(view.captureCharFrame(), /\[e Errors only\]/)
      await press('3')
      assert.match(view.captureCharFrame(), /\[e Step 140\]/)
      await press('1')
      edit(draft => {
        draft.snapshots.sid.issues[0].category = 'recovered_error'
        draft.snapshots.sid.issues[1].steps = [21]
      })
      await flush()
      assert.match(view.captureCharFrame(), /\[e Step 21\]/)
      await press('3')
      assert.match(view.captureCharFrame(), /\[e Step 21\]/)
      forced = true
      await press('f')
      await press('escape')
      assert.equal(closed, 1)
    } finally { cleanup(); await view.dispose() }
  `
  execFileSync(process.execPath, ['--preload', '@opentui/solid/preload', '--eval', code], {
    cwd: fileURLToPath(new URL('..', import.meta.url)), timeout: 15_000,
  })
})
