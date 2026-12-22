/** Assess one HomeTrans full scan. The host owns the inputs and never follows stdout.read_file. */
import path from 'node:path'
import { z } from 'zod'

export type PrecheckInput = {
  stdout: string, stderr: string, exit: number | null, changed: string[],
  artifact?: unknown, expectedRunId?: string, projectRoot?: string
}
export type PrecheckResult = {
  status: 'passed' | 'failed' | 'incomplete' | 'blocked' | 'review', reason: string,
  checked: number, covered: string[], uncovered: string[], suppressed: number | null
}

const relative = z.string().min(1).refine(file =>
  !/[\\\x00-\x1f]/.test(file) && !path.win32.isAbsolute(file) &&
  file.split('/').every(part => part && part !== '.' && part !== '..'))
const unique = (files: string[]) => new Set(files).size === files.length
const changedFiles = z.array(relative).min(1).refine(unique)
const etsFiles = z.array(relative.refine(f => f.endsWith('.ets') && !f.endsWith('.d.ets'))).min(1).refine(unique)
const compact = z.union([
  z.object({ ok: z.literal(true) }).strict(),
  z.object({ ok: z.literal(false), read_file: z.string().optional() }).strict()
])
const count = z.number().int().nonnegative()
const counts = z.object({ hard_fixable: count, not_checked: count, strong_warn: count, risk_only: count }).strict()
const profiles = z.enum(['arkts-diff', 'codelinter-diff'])
const summary = z.object({ errorCount: count, warnCount: count })
const receipt = z.object({
  tool_status: z.string(), success: z.boolean(), evidence_status: z.string().optional(), summary: summary.passthrough()
}).passthrough()
const debug = z.object({
  tool: z.literal('hmos-precheck'), schema_version: z.literal('hmos_precheck.v1'),
  run_id: z.string().regex(/^[a-f0-9]{32}$/), project_root: z.string().refine(path.isAbsolute),
  scope: z.literal('full'), profiles: z.array(profiles).length(2).refine(unique),
  ok: z.boolean(), status: z.enum(['pass', 'fail']), fixable: z.boolean(),
  findings: z.array(z.object({ profile: profiles, classification: counts.keyof() })),
  summary: counts, summary_counts: counts,
  backend_results: z.object({ 'arkts-diff': receipt, 'codelinter-diff': receipt }).strict()
})

// Full-mode backends report one common ETS inventory. A file listed by only one
// backend or only in project_integrity has no evidence of both checks.
const severity = z.object({ severity: z.string() })
const complete = z.object({
  tool_status: z.literal('ok'), success: z.literal(true), evidence_status: z.literal('raw_structured'),
  reason: z.null().optional(), failure_rule: z.null().optional(), stderr_tail: z.literal('').optional(), summary
})
const scan = complete.extend({
  scope: z.literal('full'), changed_files_only: z.literal(false), checked_files: etsFiles
})
const arkts = complete.extend({
  tool: z.literal('arkts_standalone_precheck'), mode: z.literal('full'), checked_files: etsFiles,
  errors: z.array(severity), suppressed_diagnostics: z.array(z.object({ suppression_rule: z.string().min(1) }))
})
const successful = z.object({
  'arkts-diff': scan.extend({
    ...arkts.shape, selected_backend: z.literal('builtin'), repair_errors: z.array(severity),
    module_results: z.array(arkts).min(1),
    project_integrity: complete.extend({
      tool: z.literal('project_integrity'), diagnostics: z.array(severity),
      coverage: z.object({
        unverified_build_functions: z.array(z.object({})),
        permission_catalog: z.enum(['checked', 'unavailable']), permission_catalog_required: z.boolean()
      })
    })
  }),
  'codelinter-diff': scan.extend({
    tool: z.literal('codelinter'), incremental: z.literal(false), exit_code: z.literal(0),
    diagnostics: z.array(severity), summary: summary.extend({ suggestionCount: count })
  })
})

/** Compact success alone carries neither scope nor a run id. Only accept the
 * debug artifact bound to the current project and the fresh run directory. */
export function assessPrecheck(input: PrecheckInput): PrecheckResult {
  const { stdout, stderr, exit, expectedRunId, projectRoot } = input
  const changed = changedFiles.safeParse(input.changed)
  const scope: Pick<PrecheckResult, 'checked' | 'covered' | 'uncovered' | 'suppressed'> = {
    checked: 0, covered: [], uncovered: changed.data ?? [], suppressed: null
  }
  const result = (status: PrecheckResult['status'], reason: string): PrecheckResult => ({ status, reason, ...scope })
  if (/\b(?:ERR_MODULE_NOT_FOUND|MODULE_NOT_FOUND)\b|Cannot find (?:package|module) '/.test(stdout + '\n' + stderr))
    return result('blocked', 'missing_dependency')
  if (!changed.success) return result('incomplete', 'invalid_change_scope')
  if (stderr.trim() || (exit !== 0 && exit !== 1)) return result('incomplete', 'execution_error')
  let raw: unknown
  try { raw = JSON.parse(stdout) } catch { return result('incomplete', 'invalid_stdout') }
  const reply = compact.safeParse(raw)
  if (!reply.success || reply.data.ok !== (exit === 0)) return result('incomplete', 'inconsistent_cli_result')
  // JSON.parse accepts duplicate keys. The successful HomeTrans envelope has one field.
  if (reply.data.ok && !/^\s*\{\s*"ok"\s*:\s*true\s*\}\s*$/.test(stdout)) return result('incomplete', 'invalid_stdout')
  const evidence = debug.safeParse(input.artifact)
  if (!evidence.success) return result('incomplete', 'missing_or_invalid_artifact')
  const report = evidence.data
  if (expectedRunId !== report.run_id || projectRoot !== report.project_root)
    return result('incomplete', 'unbound_artifact')
  const totals = report.summary_counts
  for (const key of counts.keyof().options) {
    if (totals[key] !== report.summary[key] || totals[key] !== report.findings.filter(f => f.classification === key).length)
      return result('incomplete', 'inconsistent_findings')
  }
  if (report.ok !== reply.data.ok || report.ok !== (report.status === 'pass') ||
      report.ok !== !(totals.hard_fixable || totals.not_checked) || report.fixable !== Boolean(totals.hard_fixable))
    return result('incomplete', 'inconsistent_verdict')
  for (const profile of report.profiles) {
    const backend = report.backend_results[profile]
    const items = report.findings.filter(f => f.profile === profile)
    const errors = items.filter(f => f.classification === 'hard_fixable').length
    if (items.some(f => f.classification === 'not_checked') !== (backend.tool_status !== 'ok') ||
        (errors && (backend.success || backend.evidence_status !== 'raw_structured' || backend.summary.errorCount < errors)))
      return result('incomplete', 'inconsistent_backend_result')
  }
  if (totals.not_checked) return result('blocked', 'profile_unavailable')
  if (totals.hard_fixable) return result('failed', 'blocking_findings')

  const backends = successful.safeParse(report.backend_results)
  if (!backends.success) return result('incomplete', 'incomplete_backends')
  const { 'arkts-diff': a, 'codelinter-diff': c } = backends.data
  const checked = new Set(a.checked_files)
  const matches = (files: string[]) => checked.size === files.length && unique(files) && files.every(f => checked.has(f))
  if (!matches(c.checked_files) || !matches(a.module_results.flatMap(m => m.checked_files)))
    return result('incomplete', 'inconsistent_scope')
  if (a.suppressed_diagnostics.length !== a.module_results.reduce((n, m) => n + m.suppressed_diagnostics.length, 0))
    return result('incomplete', 'inconsistent_suppression')
  const integrity = a.project_integrity
  const { permission_catalog_required, permission_catalog, unverified_build_functions } = integrity.coverage
  if (permission_catalog_required && permission_catalog !== 'checked') return result('incomplete', 'missing_catalog')
  scope.checked = checked.size
  scope.covered = changed.data.filter(f => checked.has(f))
  scope.uncovered = changed.data.filter(f => !checked.has(f))
  scope.suppressed = a.suppressed_diagnostics.length
  if (scope.uncovered.length) return result('review', 'uncovered_changes')
  if (scope.suppressed) return result('review', 'suppressed_diagnostics')
  if (totals.strong_warn || totals.risk_only || unverified_build_functions.length ||
      [a, c, integrity, ...a.module_results].some(b => b.summary.errorCount || b.summary.warnCount) ||
      a.errors.length || a.repair_errors.length || a.module_results.some(m => m.errors.length) ||
      c.diagnostics.length || c.summary.suggestionCount || integrity.diagnostics.length)
    return result('review', 'nonblocking_diagnostics')
  return result('passed', 'checks_complete')
}
