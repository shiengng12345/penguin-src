// Persisted console metadata for useConsoleWorkspace (spec §3; Ruling P6,
// C17). The stored v2 value is read once, falling back to the v1 workspace
// (migrated by parseConsoleWorkspace); writes go through the debounced
// workspace writer — scroll waits for scrolling to settle, other changes a
// short delay — and the pending state is flushed when the page is hidden or
// unloaded and when the console unmounts, so the last state is never lost.
// Parsing is pure: loading the metadata issues no topic IPC.
import { useCallback, useEffect, useRef, useState, type MutableRefObject } from "react";
import { getPersistedValue, setPersistedValue } from "@/lib/app-persistence";
import { APP_VALUE_KEYS } from "@/lib/persistence-keys";
import {
  CONSOLE_WORKSPACE_KEY, createWorkspaceWriter, emptyConsoleWorkspace, parseConsoleWorkspace,
  type ConsoleWorkspaceMetadata, type WorkspaceWriter,
} from "@/lib/broker-console/workspace-state";

export type MetadataChange = "change" | "scroll";

export interface ConsoleWorkspaceStore {
  metadata: ConsoleWorkspaceMetadata;
  /** The latest committed metadata, updated synchronously by `commit`. */
  metadataRef: MutableRefObject<ConsoleWorkspaceMetadata>;
  commit(update: (current: ConsoleWorkspaceMetadata) => ConsoleWorkspaceMetadata, kind?: MetadataChange): void;
}

function loadMetadata(persist: boolean, initial: ConsoleWorkspaceMetadata | undefined): ConsoleWorkspaceMetadata {
  if (initial) return initial;
  if (!persist) return emptyConsoleWorkspace();
  return parseConsoleWorkspace(getPersistedValue(CONSOLE_WORKSPACE_KEY), getPersistedValue(APP_VALUE_KEYS.brokerWorkspace));
}

export function useConsoleWorkspaceStore(persist: boolean, initial?: ConsoleWorkspaceMetadata): ConsoleWorkspaceStore {
  const [metadata, setMetadata] = useState(() => loadMetadata(persist, initial));
  const metadataRef = useRef(metadata);
  const [writer] = useState<WorkspaceWriter | null>(() => (persist ? createWorkspaceWriter(setPersistedValue) : null));

  useEffect(() => {
    if (!writer) return;
    const flush = () => writer.flush();
    const flushWhenHidden = () => { if (document.visibilityState === "hidden") writer.flush(); };
    window.addEventListener("pagehide", flush);
    document.addEventListener("visibilitychange", flushWhenHidden);
    return () => {
      window.removeEventListener("pagehide", flush);
      document.removeEventListener("visibilitychange", flushWhenHidden);
      writer.flush();
    };
  }, [writer]);

  const commit = useCallback((update: (current: ConsoleWorkspaceMetadata) => ConsoleWorkspaceMetadata, kind: MetadataChange = "change") => {
    const next = update(metadataRef.current);
    if (next === metadataRef.current) return;
    metadataRef.current = next;
    setMetadata(next);
    if (kind === "scroll") writer?.saveScroll(next);
    else writer?.save(next);
  }, [writer]);

  return { metadata, metadataRef, commit };
}
