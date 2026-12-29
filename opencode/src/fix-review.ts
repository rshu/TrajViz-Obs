import { autoFixApproval, autoFixCleanupApproval } from './shared/auto-fix.js'
import { autoFixArgs, autoFixError, parseArgs } from './shared/args.js'
import type { CommandResult, RunInput } from './rpc.js'

/** Only a structured clean preview from this session can offer an apply action.
 * Use a distinct RPC phase so polling can never mistake the preview for the apply result. */
export function fixReview(input: RunInput, result: CommandResult) {
  const { sub, flags, positional, passthrough } = parseArgs(input.args)
  if (sub !== 'auto_fix' || positional.length || passthrough.length || autoFixError(input.args, flags) ||
      Object.keys(flags).some(key => key !== 'issue') || result.sessionID !== input.sessionID ||
      !result.data || typeof result.data !== 'object') return
  const approval = autoFixApproval(result.data as Record<string, unknown>, flags.issue)
  if (!approval) return
  return {
    question: { id: input.runID, title: 'Apply fix?', message: approval.preview },
    apply: { ...input, args: [sub, ...autoFixArgs(approval.flags)].join(' '), confirmationID: 'apply' },
  }
}

/** Only distinct cleanup fields from this session can offer a cleanup confirmation; never forks or applies. */
export function cleanupReview(input: RunInput, result: CommandResult) {
  const { sub, flags } = parseArgs(input.args)
  if (sub !== 'auto_fix' || flags.cleanup === undefined || flags.confirm !== undefined || result.sessionID !== input.sessionID ||
      !result.data || typeof result.data !== 'object') return
  const approval = autoFixCleanupApproval(result.data as Record<string, unknown>, flags.cleanup)
  if (!approval) return
  return {
    question: { id: input.runID, title: 'Remove detached copy?', message: approval.preview, kind: 'cleanup' as const, confirmLabel: 'Remove copy' },
    remove: { ...input, args: [sub, ...autoFixArgs(approval.flags)].join(' '), confirmationID: 'cleanup' },
  }
}
