import { helpText } from '../../shared/language'
import { readFlags } from '../lib/state'
import type { CommandRunResult, EngineInterface } from 'claude-code'
import { commandHelp } from '../../shared/help'
import type { CommandContext } from './index'

export async function help($: EngineInterface, ctx: CommandContext): Promise<CommandRunResult> {
  return { text: helpText((await readFlags($)).language, commandHelp('claude', ctx.parsed.positional[0])) }
}
