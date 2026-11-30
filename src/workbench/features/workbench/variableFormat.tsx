import { useLayoutEffect, useRef, type InputHTMLAttributes, type ReactElement } from 'react'

import { useVariableCompletion } from './VariableSuggest'

// `{{ NAME }}` as the resolvers read it: any spaces inside, letters, digits and
// underscore for the name. A third `{` in front is not a tag to them either.
const VARIABLE_TAG = /(?<!\{)\{\{\s*(\w+)\s*\}\}/g

/** The names of a text's `{{ NAME }}` tags, each once, in order. */
export const variableNames = (text: string): string[] =>
  [...new Set([...text.matchAll(VARIABLE_TAG)].map((match) => match[1]!))]

/** The text with each tag replaced by what `value` gives for its name; everything around stays byte for byte. */
export const replaceVariables = (text: string, value: (name: string) => string): string =>
  text.replace(VARIABLE_TAG, (_tag, name: string) => value(name))

/** The name, when the whole text is one tag and nothing else. */
export function wholeVariable(text: string): string | null {
  const tags = [...text.matchAll(VARIABLE_TAG)]
  return tags.length === 1 && tags[0]![0] === text ? tags[0]![1]! : null
}

export interface VariableTagChange { from: number; to: number; insert: string }

/** Only the tags not already in the spaced form; everything around them stays byte for byte. */
export function variableTagChanges(text: string): VariableTagChange[] {
  return [...text.matchAll(VARIABLE_TAG)].flatMap((match) => {
    const insert = `{{ ${match[1]} }}`
    return match[0] === insert ? [] : [{ from: match.index, to: match.index + match[0].length, insert }]
  })
}

/** The text with its tags formatted, and where a caret at `caret` lands (inside a tag: after it). */
export function formatVariableTags(text: string, caret = text.length): { text: string; caret: number } {
  let out = ''
  let at = 0
  let moved = caret
  for (const change of variableTagChanges(text)) {
    out += text.slice(at, change.from) + change.insert
    at = change.to
    const delta = change.insert.length - (change.to - change.from)
    if (caret >= change.to) moved += delta
    else if (caret > change.from) moved = moved - (caret - change.from) + change.insert.length
  }
  return { text: out + text.slice(at), caret: moved }
}

/**
 * A text input that takes `{{ variables }}`: tags are formatted when it loses
 * focus after an edit, and on paste, never while typing. An unedited value
 * (a stored request) is left as it is.
 */
/** What each `{{ NAME }}` in a text stands for, one per line; `undefined` when it names none. */
export function variableTitle(text: string, valueOf: (name: string) => string): string | undefined {
  const names = [...new Set([...text.matchAll(/\{\{\s*([^{}\s][^{}]*?)\s*\}\}/g)].map((match) => match[1]!))]
  return names.length === 0 ? undefined : names.map((name) => (names.length === 1 ? valueOf(name) : `${name}: ${valueOf(name)}`)).join('\n')
}

/** One rule for every `{{ NAME }}` on the page: green with a value, orange without; a chip adds its tint. */
export function variableColor(empty: boolean, chip = false): string {
  if (empty) return chip ? 'bg-orange-500/15 text-orange-500' : 'text-orange-500'
  return chip ? 'bg-emerald-500/15 text-emerald-600 pg-dark:text-emerald-400' : 'text-emerald-600 pg-dark:text-emerald-400'
}

/** A text's `{{ NAME }}` state as a colour: any name without a value makes it orange; plain text gets none. */
export function variableTextColor(text: string, isEmpty: (name: string) => boolean): string | undefined {
  const names = [...text.matchAll(/\{\{\s*(\w+)\s*\}\}/g)].map((match) => match[1]!)
  return names.length === 0 ? undefined : variableColor(names.some(isEmpty))
}

export function VariableInput(props: Omit<InputHTMLAttributes<HTMLInputElement>, 'value' | 'onChange'> & { value: string; onChange: (value: string) => void }): ReactElement {
  const { value, onChange, onBlur, onPaste, onKeyDown, onKeyUp, onClick, onInput, ...rest } = props
  const input = useRef<HTMLInputElement>(null)
  const edited = useRef<string | null>(null)
  const caret = useRef<number | null>(null)
  useLayoutEffect(() => {
    if (caret.current === null) return
    input.current?.setSelectionRange(caret.current, caret.current)
    caret.current = null
  })
  const change = (next: string): void => {
    edited.current = next
    onChange(next)
  }
  // `{{` completion, where the page offers its variables (VariableCompletionContext).
  const completion = useVariableCompletion(input, (text, at) => { caret.current = at; change(text) })
  const handlers = completion.handlers as Partial<Record<'onKeyDown' | 'onKeyUp' | 'onClick' | 'onInput' | 'onBlur', (event: never) => void>> & Record<string, unknown>
  const { onKeyDown: completeKeyDown, onKeyUp: completeKeyUp, onClick: completeClick, onInput: completeInput, onBlur: completeBlur, ...aria } = handlers
  return (
    <>
    <input
      {...rest}
      {...aria}
      ref={input}
      value={value}
      onChange={(event) => change(event.target.value)}
      onKeyDown={(event) => { onKeyDown?.(event); if (!event.defaultPrevented) completeKeyDown?.(event as never) }}
      onKeyUp={(event) => { onKeyUp?.(event); completeKeyUp?.(event as never) }}
      onClick={(event) => { onClick?.(event); completeClick?.(event as never) }}
      onInput={(event) => { onInput?.(event); completeInput?.(event as never) }}
      onBlur={(event) => {
        completeBlur?.(event as never)
        onBlur?.(event)
        // The edited text only: the field may show another tab's stored value by now.
        if (edited.current === value) {
          const formatted = formatVariableTags(value).text
          if (formatted !== value) onChange(formatted)
        }
        edited.current = null
      }}
      onPaste={(event) => {
        onPaste?.(event)
        completion.pasted()
        const pasted = event.clipboardData.getData('text').replace(/[\r\n]+/g, ' ')
        const start = event.currentTarget.selectionStart ?? value.length
        const end = event.currentTarget.selectionEnd ?? start
        const joined = value.slice(0, start) + pasted + value.slice(end)
        const formatted = formatVariableTags(joined, start + pasted.length)
        if (formatted.text === joined) return
        event.preventDefault()
        caret.current = formatted.caret
        change(formatted.text)
      }}
    />
    {completion.list}
    </>
  )
}
