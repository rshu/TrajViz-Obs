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

const LOCK_MAX_AGE_MS = 120_000
const CHECK_TIMEOUT_MS = 40_000

async function claim(file: string): Promise<Awaited<ReturnType<typeof open>> | undefined> {
  try { return await open(file, 'wx', 0o600) }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
    const stat = await lstat(file)
    if (!stat.isFile() || Date.now() - stat.mtimeMs <= LOCK_MAX_AGE_MS) return
    await unlink(file)
    return open(file, 'wx', 0o600)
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
  const lock = `${file}.lock`
  const temp = `${file}.${randomUUID()}.tmp`
  let held: Awaited<ReturnType<typeof open>> | undefined
  try {
    await mkdir(directory, { recursive: true, mode: 0o700 })
    if (!(await lstat(directory)).isDirectory()) return
    held = await claim(lock)
    if (!held || signal.aborted) return
    const state = await readState(file), checkedAt = now()
    if (!updateNoticeDue(state, checkedAt)) return
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(CHECK_TIMEOUT_MS)])
    const notice = await check(deadline).catch(() => undefined)
    if (signal.aborted) return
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
    }
  }
}
