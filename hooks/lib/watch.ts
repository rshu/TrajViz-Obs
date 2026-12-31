import type { Language } from '../../shared/language'
// Live refresh: after each main-loop turn, one more snapshot for the open
// pane (`watch`) or the status line (`statusline`), never concurrently,
// debounced on timestamps in `$.state` and one trailing `$.clock.after`
// (never `$.clock.sleep`), only when the transcript's size or mtime changed,
// and never above 32 MB of transcript. Every helper taking `$` is a function
// declaration (validate follows `$` into one); state is reached through
// state.ts.
import type { EngineInterface, PluginOptions, SessionUsage, Timer } from 'claude-code'
import type { EmptySnapshot, RefreshState, Snapshot } from '../../types'
import { BridgeError } from './bridge'
import { liveStatus } from '../../shared/statusline'
import { lockPublication, publicationGeneration } from './publication'
import { resolveTranscript } from './session'
import { BUSY_STALE_MS, captureSnapshot, isEmpty } from './snapshot'
import { readFlags, readLatest, readRefresh, readSavedPane, stampRefresh } from './state'
import { sessionUsage } from '../render/card'
import { PANE_ID } from '../render/pane'

/** The least wait between two watch runs. */
export const MIN_DEBOUNCE_MS = 3_000

/** The wait is also this many times the last run's wall time. */
export const DEBOUNCE_FACTOR = 10

/** Above this many bytes of transcript the watch degrades to manual. */
export const TOO_LARGE_BYTES = 32 * 1024 * 1024

/** The status line (and the one toast) of a session too large to watch. */
export const LARGE_SESSION_TEXT = 'Large session · /obs to refresh'

export type RefreshReason = 'busy' | 'debounce' | 'unchanged' | 'too-large'

/**
 * Whether a watch run should start now, and why not; on `debounce`, how
 * long until it may (`waitMs`), for the trailing refresh.
 */
export type RefreshDecision = { run: boolean; reason?: RefreshReason; waitMs?: number }

/**
 * Whether the watch runs at `now`: not while a run holds the lock (a hold
 * older than `BUSY_STALE_MS` is stale and does not count), not above
 * `TOO_LARGE_BYTES` of transcript, not within `max(3 s, 10 × the last
 * run's wall time)` of the last run (then `waitMs` says how much of that
 * is left), and not while the transcript's size and mtime are what the
 * last run saw (before any run there is no last).
 */
export function shouldRefresh(now: number, refresh: RefreshState, stat: { size: number; mtimeMs: number }, transcriptBytes: number): RefreshDecision {
  if (refresh.busy && now - refresh.busySince < BUSY_STALE_MS) return { run: false, reason: 'busy' }
  if (transcriptBytes > TOO_LARGE_BYTES) return { run: false, reason: 'too-large' }
  if (refresh.lastRunAt === 0) return { run: true }
  const debounce = Math.max(MIN_DEBOUNCE_MS, DEBOUNCE_FACTOR * refresh.lastDurationMs)
  const elapsed = now - refresh.lastRunAt
  if (elapsed < debounce) return { run: false, reason: 'debounce', waitMs: debounce - elapsed }
  if (stat.size === refresh.lastSize && stat.mtimeMs === refresh.lastMtimeMs) return { run: false, reason: 'unchanged' }
  return { run: true }
}

// The Claude Code status API accepts plain text. Keep the alert and numeric
// indicators visible even on hosts with no foreground-color controls.
export function statusLine(snap: Snapshot, usage: SessionUsage | null, width = 80, color = true, language?: Language): string {
  const engine_usage = usage ? {
    ...snap.engine_usage, context: usage.context,
    ...(usage.cost ? { cost: { usd: usage.cost.usd, source: 'estimate' as const } } : {}),
  } : snap.engine_usage
  const current = { ...snap, engine_usage }
  const status = liveStatus(current, width, language)
  if (!color || status.tone === 'normal' || width < 24) return status.text
  const marker = status.tone === 'error' ? '🔴 ' : '🟠 '
  // Replace the leading monochrome alert glyph (× or !) with the color dot so alerts do not double-icon.
  const inner = liveStatus(current, width - 1, language).text
  const body = inner.replace(/^[×!] /, '')
  if (body !== inner) return marker + body
  return marker + liveStatus(current, width - marker.length, language).text
}

// A configured status line must never start a cold install in an untouched session.
let statusActive = false
let statusAvailable = false
let statusColor = true
let statusWidth = 80

export function setStatusPresentation(color: boolean, columns = 80): void {
  statusColor = color
  statusWidth = Math.max(24, Math.min(80, columns))
}

/** A later draw supersedes an older one still waiting for live usage. */
let statusDrawSequence = 0
/** Host state reads are fixed per dispatch; explicit toggles must supersede them. */
let statuslineOverride: boolean | undefined

/** Invalidates pending draws when the person changes the status-line setting. */
export function setStatusLineEnabled(enabled: boolean, active = true): void {
  statusActive = active && enabled
  statuslineOverride = enabled
  statusDrawSequence++
}

/** A reload reapplies config, including clearing a manually pinned old line. */
export async function resetStatusLine($: EngineInterface, previouslyEnabled: boolean, available: boolean): Promise<void> {
  statusAvailable = available
  if (!available) { setStatusLineEnabled(false); return }
  const enabled = (await readFlags($)).statusline
  setStatusLineEnabled(enabled, false)
  if (!enabled) {
    if (previouslyEnabled) $.ui.status(undefined)
    return
  }
  const snap = await readLatest($)
  if (snap !== null) await syncStatusLine($, snap, publicationGeneration())
}

/** Draws the status line without holding publication while live usage is read. */
export async function drawStatusLine($: EngineInterface, snap: Snapshot | EmptySnapshot | null, generation = publicationGeneration()): Promise<void> {
  if (!statusAvailable || generation !== publicationGeneration()) return
  const draw = ++statusDrawSequence
  let text: string | undefined
  if (snap !== null && !isEmpty(snap)) {
    const usage = await sessionUsage($)
    const flags = await readFlags($)
    if (!(statuslineOverride ?? flags.statusline)) return
    text = statusLine(snap, usage, statusWidth, statusColor, flags.language)
  }
  if (generation !== publicationGeneration() || draw !== statusDrawSequence) return
  $.ui.status(text)
}

/** Manual refreshes update the enabled line without holding up command output. */
export async function syncStatusLine($: EngineInterface, snap: Snapshot | EmptySnapshot, generation: number): Promise<void> {
  try {
    if (!statusAvailable || !(statuslineOverride ?? (await readFlags($)).statusline)) return
    if (generation !== publicationGeneration()) return
    statusActive = true
    await drawStatusLine($, snap, generation)
  } catch (error) {
    $.ui.log(`obs statusline: ${error instanceof Error ? error.message : String(error)}`, { to: 'debug' })
  }
}

/** Ends temporary setup progress, restoring the enabled summary without waiting for live usage. */
export function restoreStatusLine($: EngineInterface, generation: number): void {
  if (generation !== publicationGeneration()) return
  $.ui.status(undefined)
  void (async () => {
    const snap = await readLatest($)
    if (snap !== null) await syncStatusLine($, snap, generation)
  })().catch(error => {
    $.ui.log(`obs statusline: ${error instanceof Error ? error.message : String(error)}`, { to: 'debug' })
  })
}

/** Whether the pane is open (placed or not), by the engine's own record. */
async function isPaneOpen($: EngineInterface): Promise<boolean> {
  return (await $.ui.panes()).some(p => p.id === PANE_ID)
}

/**
 * Whether `statusline` is on, read afresh: a run can last long enough for
 * `/obs statusline off` to clear the line meanwhile, and a draw from the
 * flag as it was before the run would pin the line again with nothing to
 * clear it (later turns skip the watch with the line off).
 */
async function statuslineOn($: EngineInterface): Promise<boolean> {
  return statusActive && (await readFlags($)).statusline
}

/** Whether the large-session line was said already (per load: a reload says it again, harmlessly). */
let saidLarge = false

/** Says the session is too large to watch: on the status line when it is on (as it stands now), and as a toast once. */
async function sayLarge($: EngineInterface): Promise<void> {
  if (await statuslineOn($)) $.ui.status(LARGE_SESSION_TEXT)
  if (saidLarge) return
  saidLarge = true
  $.ui.toast(LARGE_SESSION_TEXT)
}

/** The trailing refresh a turn inside the debounce scheduled; one at most, cleared as it fires. */
let trailing: Timer | null = null
let trailingGeneration = 0

/**
 * Schedules the trailing refresh `waitMs` from now, when a turn ended inside
 * the debounce window, or before the native host flushed its final assistant
 * record. Decided afresh (flags, stat, `shouldRefresh`) when it fires. One
 * is enough while pending; this callback never renews the settling check.
 */
function scheduleTrailing($: EngineInterface, options: PluginOptions, waitMs: number): void {
  const generation = publicationGeneration()
  if (trailing !== null && trailingGeneration === generation) return
  trailing?.cancel()
  trailingGeneration = generation
  trailing = $.clock.after(waitMs, () => {
    trailing = null
    if (generation === publicationGeneration()) void refreshSafely($, options)
  })
}

/**
 * The watch's work after a main-loop turn (or when the trailing refresh
 * fires): when `statusline` is on, or `watch` is and the pane is open,
 * stats the live transcript. Saved panes refresh only on explicit request.
 * When `shouldRefresh` says so, stores a live snapshot, stamps the run
 * and draws the status line when it is still on. A turn inside the
 * debounce schedules the trailing refresh instead. A session too large is
 * said once. The run's errors go to the debug log; a `busy` refusal
 * (another run holds the lock) changes nothing.
 */
async function refreshAfterTurn($: EngineInterface, options: PluginOptions): Promise<'too-large' | void> {
  const flags = await readFlags($)
  const beforeStat = publicationGeneration()
  if (!(flags.statusline && statusActive) && !(flags.watch && await isPaneOpen($) && !await readSavedPane($))) return
  const path = (await resolveTranscript($)).path
  if (publicationGeneration() !== beforeStat) return
  const stat = await $.fs.stat(path)
  if (publicationGeneration() !== beforeStat) return
  const startedAt = await $.clock.now()
  const decision = shouldRefresh(startedAt, await readRefresh($), stat, stat.size)
  if (decision.reason === 'too-large') {
    await sayLarge($)
    return 'too-large'
  }
  if (decision.reason === 'debounce') scheduleTrailing($, options, decision.waitMs ?? MIN_DEBOUNCE_MS)
  if (!decision.run) return
  let snap: Snapshot | EmptySnapshot | null = null
  let generation = beforeStat
  try {
    ;({ snap, generation } = await captureSnapshot($, options, undefined, beforeStat))
  } catch (e) {
    if (e instanceof BridgeError && (e.code === 'busy' || e.code === 'session_changed')) return
    $.ui.log(`obs watch: ${e instanceof Error ? e.message : String(e)}`, { to: 'debug' })
  }
  const release = await lockPublication()
  try {
    if (publicationGeneration() !== generation) return
    await stampRefresh($, { lastRunAt: startedAt, lastDurationMs: (await $.clock.now()) - startedAt, lastSize: stat.size, lastMtimeMs: stat.mtimeMs })
  } finally { release() }
  if (snap === null) return
  if (await statuslineOn($)) await drawStatusLine($, snap, generation)
}

/**
 * What the `turn.complete` hook starts, detached, after `next(e)` on the
 * main loop, and what the trailing refresh runs again: `refreshAfterTurn`,
 * its failures (no transcript, a stat that fails) logged to the debug log
 * and never raised.
 */
async function refreshSafely($: EngineInterface, options: PluginOptions): Promise<boolean> {
  try {
    return (await refreshAfterTurn($, options)) !== 'too-large'
  } catch (e) {
    $.ui.log(`obs watch: ${e instanceof Error ? e.message : String(e)}`, { to: 'debug' })
    return true
  }
}

/**
 * Native turn.complete can precede the final JSONL flush. One bounded check
 * after the normal debounce catches that append, including an unchanged or
 * missing file at the first attempt. Only a real main turn renews it.
 */
export async function onTurnComplete($: EngineInterface, options: PluginOptions): Promise<void> {
  const generation = publicationGeneration()
  try {
    const flags = await readFlags($)
    if (!(flags.statusline && statusActive) && !(flags.watch && await isPaneOpen($))) return
    const settle = await refreshSafely($, options)
    if (settle && generation === publicationGeneration()) scheduleTrailing($, options, MIN_DEBOUNCE_MS)
  } catch (e) {
    $.ui.log(`obs watch: ${e instanceof Error ? e.message : String(e)}`, { to: 'debug' })
  }
}
