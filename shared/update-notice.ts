export const UPDATE_NOTICE_INTERVAL_MS = 86_400_000

export type UpdateNotice = { id: string; installed?: string; available?: string }
export type UpdateNoticeState = { checkedAt: number; shown?: string }

const RELEASE = /^(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})$/
const NOTICE_ID = /^[A-Za-z0-9._:@/+~-]{1,192}$/

export function updateNoticesEnabled(value: string | undefined): boolean {
  return !/^(?:0|false|off|no)$/i.test(value?.trim() ?? '')
}

export function parseUpdateNoticeState(value: unknown): UpdateNoticeState | undefined {
  if (!value || typeof value !== 'object' || !('checkedAt' in value) ||
      typeof value.checkedAt !== 'number' || !Number.isSafeInteger(value.checkedAt) || value.checkedAt < 0) return
  const shown = 'shown' in value && typeof value.shown === 'string' && NOTICE_ID.test(value.shown) ? value.shown : undefined
  return { checkedAt: value.checkedAt, shown }
}

export function updateNoticeDue(state: UpdateNoticeState | undefined, now: number): boolean {
  if (!state) return true
  const age = now - state.checkedAt
  return age >= UPDATE_NOTICE_INTERVAL_MS || age < -300_000
}

/** Announce only a strictly newer stable release on an unpinned installation. */
export function newerRelease(installed: string, available: string): UpdateNotice | undefined {
  if (!RELEASE.test(installed) || !RELEASE.test(available)) return
  const from = installed.split('.').map(Number), to = available.split('.').map(Number)
  for (let part = 0; part < 3; part++) {
    if (to[part]! < from[part]!) return
    if (to[part]! > from[part]!) return { id: available, installed, available }
  }
}

export function formatUpdateNotice(notice: UpdateNotice, action = 'Run /obs update when ready.'): string {
  const installed = notice.installed && RELEASE.test(notice.installed) ? notice.installed : undefined
  const available = notice.available && RELEASE.test(notice.available) ? notice.available : undefined
  const versions = available ? ` ${available}${installed ? ` (installed ${installed})` : ''}` : ''
  return `TrajViz Obs update available${versions}. ${action}`
}
