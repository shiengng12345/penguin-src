import { createContext } from 'react'

/** Whether the Broker module is the one on show: a hidden module's queue view reads nothing and draws nothing. */
export const BrokerShown = createContext(true)
