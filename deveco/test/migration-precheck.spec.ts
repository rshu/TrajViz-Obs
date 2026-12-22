import { expect, test } from 'bun:test'
import { assessPrecheck, type PrecheckInput } from '../src/migration-precheck.js'

const page = 'entry/src/main/ets/pages/Index.ets'
const other = 'entry/src/main/ets/EntryAbility.ets'
const expectedRunId = 'ab'.repeat(16)
const projectRoot = '/app'
const input: PrecheckInput = { stdout: '{"ok":true}\n', stderr: '', exit: 0, changed: [page], expectedRunId, projectRoot }
const failed = { ...input, stdout: '{"ok":false,"read_file":"/do/not/follow"}', exit: 1 }

function debugArtifact() {
  const totals = { hard_fixable: 0, not_checked: 0, strong_warn: 0, risk_only: 0 }
  const summary = { errorCount: 0, warnCount: 0 }
  const clean = { tool_status: 'ok', success: true, evidence_status: 'raw_structured', summary }
  const scan = { ...clean, scope: 'full', changed_files_only: false, checked_files: [page, other] }
  const module = {
    ...clean, tool: 'arkts_standalone_precheck', mode: 'full', checked_files: [page, other],
    errors: [], suppressed_diagnostics: []
  }
  const integrity = {
    ...clean, tool: 'project_integrity', diagnostics: [],
    coverage: { unverified_build_functions: [], permission_catalog: 'checked', permission_catalog_required: false }
  }
  const ark = { ...scan, ...module, selected_backend: 'builtin', repair_errors: [], module_results: [module], project_integrity: integrity }
  const lint = {
    ...scan, tool: 'codelinter', incremental: false, exit_code: 0, diagnostics: [],
    summary: { ...summary, suggestionCount: 0 }, checked_files: [other, page]
  }
  const backend_results = { 'arkts-diff': ark, 'codelinter-diff': lint }
  const artifact = {
    tool: 'hmos-precheck', schema_version: 'hmos_precheck.v1', run_id: expectedRunId, project_root: projectRoot,
    scope: 'full', profiles: Object.keys(backend_results), ok: true, status: 'pass', fixable: false,
    summary: totals, summary_counts: totals, findings: [], backend_results
  }
  return { artifact, ark, lint, module, integrity }
}

test('only fresh full-scan results with matching independent ETS scopes can pass', () => {
  const { artifact } = debugArtifact()
  expect(assessPrecheck({ ...input, artifact })).toEqual({
    status: 'passed', reason: 'checks_complete', checked: 2, covered: [page], uncovered: [], suppressed: 0
  })
  for (const patch of [
    { artifact: undefined }, { artifact: { ok: true } }, { expectedRunId: undefined },
    { expectedRunId: 'ef'.repeat(16) }, { projectRoot: '/other' }, { projectRoot: undefined },
    { stdout: '{"ok": false,"ok": true}' }, { stdout: '{"ok":"true"}' }, { stdout: '{"ok":true,"issues":[{}]}' }, { stdout: '{"ok":' },
    { exit: 1 }, { exit: null }, { stderr: 'timeout' }, { ...failed },
    { changed: [] }, { changed: [page, page] }, { changed: ['../outside.ets'] }
  ]) expect(assessPrecheck({ ...input, artifact, ...patch }).status).toBe('incomplete')
})

test('a shell exit of zero cannot mask a missing dependency', () => {
  const { artifact } = debugArtifact()
  const message = "Error [ERR_MODULE_NOT_FOUND]: Cannot find package 'jsonc-parser' imported from /secret"
  for (const patch of [{ stderr: message }, { stdout: message }, { stderr: message, exit: 1 }]) {
    const result = assessPrecheck({ ...input, artifact, ...patch })
    expect(result).toMatchObject({ status: 'blocked', reason: 'missing_dependency', checked: 0 })
    expect(JSON.stringify(result)).not.toContain('/secret')
  }
})

test('missing or conflicting backend evidence cannot turn into a pass', () => {
  const { artifact, ark, lint, module, integrity } = debugArtifact()
  const results = artifact.backend_results
  for (const patch of [
    { scope: 'incremental' }, { profiles: ['arkts-diff', 'arkts-diff'] }, { status: 'fail' },
    { summary_counts: { ...artifact.summary_counts, hard_fixable: 1 } },
    { findings: [{ classification: 'hard_fixable', profile: 'arkts-diff' }] },
    { backend_results: { 'arkts-diff': ark } }
  ]) expect(assessPrecheck({ ...input, artifact: { ...artifact, ...patch } }).status).toBe('incomplete')
  for (const patch of [
    { success: false }, { scope: 'incremental' }, { exit_code: 1 }, { evidence_status: 'partial' },
    { checked_files: [] }, { checked_files: [page] }, { checked_files: [page, page] },
    { checked_files: ['/absolute.ets'] }, { checked_files: ['other.ts'] }
  ]) {
    const backend_results = { ...results, 'codelinter-diff': { ...lint, ...patch } }
    expect(assessPrecheck({ ...input, artifact: { ...artifact, backend_results } }).status).toBe('incomplete')
  }
  for (const patch of [
    { suppressed_diagnostics: undefined }, { module_results: [] },
    { module_results: [{ ...module, checked_files: [page] }] },
    { module_results: [{ ...module, suppressed_diagnostics: [{ suppression_rule: 'declaration-file' }] }] },
    { project_integrity: { ...integrity, success: false } }
  ]) {
    const backend_results = { ...results, 'arkts-diff': { ...ark, ...patch } }
    expect(assessPrecheck({ ...input, artifact: { ...artifact, backend_results } }).status).toBe('incomplete')
  }
})

test('distinguishes unsupported changes and suppressed diagnostics from failures', () => {
  const { artifact, ark, module } = debugArtifact()
  const suppressed_diagnostics = [{ suppression_rule: 'declaration-file', message: 'private text' }]
  const patched = { ...ark, suppressed_diagnostics, module_results: [{ ...module, suppressed_diagnostics }] }
  const report = { ...artifact, backend_results: { ...artifact.backend_results, 'arkts-diff': patched } }
  const uncovered = ['model/CountdownModel.ts', 'test/timer.ts', 'colors.json', 'strings.json']
  expect(assessPrecheck({ ...input, changed: [page, ...uncovered], artifact: report })).toEqual({
    status: 'review', reason: 'uncovered_changes', checked: 2, covered: [page], uncovered, suppressed: 1
  })
  expect(assessPrecheck({ ...input, artifact: report })).toMatchObject({
    status: 'review', reason: 'suppressed_diagnostics', suppressed: 1
  })
  expect(assessPrecheck({ ...input, changed: [page, 'other.ets'], artifact })).toMatchObject({
    status: 'review', uncovered: ['other.ets'], covered: [page]
  })
})

test('separates a blocking finding, an unavailable profile and nonblocking diagnostics', () => {
  const { artifact, lint } = debugArtifact()
  for (const [classification, status] of [['hard_fixable', 'failed'], ['not_checked', 'blocked'], ['strong_warn', 'review']] as const) {
    const ok = status === 'review'
    const totals = { ...artifact.summary_counts, [classification]: 1 }
    const findings = [{ classification, profile: 'codelinter-diff' }]
    const detail = {
      ...lint, success: ok, tool_status: status === 'blocked' ? 'unavailable' : 'ok',
      diagnostics: status === 'blocked' ? [] : [{ severity: ok ? 'warning' : 'error' }],
      summary: { ...lint.summary, warnCount: Number(ok), errorCount: Number(status === 'failed') }
    }
    const report = {
      ...artifact, ok, status: ok ? 'pass' : 'fail', fixable: status === 'failed', summary: totals,
      summary_counts: totals, findings, backend_results: { ...artifact.backend_results, 'codelinter-diff': detail }
    }
    expect(assessPrecheck({ ...(ok ? input : failed), artifact: report }).status).toBe(status)
    if (!ok) {
      const conflicting = { ...report, backend_results: artifact.backend_results }
      expect(assessPrecheck({ ...failed, artifact: conflicting }).status).toBe('incomplete')
    }
  }
})
