import path from 'node:path'
import { readFile, realpath } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import manifest from '../package.json' with { type: 'json' }
import { runLocalUpdateCommand } from '../../shared/local-update.js'
import { checkFileUpdateNotice } from '../../shared/update-notice-store.js'
import { formatUpdateNotice, newerRelease, updateNoticesEnabled, type UpdateNotice } from '../../shared/update-notice.js'
import type { HostClient } from './host.js'

const SOURCE = 'https://raw.githubusercontent.com/rshu/TrajViz-Obs/main/deveco/package.json'
const ACTION = 'Run /obs-update in the terminal UI, or use the checkout updater. Restart DevEco Code after updating.'
export const UPDATE_COMMAND = 'From the TrajViz-Obs checkout, run bun deveco/scripts/update.mjs --check to review the available revision, or bun deveco/scripts/update.mjs to confirm and apply it. Restart DevEco Code after updating.'
const CHECKOUT = fileURLToPath(new URL('../..', import.meta.url))
const ORIGIN = /^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)rshu\/TrajViz-Obs(?:\.git)?\/?$/i

async function officialCheckout(signal: AbortSignal): Promise<boolean> {
  try {
    const args = { signal, timeout: 3000 }
    const root = (await runLocalUpdateCommand('git', ['rev-parse', '--show-toplevel'], CHECKOUT, args)).trim()
    if (await realpath(root) !== await realpath(CHECKOUT)) return false
    const [origin, effectiveOrigin, branch] = await Promise.all([
      runLocalUpdateCommand('git', ['config', '--local', '--get-all', 'remote.origin.url'], CHECKOUT, args),
      runLocalUpdateCommand('git', ['remote', 'get-url', '--all', 'origin'], CHECKOUT, args),
      runLocalUpdateCommand('git', ['symbolic-ref', '--quiet', '--short', 'HEAD'], CHECKOUT, args),
    ])
    return branch.trim() === 'main' && ORIGIN.test(origin.trim()) && ORIGIN.test(effectiveOrigin.trim())
  } catch { return false }
}

type Fetcher = (url: string, options: RequestInit) => Promise<Response>
const validVersion = (value: unknown): value is string => typeof value === 'string' && /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/.test(value) && value.length <= 128

/** Lookup the official adapter's public version with no installation information in the request. */
async function readDevEcoRelease(signal: AbortSignal, fetcher: Fetcher): Promise<string | undefined> {
  const response = await fetcher(SOURCE, { signal, credentials: 'omit', redirect: 'error' })
  if (!response.ok || !response.body) return
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let bytes = 0, text = ''
  try {
    for (;;) {
      const next = await reader.read()
      if (next.done) break
      bytes += next.value.byteLength
      if (bytes > 16_384) { await reader.cancel(); return }
      text += decoder.decode(next.value, { stream: true })
    }
    const doc: unknown = JSON.parse(text + decoder.decode())
    if (!doc || typeof doc !== 'object' || !('name' in doc) || doc.name !== manifest.name || !('version' in doc) || !validVersion(doc.version)) return
    return doc.version
  } catch { /* A damaged or unavailable manifest is not an update. */ }
  finally { reader.releaseLock() }
}

export async function checkDevEcoRelease(signal: AbortSignal, fetcher: Fetcher = fetch): Promise<UpdateNotice | undefined> {
  const version = await readDevEcoRelease(signal, fetcher)
  return version ? newerRelease(manifest.version, version) : undefined
}

export async function describeDevEcoUpdate(signal?: AbortSignal): Promise<string> {
  const lines = [`Loaded Obs version: ${manifest.version}.`]
  try {
    const document: unknown = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'))
    if (document && typeof document === 'object' && 'version' in document && validVersion(document.version)) {
      lines.push(`Installed Obs version: ${document.version}.`)
      if (document.version !== manifest.version) lines.push('Restart DevEco Code to load the installed build.')
    }
  } catch { /* A deployed build may have no readable on-disk manifest. */ }
  const deadline = AbortSignal.timeout(8000)
  const check = signal ? AbortSignal.any([signal, deadline]) : deadline
  if (await officialCheckout(check)) {
    const version = await readDevEcoRelease(check, fetch).catch(() => undefined)
    lines.push(version ? `Official main version: ${version}.` : 'The official version check is unavailable.')
  }
  lines.push(UPDATE_COMMAND)
  return lines.join('\n')
}

/** DevEco's legacy TUI client can show a toast. */
export async function notifyDevEcoUpdate(client: HostClient, directory: string, cache: string, signal: AbortSignal): Promise<void> {
  const tui = client.tui
  if (!tui?.showToast || signal.aborted || !updateNoticesEnabled(process.env.TRAJVIZ_OBS_UPDATE_NOTICES) ||
      /^(?:1|true)$/i.test(process.env.DEVECO_DISABLE_AUTOUPDATE ?? '')) return
  const notice = await checkFileUpdateNotice({ directory: path.join(cache, 'update-notices'), key: CHECKOUT, signal,
    check: async checked => await officialCheckout(checked) ? checkDevEcoRelease(checked) : undefined })
  if (!notice || signal.aborted) return
  try { await tui.showToast({ body: { title: 'TrajViz Obs', message: formatUpdateNotice(notice, ACTION), variant: 'info', duration: 9000 }, query: { directory }, signal, throwOnError: true }) }
  catch { /* A host without a subscribed terminal may decline the toast. */ }
}
