import type { EngineInterface } from 'claude-code'
import { formatUpdateNotice, newerRelease, parseUpdateNoticeState, updateNoticeDue, updateNoticesEnabled } from '../../shared/update-notice'
import { updateNoticeInstallation, updateNoticeVersion } from '../commands/update'
import { sha256 } from './identity'

const CHECK_TIMEOUT_MS = 5_000
let pending: Promise<void> | undefined

function disabled(value: string | undefined): boolean {
  return value !== undefined && value !== '' && value !== '0' && value.toLowerCase() !== 'false'
}

async function allowed($: EngineInterface): Promise<boolean> {
  const [notices, traffic, updates, updater] = await Promise.all([
    $.env.get('TRAJVIZ_OBS_UPDATE_NOTICES'), $.env.get('CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC'),
    $.env.get('DISABLE_UPDATES'), $.env.get('DISABLE_AUTOUPDATER'),
  ])
  return updateNoticesEnabled(notices) && ![traffic, updates, updater].some(disabled)
}

async function check($: EngineInterface): Promise<void> {
  let active = true
  let timer: { cancel(): void } | undefined
  try {
    const deadline = new Promise<void>(resolve => {
      timer = $.clock.after(CHECK_TIMEOUT_MS, () => { active = false; resolve() })
    })
    const work = async () => {
      if (!(await allowed($)) || !active) return
      const found = await updateNoticeInstallation($, () => active)
      if (!active || !found) return
      const installed = found.installation
      const key = `updateNotice:${sha256(JSON.stringify([installed.id, installed.scope, installed.projectPath ?? '']))}`
      const now = await $.clock.now()
      const previous = parseUpdateNoticeState(await $.store.get(key))
      if (!active || !updateNoticeDue(previous, now)) return
      // Record attempts too: offline hosts do not retry on every new session.
      await $.store.set(key, { ...previous, checkedAt: now })
      if (!active) return
      const version = await updateNoticeVersion($, found)
      if (!active || version === undefined) return
      const notice = newerRelease(found.installation.version, version)
      if (!notice || previous?.shown === notice.id || !(await allowed($)) || !active) return
      await $.store.set(key, { checkedAt: now, shown: notice.id })
      if (active) $.ui.log(formatUpdateNotice(notice))
    }
    await Promise.race([work(), deadline])
  } catch { /* Release notices never interrupt an Obs command or expose host diagnostics. */ }
  finally {
    active = false
    timer?.cancel()
  }
}

/** One background check per environment, with persisted throttle and release deduplication. */
export function checkUpdateNotice($: EngineInterface): Promise<void> {
  if (pending) return pending
  pending = check($).finally(() => { pending = undefined })
  return pending
}

export type UpdateNoticeTrigger = { checkedAt?: number; pending?: boolean }

/** Person-invoked Obs use only, including the next day's use in a long-lived session. */
export async function scheduleUpdateNotice($: EngineInterface, tracker: UpdateNoticeTrigger, context: { interactive: boolean; personRequested: boolean; sub: string }): Promise<void> {
  if (tracker.pending || !context.interactive || !context.personRequested || context.sub === 'update') return
  tracker.pending = true
  try {
    const now = await $.clock.now()
    if (tracker.checkedAt !== undefined && !updateNoticeDue({ checkedAt: tracker.checkedAt }, now)) return
    $.clock.after(100, () => { void checkUpdateNotice($) })
    tracker.checkedAt = now
  } catch { /* An unavailable scheduler never affects the command. */ }
  finally { tracker.pending = false }
}
