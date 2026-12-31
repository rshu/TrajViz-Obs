import { expect, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { terminalCopyAction } from '../src/tui-copy.js'

test('terminal copy only offers completed visible data or reviewed launch commands', () => {
  const url = 'http://127.0.0.1:7860/'
  expect(terminalCopyAction({ args: 'dashboard', text: 'Unavailable', url })?.value).toBe('Unavailable')
  expect(terminalCopyAction({ args: 'issues', text: '⌛', pending: true })).toBeUndefined()
  expect(terminalCopyAction({ args: 'auto_fix --retry', text: 'private' })).toBeUndefined()
  expect(terminalCopyAction({ args: 'auto_fix --issue 1', text: 'pending approval' })).toBeUndefined()
  const launch = "cd '/worktree' && opencode --session ses_fork"
  const action = terminalCopyAction({ args: 'auto_fix --issue 1', text: 'Next: ' + launch,
    data: { applied: true, launch_command: launch } })
  expect(action?.value).toBe(launch)
})

test('native update confirmation keeps its actions visible while long server details scroll', () => {
  const code = `
    import { testRender } from '@opentui/solid'
    import { createStore, produce } from 'solid-js/store'
    import { setup } from './src/tui.tsx'
    const noop=()=>{}, bindings=new Map(), frames=[], notices=[]
    let renderDialog, closeDialog, confirmationLayer, acceptLayer
    const plugin={id:'trajviz-obs',source:{type:'package',target:'trajviz-obs-opencode@latest',version:'controlled',outdated:true},features:{server:true,tui:true},state:{status:'active'}}
    const storage=(_key,{initial})=>{const [value,set]=createStore(initial);return[value,change=>set(produce(change))]}
    const context={
      options:{watch:false,statusline:false},location:{directory:'/a/long/remote/project/'.repeat(12)},storage:{store:storage,memory:storage},
      client:{rpc:()=>({events:{on:()=>noop}}),plugin:{list:async()=>({data:[plugin]}),check:async()=>({data:[plugin]}),update:async()=>{throw new Error('Render must not update a package')}},server:{info:async()=>({version:'2.2.5',urls:['https://controlled.example:4096']})}},
      data:{listen:()=>noop,session:{get:()=>undefined},location:{default:()=>undefined}},theme:{text:{base:'white',muted:'gray'}},
      keymap:{layer:factory=>{
        const layer=factory()
        for(const command of layer.commands??[])if(command.id)bindings.set(command.id,command)
        if(layer.commands?.some(command=>command.id==='trajviz-obs.update.accept'))confirmationLayer=layer
        if(layer.commands?.some(command=>command.bind==='return'))acceptLayer=layer
      }},
      ui:{router:{current:()=>({type:'home'})},panel:{current:()=>undefined,close:noop},slot:()=>noop,toast:{show:toast=>notices.push(toast.message)},dialog:{set:noop,
        show:(render,onClose)=>{const prior=closeDialog;renderDialog=render;closeDialog=onClose;prior?.()},
        clear:()=>{const prior=closeDialog;closeDialog=undefined;prior?.()},
      }},
    }
    const cleanup=setup(context)
    const running=bindings.get('trajviz-obs.command').run('update')
    for(let i=0;i<100&&!confirmationLayer?.enabled();i++)await Bun.sleep(1)
    if(!confirmationLayer?.enabled())throw new Error('No native confirmation opened')
    try{
      for(const width of [32,60,110])for(const height of [18,28]){
        const view=await testRender(()=>renderDialog(),{width,height,screenMode:'alternate-screen',consoleMode:'disabled'})
        try{
          await view.renderOnce();await view.flush()
          await Bun.sleep(2)
          if(!acceptLayer?.enabled()||!acceptLayer.commands.some(c=>c.bind==='y'))throw new Error('Missing Enter/y bindings')
          for(const key of ['n','x','escape'])if(!confirmationLayer.commands.some(c=>c.bind===key))throw new Error('Missing cancellation binding '+key)
          acceptLayer.commands.find(c=>c.bind==='return').run(undefined,{eventType:'repeat',repeated:true})
          if(!confirmationLayer.enabled())throw new Error('Holding Enter triggered an update')
          const first=view.captureCharFrame(),body=view.renderer.root.getChildren()[0],scroll=body.getChildren().find(child=>child.type==='scrollbox'||typeof child.scrollTo==='function')
          if(!scroll)throw new Error('Confirmation details need a scroll area')
          scroll.scrollTo(scroll.scrollHeight);await view.renderOnce();await view.flush()
          frames.push({width,height,first,end:view.captureCharFrame(),priority:confirmationLayer.priority})
        }finally{await view.dispose()}
      }
      const stale=closeDialog
      confirmationLayer.commands.find(c=>c.bind==='x').run()
      await running
      stale()
      if(confirmationLayer.enabled()||notices.length!==1||notices[0]!=='Cancelled — no changes made')throw new Error(JSON.stringify(notices))
    }finally{cleanup();await running}
    console.log(JSON.stringify(frames))
  `
  const cwd = fileURLToPath(new URL('..', import.meta.url))
  const frames = JSON.parse(execFileSync(process.execPath, ['--preload', '@opentui/solid/preload', '--eval', code], { cwd, encoding: 'utf8', timeout: 15_000 })) as { width: number; height: number; first: string; end: string; priority: number }[]
  expect(frames).toHaveLength(6)
  for (const frame of frames) {
    expect(frame.priority).toBeGreaterThan(0)
    expect(frame.first).toContain('Update TrajViz Obs?')
    expect(frame.first).toContain('Enter/y accept')
    expect(frame.first).toContain('Esc/n/x')
    expect(frame.first).toContain('[u Update]'); expect(frame.first).toContain('[x Cancel]')
    expect(frame.end).toContain('[u Update]'); expect(frame.end).toContain('[x Cancel]')
    expect(frame.end).toContain('may interrupt')
    expect(frame.end).toContain('server.')
  }
})

test('a mounted result owns navigation while its pane stays open and focused behind it', () => {
  const code = `
    import { testRender } from '@opentui/solid'
    import { createStore, produce } from 'solid-js/store'
    import { setup } from './src/tui.tsx'
    import { SNAPSHOT } from '../hooks/testdata/snapshot.ts'
    let renderPane, renderDialog, closeDialog, closed=0, sessionID='sid', syncs=0, captures=0
    const noop=()=>{}, layers=[], calls=[], copied=[], notices=[]
    const panel={name:'trajviz-obs',sessionID:'sid',width:76,focused:true,focus:noop,close:()=>closed++,toggleFullscreen:noop}
    const storage=(key,{initial})=>{
      if(key==='ui-v1'){
        initial.snapshots.sid=structuredClone(SNAPSHOT)
        // Two detectors may cite the same step with the same displayed title.
        // Selecting the second must still bind its own approval and citations.
        const [first,second]=initial.snapshots.sid.issues
        second.title=first.title
        second.kind=first.kind
        second.steps[0]=first.steps[0]
        initial.snapshots.sid.issues[1].issue_id=7
        initial.snapshots.sid.issues[1].auto_fix_id=7
      }
      const [state,set]=createStore(initial)
      return [state,change=>set(produce(change))]
    }
    const context={
      renderer:{copyToClipboardOSC52:text=>{copied.push(text);return true}},
      options:{watch:false},storage:{store:storage,memory:storage},theme:{text:{base:'white',muted:'gray'}},
      client:{session:{get:async()=>({id:'sid',location:{directory:'/fixture'}})},message:{list:async()=>{captures++;return {data:[],cursor:{}}}},
        rpc:()=>({events:{on:()=>noop},updateNotice:async()=>({enabled:false}),sync:async()=>{syncs++;return {sessionID:'sid'}},
        resolve:async()=>({path:'/fixture.json',sessionID:'file'}),
        snapshot:async()=>structuredClone(SNAPSHOT),
        run:async input=>{
          calls.push(input.args)
          if(input.args.startsWith('timeline --limit 2')){
            if(!input.prefetchView)throw new Error('Missing view prefetch')
            const offset=input.args.includes('--offset 4')?4:0
            const series=Array.from({length:offset?2:4},(_,i)=>'row-'+(offset+i)).join('\\n')
            return {sessionID:'sid',text:'Workflow\\n'+series,data:{rows_total:6,inline:{series},
              page:{unit:'rows',offset,count:offset?2:4,total:6}}}
          }
          if(input.args==='compare /ref.json')return {text:'| | reference | compared |\\n|---|---|---|\\n| tool calls | 100 | 5 |',data:{path:'compare.json'}}
          if(input.args==='analyze why')return {text:'Analysis · Turn 2\\nTest response',data:{reply:'Test response'}}
          if(input.args==='auto_fix --issue 7')return {sessionID:'sid',text:'Fallback',data:{
            issue:7,token:'a'.repeat(24),preview:'Step 143 · Bash\\n⚠ Attachments require review.\\n+ - Read the relevant lines.'
          }}
          return input.args.includes('--session')?{text:'Result',data:{rows_total:105},sessionID:'file'}:{text:'Detail',sessionID:'sid'}
        }})},
      data:{listen:()=>noop,session:{get:()=>undefined},location:{default:()=>undefined}},
      keymap:{layer:factory=>layers.push(factory())},
      ui:{router:{current:()=>({type:'session',sessionID})},panel:{current:()=>panel,close:noop},
        model:{current:()=>undefined},toast:{show:toast=>notices.push(toast.message)},slot:input=>{if(input.append==='session.panel')renderPane=input.render;return noop},
        dialog:{set:noop,show:(render,onClose)=>{const prior=closeDialog;renderDialog=render;closeDialog=onClose;prior?.()},
          clear:()=>{const prior=closeDialog;renderDialog=closeDialog=undefined;prior?.()}}},
    }
    const active=key=>layers.filter(l=>!l.enabled||l.enabled()).flatMap(l=>l.commands)
      .filter(c=>c.bind===key&&(!c.enabled||c.enabled()))
    const cleanup=setup(context)
    const options={width:80,height:50,screenMode:'alternate-screen',consoleMode:'disabled'}
    const view=await testRender(()=>renderPane(panel),options)
    try{
      const flush=async()=>{await view.renderOnce();await view.flush()}
      await flush()
      const first=view.captureCharFrame()
      if(!first.includes('Focused')||first.includes('tool_success')||!/Tool success +[✓+] 96[.]4%/.test(first))throw new Error(first)
      if(active('t').length!==1||active('u').length!==1)throw new Error('Missing overview peak shortcuts')
      panel.focused=false
      if(active('?').length||active('shift+/').length||active('u').length||active('t').length)throw new Error('Unfocused pane claimed the prompt')
      panel.focused=true
      const clickHint=async label=>{
        const lines=view.captureCharFrame().split('\\n')
        const row=lines.findIndex(line=>line.includes(label))
        if(row<0)throw new Error('Missing '+label)
        await view.mockMouse.click(lines[row].indexOf(label)+1,row)
        await flush()
      }
      await clickHint('? Keys')
      if(view.captureCharFrame().includes('Preview fix'))throw new Error('Manual findings cannot offer a preview')
      await clickHint('Esc / ? Back')
      if(view.captureCharFrame()!==first)throw new Error('Clicking Back lost the overview')
      active('7')[0].run();await flush()
      const timeline=view.captureCharFrame()
      if(active('t').length!==1||active('u').length)throw new Error('Timeline shortcuts conflict with overview peaks')
      if(!timeline.includes('[e Errors only]')||timeline.indexOf('#311')>timeline.indexOf('#306'))throw new Error(timeline)
      active('e')[0].run();await flush()
      const errors=view.captureCharFrame()
      if(!errors.includes('[e Show all]')||!errors.includes('No recorded errors')||errors.includes('#311'))throw new Error(errors)
      active('shift+/')[0].run();await flush()
      const keys=view.captureCharFrame()
      if(!/Keys [·-] Timeline/.test(keys)||!keys.includes('Show all steps')||keys.includes('Ask AI')||keys.includes('No recorded errors'))throw new Error(keys)
      active('shift+?')[0].run();await flush()
      if(view.captureCharFrame()!==errors)throw new Error('Returning from help reset the errors filter')
      active('1')[0].run();await flush()
      if(active('a').length)throw new Error('No preview action for a manual finding')
      active('j')[0].run();await flush()
      if(!/[▸>]1 Main/.test(view.captureCharFrame()))throw new Error('j on Overview must scroll instead of jumping to Issues')
      active('3')[0].run();active('j')[0].run();active('right')[0].run();await flush()
      const second=view.captureCharFrame()
      if(!second.includes('#7 [auto-fix]')||!second.includes('[e Step 143]')||!second.includes('[a Preview fix]')||!second.includes('[i Ask AI]'))throw new Error(second)
      const language=active(undefined).find(c=>c.id==='trajviz-obs.command')
      await language.run('language zh-CN');await flush()
      const chinese=view.captureCharFrame()
      if(!chinese.includes('问题')||!chinese.includes('[e 步骤 143]')||!chinese.includes('[a 预览修复]'))throw new Error(chinese)
      active('?')[0].run();await flush()
      if(!/按键 [·-] 问题/.test(view.captureCharFrame()))throw new Error(view.captureCharFrame())
      active('?')[0].run();await flush()
      await language.run('lang en');await flush()
      if(view.captureCharFrame()!==second||calls.length||syncs||captures)throw new Error('Language switch lost the selected issue or contacted the server')
      notices.length=0
      if(active('/').length)throw new Error('Bare slash belongs to OpenCode')
      active('?')[0].run();await flush()
      active('?')[0].run(undefined,{repeated:true,eventType:'repeat'});await flush()
      const shortcuts=view.captureCharFrame()
      if(!/Keys [·-] Issues/.test(shortcuts)||!shortcuts.includes('Inspect step 143')||!shortcuts.includes('Preview fix')||
        !shortcuts.includes('Esc / ? Back')||shortcuts.includes('Back to live session'))throw new Error(shortcuts)
      for(const key of ['1','tab','a','i','d','e','w','f','r','x'])if(active(key).length)throw new Error('Shortcut leaked: '+key)
      active('j')[0].run();active('escape')[0].run();await flush()
      if(view.captureCharFrame()!==second||closed||calls.length)throw new Error('Guide changed the selected issue, citation or pane')
      for(const key of ['n','escape','native']){
        active('i')[0].run()
        if(!renderDialog||calls.length||active('i').length||active('?').length)throw new Error('AI must wait for confirmation')
        if(key==='native')context.ui.dialog.clear()
        else active(key)[0].run()
        await flush()
        if(renderDialog||calls.length)throw new Error('Declining must not run AI')
        if(notices.length!==1||notices.pop()!=='Cancelled — no changes made')throw new Error('Expected one model decline notice for '+key)
      }
      active('i')[0].run()
      sessionID='another'
      active('r')[0].run()
      await flush()
      if(renderDialog||calls.length||notices.length)throw new Error('Stale model prompt leaked into the next session')
      sessionID='sid'
      active('e')[0].run();await Bun.sleep(5)
      if(calls.at(-1)!=='step 143')throw new Error('Wrong step '+JSON.stringify(calls))
      const stepResult=await testRender(renderDialog,options)
      try {
        await stepResult.renderOnce();await stepResult.flush()
        if(!stepResult.captureCharFrame().includes('[b Back]'))throw new Error(stepResult.captureCharFrame())
        await language.run('language zh-CN')
        await stepResult.renderOnce();await stepResult.flush()
        const translatedStep=stepResult.captureCharFrame()
        if(!translatedStep.includes('[b 返回]')||translatedStep.includes('上一页')||active('b').length!==1)throw new Error(translatedStep)
        await language.run('language en')
        notices.length=0
        const count=calls.length
        active('b')[0].run();await flush()
        if(renderDialog||calls.length!==count||!view.captureCharFrame().includes('[e Step 143]'))throw new Error('Back lost the selected step')
      } finally { await stepResult.dispose() }
      for(const key of ['n','return','y']){
        active('a')[0].run();await Bun.sleep(5)
        if(calls.at(-1)!=='auto_fix --issue 7')throw new Error('Wrong fix '+JSON.stringify(calls))
        const review=await testRender(renderDialog,{...options,width:56,height:24})
        try{
          await review.renderOnce();await review.flush();await Bun.sleep(5)
          const frame=review.captureCharFrame()
          for(const expected of ['Step 143','Attachments require review','+ - Read','[x Cancel]','[y Apply fix]','Enter/y accept','Esc/n/x cancel'])
            if(!frame.includes(expected))throw new Error('Missing '+expected+' in '+frame)
          active('return')[0].run(undefined,{eventType:'repeat',repeated:true})
          if(!active(key).length)throw new Error('A held Enter must not apply the fix')
          active(key)[0].run(undefined,{eventType:'press'})
          await Bun.sleep(5)
          const applies=calls.filter(args=>args.includes('--apply'))
          if(applies.length!==['n','return','y'].indexOf(key))throw new Error('Unsafe fix approval '+JSON.stringify(calls))
          if(key==='n'?(notices.length!==1||notices.pop()!=='Cancelled — no changes made'):notices.length)throw new Error('Wrong fix feedback '+JSON.stringify(notices))
        }finally{await review.dispose()}
        context.ui.dialog.clear()
      }
      active('1')[0].run();await flush()
      if(!view.captureCharFrame().includes('Issue 1/3'))throw new Error('Overview must lead with the top issue')
      for (const [key,expected] of [['t','step 233'],['u','step 209']]) {
        active(key)[0].run()
        await Bun.sleep(20)
        if (calls.at(-1)!==expected) throw new Error('Wrong peak target: '+calls.at(-1))
        context.ui.dialog.clear()
        await flush()
      }
      await layers.flatMap(l=>l.commands).find(c=>c.id==='trajviz-obs.command').run('timeline --session /fixture.json')
      const modal=await testRender(renderDialog,options)
      try{
        await modal.renderOnce();await modal.flush()
        for(const key of ['x','j','k','down','up','pagedown','pageup','home','end'])if(active(key).length!==1)throw new Error('Duplicate key: '+key)
        if(active('n').length!==1||active('b').length||active('d').length)throw new Error('Wrong page bindings')
        active('x')[0].run()
        if(renderDialog)throw new Error('Modal did not close')
      }finally{await modal.dispose()}
      await flush()
      if(closed||active('x')[0]?.title!=='Close pane'||active('n').length)throw new Error('Pane focus was lost')
      if(!view.captureCharFrame().includes('Current session'))throw new Error('A one-off inspection switched the pane')
      const before=[calls.length,syncs,captures]
      await layers.flatMap(l=>l.commands).find(c=>c.id==='trajviz-obs.command').run('timeline --limit 2')
      const pager=await testRender(renderDialog,options)
      try{
        for(const [key,row] of [['',0],['n',2],['b',0],['n',2]]){
          if(key)await active(key)[0].run()
          await pager.renderOnce();await pager.flush()
          const frame=pager.captureCharFrame()
          if(!frame.includes('row-'+row)||frame.includes('row-'+(2-row))||!frame.includes('Rows '+(row+1)+'–'+(row+2)+' of 6'))throw new Error(frame)
        }
        await language.run('language zh-CN')
        await pager.renderOnce();await pager.flush()
        const translated=pager.captureCharFrame()
        for(const label of ['第 3–4 行 · 共 6 行','[b 上一页]','[n 下一页]','[c 复制]','[x 关闭]','滚动 · Esc 关闭'])
          if(!translated.includes(label))throw new Error(translated)
        if(translated.includes('[b 返回]')||active('b').length!==1)throw new Error('Ambiguous Back action')
        await language.run('language en')
        if(calls.length!==before[0]+1||syncs!==before[1]+1||captures!==before[2]+1)throw new Error('Repeated capture, sync, or run')
        await active('n')[0].run()
        if(calls.at(-1)!=='timeline --limit 2 --offset 4'||syncs!==before[1]+1||captures!==before[2]+1)throw new Error('Wrong cache boundary')
      }finally{await pager.dispose()}
      const next=await testRender(renderDialog,options)
      try{
        await next.renderOnce();await next.flush()
        if(!next.captureCharFrame().includes('row-4')||active('n').length)throw new Error(next.captureCharFrame())
        await active('b')[0].run()
        await next.renderOnce();await next.flush()
        if(!next.captureCharFrame().includes('row-2')||calls.length!==before[0]+2)throw new Error('Back repeated command')
        active('x')[0].run()
      }finally{await next.dispose()}
      await layers.flatMap(l=>l.commands).find(c=>c.id==='trajviz-obs.command').run('compare /ref.json')
      const comparison=await testRender(renderDialog,options)
      try{
        await comparison.renderOnce();await comparison.flush()
        const wide=comparison.captureCharFrame()
        if(!wide.includes('[c Copy]'))throw new Error(wide)
        active('c')[0].run()
        if(!copied.pop().includes('tool calls'))throw new Error('Comparison was not copied')
        if(!wide.includes('Metric      reference  compared')||wide.includes('Metric:'))throw new Error(wide)
        comparison.resize(32,36)
        await comparison.renderOnce();await comparison.flush()
        const narrow=comparison.captureCharFrame()
        if(!narrow.includes('Metric: tool calls')||!narrow.includes('reference: 100')||!narrow.includes('compared: 5'))throw new Error(narrow)
        active('x')[0].run()
      }finally{await comparison.dispose()}
      await layers.flatMap(l=>l.commands).find(c=>c.id==='trajviz-obs.command').run('analyze why')
      for(const reopen of [false,true]){
        if(reopen)await active('l')[0].run()
        const model=await testRender(renderDialog,options)
        try{
          await model.renderOnce();await model.flush()
          const text=model.captureCharFrame()
          if(!text.includes('[c Copy]')||!text.includes('Turn 2')||active('c').length!==1)throw new Error(text)
          active('c')[0].run()
          active('x')[0].run()
        }finally{await model.dispose()}
      }
      if(calls.filter(command=>command==='analyze why').length!==1||copied.join(',')!=='Test response,Test response')throw new Error('Reopening reran a model or failed to copy')
    }finally{cleanup();await view.dispose()}
  `
  execFileSync(process.execPath, ['--preload', '@opentui/solid/preload', '--eval', code], {
    cwd: fileURLToPath(new URL('..', import.meta.url)), encoding: 'utf8', timeout: 15_000,
  })
})

test('slow dashboard results show elapsed progress, then copy only the URL to the SSH terminal', () => {
  const code = String.raw`
    import { testRender } from '@opentui/solid'
    import { createStore, produce } from 'solid-js/store'
    import { setup } from './src/tui.tsx'
    const noop=()=>{}, layers=[], copied=[], notices=[], pending=Promise.withResolvers(), ready=Promise.withResolvers()
    const storage=(_, {initial})=>{const [state,set]=createStore(initial);return [state,fn=>set(produce(fn))]}
    let render, progress
    const disposal=setup({
      options:{watch:false,statusline:false},storage:{store:storage,memory:storage},theme:{text:{base:'white',muted:'gray'}},
      renderer:{copyToClipboardOSC52:text=>{copied.push(text);return copied.length===1}},
      client:{session:{get:async()=>({id:'sid',location:{directory:'/server'}})},message:{list:async()=>({data:[],cursor:{}})},
        rpc:()=>({events:{on:(name,fn)=>{if(name==='progress')progress=fn;return noop}},updateNotice:async()=>({enabled:false}),
          sync:async()=>({sessionID:'sid'}),run:input=>{ready.resolve(input.runID);return pending.promise}})},
      data:{listen:()=>noop,session:{get:()=>undefined},location:{default:()=>undefined}},
      keymap:{layer:factory=>layers.push(factory())},
      ui:{router:{current:()=>({type:'session',sessionID:'sid'})},panel:{current:noop,close:noop},slot:()=>noop,
        model:{current:noop},toast:{show:toast=>notices.push(toast.message)},dialog:{set:noop,show:fn=>{render=fn},clear:noop}},
    })
    const obs=layers.flatMap(l=>l.commands).find(c=>c.id==='trajviz-obs.command')
    const running=obs.run('dashboard')
    const runID=await ready.promise
    const view=await testRender(render,{width:58,height:24,screenMode:'alternate-screen',consoleMode:'disabled'})
    const frame=async()=>{await view.renderOnce();await view.flush();return view.captureCharFrame()}
    const url='http://127.0.0.1:8765/'
    let copy
    try{
      await frame()
      await Bun.sleep(1300)
      progress({data:{runID,text:'Starting dashboard…'}})
      const waiting=await frame()
      if(!waiting.includes('⏳')||!waiting.includes('[c Cancel]')||!waiting.includes('Starting dashboard')||!/[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏] · \d+(?:\.\d+)?s/.test(waiting))throw new Error(waiting)
      await obs.run('lang zh-CN')
      const pendingZh=await frame()
      if(!pendingZh.includes('[c 取消]')||!pendingZh.includes('[x 关闭]'))throw new Error(pendingZh)
      await obs.run('lang en')
      pending.resolve({text:'Session dashboard: '+url+'\nForward this port.',url})
      await running
      const result=await frame()
      if(!result.includes('[c Copy URL]')||!result.includes('[o Open URL]')||result.includes('Cancel')||/[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]/.test(result))throw new Error(result)
      await obs.run('lang zh-CN')
      const resultZh=await frame()
      if(!resultZh.includes('[c 复制网址]')||!resultZh.includes('[o 打开网址]')||resultZh.includes('[c 取消]'))throw new Error(resultZh)
      await obs.run('lang en')
      notices.length=0
      copy=layers.filter(l=>!l.enabled||l.enabled()).flatMap(l=>l.commands).find(c=>c.bind==='c'&&c.enabled()).run
      copy();copy()
      if(!notices[0]?.includes('Copy request sent')||!notices[1]?.includes('Clipboard unavailable'))throw new Error(JSON.stringify(notices))
    }finally{await view.dispose();disposal()}
    copy()
    if(copied.join(',')!==url+','+url)throw new Error(JSON.stringify(copied))
  `
  execFileSync(process.execPath, ['--preload', '@opentui/solid/preload', '--eval', code], {
    cwd: fileURLToPath(new URL('..', import.meta.url)), encoding: 'utf8', timeout: 15_000,
    env: { ...process.env, TERM: 'xterm-256color', SSH_TTY: '/dev/pts/7' },
  })
})

test('footer fits beside native controls and regains details when the slot widens', () => {
  const code = `
    import { testRender } from '@opentui/solid'
    import { createComponent } from 'solid-js'
    import { StatusFooter } from './src/tui-status.tsx'
    import { SNAPSHOT } from '../hooks/testdata/snapshot.ts'
    const snapshot={...SNAPSHOT,engine_usage:{cost:{usd:1.42}}}
    const view=await testRender(()=>createComponent(StatusFooter,{snapshot,color:()=> 'red'}),{width:88,height:3,consoleMode:'disabled'})
    try{
      const frames=[]
      for(const width of [88,31,16,88]){
        view.resize(width,3)
        for(let i=0;i<3;i++){await view.renderOnce();await view.flush()}
        frames.push(view.captureCharFrame().trim())
      }
      console.log(JSON.stringify(frames))
    }finally{await view.dispose()}
  `
  const frames = JSON.parse(execFileSync(process.execPath, ['--preload', '@opentui/solid/preload', '--eval', code], {
    cwd: fileURLToPath(new URL('..', import.meta.url)), encoding: 'utf8', timeout: 10_000,
  })) as string[]
  expect(frames[0]).toContain('edit loop')
  expect(frames[1]).toContain('× ctx 71% $1.42 7× ! edit loop')
  expect(frames[2]).toContain('× 7 failed')
  expect(frames[3]).toBe(frames[0])
  for (const text of frames) expect(text).not.toMatch(/\.\.\.|\n/)
})

test('cold pane setup shows real phases, cancels with c and recovers with refresh', () => {
  const code = `
    import { testRender } from '@opentui/solid'
    import { createStore, produce } from 'solid-js/store'
    import { setup } from './src/tui.tsx'
    import { SNAPSHOT } from '../hooks/testdata/snapshot.ts'
    const noop=()=>{}, layers=[], listeners={}
    const storage=(_,{initial})=>{const [value,set]=createStore(initial);return [value,fn=>set(produce(fn))]}
    const panel={name:'trajviz-obs',sessionID:'test',width:62,focused:true,focus:noop,close:noop,toggleFullscreen:noop}
    let render, cancelled, started, calls=0
    const rpc={
      events:{on:(key,fn)=>{listeners[key]=fn;return noop}},sync:async()=>({sessionID:'test'}),
      cancel:async({runID})=>{cancelled=runID;return{cancelled:true}},
      snapshot:async(input,options)=>{
        if(++calls>1)return SNAPSHOT
        started=input.progressID
        listeners.progress({data:{runID:started,text:'One-time setup (2/3) · Installing agent-trajviz…'}})
        return new Promise((_,reject)=>options.signal.addEventListener('abort',()=>reject(options.signal.reason)))
      }
    }
    const cleanup=setup({
      options:{watch:false},storage:{store:storage,memory:storage},theme:{text:{base:'white',muted:'gray'}},
      client:{rpc:()=>rpc,session:{get:async()=>({id:'test',location:{directory:'/fixture'}})},message:{list:async()=>({data:[],cursor:{}})}},
      data:{listen:()=>noop,session:{get:()=>undefined},location:{default:()=>undefined}},
      keymap:{layer:factory=>layers.push(factory())},
      ui:{router:{current:()=>({type:'session',sessionID:'test'})},panel:{current:()=>panel,close:noop},
        toast:{show:noop},slot:input=>{if(input.append==='session.panel')render=input.render;return noop}},
    })
    const view=await testRender(()=>render(panel),{width:62,height:28,screenMode:'alternate-screen',consoleMode:'disabled'})
    const key=name=>layers.filter(l=>!l.enabled||l.enabled()).flatMap(l=>l.commands).find(c=>c.bind===name&&(!c.enabled||c.enabled()))
    const frame=async()=>{await Bun.sleep(5);await view.renderOnce();await view.flush();return view.captureCharFrame()}
    try{
      const during=await frame()
      if(!started || !during.includes('One-time setup (2/3)') || !during.includes('[c Cancel]') || during.includes('Loading session data'))throw new Error(during)
      await key('c').run()
      const after=await frame()
      if(cancelled!==started||calls!==1||!after.includes('Refresh cancelled.')||after.includes('Installing'))throw new Error(after)
      await key('r').run()
      const retry=await frame()
      if(calls!==2||!retry.includes('Issue 1/3')||retry.includes('cancelled'))throw new Error(retry)
    }finally{cleanup();await view.dispose()}
  `
  execFileSync(process.execPath, ['--preload', '@opentui/solid/preload', '--eval', code], {
    cwd: fileURLToPath(new URL('..', import.meta.url)), encoding: 'utf8', timeout: 15_000,
  })
})

test('native pane pins tabs above the session and one action row below the scrollbox', () => {
  // Use the production Solid transform in a fresh process, so logic-only tests
  // cannot cache a JSX module before the renderer's compiler is installed.
  const code = `
    import { testRender } from '@opentui/solid'
    import { createStore, produce } from 'solid-js/store'
    import { setup } from './src/tui.tsx'
    import { SNAPSHOT } from '../hooks/testdata/snapshot.ts'
    const frames = []
    const dimensions = [120,80,60,32].flatMap(width=>[18,28].map(height=>[width,height]))
    dimensions.push([70,42])
    for (const [width,height] of dimensions) for (let tab=0;tab<7;tab++) {
      let renderPane, titleKey, guideKey
      const noop = () => {}
      const panel = { name: 'trajviz-obs', sessionID: 'render-test', width, focused: true,
        focus: noop, close: noop, toggleFullscreen: noop }
      const storage = (key, { initial }) => {
        const value = structuredClone(initial)
        if (key === 'ui-v1') {
          value.tab=tab
          value.snapshots['render-test'] = {
            ...structuredClone(SNAPSHOT), title: 'A long controlled session title stays readable when navigation and titles wrap.',
          }
        }
        const [state, set] = createStore(value)
        return [state, change => set(produce(change))]
      }
      const context = {
        options: { watch: false, statusline: false }, storage: { store: storage, memory: storage },
        client: { rpc: () => ({ events: { on: () => noop } }) },
        data: { listen: () => noop }, theme: { text: { base: 'white', muted: 'gray' } },
        keymap: { layer: make => {
          const {commands}=make()
          titleKey = commands.find(c=>c.bind==='s') ?? titleKey
          guideKey = commands.find(c=>c.bind==='?') ?? guideKey
        } },
        ui: { panel: { close: noop }, slot: input => {
          if (input.append === 'session.panel') renderPane = input.render
          return noop
        } },
      }
      const cleanup = setup(context)
      const view = await testRender(() => renderPane(panel), {
        width, height, screenMode: 'alternate-screen', consoleMode: 'disabled',
      })
      try {
        await view.renderOnce()
        await view.flush()
        const body = view.renderer.root.getChildren()[0]
        const rows = body.getChildren().filter(child => ['obs-pane-tabs', 'obs-pane-actions'].includes(child.id))
        const scroll=body.getChildren().find(child=>child.id==='obs-pane-body')
        const first=view.captureCharFrame()
        if(titleKey?.enabled()){
          if(!first.includes('[s]'))throw new Error(first)
          titleKey.run()
          await view.renderOnce();await view.flush()
          if(!view.captureCharFrame().replace(/[\\s█▀▄]/g,'').includes('Alongcontrolledsessiontitlestaysreadablewhennavigationandtitleswrap.'))throw new Error(view.captureCharFrame())
          titleKey.run()
          await view.renderOnce();await view.flush()
        }
        scroll.scrollTo(scroll.scrollHeight)
        await view.renderOnce();await view.flush()
        const before=scroll.scrollTop
        guideKey.run();await view.renderOnce();await view.flush()
        const help=view.captureCharFrame()
        if(!/Keys [·-] /.test(help)||!help.includes('Esc / ? Back')||help.includes('Esc prompt'))throw new Error(help)
        guideKey.run();await view.renderOnce();await view.flush()
        if(scroll.scrollTop!==before)throw new Error('Guide reset scroll '+[width,height,tab,before,scroll.scrollTop])
        frames.push({ width, height, tab, frame:first, end:view.captureCharFrame(), bodyTop:scroll.y, bodyHeight:scroll.height, rows: rows.map(row => ({
          id: row.id, top: row.y, bottom: row.y + row.height,
          children: row.getChildren().map(child => ({ top: child.y, bottom: child.y + child.height })),
        })) })
      } finally { cleanup(); await view.dispose() }
    }
    console.log(JSON.stringify(frames))
  `
  const cwd = fileURLToPath(new URL('..', import.meta.url))
  const output = execFileSync(process.execPath, ['--preload', '@opentui/solid/preload', '--eval', code], {
    cwd, encoding: 'utf8', timeout: 30_000,
  })
  const frames = JSON.parse(output) as { width: number; height:number; tab:number; frame: string; end:string; bodyTop:number; bodyHeight:number; rows: {
    id: string; top: number; bottom: number; children: { top: number; bottom: number }[];
  }[] }[]
  expect(frames).toHaveLength(63)
  for (const frame of frames) {
    expect(frame.rows.map(row => row.id)).toEqual(['obs-pane-tabs', 'obs-pane-actions'])
    for (const row of frame.rows) for (const child of row.children) {
      expect(child.top).toBeGreaterThanOrEqual(row.top)
      expect(child.bottom).toBeLessThanOrEqual(row.bottom)
    }
    expect(frame.rows[0]!.bottom).toBeLessThanOrEqual(frame.bodyTop)
    expect(frame.bodyTop + frame.bodyHeight).toBeLessThanOrEqual(frame.rows[1]!.top)
    expect(frame.frame).toContain('[x Close]')
    if (frame.width === 60) expect(frame.frame).toContain('[d Web] [r Sync] [w Watch] [f Full] [x Close]')
    if (frame.width >= 80) expect(frame.frame).toMatch(/\[d Dashboard\] \[r Refresh\] \[w Watch: Off\] \[f Expand\] \[x Close\]/)
    expect(frame.frame).toContain('Current session')
    expect(frame.frame.split('Current session')).toHaveLength(2)
    for (const row of frame.rows) expect(row.bottom - row.top).toBe(1)
    if (frame.width >= 60) expect(frame.bodyHeight).toBeGreaterThanOrEqual(frame.height - 5)
    if (frame.tab === 0 && frame.width >= 60) {
      expect(frame.frame).toContain('Issue 1/3')
      expect(frame.frame).toContain('[e Step 140]')
      expect(frame.frame).toContain('[i Ask AI]')
      expect(frame.frame).toMatch(/\[e Step 140\] +\[i Ask AI\] +\[3 Details\]/)
      expect(frame.frame).toContain('Session')
      expect(frame.frame.indexOf('Issue 1/3')).toBeLessThan(frame.frame.indexOf('Session'))
    }
    if (frame.tab === 0 && frame.width === 70) {
      expect(frame.frame).toMatch(/[▸>]1 Main .*7 Log/)
      expect(frame.frame).not.toMatch(/Trends|Cache write|Latest phase/)
      expect(frame.frame).toMatch(/Activity [─-]+ earlier [>→] later/)
      expect(frame.frame.match(/t Step time/g)).toHaveLength(1)
      expect(frame.frame.match(/u Tokens\/step/g)).toHaveLength(1)
      expect(frame.frame).toMatch(/t Step time .*step 233/)
      const health = frame.frame.split('Session')[1]!
      expect(health.match(/Context/g)).toHaveLength(1)
      expect(health).toMatch(/Tool success +[✓+] 96[.]4%/)
      expect(health).toMatch(/[×x] 7 failed/)
      expect(health).not.toMatch(/Tools +[×x] 196/)
      expect(health).not.toMatch(/Cache read|Loops|Pace/)
    }
    expect(frame.bodyHeight).toBeGreaterThan(0)
    expect(frame.frame).toContain('? Keys · Esc prompt')
    if (frame.width >= 60) expect(frame.frame).toContain(frame.tab === 2 ? 'j/k issues' : 'Tab switch')
    expect(frame.frame).not.toContain('Unable to draw')
    expect(frame.end).not.toContain('Unable to draw')
  }
}, 30_000)

test('Action labels update reactively on Watch toggle and TERM=dumb stays strictly ASCII', () => {
  const code = `
    import { testRender } from '@opentui/solid'
    import { createStore, produce } from 'solid-js/store'
    import { setup } from './src/tui.tsx'
    import { SNAPSHOT } from '../hooks/testdata/snapshot.ts'
    let renderPane, watchKey
    const noop = () => {}
    const panel = { name: 'trajviz-obs', sessionID: 'render-test', width: 88, focused: true,
      focus: noop, close: noop, toggleFullscreen: noop }
    const storage = (key, { initial }) => {
      const value = structuredClone(initial)
      if (key === 'ui-v1') value.snapshots['render-test'] = structuredClone(SNAPSHOT)
      const [state, set] = createStore(value)
      return [state, change => set(produce(change))]
    }
    const context = {
      options: { watch: false, statusline: false }, location: { directory: process.cwd() }, storage: { store: storage, memory: storage },
      client: { rpc: () => ({ events: { on: () => noop } }) },
      data: { listen: () => noop, session: { get: () => undefined }, location: { default: () => undefined } }, theme: { text: { base: 'white', muted: 'gray' } },
      keymap: { layer: make => { watchKey = make().commands.find(c => c.bind === 'w') ?? watchKey } },
      ui: {
        panel: { current: () => panel, close: noop },
        router: { current: () => ({ type: 'session', id: 'render-test' }) },
        toast: { show: noop },
        slot: input => {
          if (input.append === 'session.panel') renderPane = input.render
          return noop
        },
      },
    }
    const cleanup = setup(context)
    const view = await testRender(() => renderPane(panel), {
      width: 88, height: 30, screenMode: 'alternate-screen', consoleMode: 'disabled',
    })
    try {
      await view.renderOnce(); await view.flush()
      const before = view.captureCharFrame()
      watchKey.run()
      await view.renderOnce(); await view.flush()
      const after = view.captureCharFrame()
      console.log(JSON.stringify({ before, after }))
    } finally {
      await view.dispose(); cleanup?.()
    }
  `
  const out = JSON.parse(execFileSync(process.execPath, ['--preload', '@opentui/solid/preload', '--eval', code], {
    cwd: new URL('..', import.meta.url),
    env: { ...process.env, TERM: 'dumb' },
    encoding: 'utf8',
    timeout: 15_000,
  }))
  expect(out.before).toContain('w Watch: Off')
  expect(out.after).toContain('w Watch: On')
  expect(out.before).not.toMatch(/[╭╮╰╯│─━┃┆]/)
  expect(out.after).not.toMatch(/[╭╮╰╯│─━┃┆]/)
}, 20_000)

test('docked panels show one context gauge, a recovery and three trends, with full detail on expand', () => {
  const code = `
    import { testRender } from '@opentui/solid'
    import { createSignal } from 'solid-js'
    import { TerminalHealth } from './src/tui-health.tsx'
    import { TerminalIssues, issueNavigation } from './src/tui-issues.tsx'
    import { TerminalCharts, terminalPalette } from './src/tui-charts.tsx'
    import { SNAPSHOT } from '../hooks/testdata/snapshot.ts'
    const snap=structuredClone(SNAPSHOT)
    snap.issues=[{...snap.issues[0], issue_id:1, kind:'error', category:'recovered_error', title:'Test exit 1'}]
    snap.health=[{metric:'Cache efficiency',status:'good',label:'77.8%'},...snap.health.slice(0,2)]
    snap.series.tokens.fresh=snap.series.tokens.fresh.map(()=>null)
    const [full, expand]=createSignal(false)
    const nav=issueNavigation({snapshot:()=>snap,tab:()=>0,selectTab:()=>{},run:()=>{}})
    const palette=terminalPalette({text:{base:'white',muted:'gray'}})
    const color=()=>palette.base
    // --eval has no Solid JSX transform for dynamic props. Supply the getter
    // that the production compiler generates for panel.presentation.
    const trends = () => TerminalCharts({ snapshot:snap, width:56, palette, mode:'overview',
      compact:true, get summary() { return !full() } })
    const view=await testRender(()=> <box flexDirection="column">
      <TerminalIssues nav={nav} color={color} overview width={56} />
      <TerminalHealth snapshot={snap} color={color} width={56} />
      {trends()}
    </box>,{width:56,height:32,screenMode:'alternate-screen',consoleMode:'disabled'})
    try {
      const frame=async()=>{await view.renderOnce();await view.flush();return view.captureCharFrame()}
      const small=await frame()
      expand(true)
      const large=await frame()
      console.log(JSON.stringify({small,large}))
    } finally { await view.dispose() }
  `
  const {small, large} = JSON.parse(execFileSync(process.execPath, ['--preload', '@opentui/solid/preload', '--eval', code], {
    cwd: new URL('..', import.meta.url), encoding:'utf8', timeout:15_000,
    env:{...process.env,TERM:'xterm-256color',NO_COLOR:'1'},
  }))
  expect(small).toContain('✓ Recovery seen')
  expect(small).toContain('× 7 failed')
  expect(small.match(/77\.8%/g)).toHaveLength(1)
  expect(small.match(/71[.]2%/g)).toHaveLength(1)
  expect(small).toMatch(/Tokens\/step +—/)
  expect(small).toContain('incomplete')
  expect(small).not.toContain('Cache write')
  expect(large).toContain('Tokens / step · shared scale')
  expect(large).toContain('Cache write')
})

test('the Session section keeps measured success when health rows are absent, and marks unknown outcomes', () => {
  const code = `
    import { testRender } from '@opentui/solid'
    import { TerminalHealth } from './src/tui-health.tsx'
    import { SNAPSHOT } from '../hooks/testdata/snapshot.ts'
    const frames = []
    for (const unknown of [0, 1]) {
      const snapshot = {...SNAPSHOT, health:[], tools:{...SNAPSHOT.tools, unknown}}
      const view = await testRender(() => <TerminalHealth snapshot={snapshot} color={()=> 'white'} summary width={56} />,
        {width:56, height:10, screenMode:'alternate-screen', consoleMode:'disabled'})
      try {
        await view.renderOnce(); await view.flush()
        frames.push(view.captureCharFrame())
      } finally { await view.dispose() }
    }
    console.log(JSON.stringify(frames))
  `
  const [complete, partial] = JSON.parse(execFileSync(process.execPath, ['--preload', '@opentui/solid/preload', '--eval', code], {
    cwd: new URL('..', import.meta.url), encoding: 'utf8', timeout: 15_000,
  }))
  expect(complete).toMatch(/Tool success +96[.]4%/)
  expect(partial).toMatch(/Tool success +—/)
  expect(partial).not.toContain('96.4%')
  for (const frame of [complete, partial]) {
    expect(frame).toContain('× 7 failed')
    expect(frame).not.toContain('Cache')
  }
}, 20_000)
