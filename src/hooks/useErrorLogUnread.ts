// The error log's unread count: entries since the person last opened the log. Re-read on every
// "penguin:error-log-changed" event, so logger.error()s landing mid-session update the badge live.
import { useCallback, useEffect, useState } from "react";
import { countErrorLogSince } from "@/lib/penguin-db";
import { subscribeErrorLogChanged } from "@/lib/error-log-events";
import { getPersistedValue, setPersistedValue } from "@/lib/app-persistence";
import { APP_VALUE_KEYS } from "@/lib/persistence-keys";

function readLastSeenAt(): number {
  const raw = getPersistedValue(APP_VALUE_KEYS.errorLogLastSeenAt);
  if (raw === null) return 0;
  const n = Number(raw);
  return Number.isFinite(n) ? n : 0;
}

/** The unread count, and `markSeen` for opening the log: it stamps "now" so the badge clears at once. */
export function useErrorLogUnread(): { unread: number; markSeen: () => void } {
  const [unread, setUnread] = useState(0);

  useEffect(() => {
    let cancelled = false;
    const refresh = async () => {
      const count = await countErrorLogSince(readLastSeenAt());
      if (!cancelled) setUnread(count);
    };
    void refresh();
    const unsub = subscribeErrorLogChanged(() => {
      void refresh();
    });
    return () => {
      cancelled = true;
      unsub();
    };
  }, []);

  const markSeen = useCallback(() => {
    try {
      setPersistedValue(APP_VALUE_KEYS.errorLogLastSeenAt, String(Date.now()));
    } catch {
      /* best-effort */
    }
    setUnread(0);
  }, []);

  return { unread, markSeen };
}
