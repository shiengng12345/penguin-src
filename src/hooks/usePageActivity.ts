import { useEffect, useState } from "react";

/**
 * Non-essential broker polling must not continue while the webview is hidden
 * or the browser reports that it is offline. `navigator.onLine` is only a
 * transport hint, not proof that Pulsar is reachable; it is therefore used
 * solely to pause/resume scheduling, never as a broker health result.
 */
export function isPageActive(): boolean {
  const visible = typeof document === "undefined" || document.visibilityState !== "hidden";
  const online = typeof navigator === "undefined" || navigator.onLine !== false;
  return visible && online;
}

export function usePageActivity(): boolean {
  const [active, setActive] = useState(isPageActive);

  useEffect(() => {
    const update = () => setActive(isPageActive());
    document.addEventListener("visibilitychange", update);
    window.addEventListener("online", update);
    window.addEventListener("offline", update);
    return () => {
      document.removeEventListener("visibilitychange", update);
      window.removeEventListener("online", update);
      window.removeEventListener("offline", update);
    };
  }, []);

  return active;
}
