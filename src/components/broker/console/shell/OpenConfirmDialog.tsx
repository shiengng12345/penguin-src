import { useEffect, useRef } from "react";
import type { ConsoleTabView } from "@/hooks/useConsoleWorkspace";
import { InfoTip } from "../primitives/InfoTip";
import { openConfirmSentence } from "@/lib/broker-console/inactive-policy-copy";

/** Layers that outrank the confirm for Escape (ⓘ tip, status popover, select
 *  list, and any modal dialog such as ⌘K or Create topic). */
const INNER_LAYERS = ".bc-popover, .bc-select-list, .bc-infotip-trigger[aria-expanded=\"true\"], [aria-modal=\"true\"]";

/** The §4.2 open confirm: the one sentence is generated from Rust's answer.
 *  Non-modal, but while mounted it is the topmost layer after ⓘ/popover/select
 *  and modal dialogs:
 *  Escape is claimed in the capture phase wherever focus is, so it closes
 *  before the drawer. Focus starts on Cancel and returns to the opener
 *  (or the selected tab) when the confirm is dismissed. */
export function OpenConfirmDialog({ pending, onConfirm, onCancel }: { pending: ConsoleTabView | null; onConfirm(key: string): void; onCancel(key: string): void }) {
  const cancel = useRef<HTMLButtonElement>(null);
  const cancelRef = useRef(onCancel);
  cancelRef.current = onCancel;
  const key = pending && pending.status.state === "confirm" ? pending.key : null;

  useEffect(() => {
    if (!key) return;
    const active = document.activeElement;
    const opener = active instanceof HTMLElement && active !== document.body ? active : null;
    cancel.current?.focus();
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented || event.isComposing) return;
      if (document.querySelector(INNER_LAYERS)) return;
      event.preventDefault();
      event.stopPropagation();
      cancelRef.current(key);
    };
    document.addEventListener("keydown", onKey, true);
    return () => {
      document.removeEventListener("keydown", onKey, true);
      const current = document.activeElement;
      if (current && current !== document.body && !current.closest(".bc-confirm")) return;
      const target = opener?.isConnected ? opener : document.querySelector<HTMLElement>('.broker-console [role="tab"][aria-selected="true"]');
      target?.focus();
    };
  }, [key]);

  if (!pending || pending.status.state !== "confirm") return null;
  const { result } = pending.status;
  return (
    <div className="bc-confirm" role="alertdialog" aria-label={`Open ${pending.target.shortName}?`} aria-describedby="bc-confirm-text">
      <p id="bc-confirm-text">{openConfirmSentence({ loadState: result.loadState, policy: result.policy, partitioned: result.partitioned })}</p>
      {/* An unreadable policy's reason sits behind ⓘ, outside the described sentence. */}
      {result.policy.status !== "known" && <InfoTip label="Policy">{result.policy.reason}</InfoTip>}
      <div className="bc-confirm-actions">
        <button type="button" className="bc-button" ref={cancel} onClick={() => onCancel(pending.key)}>Cancel</button>
        <button type="button" className="bc-button" data-variant="primary" onClick={() => onConfirm(pending.key)}>Open anyway</button>
      </div>
    </div>
  );
}
