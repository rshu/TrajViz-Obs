import { afterEach, expect, test } from 'bun:test'
import { mkdir, mkdtemp, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { environmentConfig, inspectEnvironment, type EnvironmentConfig } from '../src/migration-environment.js'

const roots: string[] = []
afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { force: true, recursive: true })
})

const sdk = { path: 'ets', apiVersion: '26', platformVersion: '26.0.0' }
const selected = { name: 'default', targetSdkVersion: '26.0.0', compatibleSdkVersion: 26 }
const pack = { name: 'jsonc-parser', main: './lib/umd/main.js' }
async function fixture() {
  const temp = await realpath(await mkdtemp(path.join(tmpdir(), 'obs-env-')))
  roots.push(temp)
  const root = path.join(temp, 'project')
  const dir = path.join(root, '.deveco/hometrans-scripts/hmos-precheck')
  const dependency = path.join(root, '.deveco/node_modules/jsonc-parser')
  const config = {
    product: 'default', sdkManifest: path.join(temp, 'oh-uni-package.json'),
    precheckEntry: '.deveco/hometrans-scripts/hmos-precheck/index.mjs'
  }
  const profile = path.join(root, 'build-profile.json5')
  const products = (...products: unknown[]) => writeFile(profile, JSON.stringify({ app: { products } }))
  const inspect = (changes?: Partial<EnvironmentConfig>) => inspectEnvironment(root, { ...config, ...changes })
  await mkdir(path.join(dir, 'core'), { recursive: true })
  await mkdir(path.join(dir, 'backends'))
  await mkdir(path.join(dependency, 'lib/umd'), { recursive: true })
  for (const source of ['index.mjs', 'core/sdk_context.mjs', 'backends/project_integrity.mjs'])
    await writeFile(path.join(dir, source), 'throw new Error("must never execute")')
  const main = path.join(dependency, pack.main)
  await writeFile(main, 'throw new Error("must never execute")')
  const manifest = path.join(dependency, 'package.json')
  await writeFile(manifest, JSON.stringify(pack))
  await writeFile(config.sdkManifest, JSON.stringify(sdk))
  await writeFile(profile, `{app:{ products:[{name:'other'}, // deliberate non-default product
    {name:'default',targetSdkVersion:'26.0.0',compatibleSdkVersion:26,},],},}`)
  return { root, dir, temp, config, profile, main, manifest, dependency, inspect, products }
}

test('reads the selected JSON5 product without loading project code and detects a stale query level', async () => {
  const { inspect, root, main } = await fixture()
  const a = await inspect()
  expect(a).toMatchObject({ status: 'passed', targetApi: 26, installedApi: 26, compatibleApi: 26,
    requestedApi: null, product: 'default', issues: [] })
  expect(JSON.stringify(a)).not.toContain(root)
  expect(await inspect()).toEqual(a)
  expect(await inspect({ requestedApiLevel: 26 })).toMatchObject({ status: 'passed', requestedApi: 26 })
  expect(await inspect({ requestedApiLevel: 22 })).toMatchObject({
    status: 'blocked', issues: ['requested_api_mismatch'], targetApi: 26, requestedApi: 22
  })
  await writeFile(main, '/* updated */')
  expect((await inspect()).fingerprint).not.toBe(a.fingerprint)
})

test('parses the explicit API in a HarmonyOS platform version', async () => {
  const { products, config, inspect } = await fixture()
  await writeFile(config.sdkManifest, JSON.stringify({ ...sdk, platformVersion: '6.0.2', apiVersion: 22 }))
  await products({ ...selected, targetSdkVersion: '6.0.2(22)', compatibleSdkVersion: '22' })
  expect(await inspect()).toMatchObject({ status: 'passed', targetApi: 22, installedApi: 22 })
})

test('missing or duplicated products and mixed compatibility levels cannot pass', async () => {
  const { inspect, products } = await fixture()
  expect(await inspect({ product: 'missing' })).toMatchObject({ status: 'incomplete', issues: ['product_missing'] })
  await products(selected, selected)
  expect(await inspect()).toMatchObject({ status: 'review', targetApi: null, issues: ['product_ambiguous'] })
  await products({ ...selected, compatibleSdkVersion: '6.0.2(22)' })
  expect(await inspect()).toMatchObject({ status: 'review', compatibleApi: 22, issues: ['compatibility_review'] })
})

test('flags a different product level consumed by the HomeTrans ArkTS backend', async () => {
  const { inspect, products } = await fixture()
  await products({ ...selected, name: 'tablet', compatibleSdkVersion: '6.0.2(22)' }, selected)
  expect(await inspect()).toMatchObject({ status: 'review', targetApi: 26, issues: ['precheck_api_conflict'] })
  await products({ ...selected, name: 'tablet' }, selected)
  expect((await inspect()).status).toBe('passed')
})

test('malformed profile, partial SDK values, or oversized input stay incomplete', async () => {
  const { profile, inspect, products } = await fixture()
  for (const text of ['{app:', '{}', 'x'.repeat(1024 * 1024 + 1)]) {
    await writeFile(profile, text)
    expect(await inspect()).toMatchObject({ status: 'incomplete', issues: ['profile_invalid'] })
  }
  for (const target of [undefined, '26foo', '26.0.0(22)junk', '6.0.2()', -1, 26.1, ['26']]) {
    await products({ ...selected, targetSdkVersion: target })
    expect(await inspect()).toMatchObject({ status: 'incomplete', issues: ['profile_api_invalid'] })
  }
})

test('distinguishes an unsupported SDK manifest from a mismatched installation', async () => {
  const { inspect, config } = await fixture()
  for (const bad of [{ ...sdk, path: 'js' }, { ...sdk, apiVersion: '26abc' }, { apiVersion: 26 }]) {
    await writeFile(config.sdkManifest, JSON.stringify(bad))
    expect(await inspect()).toMatchObject({ status: 'incomplete', installedApi: null, issues: ['sdk_manifest_invalid'] })
  }
  await writeFile(config.sdkManifest, JSON.stringify({ ...sdk, platformVersion: '25.0.0' }))
  expect(await inspect()).toMatchObject({ status: 'blocked', issues: ['sdk_metadata_conflict'] })
  await writeFile(config.sdkManifest, JSON.stringify({ ...sdk, apiVersion: 25, platformVersion: '25.0.0' }))
  expect(await inspect()).toMatchObject({ status: 'blocked', issues: ['installed_api_mismatch'] })
})

test('missing importer or dependency and a package outside the workspace cannot satisfy readiness', async () => {
  const { temp, dir, dependency, inspect } = await fixture()
  await mkdir(path.join(temp, 'node_modules'))
  await rename(dependency, path.join(temp, 'node_modules/jsonc-parser'))
  expect(await inspect()).toMatchObject({ status: 'blocked', issues: ['jsonc_parser_unavailable'] })
  await rename(path.join(dir, 'backends/project_integrity.mjs'), path.join(dir, 'old.mjs'))
  expect((await inspect()).issues).toContain('precheck_unavailable')
})

test('rejects ambiguous package locations, unsupported entries and path escapes', async () => {
  const { inspect, manifest, dir, main } = await fixture()
  for (const bad of [{ ...pack, main: '../../secret.js' }, { ...pack, main: '/tmp/secret.js' },
    { ...pack, exports: {} }, { ...pack, main: 'missing.js' }, { ...pack, name: 'other' }]) {
    await writeFile(manifest, JSON.stringify(bad))
    expect((await inspect()).issues).toContain('jsonc_parser_unavailable')
  }
  await writeFile(manifest, JSON.stringify(pack))
  const shadow = path.join(dir, 'core/node_modules/jsonc-parser')
  await mkdir(shadow, { recursive: true })
  await writeFile(path.join(shadow, 'package.json'), JSON.stringify({ ...pack, main: './main.js' }))
  await rename(main, path.join(shadow, 'main.js'))
  await writeFile(main, '// valid')
  expect((await inspect()).issues).toContain('jsonc_parser_unavailable')
})

test('refuses symlinks to regular files even when their contents match', async () => {
  const { profile, config, main, inspect } = await fixture()
  for (const [file, reason] of [[profile, 'profile_invalid'], [config.sdkManifest, 'sdk_manifest_invalid'],
    [main, 'jsonc_parser_unavailable']] as const) {
    await rename(file, file + '.real')
    await symlink(file + '.real', file)
    expect((await inspect()).issues).toContain(reason)
  }
})

test('the host controls the product, SDK manifest and precheck path', async () => {
  const { config } = await fixture()
  for (const precheckEntry of ['../entry.mjs', 'nested/../outside', '/outside', 'C:/outside', 'name\\file'])
    expect(environmentConfig.safeParse({ ...config, precheckEntry }).success).toBe(false)
  for (const bad of [{ sdkManifest: '../file' }, { requestedApiLevel: 0 }, { product: 'unsafe\ntext' }, { run: 'cmd' }])
    expect(environmentConfig.safeParse({ ...config, ...bad }).success).toBe(false)
})
