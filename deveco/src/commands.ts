import { RuntimeUnavailable } from '../../opencode/src/runtime.js'
import { doctorArgs, doctorText, doctorUnavailable, type DoctorDoc } from '../../shared/doctor.js'
import { sessionLine } from '../../shared/session-list.js'
import { toolPage } from '../../shared/tool-page.js'
import { parseArgs } from '../../hooks/lib/args.js'
import { patternsText } from '../../hooks/lib/display.js'
import { Backend } from './backend.js'
import { record } from './collect.js'
import { describeDevEcoUpdate, UPDATE_COMMAND } from './update-notice.js'

export const HELP = `TrajViz Obs for DevEco Code
Start here:
  Use /obs, /obs-issues, /obs-patterns or /obs-dashboard without a model turn.
  Run /obs-doctor or /obs-help anytime; /obs-dashboard-stop, /obs-cancel stop.
  Or ask DevEco Code to run obs with {"command":"dashboard"}.

Agent tool commands
  overview                 Current session diagnostics (default)
  brief                    Concise diagnostic brief
  issues                   Ranked issues and suggested fixes
  health                   Session health
  patterns                 Ranked findings, cited steps and next actions
  patterns --json          Raw hotspots
  agents                   Agent activity
  context                  Context pressure
  timeline                 Steps in order
  view [ID] [--limit 1–500] [--offset N] [--json]
  view prompt_construction [--request-id ID]
  dashboard [--port N]     Local dashboard and opt-in Captured components
  dashboard stop           Stop this session's dashboard
  sessions [1–500]         Project sessions by ID, time, usage and title
  issue_export             Save findings and suggestions to issues.json
  json                     Export the trajectory and views to private storage
  doctor                   Analysis-runtime health
  update --check           Loaded, installed, and official Obs versions
  help

The tool runs locally without calling an analysis model. DevEco Code may use
its coding model to route requests to the tool. Prompt capture requires
trusted launch-time opt-in. Captured components shows individual observations.
Use the capture launcher to inspect complete serialized HTTP requests from
selected providers in Prompt Evolution.
Use Load to refresh the trajectory. In Captured components, use Refresh
captures to update observations.`

const views: Record<string, string> = { issues: 'issues', health: 'health', patterns: 'hotspots', agents: 'agents', context: 'context_pressure', timeline: 'workflow' }
const pretty = (value: unknown) => JSON.stringify(value, null, 2)
const rendered = (value: Record<string, unknown>) => {
  if (value.empty) return String(value.reason ?? 'Complete an assistant response first.')
  if (typeof value.text === 'string') return value.text
  if (typeof value.brief === 'string') return value.brief
  return pretty(value)
}

/** Fit complete UTF-8 rows with their metadata. Never cut a JSON document mid-row. */
function viewResult(value: Record<string, unknown>, limit: number, offset: number) {
  const data = record(value.inline).data
  if (!Array.isArray(data)) return rendered(value)
  const total = typeof value.rows_total === 'number' ? value.rows_total : data.length
  const page = record(value.page)
  return toolPage(data, Math.max(0, total - offset), limit, rows => pretty({
    ...value, inline: { data: rows }, page: { ...page, count: rows.length },
  })) ?? pretty({
    view: value.view, path: value.path, rows_total: total, inline: { data: [] },
    page: { ...page, count: 0 },
    notice: [value.notice, 'A complete row exceeds the tool output limit. Open the saved view at path.'].filter(Boolean).join(' '),
  })
}

export async function runCommand(backend: Backend, sessionID: string, input = '', signal?: AbortSignal): Promise<string> {
  if (input.length > 8192 || input.includes('\0')) throw new Error('The obs command is too long or contains NUL.')
  const { sub, positional, flags, passthrough } = parseArgs(input)
  if (flags.session !== undefined || flags['session-id'] !== undefined) {
    throw new Error('DevEco inspects the open session. Run the sessions tool command, then resume a session with deveco --session <id>.')
  }
  if (passthrough.length) throw new Error('DevEco obs does not accept extra arguments after --.')
  if (sub === 'update') {
    if (input.trim() === 'update') return UPDATE_COMMAND
    if (input.trim() === 'update --check') return describeDevEcoUpdate(signal)
    throw new Error('Usage: update --check. ' + UPDATE_COMMAND)
  }
  const allowed = sub === 'view' ? ['limit', 'offset', 'json', 'request-id'] : sub === 'patterns' ? ['limit', 'offset', 'json'] : sub === 'dashboard' ? ['port'] : []
  const invalid = Object.keys(flags).filter(key => !allowed.includes(key))
  if (invalid.length) {
    const shown = invalid.map(key => `--${key}`).join(', ')
    const hint = allowed.length ? ` Supported options for ${sub}: ${allowed.map(key => `--${key}`).join(', ')}.` : ''
    throw new Error(`Unsupported option${invalid.length === 1 ? '' : 's'} for ${sub}: ${shown}.${hint} Run help for usage.`)
  }
  if (sub === 'help') {
    if (positional.length) throw new Error('Use help for the supported DevEco obs commands.')
    return HELP
  }
  if (sub === 'doctor') {
    if (positional.length) throw new Error('Usage: doctor')
    try {
      const doc = await backend.runtime.run<DoctorDoc>(doctorArgs('off'), signal)
      return doctorText(doc, { host: 'DevEco Code', llmMode: 'off', dashboard: '/obs-dashboard' })
    } catch (error) {
      if (error instanceof RuntimeUnavailable) return doctorUnavailable({ host: 'DevEco Code', setup: 'Run /obs in the terminal to prepare the runtime.' })
      throw error
    }
  }
  if (sub === 'sessions') {
    const [limit = '20'] = positional
    const count = Number(limit)
    if (positional.length > 1 || !/^\d+$/.test(limit) || count < 1 || count > 500) throw new Error('Usage: sessions [1–500]')
    const rows = await backend.sessions(count, signal)
    if (!rows.length) return 'No saved DevEco sessions for this project.'
    const lines = rows.map(row => sessionLine(row, sessionID))
    return toolPage(lines, lines.length, count, page => [
      `DevEco sessions · ${page.length} shown${page.length < lines.length ? ' of ' + lines.length : ''} · * current`,
      ...page, 'Next: deveco --session <id>',
    ].join('\n')) ?? 'The session list exceeded the tool output limit.'
  }
  if (!sessionID) throw new Error('Open a DevEco Code session before using session diagnostics.')
  if (sub === 'dashboard') {
    if (positional[0] === 'stop' && positional.length === 1 && !Object.keys(flags).length) return await backend.stop(sessionID) ? 'Dashboard stopped.' : 'No dashboard is running for this session.'
    if (positional.length) throw new Error('Usage: dashboard [--port N] | dashboard stop')
    const port = flags.port === undefined ? backend.options.dashboardPort : Number(flags.port)
    if (flags.port === true || port !== undefined && (!Number.isSafeInteger(port) || port < 1 || port > 65535)) throw new Error('Dashboard port must be an integer from 1 to 65535.')
    const result = await backend.dashboard(sessionID, port, signal)
    return `TrajViz dashboard: ${result.url}\nUse Load to reload the current trajectory; the Captured components tab has a separate Refresh captures action.`
  }
  if (sub === 'overview' || sub === 'brief' || sub === 'json' || sub === 'issue_export') {
    if (positional.length) throw new Error(`Usage: ${sub}`)
    return rendered(await backend.inspect(sessionID, sub === 'overview' ? 'snapshot' : sub, [], signal))
  }
  if (sub === 'view' || views[sub]) {
    if (sub !== 'view' && positional.length || sub === 'view' && positional.length > 1) throw new Error('Usage: view [ID] [--limit N] [--offset N] [--json]; view prompt_construction [--request-id ID]')
    const limit = flags.limit === undefined ? 25 : Number(flags.limit)
    const offset = flags.offset === undefined ? 0 : Number(flags.offset)
    if (flags.limit === true || !Number.isSafeInteger(limit) || limit < 1 || limit > 500 || flags.offset === true || !Number.isSafeInteger(offset) || offset < 0) throw new Error('View limit must be 1–500 and offset a nonnegative integer.')
    const id = sub === 'view' ? positional[0] : views[sub]
    if (id !== undefined && !/^[a-zA-Z0-9_-]+$/.test(id)) throw new Error('Invalid view ID.')
    const requestID = flags['request-id']
    if (requestID !== undefined && (id !== 'prompt_construction' || sub !== 'view')) throw new Error('--request-id is only supported by view prompt_construction.')
    if (requestID !== undefined && (typeof requestID !== 'string' || !requestID.trim() || requestID.length > 4096 || requestID.includes('\0'))) throw new Error('--request-id needs an exact request ID up to 4096 characters, without NUL.')
    const options = typeof requestID === 'string' ? ['--option', `request_id=${requestID}`] : []
    const patterns = sub === 'patterns' && flags.json === undefined
    const value = await backend.inspect(sessionID, 'view', [...(id ? [id] : []), ...options, '--limit', String(limit), '--offset', String(offset), patterns ? '--patterns' : '--json-rows'], signal)
    const series = record(value.inline).series
    if (patterns && typeof series === 'string') return patternsText(series)
    return viewResult(value, limit, offset)
  }
  throw new Error(`Unsupported DevEco obs command '${sub}'. Use help for the supported read-only commands.`)
}
