import { expect, test } from 'claude-code/testing'
import { SUBCOMMANDS, autoFixArgs, autoFixError, obsCompletions, analyzeSelection, argvValue, parseArgs, quoteOption, selectionError, suggest, tokenize, valueArgv } from './lib/args'
import { commandFeature } from './lib/telemetry'

test('plugin update administration is excluded from usage events', () => {
  expect(commandFeature(parseArgs('update'))).toBeUndefined()
  expect(commandFeature(parseArgs('update --check'))).toBeUndefined()
})

test('parseArgs splits sub, flags, k=v and passthrough', async () => {
  expect(parseArgs('view tool_usage agent=main --limit 10 --json -- --x')).toEqual({
    sub: 'view',
    positional: ['tool_usage', 'agent=main'],
    flags: { limit: '10', json: true },
    passthrough: ['--x'],
  })
  expect(parseArgs('').sub).toBe('overview')
  expect(parseArgs('--session abc').sub).toBe('overview')
  expect(parseArgs('--session abc').flags).toEqual({ session: 'abc' })
  expect(parseArgs('json --with-trajectory -o out').flags).toEqual({ 'with-trajectory': true, o: 'out' })
  expect(parseArgs('json --view steps --view tools').flags).toEqual({ view: 'tools' })
  expect(parseArgs('view --json steps')).toEqual({ sub: 'view', positional: ['steps'], flags: { json: true }, passthrough: [] })
  expect(parseArgs('scorecard --no-self def --fuzzy-commands ghi').positional).toEqual(['def', 'ghi'])
  expect(parseArgs('label --assistant-only --max-steps 2').flags).toEqual({ 'assistant-only': true, 'max-steps': '2' })
  expect(parseArgs('update --check extra')).toEqual({ sub: 'update', positional: ['extra'], flags: { check: true }, passthrough: [] })
  expect(tokenize(`analyze "why so slow?" it's`)).toEqual(['analyze', 'why so slow?', 'its'])
  expect(tokenize(`a 'b c' d\\ e`)).toEqual(['a', 'b c', 'd e'])
  expect(suggest('isues')).toBe('issues')
  expect(suggest('zzzzzz')).toBeUndefined()
})

test('typeahead only completes an unfinished Obs command or topic, without replacing arguments', () => {
  const complete = (text: string) => obsCompletions(text, text.lastIndexOf(' ') + 1, text.length)
  expect(complete('/obs dash')).toEqual(['dashboard'])
  expect(complete('/obs help au')).toEqual(['auto_fix'])
  expect(complete('/obs help al')).toEqual(['all'])
  for (const draft of ['/obs help', '/obs label', '/obs analyze dash', 'other /obs dash', '/obs --help', '/obs help view']) {
    expect(complete(draft)).toEqual([])
  }
  expect(obsCompletions('/obs dashboard', 5, 8)).toEqual([])
})

test('analysis modes respect quoted questions and an explicit end of options', () => {
  expect(analyzeSelection('analyze --new --session other why?')).toEqual({ fresh: true, question: 'why?', session: 'other' })
  expect(analyzeSelection('analyze --once -- why --new?')).toEqual({ once: true, question: 'why --new?', session: undefined })
  expect(analyzeSelection('analyze "why --new and --once here?"').fresh).toBeUndefined()
  expect(analyzeSelection('analyze -- --once --new').question).toBe('--once --new')
  expect(selectionError({}, 'analyze --once --new')).toContain('Choose')
})

test('analysis selection preserves apostrophes, quoted questions and literal flag text after --', () => {
  expect(analyzeSelection(`analyze what's slow --session "/capture folder/manifest.json" --session-id "user's A"`)).toEqual({
    question: "what's slow", session: '/capture folder/manifest.json', captureSessionId: "user's A",
  })
  expect(analyzeSelection('analyze --session capture --session-id A -- Why did --session-id fail?')).toEqual({
    question: 'Why did --session-id fail?', session: 'capture', captureSessionId: 'A',
  })
  const literal = 'analyze -- Why did --session-id and --model fail?'
  expect(analyzeSelection(literal)).toEqual({ question: 'Why did --session-id and --model fail?', session: undefined })
  expect(selectionError(parseArgs(literal).flags, literal)).toBeUndefined()
  expect(analyzeSelection('analyze "Why did --session-id fail?" --session capture')).toEqual({
    question: '"Why did --session-id fail?"', session: 'capture',
  })
})

test('action arguments roundtrip exact captured IDs including real whitespace and quotes', () => {
  for (const id of ['A\nB', 'A\tB', 'A"B', 'A\\B', "user's A", '用户 A', '-A', '--A\nB']) {
    expect(parseArgs(`dashboard --session source ${quoteOption('session-id', id)}`).flags['session-id']).toBe(id)
    expect(argvValue(valueArgv('session-id', id), 'session-id')).toBe(id)
    expect(analyzeSelection(`analyze What's missing --session source ${quoteOption('session-id', id)}`).captureSessionId).toBe(id)
  }
  expect(valueArgv('session-id', '-A')).toEqual(['--session-id=-A'])
})

test('/obs help fits one screen and all commands have topic pages', async ($, on) => {
  on('command.register', () => ({ value: { command: 'obs' } }))
  on('tool.register', () => ({ value: { tool: 'mcp__trajviz-obs__obs' } }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  await $.session.start({ cwd: '/p', surface: 'terminal', isInteractive: true })
  const out = await $.command.run({
    command: 'obs',
    args: 'help',
    origin: { kind: 'composer' },
    presentation: { isFullscreen: false, columns: 80 },
  } as never)
  const full = await $.command.run({ command: 'obs', args: 'help all' } as never)
  expect(out.text!.split('\n').length).toBeLessThanOrEqual(22)
  expect(out.text).toContain('/obs help all')
  for (const group of ['Diagnostics', 'Export', 'Browser', 'Compare', 'Models', 'Setup']) expect(full.text).toContain(group)
  const lines = full.text!.split('\n')
  expect(Math.max(...lines.map(line => line.length))).toBeLessThanOrEqual(80)
  expect(out.text).toContain('Start here:')
  expect(out.text).toContain('/obs help label')
  expect(out.text).not.toContain('--taxonomy')
  const first = lines.map(line => line.trim().replace(/^\/obs /, '').split(' ')[0])
  for (const sub of [...SUBCOMMANDS, 'enable_telemetry', 'disable_telemetry']) {
    expect(first).toContain(sub)
    const topic = await $.command.run({ command: 'obs', args: 'help ' + sub } as never)
    expect(topic.text).toContain('/obs ' + sub)
    expect(Math.max(...topic.text!.split('\n').map(line => line.length))).toBeLessThanOrEqual(80)
  }
  const label = await $.command.run({ command: 'obs', args: 'help label' } as never)
  expect(label.text).toContain('--taxonomy PATH')
  expect(label.text).toContain('--temperature N')
  expect(label.text).toContain('llm=env')
  expect(label.text).toContain('--max-content-chars N')
  expect(Math.max(...label.text!.split('\n').map(line => line.length))).toBeLessThanOrEqual(80)
  expect((await $.command.run({ command: 'obs', args: 'label --temp' } as never)).text).toContain('/obs help label')
  expect((await $.command.run({ command: 'obs', args: 'isues' } as never)).text).toContain("Did you mean 'issues'")
  expect((await $.command.run({ command: 'obs', args: 'isues' } as never)).text).toBe(
    "Unknown subcommand 'isues'. Did you mean 'issues'? /obs help all lists everything.",
  )
  expect((await $.command.run({ command: 'obs', args: 'qqqq' } as never)).text).toBe(
    "Unknown subcommand 'qqqq'. /obs help all lists everything.",
  )
  expect((await $.command.run({ command: 'obs', args: 'dashboard --offlne' } as never)).text).toBe("Unknown option '--offlne' for /obs dashboard. /obs help dashboard lists the supported options.")
  expect((await $.command.run({ command: 'obs', args: 'json --with-trajectory=false' } as never)).text).toBe('--with-trajectory does not take a value.')
  expect(out.text).not.toContain('report [')
  expect((await $.command.run({ command: 'obs', args: 'report' } as never)).text).toContain('/obs dashboard --html PATH')
})

test('extra arguments and unsupported session selectors fail before any external work', async ($, on) => {
  on('command.register', () => ({ value: { command: 'obs' } }))
  on('tool.register', () => ({ value: { tool: 'mcp__trajviz-obs__obs' } }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  await $.session.start({ cwd: '/p', surface: 'terminal', isInteractive: true })
  for (const args of ['overview extra', 'help extra', 'help label extra', 'doctor extra', 'telemetry extra', 'setup extra', 'json extra', 'bundle extra', 'fixes extra', 'label extra', 'attribution extra', 'issues extra', 'health extra', 'patterns extra', 'agents extra', 'context extra', 'timeline extra', 'pane unknown', 'pane close extra', 'schemas first second', 'view steps junk', 'json -- ignored']) {
    const result = await $.command.run({ command: 'obs', args } as never)
    expect(result.text).toContain('Unexpected arguments')
  }
  expect((await $.command.run({ command: 'obs', args: 'overview --session-id A' } as never)).text).toBe('--session-id requires --session <capture path>.')
  expect((await $.command.run({ command: 'obs', args: 'overview --session x --session-id' } as never)).text).toBe('--session-id needs an exact session id inside the capture.')
  for (const sub of ['help', 'doctor', 'telemetry', 'setup', 'schemas', 'converge', 'labels', 'watch', 'statusline']) {
    expect((await $.command.run({ command: 'obs', args: `${sub} --session other` } as never)).text).toBe(`--session is not supported by /obs ${sub}.`)
  }
})

test('auto_fix cleanup forwards only a managed copy ID and a separate confirmation', () => {
  const id = 'a'.repeat(24)
  const approval = 'b'.repeat(24)
  for (const suffix of ['', ' ' + id, ' ' + id + ' --confirm ' + approval]) {
    const input = 'auto_fix cleanup' + suffix
    const { flags, positional } = parseArgs(input)
    expect(positional).toEqual([])
    expect(autoFixError(input, flags)).toBeUndefined()
    expect(autoFixArgs(flags)).toEqual(['--cleanup', ...(suffix ? suffix.trim().split(' ') : ['current'])])
  }
  for (const extra of [
    'cleanup ../project', 'cleanup ' + id + ' extra', 'cleanup --confirm ' + approval,
    'cleanup ' + id + ' --confirm', 'cleanup ' + id + ' --confirm wrong',
    'cleanup ' + id + ' --confirm ' + approval + ' --confirm ' + approval,
    'cleanup --apply ' + approval, 'cleanup --issue 1', 'cleanup --retry', 'cleanup --finish',
    '--confirm ' + approval, '--cleanup ' + id,
  ]) {
    const input = 'auto_fix ' + extra
    expect(autoFixError(input, parseArgs(input).flags)).toContain('cleanup')
  }
})

test('reset is an alias for a new analysis except in quoted or literal text', () => {
  expect(analyzeSelection('analyze --reset Why? --session X')).toEqual(analyzeSelection('analyze --new Why? --session X'))
  expect(analyzeSelection("analyze What's changed? --reset").fresh).toBe(true)
  expect(analyzeSelection('analyze --reset').question).toBeUndefined()
  expect(analyzeSelection(' "analyze" --reset Again?')).toEqual({ fresh: true, session: undefined, question: 'Again?' })
  expect(analyzeSelection('analyze "why --reset here?"').fresh).toBeUndefined()
  expect(analyzeSelection('analyze -- --reset --session X').question).toBe('--reset --session X')
  expect(analyzeSelection('analyze --resetting a step').fresh).toBeUndefined()
  expect(selectionError({}, 'analyze --reset --once')).toContain('--once')
})

test('Chinese help keeps native commands and switches back without changing the help catalog', async ($, on) => {
  on('command.register', () => ({ value: { command: 'obs' } }))
  on('tool.register', () => ({ value: { tool: 'mcp__trajviz-obs__obs' } }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  await $.session.start({ cwd: '/p', surface: 'terminal', isInteractive: true })
  const run = async (args: string) => (await $.command.run({ command: 'obs', args, origin: { kind: 'composer' } } as never)).text!
  const english = await run('help all')
  expect(await run('language zh')).toContain('简体中文')
  expect(await run('language en unexpected')).toContain('用法')
  expect(await run('help')).toContain('快速开始')
  expect(await run('help auto_fix')).toContain('问题编号')
  expect(await run('help timeline')).toContain('/obs step N')
  const chinese = await run('help all')
  expect(chinese).toContain('导出与检查')
  expect(chinese).toContain('language [en|zh-CN]')
  for (const sub of SUBCOMMANDS) expect(chinese).toContain('  ' + sub)
  await run('language en')
  expect(await run('help all')).toBe(english)
})
