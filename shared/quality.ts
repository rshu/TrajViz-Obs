import type { Language } from './language.js'
import type { Snapshot } from '../types'
import { fmtInt } from '../hooks/lib/display'

/** Keep secondary coverage details in /obs view data_quality. */
export function qualitySummary(snap: Snapshot, language?: Language): string {
  const zh = language === 'zh-CN'
  const { tokens, tools, data_quality: quality } = snap
  const missing = (key: string) => ['unknown', 'partial', 'unavailable'].includes(quality?.fields?.[key]?.status ?? '')
  const notes: string[] = []
  if (tokens.total == null || missing('tokens.total')) notes.push(zh ? '令牌总量不完整' : 'Token total incomplete')
  if (tools.unknown) notes.push(zh ? fmtInt(tools.unknown) + ' 次工具调用结果未知' : fmtInt(tools.unknown) + ' unknown tool outcome' + (tools.unknown === 1 ? '' : 's'))
  else if (tools.calls > 0 && (tools.failed == null || tools.success_rate == null || missing('tool_outcomes'))) {
    notes.push(zh ? '工具调用结果不完整' : 'Tool outcomes incomplete')
  }
  if (notes.length) return '! ' + notes.join(' · ')
  const partial = quality?.capture_complete === false || Object.values(tokens).some(v => v == null)
    || Object.keys(quality?.fields ?? {}).some(missing)
  return partial ? zh ? '! 数据不完整' : '! Partial data' : ''
}
