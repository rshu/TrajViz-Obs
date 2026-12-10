import path from 'node:path'
import { realpath } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import manifest from '../package.json' with { type: 'json' }
import { runLocalUpdateCommand } from '../../shared/local-update.js'
import { checkFileUpdateNotice } from '../../shared/update-notice-store.js'
import { formatUpdateNotice, newerRelease, updateNoticesEnabled, type UpdateNotice } from '../../shared/update-notice.js'
import type { HostClient } from './host.js'

const SOURCE = 'https://raw.githubusercontent.com/rshu/TrajViz-Obs/main/deveco/package.json'
const ACTION = 'Update and rebuild the adapter, then restart DevEco Code.'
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

/** Lookup the official adapter's public version with no installation information in the request. */
export async function checkDevEcoRelease(signal: AbortSignal, fetcher: (url: string, options: RequestInit) => Promise<Response> = fetch): Promise<UpdateNotice | undefined> {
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
    if (!doc || typeof doc !== 'object' || !('name' in doc) || doc.name !== manifest.name || !('version' in doc) || typeof doc.version !== 'string') return
    return newerRelease(manifest.version, doc.version)
  } catch { /* A damaged or unavailable manifest is not an update. */ }
  finally { reader.releaseLock() }
}

/** DevEco's legacy TUI client can show a toast, but has no plugin reload command. */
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
