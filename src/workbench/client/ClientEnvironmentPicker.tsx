// The Client's place: the one picker every module uses. The tab keeps the pair.
import type { ReactElement } from 'react'

import { SiteEnvironmentPicker } from './SiteEnvironmentPicker'
import { useSites } from '../sites/sitesApi'
import { t } from '../lib/i18n'
import { pairListed, type SiteLists } from './siteLists'
import { pairChoice, pairOf } from './environmentPair'

export interface ClientEnvironmentPickerProps {
  lists: SiteLists
  /** The tab's choice: `SITE/ENV`, or empty. */
  value: string
  onChange: (choice: string) => void
  /** Elsewhere than the top bar (the signing dialog): its own test id and size. */
  testId?: string
  className?: string
}

export function ClientEnvironmentPicker(props: ClientEnvironmentPickerProps): ReactElement {
  const chosen = pairOf(props.value)
  // A pair whose site or environment was removed is not offered back: the picker waits for a new choice.
  const sites = useSites()
  const gone = chosen !== null && sites.loaded && sites.error === null && !pairListed(props.lists, chosen)
  return (
    <SiteEnvironmentPicker
      lists={props.lists}
      value={chosen === null || gone ? { site: '', environment: '' } : { site: chosen.site, environment: chosen.environment }}
      testId={props.testId ?? 'client-place'}
      none={t('env.none')}
      className={props.className}
      onChange={(next) => props.onChange(next.site === '' ? '' : pairChoice(next))}
    />
  )
}
