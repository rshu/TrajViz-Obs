import ui from '@opencode/ui'
import { tableBlocks, displayWidth } from '../shared/terminal-tables.js'
import { safeText, sessionPickerItems } from '../tui-model.js'
import { caption } from '../ui-language.js'
import type { Language } from '../shared/language.js'

const plain = (text: string, color?: ui.Color) =>
  ui.text(text, { size: 13, mono: true, wrap: true, selectable: true, w: 'full', ...(color ? { color } : {}) })

function hasDiff(text: string): boolean {
  return /^(?:--- |\+\+\+ |@@ |\+[^+]|-[^-]|⚠)/m.test(text)
}

export function diffNodes(text: string): UiNode[] {
  return text.split('\n').map(line => {
    const color: ui.Color | undefined =
      line.startsWith('+++ ') || line.startsWith('--- ') || line.startsWith('@@ ') ? 'text-interactive'
        : line.startsWith('+') ? 'status-success'
          : line.startsWith('-') ? 'status-danger-strong'
            : line.startsWith('⚠') ? 'status-warning'
              : undefined
    return plain(line || ' ', color)
  })
}

export type ResultBodyOptions = {
  lang?: Language
  error?: boolean
  data?: unknown
  args?: string
  currentSessionID?: string
  onSelectSession?(command: string): void
}

/** Native tables have single-line cells. Use wrapping rows for long commands and evidence. */
export function resultBody(sub: string, text: string, opts: ResultBodyOptions = {}): UiNode[] {
  if (opts.error) return [ui.text(text, { size: 13, color: 'status-danger-strong', wrap: true, selectable: true, w: 'full' })]
  if (sub === 'sessions' && opts.onSelectSession) {
    const picks = sessionPickerItems(opts.data, opts.args ?? '', opts.currentSessionID)
    if (picks.length) {
      const onSelect = opts.onSelectSession
      return [
        ui.text(caption(opts.lang, 'Select a session to open in the live pane:'), { size: 12, color: 'text-weak', w: 'full' }),
        ...picks.map(item => ui.col({
          w: 'full', gap: 2, pad: 9, radius: 7, fill: 'surface-1', hover: 'surface-hover', focusable: true,
          help: opts.lang === 'zh-CN' ? item.current ? '返回当前会话' : `在面板中打开 ${item.title}`
            : item.current ? 'Return to live current session' : `Open ${item.title} in pane`,
          onPress: () => onSelect(item.command),
        }, [
          ui.text((item.current ? '● ' : '') + item.title + (item.current ? opts.lang === 'zh-CN' ? ' · 当前' : ' · current' : ''), {
            size: 13, weight: 'semibold', color: item.current ? 'text-interactive' : 'text-strong', wrap: true, w: 'full',
          }),
          ...(item.meta ? [ui.text(item.meta, { size: 12, color: 'text-weak', wrap: true, w: 'full' })] : []),
        ])),
      ]
    }
  }
  if (sub === 'analyze' || sub === 'fixes' || sub === 'brief') return [ui.markdown({ source: text, selectable: true })]
  if (sub === 'auto_fix' && hasDiff(text)) return diffNodes(text)
  if (!/^\s*\|\s*:?-{3,}/m.test(text)) return [plain(text)]
  return tableBlocks(text).flatMap(block => {
    if (block.kind !== 'table') return [plain(block.text)]
    const { headers, rows } = block
    if (!rows.length) return [plain(caption(opts.lang, 'No rows.'))]
    const widths = headers.map((h, i) => rows.reduce((n, row) => Math.max(n, displayWidth(row[i]!)), displayWidth(h)) * 8 + 24)
    if (widths.reduce((sum, w) => sum + w, 0) <= 635 && rows.length <= 2000) {
      return [ui.table({
        w: 'full', columns: headers.map((title, i) => ({ key: String(i), title, width: widths[i] })),
        rows: rows.map((row, i) => ({ id: String(i), ...row })),
      })]
    }
    return rows.map(row => ui.col({ w: 'full', gap: 5, fill: 'surface-1', pad: 10, radius: 8 },
      row.map((value, i) => ui.text(headers[i] + ' · ' + value, {
        w: 'full', wrap: true, selectable: true, size: 13, weight: i ? undefined : 'semibold',
      }))))
  })
}

export type ReviewOptions = { description?: string; badge?: string; danger?: boolean }

// The built-in confirmation focuses the affirmative action. Require deliberate
// selection for writes and paid calls, and revoke approval when the route changes.
export function registerReview(ctx: WindowContext, t: (label: string) => string) {
  const dialog = ctx.GetService('Dialog')
  let pending: { title: string; body: string; label: string; opts?: ReviewOptions; finish(approved: boolean): void } | undefined
  ctx.AddDialog({
    id: 'review', title: 'TrajViz Obs', size: 'tall',
    onDismiss: () => pending?.finish(false),
    render: () => {
      if (!pending) return null
      const { title, body, label, opts, finish } = pending
      const content = hasDiff(body) ? diffNodes(body) : [plain(body)]
      return ui.col({ w: 'full', pad: 16, gap: 14 }, [
        ui.dialogHeader({ title: t(title), ...(opts?.description ? { description: opts.description } : {}), ...(opts?.badge ? { badge: opts.badge } : {}) }),
        ui.col({ w: 'full', minH: 0, scrollY: true, shrink: true, gap: 2 }, content),
        ui.row({ gap: 8 }, [
          ui.button({ text: t('Cancel'), autofocus: true, onPress: () => finish(false) }),
          ui.button({ text: t(label), variant: opts?.danger ? 'danger' : 'primary', onPress: () => finish(true) }),
        ]),
      ])
    },
  })
  return (signal: AbortSignal, title: string, body: string, label: string, opts?: ReviewOptions) => new Promise<boolean>(resolve => {
    if (signal.aborted || pending || dialog.AnyOpen()) { resolve(false); return }
    const cancel = () => finish(false)
    function finish(approved: boolean) {
      if (pending?.finish !== finish) return
      pending = undefined
      signal.removeEventListener('abort', cancel)
      if (dialog.IsOpen('review')) dialog.Close()
      resolve(approved && !signal.aborted)
    }
    pending = { title, body: safeText(body), label, opts, finish }
    signal.addEventListener('abort', cancel, { once: true })
    dialog.Open('review')
  })
}
