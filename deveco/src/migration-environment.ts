/** Static checks only. Never import modules, run installers or invoke workspace code. */
import { createHash } from 'node:crypto'
import { lstat, readFile, realpath } from 'node:fs/promises'
import path from 'node:path'
import JSON5 from 'json5'
import { z } from 'zod'

const entry = z.string().min(1).max(512).refine(name =>
  !path.win32.isAbsolute(name) && !/[\\*?\x00-\x1f]/.test(name) &&
  name.split('/').every(part => part !== '' && part !== '.' && part !== '..'))
const level = z.number().int().positive().max(999)
export const environmentConfig = z.object({
  product: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/),
  sdkManifest: z.string().refine(name => path.isAbsolute(name) && !name.includes('\0') && path.resolve(name) === name),
  precheckEntry: entry,
  requestedApiLevel: level.optional()
}).strict()
export type EnvironmentConfig = z.infer<typeof environmentConfig>
export type EnvironmentResult = {
  status: 'passed' | 'blocked' | 'review' | 'incomplete'
  product: string
  targetApi: number | null
  compatibleApi: number | null
  installedApi: number | null
  requestedApi: number | null
  issues: string[]
  fingerprint: string
}

const profile = z.object({
  app: z.object({ products: z.array(z.object({
    name: z.string().min(1), targetSdkVersion: z.unknown(), compatibleSdkVersion: z.unknown()
  })) })
})
const sdk = z.object({
  path: z.literal('ets'),
  apiVersion: z.union([level, z.string().regex(/^[1-9]\d{0,2}$/)]),
  platformVersion: z.string().regex(/^[1-9]\d{0,2}\.\d+\.\d+$/)
})

// The explicit API in HarmonyOS versions such as 6.0.2(22) takes precedence over the OS major.
function api(value: unknown): number | null {
  if (level.safeParse(value).success) return Number(value)
  if (typeof value !== 'string') return null
  const match = /^([1-9]\d{0,2})(?:\.\d+\.\d+(?:\(([1-9]\d{0,2})\))?)?$/.exec(value)
  return match ? Number(match[2] ?? match[1]) : null
}

// HomeTrans' ArkTS backend takes the first compatibility value in the whole
// profile. The selected product may be later in that document.
function firstCompatibility(value: unknown): unknown {
  if (!value || typeof value !== 'object') return null
  if ('compatibleSdkVersion' in value && Object.hasOwn(value, 'compatibleSdkVersion')) return value.compatibleSdkVersion
  for (const child of Object.values(value)) {
    const found = firstCompatibility(child)
    if (found !== null) return found
  }
  return null
}

// Match the workspace-local main entry layout shipped by jsonc-parser. Do not fall
// back to the plugin's dependencies, global packages or a parent outside this project.
async function parserPackage(root: string, importer: string) {
  for (let dir = path.dirname(importer); ; dir = path.dirname(dir)) {
    const candidate = path.join(dir, 'node_modules', 'jsonc-parser')
    try {
      if (!(await lstat(candidate)).isDirectory() || await realpath(candidate) !== candidate)
        throw new Error('Invalid dependency directory')
      return candidate
    } catch (error) {
      if (dir === root || (error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
  }
}

export async function inspectEnvironment(root: string, config: EnvironmentConfig): Promise<EnvironmentResult> {
  const { product, requestedApiLevel, sdkManifest, precheckEntry } = environmentConfig.parse(config)
  root = path.resolve(root)
  const requestedApi = requestedApiLevel ?? null
  const issues: string[] = []
  let targetApi: number | null = null
  let targetPlatform: string | null = null
  let compatibleApi: number | null = null
  let installedApi: number | null = null
  const inputs = createHash('sha256').update(JSON.stringify([product, requestedApi, sdkManifest, precheckEntry]))

  async function read(file: string) {
    const stat = await lstat(file)
    if (!stat.isFile() || stat.size > 1024 * 1024 || await realpath(file) !== file)
      throw new Error('Invalid migration input')
    const data = await readFile(file)
    const text = new TextDecoder('utf-8', { fatal: true }).decode(data)
    if (data.length > 1024 * 1024 || !text.trim()) throw new Error('Invalid migration input')
    inputs.update(JSON.stringify([path.relative(root, file), createHash('sha256').update(data).digest('hex')]))
    return text
  }

  try {
    const raw = JSON5.parse(await read(path.join(root, 'build-profile.json5')))
    const value = profile.parse(raw)
    const selected = value.app.products.filter(item => item.name === product)
    if (!selected.length) issues.push('product_missing')
    else if (selected.length > 1) issues.push('product_ambiguous')
    else {
      const target = selected[0]!.targetSdkVersion
      targetApi = api(target)
      if (targetApi && typeof target === 'string' && target.includes('(')) targetPlatform = target.split('(')[0]!
      compatibleApi = api(selected[0]!.compatibleSdkVersion)
      if (!targetApi || !compatibleApi) issues.push('profile_api_invalid')
      else if (compatibleApi !== targetApi) issues.push('compatibility_review')
      else if (api(firstCompatibility(raw)) !== compatibleApi) issues.push('precheck_api_conflict')
    }
  } catch {
    issues.push('profile_invalid')
  }
  try {
    const manifest = sdk.parse(JSON.parse(await read(sdkManifest)))
    installedApi = Number(manifest.apiVersion)
    if (api(manifest.platformVersion) !== installedApi && targetPlatform !== manifest.platformVersion)
      issues.push('sdk_metadata_conflict')
  } catch {
    issues.push('sdk_manifest_invalid')
  }
  if (targetApi && installedApi && targetApi !== installedApi) issues.push('installed_api_mismatch')
  if (targetApi && requestedApi && targetApi !== requestedApi) issues.push('requested_api_mismatch')

  const script = path.join(root, precheckEntry)
  const importers = ['core/sdk_context.mjs', 'backends/project_integrity.mjs'].map(name =>
    path.join(path.dirname(script), name))
  try {
    for (const file of [script, ...importers]) await read(file)
  } catch {
    issues.push('precheck_unavailable')
  }
  try {
    const [dir, other] = await Promise.all(importers.map(file => parserPackage(root, file)))
    if (!dir || dir !== other) throw new Error('Conflicting dependency copies')
    const manifest = JSON.parse(await read(path.join(dir, 'package.json')))
    if (manifest.name !== 'jsonc-parser' || manifest.exports != null || manifest.type === 'module' ||
        typeof manifest.main !== 'string') throw new Error('Unsupported parser layout')
    const main = entry.parse(manifest.main.replace(/^\.\//, ''))
    if (!/\.c?js$/.test(main)) throw new Error('Unsupported parser entry')
    await read(path.join(dir, main))
  } catch {
    issues.push('jsonc_parser_unavailable')
  }

  const blocked = ['installed_api_mismatch', 'requested_api_mismatch', 'sdk_metadata_conflict',
    'precheck_unavailable', 'jsonc_parser_unavailable']
  const review = ['compatibility_review', 'product_ambiguous', 'precheck_api_conflict']
  const status = issues.some(issue => blocked.includes(issue)) ? 'blocked' :
    issues.some(issue => !review.includes(issue)) ? 'incomplete' :
      issues.length ? 'review' : 'passed'
  const fingerprint = inputs.update(JSON.stringify(issues)).digest('hex')
  return { status, product, targetApi, compatibleApi, installedApi, requestedApi, issues, fingerprint }
}
