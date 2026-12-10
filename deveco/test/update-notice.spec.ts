import { expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { checkDevEcoRelease } from '../src/update-notice.js'
import { checkFileUpdateNotice } from '../../shared/update-notice-store.js'
import { formatUpdateNotice, newerRelease, UPDATE_NOTICE_INTERVAL_MS } from '../../shared/update-notice.js'

const signal = new AbortController().signal

function withManifest(name: unknown, version: unknown) {
  return async () => Response.json({ name, version })
}

test('a version lookup only announces newer stable releases for the DevEco adapter', async () => {
  const next = await checkDevEcoRelease(signal, withManifest('trajviz-obs-deveco', '1.12.0'))
  expect(next?.available).toBe('1.12.0')
  expect(formatUpdateNotice(next!, 'Restart DevEco Code after installing it.')).toContain('1.12.0')
  for (const version of ['0.0.9', '2.0.0-beta.1', '2.0.0\u001b[31m', 'bad', null]) {
    expect(await checkDevEcoRelease(signal, withManifest('trajviz-obs-deveco', version))).toBeUndefined()
  }
  expect(await checkDevEcoRelease(signal, withManifest('unrelated', '2.0.0'))).toBeUndefined()
  expect(newerRelease('0.10.0', '0.9.9')).toBeUndefined()
})

test('release metadata uses a fixed credential-free URL and bounds the response', async () => {
  const fetcher = async (url: string, options: RequestInit) => {
    expect(url).toBe('https://raw.githubusercontent.com/rshu/TrajViz-Obs/main/deveco/package.json')
    expect(options).toEqual({ signal, credentials: 'omit', redirect: 'error' })
    return new Response(' '.repeat(17_000) + '{"name":"trajviz-obs-deveco","version":"2.0.0"}')
  }
  expect(await checkDevEcoRelease(signal, fetcher)).toBeUndefined()
})

test('the private cache shares one lookup and suppresses repeats until a different release', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'obs-notice-'))
  let elapsed = 1_000_000, checks = 0, available = '1.1.0'
  try {
    const options = { directory, key: 'the same installation', signal, now: () => elapsed, check: async () => {
      checks++
      await Bun.sleep(10)
      return newerRelease('1.0.0', available)
    } }
    expect((await Promise.all([checkFileUpdateNotice(options), checkFileUpdateNotice(options)])).filter(Boolean)).toHaveLength(1)
    expect(checks).toBe(1)
    expect(await checkFileUpdateNotice(options)).toBeUndefined()
    expect(checks).toBe(1)
    elapsed += UPDATE_NOTICE_INTERVAL_MS
    expect(await checkFileUpdateNotice(options)).toBeUndefined()
    expect(checks).toBe(2)
    elapsed += UPDATE_NOTICE_INTERVAL_MS
    available = '1.2.0'
    expect((await checkFileUpdateNotice(options))?.id).toBe(available)
    expect(checks).toBe(3)
    expect(await readdir(directory)).toHaveLength(1)
  } finally { await rm(directory, { recursive: true, force: true }) }
})

test('cancelled lookups keep notice state available for an interactive client', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'obs-notice-'))
  const closing = new AbortController()
  try {
    const options = { directory, key: 'installation', signal, check: async () => newerRelease('1.0.0', '1.1.0') }
    expect(await checkFileUpdateNotice({ ...options, signal: closing.signal, check: async () => {
      closing.abort()
      return options.check()
    } })).toBeUndefined()
    expect((await checkFileUpdateNotice(options))?.id).toBe('1.1.0')
  } finally { await rm(directory, { recursive: true, force: true }) }
})


test('a lookup retains ownership across the lease boundary', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'obs-notice-'))
  let now = 119_000, checks = 0, began = () => {}, release = () => {}
  const started = new Promise<void>(resolve => { began = resolve })
  const blocked = new Promise<void>(resolve => { release = resolve })
  const options = { directory, key: 'installation', signal, now: () => now, check: async () => {
    checks++; began(); await blocked
    return newerRelease('1.0.0', '1.1.0')
  } }
  try {
    const checking = checkFileUpdateNotice(options)
    await started
    now = 121_000
    expect(await checkFileUpdateNotice(options)).toBeUndefined()
    expect(checks).toBe(1)
    release()
    expect((await checking)?.id).toBe('1.1.0')
    expect(await checkFileUpdateNotice(options)).toBeUndefined()
    expect(checks).toBe(1)
  } finally { release(); await rm(directory, { recursive: true, force: true }) }
})

test('an expired claim cannot block recovery or disturb a fresh owner', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'obs-notice-'))
  const key = 'installation', hash = createHash('sha256').update(key).digest('hex')
  try {
    await writeFile(path.join(directory, `${hash}.json.0.lock`), '')
    let checks = 0
    const options = { directory, key, signal, now: () => 241_000, check: async () => {
      checks++; await Bun.sleep(10)
      return newerRelease('1.0.0', '1.1.0')
    } }
    const notices = await Promise.all([checkFileUpdateNotice(options), checkFileUpdateNotice(options)])
    expect(notices.filter(Boolean)).toHaveLength(1)
    expect(checks).toBe(1)
    expect(await readdir(directory)).toEqual([`${hash}.json`])
  } finally { await rm(directory, { recursive: true, force: true }) }
})
