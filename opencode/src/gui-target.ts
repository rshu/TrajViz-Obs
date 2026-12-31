import { analyzeSelection, parseArgs, sessionOptions, tokenize } from './shared/args.js'
import { isSessionlessCommand } from './command-args.js'

/** Panel actions follow a saved selection. Explicit slash commands default to the current session. */
export function followTarget(args: string, currentID: string, target: { id: string; selector?: string; captureSessionID?: string }) {
  const parsed = parseArgs(args)
  if (!args || isSessionlessCommand(parsed) || ['pane', 'last', 'watch', 'statusline', 'cancel', 'auto_fix', 'report', 'language', 'lang'].includes(parsed.sub)) return args
  if (parsed.sub === 'analyze' ? analyzeSelection(args).session !== undefined : parsed.flags.session !== undefined) return args
  if (!target.selector && target.id === currentID) return args
  const selection = sessionOptions(target.selector ?? target.id, target.captureSessionID)
  // Put the selector before user arguments. An open quote, trailing backslash
  // or -- in a question must never swallow it and redirect work to live data.
  if (parsed.sub === 'overview' && tokenize(args)[0] !== 'overview') return `${selection} ${args}`
  if (!/^[a-z_]+$/.test(parsed.sub)) return args // leave invalid command names for validation
  return args.replace(/^\s*\S+/, () => `${parsed.sub} ${selection}`)
}
