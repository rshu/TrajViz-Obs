import type { LocationRef, OpenCodeClient } from '@opencode/client'
import { Obs } from './rpc.js'
import { formatUpdateNotice, parseUpdateNoticeState, updateNoticeDue, UPDATE_NOTICE_INTERVAL_MS, type UpdateNoticeState } from './shared/update-notice.js'
import { sha256 } from './shared/identity.js'
import { pinnedTarget } from './update.js'

/** Tracking specifications already have a native startup/daily updater. */
export function nativeAutoUpdates(target: string): boolean {
  const hash = target.indexOf('#')
  // Git refs may be branches or tags. The public inventory does not expose
  // which, so leave all explicitly referenced repositories to the host.
  if (hash !== -1) return true
  const name = target.replace(/^npm:/, '')
  const at = name.lastIndexOf('@')
  if (at <= 0) return false
  const version = name.slice(at + 1)
  return version === 'latest' || /[~^*<>=|\s]/.test(version) || /^\d+(?:\.(?:\d+|[xX]))?(?:\.[xX])?$/.test(version)
}

export function packageNoticeEligible(target: string): boolean {
  return Boolean(target.trim()) && !pinnedTarget(target) && !nativeAutoUpdates(target)
}

export type UpdateNoticeStorage = { read(key: string): unknown; write(key: string, state: UpdateNoticeState): void | Promise<void> }

/** Client-only, detached from commands and telemetry; older servers silently skip it. */
export class UpdateNotices {
  private readonly nextCheck = new WeakMap<OpenCodeClient, number>()
  private readonly aborts = new Set<AbortController>()
  private readonly states = new Map<string, UpdateNoticeState>()
  private closed = false
  constructor(private readonly show: (text: string) => void, private readonly storage?: UpdateNoticeStorage) {}

  check(client: OpenCodeClient, location: LocationRef | undefined, current: () => boolean): void {
    const now = Date.now(), next = this.nextCheck.get(client)
    if (this.closed || next !== undefined && next > now && next - now <= UPDATE_NOTICE_INTERVAL_MS + 300_000) return
    this.nextCheck.set(client, now + UPDATE_NOTICE_INTERVAL_MS)
    const controller = new AbortController()
    this.aborts.add(controller)
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(10_000)])
    const live = () => !this.closed && !signal.aborted && current()
    void Promise.resolve().then(async () => {
      if (!live()) return
      const response = await client.rpc(Obs).updateNotice({}, { ...(location ? { location } : {}), signal })
      if (!live() || !response.enabled) return
      if (response.notice) { this.show(formatUpdateNotice(response.notice)); return }
      const source = response.package
      if (!source || !packageNoticeEligible(source.target)) return
      const server = await client.server.info({ signal })
      if (!live()) return
      const identity = 'id' in server && typeof server.id === 'string' ? server.id : [server.hostname, server.paths?.tmp, server.urls]
      const key = `package:${sha256(JSON.stringify([identity, source.target]))}`
      const state = parseUpdateNoticeState(this.storage?.read(key)) ?? this.states.get(key)
      const now = Date.now()
      if (!updateNoticeDue(state, now)) return
      const checked = { checkedAt: now, ...(state?.shown ? { shown: state.shown } : {}) }
      this.states.set(key, checked)
      await this.storage?.write(key, checked)
      if (!live()) return
      const result = await client.plugin.check({ ...(location ? { location } : {}), target: source.target }, { signal })
      if (!live()) return
      const rows = result.data.filter(row => row.id === 'trajviz-obs' && row.source.type === 'package' && row.source.target === source.target)
      if (rows.length !== 1 || rows[0]!.state.status !== 'active') return
      const installed = rows[0]!.source
      if (installed.type !== 'package' || installed.updating || !installed.outdated) return
      const version = installed.version && /^[0-9A-Za-z.+-]{1,128}$/.test(installed.version) ? installed.version : undefined
      const id = `${key}:${version ?? 'unknown'}`
      if (state?.shown === id) return
      const shown = { checkedAt: now, shown: id }
      this.states.set(key, shown)
      await this.storage?.write(key, shown)
      if (live()) this.show(formatUpdateNotice({ id, ...(version ? { installed: version } : {}) }))
    }).catch(() => { /* Offline, unavailable, disabled and older hosts stay quiet. */ })
      .finally(() => this.aborts.delete(controller))
  }

  close(): void {
    this.closed = true
    for (const controller of this.aborts) controller.abort()
    this.aborts.clear()
  }
}
