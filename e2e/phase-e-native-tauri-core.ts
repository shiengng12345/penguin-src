/**
 * Native Phase E-only replacement for @tauri-apps/api/core's invoke export.
 *
 * The Tauri runtime deliberately defines window.__TAURI_INTERNALS__ as a
 * non-writable property. The native harness therefore routes its run-scoped
 * fixture commands through a separate hook and keeps the Phase E report
 * command on the real Tauri IPC function.
 */
type InvokeArgs = Record<string, unknown>;
type InvokeHandler = (command: string, args?: InvokeArgs) => Promise<unknown>;

declare global {
  interface Window {
    __PENGUIN_PHASE_E_NATIVE_INVOKE__?: InvokeHandler;
    __TAURI_INTERNALS__?: {
      invoke: InvokeHandler;
      [key: string]: unknown;
    };
  }
}

export async function invoke<T = unknown>(
  command: string,
  args: InvokeArgs = {},
  options?: unknown,
): Promise<T> {
  if (command !== "phase_e_native_report") {
    const fixtureInvoke = window.__PENGUIN_PHASE_E_NATIVE_INVOKE__;
    if (fixtureInvoke) {
      return (await fixtureInvoke(command, args)) as T;
    }
  }

  const nativeInvoke = window.__TAURI_INTERNALS__?.invoke;
  if (typeof nativeInvoke !== "function") {
    throw new Error("native Phase E Tauri invoke is unavailable");
  }
  return (await nativeInvoke(command, args, options as never)) as T;
}
