/** Build the approval command from typed preview fields, never from display text. */
export function autoFixApproval(doc: Record<string, unknown>, requestedIssue?: string | true) {
  const { token, issue, preview } = doc
  if (doc.dirty || typeof token !== 'string' || !/^[a-f0-9]{24}$/.test(token)
    || typeof issue !== 'number' || !Number.isSafeInteger(issue) || issue < 1 || issue > 9_999_999
    || (requestedIssue !== undefined && String(issue) !== requestedIssue)
    || typeof preview !== 'string' || !preview.trim()) return
  return { preview, flags: { issue: String(issue), apply: token } }
}

/** Build the cleanup confirmation command from distinct typed fields, never from apply fields. */
export function autoFixCleanupApproval(doc: Record<string, unknown>, requestedId?: string | true) {
  const { cleanup_id: id, cleanup_token: token, cleanup_preview: preview } = doc
  if (typeof id !== 'string' || !/^[a-f0-9]{24}$/.test(id)
    || typeof token !== 'string' || !/^[a-f0-9]{24}$/.test(token)
    || (typeof requestedId === 'string' && requestedId !== 'current' && requestedId !== id)
    || typeof preview !== 'string' || !preview.trim()) return
  return { preview, flags: { cleanup: id, confirm: token } }
}

/** The bridge creates a clean detached copy, then waits for a native session fork
 * before it writes the reviewed instruction. Release only copies the host never used. */
export async function autoFix(
  argv: string[], run: (args: string[], signal?: AbortSignal) => Promise<Record<string, unknown>>,
  fork: (directory: string, retain: () => void) => Promise<string>,
): Promise<Record<string, unknown>> {
  const plan = await run(argv)
  if (!plan.needs_fork) return plan
  if (typeof plan.directory !== 'string' || typeof plan.worktree !== 'string' || !argv.includes('--apply')) {
    throw new Error('Invalid auto-fix preparation. No edit attempted.')
  }
  const prepared = typeof plan.fork_token === 'string' ? [...argv, '--fork-token', plan.fork_token] : argv
  let id: string, retained = false
  try {
    id = await fork(plan.directory, () => { retained = true })
  } catch (error) {
    // The command's signal may already be cancelled. Never retry an uncertain move or a failed write.
    const discarded = !retained && typeof plan.fork_token === 'string' &&
      await run([...prepared, '--discard-unforked'], AbortSignal.timeout(30_000))
        .then(result => result.discarded === true, () => false)
    const note = discarded ? 'Removed the unused worktree.' : `Inspect the detached copy at ${plan.worktree}.`
    throw new Error(`Session fork failed. No instruction applied. ${note} ${error instanceof Error ? error.message : ''}`)
  }
  return run([...prepared, '--fork-id', id])
}
