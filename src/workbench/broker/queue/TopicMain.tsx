import type { ReactElement, ReactNode } from 'react'

import { Tabs } from '../../components/page'
import { t } from '../../lib/i18n'

export type TopicMainView = 'queue' | 'split'

const MAIN_KEY = 'penguin.broker.main'
export const loadMainView = (): TopicMainView => { try { return localStorage.getItem(MAIN_KEY) === 'split' ? 'split' : 'queue' } catch { return 'queue' } }
export const saveMainView = (view: TopicMainView): void => { try { localStorage.setItem(MAIN_KEY, view) } catch { /* private window: kept until reload */ } }

/** A topic's main area: the queue view, or the composer beside the live / browse / state panels as before. One of the
 *  two is drawn at a time, so the composer (and its Send button) exists once. */
export function TopicMain(props: { view: TopicMainView; onView(view: TopicMainView): void; queue: ReactNode; split: ReactNode }): ReactElement {
  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col" data-testid="broker-topic-main" data-view={props.view}>
      <div className="pt-1.5">
        <Tabs
          label={t('broker.queue.mainViews')}
          tabs={[{ key: 'queue', label: t('broker.queue.mainQueue') }, { key: 'split', label: t('broker.queue.mainSplit') }]}
          value={props.view}
          onChange={props.onView}
        />
      </div>
      {props.view === 'queue'
        ? <div className="min-h-0 flex-1 overflow-y-auto" data-testid="broker-queue-scroll">{props.queue}</div>
        : <div className="flex min-h-0 flex-1">{props.split}</div>}
    </div>
  )
}
