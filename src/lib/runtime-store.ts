import { create } from "zustand";
import { listen } from "@tauri-apps/api/event";
import { getRuntimeStatus, setPreventSleep, type RuntimeStatus } from "@/lib/runtime-client";
import { notify } from "@/workbench/components/page/noticeStore";
import { t } from "@/workbench/lib/i18n";

interface RuntimeStoreState {
  status: RuntimeStatus | null;
  refresh: () => Promise<void>;
}

export const useRuntimeStore = create<RuntimeStoreState>((set) => ({
  status: null,
  refresh: async () => {
    try {
      set({ status: await getRuntimeStatus() });
    } catch (e) {
      console.error("runtime status failed", e);
    }
  },
}));

let listenerStarted = false;

/** Every switch, the menu's, the shortcut's or the AI's, comes back as one event: the page follows and says so
 *  top-right. One a launch brought back (`restored`) is shown without a toast. */
export function ensureRuntimeListener() {
  if (listenerStarted) return;
  listenerStarted = true;
  listen<{ enabled: boolean; restored?: boolean }>("runtime://transition", (evt) => {
    void useRuntimeStore.getState().refresh();
    if (evt.payload.restored) return;
    const on = evt.payload.enabled;
    notify(on ? "success" : "info", t(on ? "shell.preventSleepToastOn" : "shell.preventSleepToastOff"));
  }).catch(() => {});
}

/** The menu row and the shortcut: on if off, off if on. */
export async function togglePreventSleep(): Promise<void> {
  const on = !(useRuntimeStore.getState().status?.prevent_sleep ?? false);
  try {
    await setPreventSleep(on);
  } catch (error) {
    notify("error", t(String(error) === "PREVENT_SLEEP_UNSUPPORTED" ? "shell.preventSleepUnsupported" : "shell.preventSleepFailed"));
  }
}
