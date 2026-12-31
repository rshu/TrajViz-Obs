// Number and text formatting for cards, tables and the status line.
import type { RenderElement } from 'claude-code'
import type { Snapshot } from '../../types'
import { displayText, fmtInt, quantity, UNKNOWN } from './display'
export { clip, displayText, fmtCompact, fmtInt, fmtPct, fmtTime, fmtSecs, quantity, stepsText, sumMeasured, uniqueSteps, watchLabel } from './display'

/** A file size: `512 B`, `1.0 KB`, `20 KB`, `1.2 MB`, `5.0 GB` (1024-based, one decimal under 10); `—` when not finite. */
export function fmtBytes(n: number): string {
  if (!Number.isFinite(n)) return UNKNOWN
  let v = Math.max(0, n)
  if (v < 1024) return `${Math.round(v)} B`
  const units = ['KB', 'MB', 'GB', 'TB']
  let unit = 0
  v /= 1024
  while (v >= 1023.5 && unit < units.length - 1) {
    v /= 1024
    unit++
  }
  return `${v < 9.95 ? v.toFixed(1) : String(Math.round(v))} ${units[unit]}`
}

/** Known failures and unrecorded outcomes remain separate, including a true zero. */
export function failureSummary(errors: number | null, unknown = 0): string {
  if (unknown > 0) return `${quantity(errors, 'observed failure')} · ${quantity(unknown, 'unknown outcome')}`
  return errors === null ? 'failures unknown' : `${fmtInt(errors)} failed`
}

export function unavailableView(snap: Snapshot, view: string): boolean {
  return snap.availability?.[view]?.status === 'unavailable'
}

export { qualitySummary } from '../../shared/quality'

/** Sanitize only rendered text; keep source data, action handles and element addresses intact. */
export function safeRenderText(tree: RenderElement): RenderElement {
  let node = tree
  if (node.type === 'Markdown') node = { ...node, props: { ...node.props, text: displayText(node.props.text) } }
  else if (node.type === 'Code') node = { ...node, props: { ...node.props, source: displayText(node.props.source) } }
  else if (node.type === 'Button') node = { ...node, props: { ...node.props, label: displayText(node.props.label) } }
  if ('children' in node && node.children !== undefined) {
    return { ...node, children: node.children.map(child => typeof child === 'string' ? displayText(child) : safeRenderText(child)) } as RenderElement
  }
  return node
}
