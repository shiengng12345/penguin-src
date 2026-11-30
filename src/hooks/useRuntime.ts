import { useEffect } from "react";
import { ensureRuntimeListener, useRuntimeStore } from "@/lib/runtime-store";

/** Prevent sleep as Rust has it now, kept current by its switch events. */
export function useRuntime() {
  const status = useRuntimeStore((s) => s.status);
  useEffect(() => {
    ensureRuntimeListener();
    void useRuntimeStore.getState().refresh();
  }, []);
  return { status };
}
