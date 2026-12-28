import type { CommandPresentation, CommandRunResult, EngineInterface, PluginOptions } from 'claude-code'
import { dispatch } from '../commands/index'
import { parseArgs, sessionOptions } from './args'
import { withActionProgress } from './progress'
import { publicationGeneration } from './publication'
import { derivedTranscriptPath } from './session'
import { readSavedPane, readSession } from './state'
import { confirmChoice } from '../render/confirmation'

export type ActionContext = {
  options: PluginOptions
  presentation?: CommandPresentation
}

/**
 * A plugin's command.run skips its own hooks in the native host. UI actions
 * therefore call the same dispatcher directly, then print its answer; they
 * never queue a slash command that cannot reach this plugin's handler.
 */
async function runAction($: EngineInterface, args: string, ctx: ActionContext): Promise<CommandRunResult> {
  const generation = publicationGeneration()
  const parsed = parseArgs(args)
  // The pane shows its own loading state. AI actions hand off from planning
  // to the model's per-call progress rather than stacking another line.
  const label = parsed.sub === 'dashboard' ? 'Opening dashboard…'
    : parsed.sub === 'json' ? 'Exporting JSON…' : undefined
  let result: CommandRunResult
  try {
    result = await withActionProgress($, label, () => dispatch($, { ...ctx, args, parsed, interactiveSession: true }))
  } catch (error) {
    result = { text: `obs: ${error instanceof Error ? error.message : String(error)}` }
  }
  if (generation !== publicationGeneration()) return {}
  $.ui.log(`/obs ${args}`)
  // Native log rows sanitize embedded newlines as replacement characters.
  // Keep each result line readable, including multiline AI answers/errors.
  if (result.text) for (const line of result.text.trimEnd().split(/\r?\n/)) $.ui.log(line || ' ')
  return result
}

type SnapshotSource = { transcript: { path: string; capture_session_id?: string } }

/** A card retained across /clear can no longer offer actions for the live session. */
export async function isCurrentSnapshot($: EngineInterface, snap: SnapshotSource): Promise<boolean> {
  if (snap.transcript.capture_session_id !== undefined) return false
  const session = await readSession($)
  const current = session.transcriptPath ?? await derivedTranscriptPath($, await $.session.cwd(), await $.session.id())
  return snap.transcript.path === current
}

/** Recheck on press. The active session uses the live engine context window. */
export async function runSnapshotCommand($: EngineInterface, snap: SnapshotSource, command: string, ctx: ActionContext): Promise<CommandRunResult> {
  if (command === 'analyze' || command === 'fixes') {
    const prompt = command === 'analyze'
      ? 'Run AI trajectory analysis? This sends session excerpts to the configured model and may incur charges.'
      : 'Run AI fix suggestions? This sends issue excerpts to the configured model and may incur charges.'
    const action = command === 'analyze' ? 'Run analysis' : 'Run fixes'
    if (!(await confirmChoice($, prompt, action))) return {}
  }
  const args = await isCurrentSnapshot($, snap) ? command : `${command} ${sessionOptions(snap.transcript.path, snap.transcript.capture_session_id)}`
  return runAction($, args, ctx)
}

/** A pane awaiting its first snapshot still applies actions to its selected session. */
export async function runSelectedCommand($: EngineInterface, command: string, ctx: ActionContext): Promise<CommandRunResult> {
  const selected = await readSavedPane($)
  return runAction($, selected ? `${command} ${sessionOptions(selected.path, selected.captureSessionId)}` : command, ctx)
}
