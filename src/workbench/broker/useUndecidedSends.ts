import { useEffect, useState } from 'react'

import { brokerApi } from './brokerApi'
import { latestRead } from './latestRead'
import { NOTHING_UNDECIDED, NOTICE_PAGE, readLedger, type UndecidedSends } from './ledgerNotice'

const EVERY_MS = 30_000

/**
 * The ledger's word on the sends made here, read on entering, on a change of page, when a send here
 * settles, and now and then while the module is open.
 */
export function useUndecidedSends(
  canRead: boolean,
  /** Any change reads again: the page, and how many sends have settled. */
  readAgain: string,
): UndecidedSends {
  const [known, setKnown] = useState(NOTHING_UNDECIDED)
  useEffect(() => {
    if (!canRead) return undefined
    const reader = latestRead(
      (signal) => Promise.all([
        brokerApi.listSends({ signal }, { state: 'UNKNOWN', undecided: true, limit: NOTICE_PAGE }),
        brokerApi.listSends({ signal }, { state: 'SENDING', limit: NOTICE_PAGE }),
      ]),
      ([unknown, sending]) => setKnown((before) => readLedger(before, unknown, sending, Date.now())),
    )
    reader.start()
    const timer = setInterval(() => { if (!document.hidden) reader.tick() }, EVERY_MS)
    return () => {
      clearInterval(timer)
      reader.stop()
    }
  }, [canRead, readAgain])
  return known
}
