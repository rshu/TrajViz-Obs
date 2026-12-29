import { expect, test } from 'bun:test'
import { issueTarget, scrollKey, shortcut, tabTarget } from '../src/gui-keys.js'

function key(name: string, role = 'tabpanel', options: Partial<KeyboardEvent> = {}) {
  return {
    key: name, ...options,
    target: { getAttribute: () => role, closest: () => role === 'input' ? {} : null },
    preventDefault() {}, stopPropagation() {},
  } as unknown as KeyboardEvent
}

test('Desktop shortcuts leave typing, composition, charts and modified keys to their owners', () => {
  expect(shortcut(key('a', 'input'))).toBeUndefined()
  for (const options of [{ ctrlKey: true }, { defaultPrevented: true }, { altKey: true }, { isComposing: true }, { metaKey: true }]) {
    expect(shortcut(key('a', 'tabpanel', options))).toBeUndefined()
  }
  expect(shortcut(key('a'))).toBe('a')
  expect(shortcut(key('?', 'tabpanel', { shiftKey: true }))).toBe('?')
  expect(shortcut(key('?', 'input', { shiftKey: true }))).toBeUndefined()
  expect(shortcut(key('/', 'input'))).toBeUndefined()
  expect(shortcut(key('C', 'tabpanel', { shiftKey: true }))).toBeUndefined()
  expect(shortcut(key('Tab', 'tab', { shiftKey: true }))).toBe('Tab')
})

test('Desktop issue shortcuts act on the focused finding and never guess between open findings', () => {
  const first = { open: true } as HTMLDetailsElement, second = { open: true } as HTMLDetailsElement
  const focus = (row?: Pick<HTMLDetailsElement, 'open'>) => ({ closest: () => row } as unknown as HTMLElement)
  const pane = (...rows: HTMLDetailsElement[]) => ({ querySelectorAll: () => rows } as unknown as HTMLElement)
  expect(issueTarget(focus(second), pane(first, second))).toBe(second)
  expect(issueTarget(focus(), pane(first, second))).toBeUndefined()
  expect(issueTarget(focus(), pane(second))).toBe(second)
  expect(issueTarget(focus({ open: false }), pane(first))).toBeUndefined()
  expect(issueTarget(focus(), pane())).toBeUndefined()
})

test('Tab cycles the Desktop panel and tab strip while buttons retain native keyboard traversal', () => {
  for (const role of ['tab', 'tabpanel']) {
    expect(tabTarget(key('Tab', role), 6, 7)).toBe(0)
    expect(tabTarget(key('Tab', role, { shiftKey: true }), 0, 7)).toBe(6)
  }
  expect(tabTarget(key('Tab', 'button'), 2, 7)).toBeUndefined()
  expect(tabTarget(key('Home', 'tab'), 3, 7)).toBe(0)
  expect(tabTarget(key('Home'), 3, 7)).toBeUndefined()
  expect(tabTarget(key('0'), 3, 7)).toBeUndefined()
  expect(tabTarget(key('7'), 3, 7)).toBe(6)
})

test('Desktop scroll keys move the focused view by lines, pages and endpoints', () => {
  let top = 0
  const scroll = { clientHeight: 350, scrollHeight: 1000, scrollTop: top,
    scrollBy(_x: number, y: number) { top += y } } as unknown as HTMLElement
  for (const name of ['j', 'ArrowDown', 'PageDown']) expect(scrollKey(key(name), scroll)).toBe(true)
  expect(top).toBe(422)
  for (const name of ['k', 'ArrowUp', 'PageUp']) scrollKey(key(name), scroll)
  expect(top).toBe(0)
  scrollKey(key('End'), scroll)
  expect(scroll.scrollTop).toBe(1000)
  scrollKey(key('Home'), scroll)
  expect(scroll.scrollTop).toBe(0)
  expect(scrollKey(key('c'), scroll)).toBe(false)
})
