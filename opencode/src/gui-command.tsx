import { type Language } from './shared/language.js'
import { caption } from './ui-language.js'
import { For, Show, createSignal, createUniqueId } from 'solid-js'
import { SUBCOMMANDS } from './shared/args.js'
import { TABS } from './tui-model.js'

const commands = [...SUBCOMMANDS, 'tools', 'brief', 'last', 'cancel', 'enable_telemetry', 'disable_telemetry']

/** Only plain tab names navigate locally. Options and explicit selectors
 * still request full command results from the connected server. */
export function paneTab(args: string, lang?: Language) {
  return TABS.findIndex(tab => tab.toLowerCase() === args || (lang === 'zh-CN' && caption(lang, tab) === args))
}

export function CommandBar(props: {
  lang?: Language
  toggleLanguage?(): void
  saved: boolean
  run(args: string, accepted: () => void): void
  help(): void
}) {
  const id = createUniqueId()
  const [input, setInput] = createSignal('')
  const [suggest, setSuggest] = createSignal(false)
  const [selected, setSelected] = createSignal(-1)
  const matches = () => {
    if (!suggest()) return []
    const prefix = input().trimStart().replace(/^\/obs\s+/, '')
    return prefix && !commands.includes(prefix) ? commands.filter(name => name.startsWith(prefix)).slice(0, 6) : []
  }
  // Keep only verb names in this mounted pane. Never store arguments such as
  // prompts, paths, collector addresses or approval tokens in command history.
  let history: string[] = [], cursor = -1, draft = ''
  let field!: HTMLInputElement
  const edit = (value: string, complete = false) => {
    setInput(value)
    setSelected(-1)
    setSuggest(complete)
    cursor = -1
  }
  const pick = (value: string) => {
    edit((input().trimStart().startsWith('/obs ') ? '/obs ' : '') + value)
    field.focus()
  }
  const key = (event: KeyboardEvent) => {
    if (event.isComposing || event.defaultPrevented || event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return
    const options = matches(), index = selected()
    if (options.length && event.key === 'Escape') setSuggest(false)
    else if (options.length && (event.key === 'Tab' || event.key === 'Enter' && index >= 0)) pick(options[Math.max(0, index)]!)
    else if (event.key === 'ArrowUp' || event.key === 'ArrowDown') {
      const down = event.key === 'ArrowDown'
      if (options.length) setSelected(index < 0 ? (down ? 0 : options.length - 1) : (index + (down ? 1 : -1) + options.length) % options.length)
      else {
        if (!history.length || down && cursor < 0) return
        if (cursor < 0) draft = input()
        cursor = Math.min(history.length - 1, cursor + (down ? -1 : 1))
        setInput(history[cursor] ?? draft)
      }
    } else return
    event.preventDefault()
    event.stopPropagation()
  }
  const submit = (event: SubmitEvent) => {
    event.preventDefault()
    const original = input(), args = original.trim().replace(/^\/obs(?:\s+|$)/, '')
    setSuggest(false)
    setSelected(-1)
    if (!args) return
    props.run(args, () => {
      if (commands.includes(args)) history = [args, ...history.filter(item => item !== args)].slice(0, 12)
      if (input() === original) edit('')
    })
  }
  return <form class="obs-command" onSubmit={submit}>
    <div class="obs-field">
      <input ref={field} class="obs-input" role="combobox" autocomplete="off" spellcheck={false}
        aria-label={props.saved ? 'Obs command for saved session' : 'Obs command'}
        placeholder={caption(props.lang, props.saved ? 'Command for saved session' : 'Command or tab name')}
        title="Tab completes · ↑ ↓ suggestions or recent commands"
        aria-autocomplete="list" aria-controls={matches().length ? id : undefined} aria-expanded={matches().length > 0}
        aria-activedescendant={matches()[selected()] ? id + '-' + selected() : undefined}
        value={input()} onInput={event => edit(event.currentTarget.value, true)}
        onKeyDown={key} onBlur={() => setSuggest(false)} />
      <Show when={matches().length}>
        <ul role="listbox" id={id} aria-label="Obs commands" class="obs-options">
          <For each={matches()}>{(name, index) => <li id={id + '-' + index()} role="option" aria-selected={selected() === index()}
            onMouseDown={event => event.preventDefault()} onClick={() => pick(name)}>{name}</li>}</For>
        </ul>
      </Show>
    </div>
    <button class="obs-button" type="submit" disabled={!input().trim()}>{caption(props.lang, 'Run')}</button>
    <button class="obs-button" type="button" onClick={props.help}>{caption(props.lang, 'Help')}</button>
    <Show when={props.toggleLanguage}><button class="obs-button" type="button" onClick={props.toggleLanguage}
      title={caption(props.lang, 'Language')}>{props.lang === 'zh-CN' ? 'EN' : '中文'}</button></Show>
  </form>
}
