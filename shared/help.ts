/** Keep the first screen short. Topic pages and the full index use the same command forms. */
type Host = 'claude' | 'pi' | 'opencode1' | 'opencode2' | 'opencode2-desktop' | 'opencode2-rune'
const names = {
  claude: 'Claude Code',
  pi: 'Pi',
  opencode1: 'OpenCode 1 terminal',
  opencode2: 'OpenCode 2',
  'opencode2-desktop': 'OpenCode Desktop',
  'opencode2-rune': 'OpenCode Desktop',
}
const views = ['issues', 'health', 'patterns', 'agents', 'context', 'timeline', 'view']
const selectable = [...views, 'overview', 'pane', 'step', 'brief', 'dashboard', 'json', 'issue_export',
  'bundle', 'compare', 'scorecard', 'analyze', 'fixes', 'label', 'attribution']

function firstScreen(host: Host): string {
  const desktop = host === 'opencode2-desktop'
  const rune = host === 'opencode2-rune'
  return [
    'TrajViz for ' + names[host],
    'Start here:',
    '  /obs                 Open the seven tabs',
    '  /obs issues          Review findings and fixes',
    '  /obs step N          Inspect a cited step',
    '  /obs dashboard       Open the browser dashboard',
    '',
    'In the pane',
    ...(rune ? [
      '  Click tabs 1–7 to switch views · Refresh, Watch, Dashboard, Last result',
      '  Expand Health on Overview · click Details, step, Ask AI, or Preview fix',
      '  Use the command field at the bottom to run any /obs command',
    ] : desktop ? [
      '  1–7 or Tab/Shift+Tab switch tabs · r refresh · w watch · d dashboard',
      '  f expand · 0 return to live · Esc prompt · x close',
      '  3 Issues · Details, step, Ask AI, Preview fix · 7 Timeline · e errors',
    ] : [
      '  1–7 tabs · j/k scroll or select · ? shortcuts for this tab',
      '  r refresh · w watch · d dashboard · f expand · x close',
      host === 'opencode1' ? '  3 issues · a review guide · i ask AI · 7 timeline · e errors only'
        : '  3 issues · a preview · i ask AI · 7 timeline · e errors only',
    ]),
    '',
    'More commands',
    '  /obs language        简体中文 / English',
    '  /obs view            Browse all 37 views',
    '  /obs sessions        Find a saved session',
    '  /obs analyze         Ask AI about this session',
    host === 'opencode1' ? '  /obs issue_export    Save findings and fixes'
      : '  /obs auto_fix        Choose a fix to preview',
    '  /obs doctor          Check setup without installing',
    '  /obs help label      See labeling options',
    '  /obs help <command>  Show usage and options',
    '  /obs help all        List every command',
  ].join('\n')
}

const labelFlags = [
  '  -o PATH, --out PATH       Write labels to this file',
  '  --model MODEL             Choose the labeling model',
  '  --max-steps N             Limit the number of steps',
  '  --assistant-only          Skip user steps',
  '  --taxonomy PATH           Load a custom taxonomy',
  '  --user-phase TAG          Set the phase for user steps',
  '  --user-action TAG         Set the action for user steps',
  '  --max-content-chars N     Limit input characters per step',
  '  --max-tokens N            Limit output tokens per call',
  '  --delay SEC               Wait between requests',
  '  --temperature N           Override sampling temperature',
]
const selection = ['  --session ID|PREFIX|PATH  Select a saved session or capture',
  '  --session-id ID           Select a session inside a capture']
const paging = '  --limit 1–500  --offset N  --json'

function catalog(host: Host): Record<string, string[]> {
  const claude = host === 'claude', v1 = host === 'opencode1', pi = host === 'pi'
  return {
    Session: [
      pi ? 'overview                   Pin a summary above the editor' : 'overview                   Show a session summary',
      v1 ? 'pane                       Pin live metrics in the sidebar' : 'pane                       Open the live pane',
      pi ? 'pane close                 Close the pane and unpin the summary' : 'pane close                 Close the live pane',
      'sessions [1–500]           List recent sessions in this project',
      'sessions --session PATH    List session IDs in a capture',
      ...(claude ? [] : ['last                       Reopen the previous result', 'brief                      Summarize the session']),
    ],
    Diagnostics: [
      'issues                     Ranked findings and suggestions',
      'health                     Session health',
      'patterns                   Ranked findings with evidence and next steps',
      'agents                     Agent activity',
      'context                    Context usage',
      'timeline                   Workflow steps',
      'step N                     Inspect a step and its tool inputs',
      'view [ID] [key=value]...   List views or inspect one',
      'attribution [--reference-root DIR] [--agent A] [--instance I]',
    ],
    'Export and review': [
      'issue_export [-o FILE.json]  List issue IDs and save suggestions',
      ...(v1 ? [] : [
        'auto_fix [--issue N]       Choose or preview a fix by issue ID',
        'auto_fix --issue N --apply TOKEN   Apply a reviewed preview',
        'auto_fix --retry           Review the original prompt in the fork',
        'auto_fix --finish          Compare results and review cleanup',
        'auto_fix cleanup           Review removing the detached copy',
      ]),
      'json [-o DIR] [--view ID]... [--views-only | --with-trajectory]',
      'bundle [-o PATH]           Save a ZIP of the session',
      'schemas [DIR]              Export view schemas',
      ...(pi ? ['collect pi [output-file|-] [--session ID|PATH]']
        : claude ? [] : ['collect opencode <id|prefix> [PATH|-]']),
      claude ? 'collect <cursor|opencode|codearts> ...' : 'collect <cursor|codearts> ...',
    ],
    Browser: [
      'dashboard [--port N] [--dark] [--inline-plotly]',
      'dashboard --html PATH [--dark]    Save a standalone page',
      'dashboard port [auto|default|N]   Show or change the default port',
      'dashboard stop             Stop the dashboard',
      'converge [--data-root DIR] [--port N]',
      'converge stop              Stop the comparison server',
    ],
    Compare: [
      'compare <session|path> [--anchor-patch P] [--fuzzy-commands] [--reverse]',
      'scorecard B [C…] [--labels a,b] [--reverse|--no-self] [--fuzzy-commands]',
      'converge-cli [--] <arguments>',
      'labels <sidecar> [<other>]  View or compare step labels',
    ],
    Models: [
      'analyze [--new] [question]  Ask AI or start a fresh thread',
      'analyze --once [question]   Leave the saved thread unchanged',
      'fixes [--limit N]           Ask for suggested fixes',
      'label [-o PATH] [--max-steps N]    Classify steps',
      'help label                  Show all labeling options',
    ],
    Setup: [
      'language [en|zh-CN]         Switch interface language · 切换界面语言',
      'setup [--extras all|none|charts,app] [--source S]',
      'doctor                      Check setup without installing packages',
      'watch [on|off]              Refresh live metrics after turns',
      'statusline [on|off]         Show or hide the status line',
      'update --check              Check for an update',
      'update                      Review and confirm a plugin update',
      'enable_telemetry',
      'disable_telemetry',
      'telemetry                   Show destination, queue and delivery',
      'telemetry_destination [URL [--use-launch-token] | default]',
      ...(claude ? [] : ['cancel                      Cancel the running command']),
      'help [command|all]          Open a topic or the command index',
    ],
  }
}

export function commandHelp(host: Host, topic?: string): string {
  if (!topic) return firstScreen(host)
  const groups = catalog(host)
  const modelNote = host === 'opencode1' ? 'Model commands require llm=env and a configured provider.'
    : 'Model requests may incur charges. More than four calls require confirmation.'
  if (topic === 'all') {
    return ['TrajViz for ' + names[host] + ' · /obs <command> [options]',
      ...Object.entries(groups).flatMap(([heading, rows]) => [
        '', heading, ...rows.map(row => '  ' + row),
        ...(heading === 'Session' ? selection : []),
        ...(heading === 'Diagnostics' ? [paging] : []),
        ...(heading === 'Models' ? [modelNote] : []),
      ])].join('\n')
  }
  if (topic === 'auto_fix' && host === 'opencode1') return 'Auto-fix requires OpenCode 2. Use /obs issue_export to review suggestions.'
  const lines = Object.values(groups).flat().filter(row => row.split(' ')[0] === topic)
  if (!lines.length) return 'Choose a topic from /obs help all.'
  const desktop = host === 'opencode2-desktop' || host === 'opencode2-rune'
  const rune = host === 'opencode2-rune'
  const notes: Record<string, string[]> = {
    language: ['Use /obs language to see the current setting.',
      'This changes the agent interface only. The dashboard has its own switch.'],
    analyze: ['Each saved answer shows its turn in this session’s analysis thread.',
      '--reset is an alias for --new. The old thread stays until a reply arrives.',
      'Quote flags or put them after -- to include them in a question.',
      ...(host === 'claude' ? [] : desktop ? ['Use Copy answer or Last result in the panel.'] : ['c copies an answer · l in the pane reopens the last result'])],
    ...(host === 'claude' ? {} : {
      last: [desktop ? 'Choose Last result in the panel to reopen the previous result.' : 'Press l in the pane to reopen the last result.'],
      fixes: [desktop ? 'Use Copy fixes or Last result in the panel.' : 'c copies suggestions · l in the pane reopens the last result'],
    }),
    compare: ['The named session is the reference. Use --reverse for the current session.'],
    scorecard: ['The first named session is the baseline. Use --reverse for the current one.',
      '--labels names the current session first, then the named sessions in order.',
      'With --no-self, list at least two saved sessions and label only those runs.',
      'Example', '  /obs scorecard abc def --labels current,baseline,experiment'],
    sessions: ['Inspect a saved run once with /obs issues --session ID.',
      ...(host === 'claude' ? ['Pin only the pane with /obs pane --session ID. Press 0 to return to live.']
        : rune ? ['Click a session card to open it. Choose Back to live to leave a saved pane.']
        : desktop ? ['Choose Back to live or press 0 to leave a saved pane.']
        : host === 'opencode2' ? ['Use Back to live or press 0 to leave a saved pane.'] : [])],
    view: ['Example', '  /obs view tool_usage --limit 10'],
    patterns: ['Tab 4 highlights repeated behavior and unusual resource use.',
      'Inspect a cited step with /obs step <number>.',
      'Use /obs view hotspots for the original table.',
      'Use /obs patterns --json for raw hotspots.'],
    timeline: ['Tab 7 shows recent steps newest first. Press e to toggle errors only.',
      'Press t on Timeline to browse all steps in order, including user prompts.',
      ...(host === 'claude' ? ['Use o (older) and n (newer) to page through steps.'] : host === 'pi'
        ? ['Press g to inspect a step by number.'] : desktop
        ? ['Run /obs timeline for paged steps or click a step row.'] : []),
      'Use /obs step N for any recorded step.'],
    statusline: ['The first snapshot enables the live summary unless you opt out.',
      'Errors are counted across the session. Alerts highlight the latest turn',
      'and context above 80%. A ~ marks estimated cost.'],
    pane: desktop ? [
      '1–7 or Tab/Shift+Tab switch tabs · r refresh · w watch · d dashboard',
      'f expand · l last · c cancel · / command · ? help · 0 live',
      'Esc focus prompt · x close · shortcuts pause in the command field',
      'Overview · Expand Health · 7 Timeline · e errors only',
      '3 Issues · open Details to inspect a step, Ask AI or Preview fix',
      'On the top or open issue, e inspects the step, i asks AI, a previews a fix.',
      'Overview · t slowest step · u most tokens · q data quality',
      'v full Tools or Agents view · t full Timeline',
      'Run commands or switch tabs from the command field at the bottom.',
    ] : ['1–7 or Tab/Shift+Tab switch tabs · r refresh · w watch · d dashboard',
      'j/k or ↑/↓ scroll · PgUp/PgDn page · Home/End jump to either end',
      'f expand · 0 return to live · Esc return to prompt · x close',
      ...(host === 'pi' ? ['z hide or show controls'] : []),
      'Overview activity · t inspect slowest step · u inspect peak token use',
      'v full Tools or Agents view · t full Timeline',
      'Issues and Patterns · [ or ] change cited step · e inspect · b back',
      '7 Timeline · e errors only',
      ...(host === 'claude' ? ['Pin a saved session with --session ID. Press 0 to return to live.',
        'The status line and obs tool always follow the live session.'] : []),
      ...(host === 'claude' ? ['In fullscreen use 1–7. Tab moves focus between controls.',
        'o/n recent timeline pages · b/n result pages · c copy result or URL']
        : ['l last result · b/n page results · c copy a result or URL']),
      '3 Issues · j/k select · e evidence · i ask AI · a ' + (host === 'opencode1' ? 'review guide' : 'preview fix')],
    step: ['Steps start at 0. Use the number shown in Issues or Timeline.'],
    auto_fix: ['Use the issue ID marked [auto-fix] in /obs issues. Step numbers differ.',
      '/obs auto_fix #3 and /obs auto_fix 3 both mean /obs auto_fix --issue 3.',
      'Without an ID, you can choose when several fixes are available.',
      'Applying requires a clean Git checkout and confirmation.',
      'Resume the fork using the displayed command. Review and repeat the prompt.',
      'Use --finish in the fork to review the verdict and promotion steps.',
      'Run cleanup in the fork for the command to use in the original session.',
      'Cleanup requires a second confirmation. The original stays unchanged.'],
    label: [
      ...labelFlags,
      ...(host === 'claude' ? ['Use llm=env for --temperature or a nonzero --delay.']
        : host === 'opencode2' || desktop ? ['--max-tokens and --temperature require llm=env.'] : []),
    ],
    doctor: ['Core checks the installed runtime. Optional features can be off.',
      'Use /obs setup if the runtime needs installation or repair.'],
    update: ['Use --check to compare versions without changing the installation.',
      ...(host === 'claude' ? ['In the terminal, press y to approve or Esc to cancel.',
        'If Obs changes, Claude Code reloads all plugins when idle.'] : [])],
    telemetry: ['The default collector is local at 127.0.0.1:8765.',
      'Run /obs telemetry_destination for the URL.',
      'Run /obs disable_telemetry to stop recording and pause uploads.'],
    telemetry_destination: ['Use HTTPS for remote collectors or HTTP for loopback.'],
    setup: ['The first analysis installs the private runtime automatically.'],
  }
  return [...lines.map(line => '/obs ' + line), ...(notes[topic] ?? []),
    ...(views.includes(topic) ? [paging] : []),
    ...(selectable.includes(topic) ? selection : []),
    ...(['label', 'analyze', 'fixes'].includes(topic) ? [modelNote] : []),
  ].join('\n')
}
