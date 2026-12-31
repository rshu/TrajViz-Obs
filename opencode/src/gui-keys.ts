/** Shortcuts belong to the focused Obs surface, never an editor or the host. */
export function shortcut(event: KeyboardEvent): string | undefined {
  if (event.defaultPrevented || event.isComposing || event.ctrlKey || event.metaKey || event.altKey ||
      event.shiftKey && event.key !== 'Tab' && event.key !== '?' ||
      (event.target as HTMLElement | null)?.closest('input,textarea,select,[contenteditable]')) return
  return event.key
}

export function claim(event: KeyboardEvent): void {
  event.preventDefault()
  event.stopPropagation()
}

/** Without focus inside a finding, an action is unambiguous only when one is open. */
export function issueTarget(target: HTMLElement, scroll?: HTMLElement): HTMLDetailsElement | undefined {
  const focused = target.closest<HTMLDetailsElement>('[data-obs-issue]')
  if (focused) return focused.open ? focused : undefined
  const expanded = scroll?.querySelectorAll<HTMLDetailsElement>('[data-obs-issue][open]')
  return expanded?.length === 1 ? expanded[0] : undefined
}

/** Leave buttons and links in the native Tab order. ArrowDown from the
 * tablist enters the selected panel, where Tab can reach its actions. */
export function tabTarget(event: KeyboardEvent, current: number, count: number): number | undefined {
  if (/^[1-7]$/.test(event.key)) return Number(event.key) - 1
  const target = event.target as HTMLElement | null
  const role = target?.getAttribute('role')
  if (event.key === 'Tab' && (role === 'tab' || role === 'tabpanel')) {
    return (current + count + (event.shiftKey ? -1 : 1)) % count
  }
  if (role !== 'tab') return
  if (event.key === 'ArrowLeft') return (current + count - 1) % count
  if (event.key === 'ArrowRight') return (current + 1) % count
  if (event.key === 'Home') return 0
  if (event.key === 'End') return count - 1
}

export function scrollKey(event: KeyboardEvent, scroll?: HTMLElement): boolean {
  if (!scroll) return false
  switch (event.key) {
    case 'Home': scroll.scrollTop = 0; break
    case 'End': scroll.scrollTop = scroll.scrollHeight; break
    case 'j': case 'ArrowDown': scroll.scrollBy(0, 36); break
    case 'k': case 'ArrowUp': scroll.scrollBy(0, -36); break
    case 'PageDown': scroll.scrollBy(0, scroll.clientHeight); break
    case 'PageUp': scroll.scrollBy(0, -scroll.clientHeight); break
    default: return false
  }
  claim(event)
  return true
}
