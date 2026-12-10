import { createHash, randomUUID } from 'node:crypto'
import { lstat, mkdir, open, readFile, rename, unlink, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { parseUpdateNoticeState, updateNoticeDue, type UpdateNotice } from './update-notice.js'

type Options = {
  directory: string
  key: string
  signal: AbortSignal
  check: (signal: AbortSignal) => Promise<UpdateNotice | undefined>
  now?: () => number
}

const LEASE_SLOT_MS = 120_000
const CHECK_TIMEOUT_MS = 40_000

async function exists(file: string): Promise<boolean> {
  try { await lstat(file); return true }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false
    throw error
  }
}

async function readState(file: string) {
  try {
    const stat = await lstat(file)
    if (!stat.isFile() || stat.size > 4096) return
    return parseUpdateNoticeState(JSON.parse(await readFile(file, 'utf8')))
  } catch { /* Missing or damaged local cache. */ }
}

/** Share an update lookup and notice across sessions using the same installation. */
export async function checkFileUpdateNotice({ directory, key, signal, check, now = Date.now }: Options): Promise<UpdateNotice | undefined> {
  if (signal.aborted) return
  const file = path.join(directory, `${createHash('sha256').update(key).digest('hex')}.json`)
  const startedAt = now(), slot = Math.floor(startedAt / LEASE_SLOT_MS)
  const lock = `${file}.${slot}.lock`
  const temp = `${file}.${randomUUID()}.tmp`
  let held: Awaited<ReturnType<typeof open>> | undefined
  try {
    await mkdir(directory, { recursive: true, mode: 0o700 })
    if (!(await lstat(directory)).isDirectory()) return
    // Each slot has its own claim. Check the previous slot so a check
    // spanning a boundary keeps ownership. A crashed claim expires on its
    // own without a process having to unlink a possibly replaced lock.
    held = await open(lock, 'wx', 0o600)
    if (signal.aborted || Math.floor(now() / LEASE_SLOT_MS) !== slot || await exists(`${file}.${slot - 1}.lock`)) return
    const state = await readState(file), checkedAt = now()
    if (!updateNoticeDue(state, checkedAt)) return
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(CHECK_TIMEOUT_MS)])
    const notice = await check(deadline).catch(() => undefined)
    if (signal.aborted || now() - startedAt >= LEASE_SLOT_MS) return
    const result = !deadline.aborted && notice?.id !== state?.shown ? notice : undefined
    const next = parseUpdateNoticeState({ checkedAt, shown: result?.id ?? state?.shown })
    if (!next) return
    await writeFile(temp, JSON.stringify(next), { mode: 0o600, flag: 'wx' })
    await rename(temp, file)
    return result
  } catch { /* A notice is optional if the cache or lookup is unavailable. */ }
  finally {
    if (held) {
      await held.close().catch(() => {})
      await unlink(lock).catch(() => {})
      await unlink(temp).catch(() => {})
      await unlink(`${file}.${slot - 2}.lock`).catch(() => {})
    }
  }
}
