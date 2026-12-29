import { expect, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

test('native charts preserve gaps, zeroes, colors and cell bounds across terminal modes', () => {
  const code = `
    import { testRender } from '@opentui/solid'
    import { TerminalCharts, terminalPalette, chartLabel } from './src/tui-charts.tsx'
    import { SNAPSHOT } from '../hooks/testdata/snapshot.ts'
    const theme = { text: {base:'#ffffff',muted:'#aaaaaa',feedback:{
      error:{base:'#ff0000'},warning:{base:'#ffff00'},success:{base:'#00ff00'},info:{base:'#0000ff'},
    }},hue:{accent:{500:'#ff00ff'}},categorical:[{500:'#0000ff'},{500:'#00ff00'},{500:'#ffff00'},{500:'#ff00ff'}] }
    const source = structuredClone(SNAPSHOT)
    source.context = {...source.context,window:100,window_source:'measured',window_note:null}
    source.series = {
      tokens:{steps:[0,1,2,3,4,5],fresh:[0,1,1000,null,10,1],cache_read:[0,0,2000,null,20,0],cache_write:[0,0,1000,null,1,0],output:[0,0,500,null,5,0]},
      durations:{steps:[0,1,2,3,4,5],seconds:[0,null,1,5,2,10],outliers:[5]},
      context:{turns:[0,1,2,3,4,5],occupancy:[0,10,null,40,30,80],compactions:[2]},
    }
    source.tools.by_tool=[
      {tool:'读取配置🧪\\nnext line',calls:1000,errors:1,unknown:0},
      {tool:'mixed',calls:1000,errors:500,unknown:0},
      {tool:'rare',calls:1000,errors:1,unknown:0},
      {tool:'partial',calls:1000,errors:1,unknown:null},
      {tool:'one',calls:1,errors:0,unknown:0},
    ]
    source.swimlane={total_steps:6,lanes:[{id:'main',label:'开发代理🧪\\nnext line',segments:[{start:0,end:1},{start:4,end:5}]}]}
    source.phases=[{name:'verify fix',start:3,end:5},{name:'understand',start:0,end:2}]
    const before = JSON.stringify(source), results=[]
    const healthy = structuredClone(source)
    healthy.counts.agents=1
    healthy.series={
      tokens:{steps:[0,1],fresh:[1,1],cache_read:[10000,20000],cache_write:[10,10],output:[2,4]},
      durations:{steps:[0,1],seconds:[1,2],outliers:[]},
      context:{turns:[0,1],occupancy:[10,20],compactions:[]},
    }
    healthy.swimlane={total_steps:2,lanes:[]}
    for (const mode of ['color','no-color','dumb']) {
      delete process.env.NO_COLOR
      process.env.TERM=mode==='dumb'?'dumb':'xterm-256color'
      if(mode==='no-color')process.env.NO_COLOR='1'
      const palette=terminalPalette(theme)
      for (const width of [32,60]) for(const chart of ['overview','tools','agents','context','healthy']) {
        const view=await testRender(()=> <TerminalCharts snapshot={chart==='healthy'?healthy:source} width={width} palette={palette} mode={chart==='healthy'?'overview':chart}/>,{width,height:80,screenMode:'alternate-screen',consoleMode:'disabled'})
        try {
          await view.renderOnce();await view.flush()
          const overflow=[]
          function walk(node){if(Number.isFinite(node.x)&&Number.isFinite(node.width)&&node.x+node.width>width)overflow.push(node.id);for(const child of node.getChildren?.()??[])walk(child)}
          walk(view.renderer.root)
          results.push({mode,width,chart,frame:view.captureCharFrame(),overflow,colors:[...new Set(view.captureSpans().lines.flatMap(line=>line.spans.filter(span=>span.text.trim()).map(span=>span.fg.toInts().join(','))))]})
        }finally{await view.dispose()}
      }
    }
    if(JSON.stringify(source)!==before)throw new Error('Chart rendering mutated source')
    for(const width of [1,2,4,8,12])if(Bun.stringWidth(chartLabel('开发代理🧪\\nline',width))>width)throw new Error('Wide label overflow')
    console.log(JSON.stringify(results))
  `
  const output = execFileSync(process.execPath,['--preload','@opentui/solid/preload','--eval',code],{
    cwd:fileURLToPath(new URL('..',import.meta.url)),encoding:'utf8',timeout:30_000,
  })
  const frames = JSON.parse(output) as {mode:string;width:number;chart:string;frame:string;overflow:string[];colors:string[]}[]
  expect(frames).toHaveLength(30)
  for(const item of frames) {
    expect(item.overflow).toEqual([])
    expect(item.frame).not.toContain('\u001b')
    if(item.mode!=='color')expect(item.colors).toEqual(['255,255,255,255'])
    if(item.chart==='overview') {
      expect(item.frame).toContain('Tokens / step')
      expect(item.frame).toContain('Step time')
      expect(item.frame.replace(/\s/g,'')).toContain('Steptimeexcludesrecordedsubagentwaits.SeeTimelineforfullduration.')
      expect(item.frame).toMatch(/Flags +[—-] +!/)
      expect(item.frame).not.toMatch(/Seconds[^\n]*[?—]/)
      expect(item.frame).toContain(item.mode === 'dumb' ? '- incomplete' : '— incomplete')
      expect(item.frame).toContain('_')
      expect(item.frame.replace(/\s/g,'')).toContain('Outliersteps:5')
      expect(item.frame).toContain('C')
      expect(item.frame.replace(/\s/g,'').match(/Latestphase:verifyfix/g)).toHaveLength(1)
      if(item.mode==='color')expect(item.colors).toContain('0,0,255,255')
    }
    if(item.chart==='tools') {
      if (item.width >= 48) {
        expect(item.frame).toContain('Calls  Failed  Unknown')
        expect(item.frame).toMatch(/mixed[^\n]+ +1k +500 +0/)
        expect(item.frame).toMatch(/partial[^\n]+ +1k +1 +—/)
        expect(item.frame).toMatch(/one[^\n]+ +1 +0 +0/)
      } else expect(item.frame).toMatch(/\b1 call\b/)
      expect(item.frame).not.toMatch(/\b0 failed\b/)
      expect(item.frame).not.toMatch(/\b0 unknown\b/)
      expect(item.frame).toMatch(item.mode === 'dumb' ? /mixed +#+=+x\s/ : /mixed +━+─+×\s/)
      expect(item.frame).toMatch(item.mode === 'dumb' ? /rare +#+x\s/ : /rare +━+×\s/)
      expect(item.frame).toMatch(item.mode === 'dumb' ? /partial +x-+/ : /partial +×—+/)
    }
    if(item.chart==='healthy'){
      expect(item.frame).not.toMatch(/Flags|incomplete|compaction|outlier|subagent waits|_ zero|\?/)
      expect(item.frame).toContain('shared scale')
      expect(item.frame).toMatch(item.mode === 'dumb' ? /Fresh +\.\. +1\b/ : /Fresh +▁▁ +1\b/)
      expect(item.frame).toMatch(item.mode === 'dumb' ? /Cache read +=@ +20k\b/ : /Cache read +▄█ +20k\b/)
      expect(item.frame).toMatch(item.mode === 'dumb' ? /Cache write +\.\. +10\b/ : /Cache write +▁▁ +10\b/)
      expect(item.frame).toMatch(item.mode === 'dumb' ? /Output +\.\. +4\b/ : /Output +▁▁ +4\b/)
      expect(item.frame).toMatch(item.mode === 'dumb' ? /Seconds +=@ +2\.0s/ : /Seconds +▄█ +2\.0s/)
      expect(item.frame).toMatch(item.mode === 'dumb' ? /% window +\.: +20%/ : /% window +▁▂ +20%/)
    }
    if(!['overview','healthy'].includes(item.chart))expect(item.frame).not.toContain('Latest phase:')
    if(item.chart==='agents'){
      expect(item.frame.replace(/\s/g,'')).toContain('work-stepactivity')
      expect(item.frame.replace(/\s/g,'').split('/obsviewagent_swimlane')).toHaveLength(2)
    }
    if(item.mode==='dumb')expect(item.frame).not.toMatch(/[█▁▂▃▄▅▆▇━]/)
  }
})

test('compact Overview keeps all six traces aligned with their peaks in one viewport', () => {
  const code = `
    import { testRender } from '@opentui/solid'
    import { TerminalCharts, terminalPalette } from './src/tui-charts.tsx'
    import { SNAPSHOT } from '../hooks/testdata/snapshot.ts'
    process.env.TERM='xterm-256color'
    process.env.NO_COLOR='1'
    const palette = terminalPalette({text:{base:'#ffffff'}})
    const snapshot = structuredClone(SNAPSHOT)
    snapshot.counts.agents = 1
    snapshot.timeline = []
    snapshot.phases = []
    snapshot.context = {...snapshot.context, window:100, window_note:'Additional context note'}
    const steps = Array.from({length:200}, (_,i) => i)
    const fill = value => steps.map(() => value)
    snapshot.series = {
      tokens:{steps, fresh:fill(200), cache_read:fill(180000), cache_write:fill(1000), output:fill(45000)},
      durations:{steps, seconds:fill(352.4), outliers:[]},
      context:{turns:steps, occupancy:fill(12), compactions:[]},
    }
    snapshot.swimlane = {total_steps:steps.length, lanes:[]}
    const results = []
    for (const width of [23,24,32,56,72]) for (const mode of ['overview','context']) {
      snapshot.series.durations.outliers = width === 56 ? [20] : []
      snapshot.series.context.compactions = width === 56 ? [150] : []
      const view = await testRender(() => <TerminalCharts snapshot={snapshot} width={width} palette={palette} mode={mode} compact/>, {width, height:40, screenMode:'alternate-screen', consoleMode:'disabled'})
      try {
        await view.renderOnce(); await view.flush()
        results.push({width, mode, frame:view.captureCharFrame().trimEnd()})
      } finally { await view.dispose() }
    }
    console.log(JSON.stringify(results))
  `
  const output = execFileSync(process.execPath, ['--preload', '@opentui/solid/preload', '--eval', code], {
    cwd:fileURLToPath(new URL('..', import.meta.url)), encoding:'utf8', timeout:10_000,
  })
  for (const {width, mode, frame} of JSON.parse(output) as {width:number; mode:string; frame:string}[]) {
    const left = Math.min(12, Math.floor(width * 0.4))
    const peaks = width >= 24 && mode === 'overview'
    const cells = Math.min(48, width - left - (peaks ? 7 : 0))
    if (!peaks) {
      expect(frame).toContain('▁'.repeat(cells))
      expect(frame.replace(/\s/g, '')).toContain('Additionalcontextnote')
      continue
    }
    expect(frame).not.toContain('Additional context note')
    expect(frame).toContain('peak')
    if (width === 56) {
      expect(frame).toMatch(/Outlier +!/)
      expect(frame).toMatch(/Compaction +C/)
      expect(frame).toContain('Outlier steps: 20')
      expect(frame.split('\n')).toHaveLength(11)
    } else expect(frame.split('\n').length).toBeLessThanOrEqual(width < 32 ? 10 : 8)
    const rows = frame.split('\n').filter(line => /[▁-█]/.test(line))
    expect(rows.map(line => line.slice(left).trimEnd())).toEqual([
      '▁'.repeat(cells) + ' 200', '█'.repeat(cells) + ' 180k',
      '▁'.repeat(cells) + ' 1k', '▂'.repeat(cells) + ' 45k',
      '█'.repeat(cells) + ' 5m52s', '▁'.repeat(cells) + ' 12%',
    ])
  }
})

test('native dark and light palettes keep chart legends readable without inventing colors', () => {
  const code = `
    import { RGBA } from '@opentui/core'
    import { terminalPalette } from './src/tui-charts.tsx'
    // The dark 500 shades reproduce colors captured from the native 256-color
    // terminal. Other candidates remain supplied by the theme's public ramps.
    const rgb = value => RGBA.fromHex(value)
    const blue = {400:rgb('#5fafaf'),500:rgb('#005f87')}
    const purple = {400:rgb('#afafd7'),500:rgb('#5f5f87')}
    const make = light => ({background:{base:rgb(light?'#ffffff':'#121212')},
      text:{base:rgb(light?'#121212':'#eeeeee'),muted:rgb('#7f7f7f'),feedback:{
        info:{base:rgb('#5fafaf')},success:{base:rgb('#87d787')},warning:{base:rgb('#ffaf5f')},error:{base:rgb('#d75f87')},
      }},hue:{accent:purple},categorical:[blue,purple]})
    const lum = color => color.toInts().slice(0,3).map(c=>c/255).map(c=>c<=0.04045?c/12.92:((c+0.055)/1.055)**2.4).reduce((sum,c,index)=>sum+c*[0.2126,0.7152,0.0722][index],0)
    const contrast = (color,bg) => (Math.max(lum(color),lum(bg))+0.05)/(Math.min(lum(color),lum(bg))+0.05)
    delete process.env.NO_COLOR;process.env.TERM='xterm-256color'
    const results=[]
    for(const light of [false,true]) {
      const theme=make(light),before=JSON.stringify(theme),palette=terminalPalette(theme)
      const colors=[palette.category(0),palette.category(1),palette.tone('agent'),palette.tone('info'),palette.tone('success'),palette.tone('warning'),palette.tone('danger'),palette.muted]
      const allowed=[theme.text.base,theme.text.muted,...Object.values(theme.text.feedback).map(item=>item.base),...Object.values(blue),...Object.values(purple)]
      results.push({light,ratios:colors.map(color=>contrast(color,theme.background.base)),allFromTheme:colors.every(color=>allowed.includes(color)),unchanged:JSON.stringify(theme)===before,blue:palette.category(0).toInts()})
    }
    const noCandidate=make(false);noCandidate.categorical=[{500:rgb('#121212')}]
    results.push({fallback:terminalPalette(noCandidate).category(0)===noCandidate.text.base})
    const transparent=make(false);transparent.background.base=RGBA.fromInts(18,18,18,0)
    results.push({unknownBackgroundPreserved:terminalPalette(transparent).category(0)===blue[500]})
    const day=make(true)
    day.hue.orange={500:rgb('#e8c7ad'),900:rgb('#2e241b')}
    day.text.feedback.warning.base=rgb('#d68c27')
    const warning=terminalPalette(day).tone('warning')
    const amber=typeof warning==='string'?rgb(warning):warning
    if(contrast(amber,day.background.base)<4.5 || amber.r<=amber.g || amber.g<=amber.b || amber.r<0.45)throw new Error('Expected accessible amber warning')
    for(const mode of ['no-color','dumb']) {
      delete process.env.NO_COLOR;process.env.TERM=mode==='dumb'?'dumb':'xterm-256color'
      if(mode==='no-color')process.env.NO_COLOR='1'
      const theme=make(false),palette=terminalPalette(theme)
      results.push({mode,baseOnly:[palette.category(0),palette.tone('agent'),palette.tone('danger'),palette.muted].every(color=>color===theme.text.base)})
    }
    console.log(JSON.stringify(results))
  `
  const output = execFileSync(process.execPath, ['--preload', '@opentui/solid/preload', '--eval', code], {
    cwd: fileURLToPath(new URL('..', import.meta.url)), encoding: 'utf8', timeout: 10_000,
  })
  const [dark, light, fallback, unknown, noColor, dumb] = JSON.parse(output)
  for (const result of [dark, light]) {
    expect(result.allFromTheme).toBe(true)
    expect(result.unchanged).toBe(true)
    for (const ratio of result.ratios) expect(ratio).toBeGreaterThanOrEqual(4.5)
    for (const ratio of result.ratios.slice(0, 3)) expect(ratio).toBeGreaterThanOrEqual(7)
  }
  expect(dark.blue).toEqual([95, 175, 175, 255])
  expect(light.blue).toEqual([0, 95, 135, 255])
  expect(fallback.fallback).toBe(true)
  expect(unknown.unknownBackgroundPreserved).toBe(true)
  expect(noColor.baseOnly).toBe(true)
  expect(dumb.baseOnly).toBe(true)
})
