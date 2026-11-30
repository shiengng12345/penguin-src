import { invoke } from "@tauri-apps/api/core";

export interface RuntimeStatus {
  prevent_sleep: boolean;
  platform_supported: boolean;
}

export function getRuntimeStatus(): Promise<RuntimeStatus> {
  return invoke<RuntimeStatus>("runtime_get_status");
}

/** Rust's one switch (runtime::commands::switch): it remembers the choice and tells every page. Rejects with an
 *  error code (PREVENT_SLEEP_FAILED / PREVENT_SLEEP_UNSUPPORTED). */
export function setPreventSleep(enabled: boolean): Promise<boolean> {
  return invoke<boolean>("runtime_set_prevent_sleep", { enabled });
}
