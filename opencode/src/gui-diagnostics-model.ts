import { metricTone } from './presentation.js'
import { issueLabel, statusIcon, UNKNOWN } from './shared/display.js'
import { localizedIssue, type Language } from './shared/language.js'
import { findingSignal, sessionReadings } from './shared/tui-widgets.js'
import { failures, issueDetails, issueSteps, metrics, percent, safeText } from './tui-model.js'
import type { Issue, Snapshot } from './types.js'
import { caption } from './ui-language.js'

/** Both Desktop renderers must keep the original index for legacy issue IDs.
 * Display the localized heading, but actions still refer to the raw finding. */
export function desktopFinding(issue: Issue, index: number, live: boolean, lang?: Language) {
  const local = localizedIssue(lang, issue)
  const { mark, tone, tip } = findingSignal(local, false, lang)
  const details = issueDetails(issue)
  // A recovered issue gets a neutral next step. Preserve specific advice in Details.
  if (tone === 'success' && local.suggestion && local.suggestion !== tip) details.unshift(local.suggestion)
  return {
    tone: tone === 'error' ? 'danger' as const : tone,
    title: safeText(issueLabel(local, index, live)), mark, tip, details,
    steps: [...new Set(issueSteps(issue))],
  }
}

// Health labels can contain rounded summaries. Use the same measurements
// as the metric cards and terminal, without replacing the recorded verdict.
export function desktopReading(snap: Snapshot, row: Snapshot['health'][number]) {
  switch (row.metric.toLowerCase().replace(/[ _]/g, '')) {
    case 'toolsuccess':
      if (snap.tools.success_rate === undefined && !snap.tools.unknown) return safeText(row.label)
      return sessionReadings(snap).success
    case 'context': return percent(snap.context.current_pct)
    case 'cacheefficiency': return sessionReadings(snap).cache ?? UNKNOWN
    default: return safeText(row.label)
  }
}

/** Keep the same eight cards at every dock width. Attach failure marks to
 * outcomes, never to the total number of calls or an unreported value. */
export function desktopMetrics(snap: Snapshot, lang?: Language) {
  const items = metrics(snap, lang)
  const { success, cache } = sessionReadings(snap)
  if (!items.some(metric => metric.label === 'Cost')) {
    items.push({ label: 'Cost', value: UNKNOWN, detail: caption(lang, 'Not reported') })
  }
  return items.map(item => {
    const value = item.label === 'Cache efficiency' ? cache ?? UNKNOWN : safeText(item.value)
    const tone = value === UNKNOWN ? 'neutral' : metricTone(snap, item.label)
    if (item.label === 'Tools') {
      const { failed, unknown } = snap.tools
      const outcome = failed || unknown ? failures(failed, unknown, lang) : item.detail
      const rate = failed && success !== UNKNOWN ? lang === 'zh-CN' ? ` · 成功率 ${success}` : ` · ${success} success` : ''
      const detail = [statusIcon(tone), outcome].filter(Boolean).join(' ') + rate
      return { ...item, tone: 'info' as const, value, detail, detailTone: tone }
    }
    const icon = statusIcon(tone)
    return { ...item, tone, value: icon ? icon + ' ' + value : value, detailTone: undefined }
  })
}
