import { type Language } from './shared/language.js'
import { caption, keyLabel } from './ui-language.js'
import type { RGBA } from '@opentui/core'
import { createMemo, For } from 'solid-js'
import type { Tone } from './presentation.js'
import { shortcutRows, type Shortcut } from './shared/tui-widgets.js'
import { SectionBand } from './tui-frame.js'
import type { issueNavigation } from './tui-issues.js'
import { detailActions, TABS, watchLabel } from './tui-model.js'
import type { Snapshot } from './types.js'

export { detailActions }

type ToolbarProps = {
  width: number
  lang?: Language
  watch: boolean
  manual?: boolean
  expanded: boolean
  guide?: boolean
  pending?: boolean
  hasLast?: boolean
  color(tone: Tone | 'muted'): string | RGBA
  run(key: string): void
}

/** Both terminal versions reserve a single row. Prefer full captions, then
 * action verbs, and finally retain the keys and the exit on small screens. */
export function TerminalToolbar(props: ToolbarProps) {
  const layout = createMemo(() => {
    const sync = props.pending ? 'c Cancel' : 'r Sync'
    const watch = props.watch ? 'w Pause' : 'w Watch'
    const full = props.expanded ? 'f Back' : 'f Full'
    const refresh = props.pending ? 'c Cancel' : 'r Refresh'
    const last = props.hasLast ? ['l Last'] : []
    const shortLast = props.hasLast ? ['l'] : []
    const keys = props.guide ? ['? Keys'] : []
    const rows = [
      ['d Dashboard', refresh, 'w ' + watchLabel(props.watch), props.expanded ? 'f Restore' : 'f Expand', ...last, 'x Close'],
      ['d Web', sync, watch, full, ...last, 'x Close'],
      ['d Web', sync, watch, full, ...shortLast, 'x Close'],
      ['d Web', sync, watch, 'f', ...shortLast, 'x Close'],
      ['d Web', sync[0]!, watch, 'f', 'x Close'],
      ['d', sync[0]!, watch, 'f', 'x Close'],
      ['d', sync[0]!, 'w', 'f', 'x Close'],
      ['d', sync[0]!, 'w', 'f', 'x'],
    ]
    // The 1.x modal reserves space for the unboxed help link on this row.
    // The docked 2.x pane has its own focus footer for it.
    for (const items of rows) {
      // Imported captures have no change events. Leave the user's live
      // watch preference alone and keep the explicit refresh available.
      const row = props.manual ? items.filter(item => item[0] !== 'w') : items
      if (props.width < (props.lang === 'zh-CN' ? 50 : 60) && row[0] === 'd Dashboard') continue
      const labels = [...row, ...keys].map(label => keyLabel(props.lang, label))
      if (Bun.stringWidth(labels.join(' ')) + row.length * 2 <= props.width) return { labels, caps: true }
    }
    return { labels: ['d', sync[0]!, ...(props.manual ? [] : ['w']), 'f', 'x', ...(props.guide ? ['?'] : [])], caps: false }
  })
  return <box id="obs-pane-actions" flexDirection="row" flexShrink={0} columnGap={1}>
    <For each={layout().labels}>{label => {
      const key = label.charAt(0)
      const tone = () => key === 'c' ? 'warning' : key === 'w' && props.watch ? 'success' : 'info'
      const caps = () => layout().caps && key !== '?'
      return <text fg={props.color(key === '?' ? 'info' : 'muted')} onMouseDown={() => props.run(key)}>
        {caps() ? '[' : ''}<span style={{ fg: props.color(tone()) }}><b>{key}</b></span>{label.slice(1)}{caps() ? ']' : ''}
      </text>
    }}</For>
  </box>
}

type GuideProps = {
  lang?: Language
  version: 1 | 2
  nav: ReturnType<typeof issueNavigation>
  tab: number
  width: number
  ascii: boolean
  color(tone: Tone | 'muted'): string | RGBA
  snapshot?: Snapshot
  saved: boolean
  manual?: boolean
  hasLast: boolean
  pending: boolean
  longTitle?: boolean
}

export function ShortcutGuide(props: GuideProps) {
  const groups = createMemo(() => {
    const { nav, tab, snapshot, width, ascii } = props
    const t = (label: string) => caption(props.lang, label)
    const issue = tab === 0 || tab === 2 ? nav.current() : undefined
    const selecting = tab === 2 && nav.rows().length > 1
    const step = tab === 3 ? nav.activeStep() : issue?.step
    const cycle = tab === 3 ? nav.citations().length > 1 : tab === 2 && (issue?.steps.length ?? 0) > 1
    const local: Shortcut[] = [
      selecting && ['j / k', 'Next / previous issue'],
      cycle && [ascii ? 'Left/Right []' : '← / →  [ ]', 'Change cited step'],
      step !== undefined && ['e', t('Inspect step') + ' ' + step],
      !!issue && !props.pending && ['i', 'Ask AI about issue'],
      !!issue?.actions.preview && !props.pending && ['a', nav.manual ? 'Review manual fix' : 'Preview fix'],
      tab === 6 && ['e', nav.errorsOnly() ? 'Show all steps' : 'Show only errors'],
      ...detailActions(snapshot, tab, props.lang).map(({ key, label }) => [key, label] as const),
    ]
    const common: Shortcut[] = [
      [ascii ? '1-7' : '1–7', 'Select tab'],
      ['Tab', 'Next tab'],
      ['Shift+Tab', 'Previous tab'],
      [selecting ? (ascii ? 'Up/Down' : '↑ / ↓') : (ascii ? 'Up/Down j/k' : '↑ ↓  j/k'), 'Scroll'],
      ['PgUp/PgDn', 'Scroll one page'],
      ['Home/End', 'First / last line'],
      props.pending ? ['c', 'Cancel loading'] : ['r', 'Refresh session'],
      !props.manual && ['w', 'Toggle watch'],
      !props.pending && ['d', 'Open dashboard'],
      ['f', 'Expand / restore'],
      props.longTitle && ['s', 'Toggle full title'],
      props.saved && !props.pending && ['0', 'Back to live session'],
      props.hasLast && !props.pending && ['l', 'Reopen last result'],
      props.version === 2 && ['Esc', 'Return to prompt'],
      [props.version === 2 ? 'x' : 'Esc / x', 'Close pane'],
      ['/obs language', 'Switch interface language'],
    ]
    const group = (name: string, items: Shortcut[]) => ({
      name,
      rows: shortcutRows(items.map(item => item && [item[0], t(item[1])]), width, ascii),
    })
    const title = t('Keys') + (ascii ? ' - ' : ' · ') + t(TABS[tab]!)
    return local.some(Boolean) ? [group(title, local), group(t('Pane'), common)] : [group(title, common)]
  })
  return <For each={groups()}>{group => <box flexDirection="column" flexShrink={0}>
    <SectionBand title={group.name} width={props.width} ascii={props.ascii} text={props.color('info')} muted={props.color('muted')} />
    <For each={group.rows}>{row => <text wrapMode="none" fg={props.color('neutral')}>
      <span style={{ fg: props.color('info') }}>{row.key}</span>{row.label}
    </text>}</For>
  </box>}</For>
}
