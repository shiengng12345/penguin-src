import type { BrokerPanel } from './brokerRoutes'

/** One message being written, with what it observes. What it holds lives in its own panel, kept while another shows. */
export interface BrokerTab {
  id: string
  topic: string
  panel?: BrokerPanel
}

export interface BrokerTabs {
  tabs: BrokerTab[]
  activeId: string
}

export type BrokerTabsEvent =
  /** The address changed: a topic already open is that tab, and any other is the tab on show moving there. */
  | { type: 'routed'; topic: string; panel?: BrokerPanel }
  | { type: 'added'; id: string }
  | { type: 'selected'; id: string }
  /** Closing the last leaves a new empty one, under `id`. */
  | { type: 'closed'; ids: readonly string[]; id: string }

export const startTabs = (id: string, topic: string, panel?: BrokerPanel): BrokerTabs =>
  ({ tabs: [{ id, topic, panel }], activeId: id })

export const activeTab = (state: BrokerTabs): BrokerTab =>
  state.tabs.find((tab) => tab.id === state.activeId) ?? state.tabs[0]!

export function brokerTabsReducer(state: BrokerTabs, event: BrokerTabsEvent): BrokerTabs {
  switch (event.type) {
    case 'routed': {
      const holder = event.topic === '' ? undefined : state.tabs.find((tab) => tab.topic === event.topic)
      const activeId = holder?.id ?? state.activeId
      const changed = activeTab({ ...state, activeId })
      if (activeId === state.activeId && changed.topic === event.topic && changed.panel === event.panel) return state
      return {
        activeId,
        tabs: state.tabs.map((tab) => tab.id === activeId ? { ...tab, topic: event.topic, panel: event.panel } : tab),
      }
    }
    case 'added':
      return { tabs: [...state.tabs, { id: event.id, topic: '' }], activeId: event.id }
    case 'selected':
      return state.tabs.some((tab) => tab.id === event.id) ? { ...state, activeId: event.id } : state
    case 'closed': {
      const tabs = state.tabs.filter((tab) => !event.ids.includes(tab.id))
      if (tabs.length === 0) return startTabs(event.id, '')
      if (tabs.some((tab) => tab.id === state.activeId)) return { ...state, tabs }
      // The nearest to the right of the closed one, as a browser does; else the last.
      const at = state.tabs.findIndex((tab) => tab.id === state.activeId)
      const next = state.tabs.slice(at).find((tab) => !event.ids.includes(tab.id)) ?? tabs[tabs.length - 1]!
      return { tabs, activeId: next.id }
    }
  }
}
