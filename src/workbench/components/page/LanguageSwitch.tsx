import type { ReactElement } from 'react'
import { Globe } from 'lucide-react'

import { cn } from '../../features/workbench/cn'
import { setLanguage, t, useLanguage, type Language } from '../../lib/i18n'
import { FOCUS } from './controls'

// Each language in its own words, so anyone can find theirs.
export const LANGUAGES: Array<{ code: Language; name: string; long: string; tag: string }> = [{ code: 'en', name: 'EN', long: 'English (EN)', tag: 'en' }, { code: 'zh', name: '中文', long: '中文 (ZH)', tag: 'zh-CN' }] // i18n-ignore

/** The language switch: at once, for this app. The shell offers it in the account menu. */
export function LanguageSwitch(props: { className?: string }): ReactElement {
  const language = useLanguage()
  return (
    <div role="group" aria-label={t('language.switch')} data-testid="language-switch" className={cn('pg-language', props.className)}>
      {LANGUAGES.map((option) => (
        <button key={option.code} type="button" lang={option.tag} aria-pressed={language === option.code} onClick={() => setLanguage(option.code)} className={FOCUS}>{option.name}</button>
      ))}
    </div>
  )
}

/** A small round flag for the account menu. A flag's colours are the flag's own, not tokens. */
export function LanguageFlag(props: { code: Language }): ReactElement {
  return (
    <svg viewBox="0 0 20 20" aria-hidden="true" className="h-5 w-5 shrink-0 overflow-hidden rounded-round">
      {props.code === 'en' ? <>
        <rect width="20" height="20" fill="#012169" />
        <path d="M0 0 20 20M20 0 0 20" stroke="#fff" strokeWidth="4" />
        <path d="M0 0 20 20M20 0 0 20" stroke="#c8102e" strokeWidth="1.5" />
        <path d="M10 0V20M0 10H20" stroke="#fff" strokeWidth="6" />
        <path d="M10 0V20M0 10H20" stroke="#c8102e" strokeWidth="3.5" />
      </> : <>
        <rect width="20" height="20" fill="#de2910" />
        <path d="m6 4 1 3.2h3.3L7.6 9.1l1 3.2L6 10.300l-2.600 2 1-3.200L1.700 7.200H5z" fill="#ffde00" />
        <circle cx="12" cy="4" r=".8" fill="#ffde00" /><circle cx="14" cy="6.500" r=".8" fill="#ffde00" /><circle cx="14" cy="9.500" r=".8" fill="#ffde00" /><circle cx="12" cy="12" r=".8" fill="#ffde00" />
      </>}
    </svg>
  )
}

/** The gates' and first-run pages' compact pill (globe, 中文 / EN; the active one dark): the same switch, remembered. */
export function LanguagePill(props: { className?: string }): ReactElement {
  const language = useLanguage()
  return (
    <div role="group" aria-label={t('language.switch')} data-testid="language-pill"
      className={cn('inline-flex items-center gap-px rounded-round border border-border bg-card py-0.5 pl-2 pr-[3px] text-[11.5px] font-semibold', props.className)}>
      <Globe aria-hidden="true" className="mr-[3px] h-[13px] w-[13px] text-muted-foreground" />
      {[...LANGUAGES].reverse().map((option) => (
        <button key={option.code} type="button" lang={option.tag} aria-pressed={language === option.code} onClick={() => setLanguage(option.code)}
          className={cn('rounded-round px-[9px] py-0.5', FOCUS, language === option.code ? 'bg-foreground text-background' : 'text-muted-foreground hover:text-foreground')}>{option.name}</button>
      ))}
    </div>
  )
}
