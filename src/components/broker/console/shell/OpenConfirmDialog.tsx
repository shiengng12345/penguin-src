import { useEffect, useRef, type KeyboardEvent } from "react";
import type { ConsoleTabView } from "@/hooks/useConsoleWorkspace";
import { openConfirmSentence } from "@/lib/broker-console/inactive-policy-copy";

/** The §4.2 open confirm: the one sentence is generated from Rust's answer.
 *  Focus starts on Cancel (the safe default). Escape is handled on the dialog,
 *  so an open ⓘ tip or status popover (capture phase) takes it first and the
 *  drawer (which skips defaultPrevented keys) only sees it afterwards. */
export function OpenConfirmDialog({ pending, onConfirm, onCancel }: { pending: ConsoleTabView | null; onConfirm(key: string): void; onCancel(key: string): void }) {
  const cancel = useRef<HTMLButtonElement>(null);
  const key = pending?.key ?? null;
  useEffect(() => { if (key) cancel.current?.focus(); }, [key]);
  if (!pending || pending.status.state !== "confirm") return null;
  const { result } = pending.status;
  const onKeyDown = (event: KeyboardEvent) => {
    if (event.key !== "Escape" || event.nativeEvent.isComposing) return;
    event.preventDefault();
    onCancel(pending.key);
  };
  return (
    <div className="bc-confirm" role="alertdialog" aria-label={`Open ${pending.target.shortName}?`} aria-describedby="bc-confirm-text" onKeyDown={onKeyDown}>
      <p id="bc-confirm-text">{openConfirmSentence({ loadState: result.loadState, policy: result.policy, partitioned: result.partitioned })}</p>
      <div className="bc-confirm-actions">
        <button type="button" className="bc-button" ref={cancel} onClick={() => onCancel(pending.key)}>Cancel</button>
        <button type="button" className="bc-button" data-variant="primary" onClick={() => onConfirm(pending.key)}>Open anyway</button>
      </div>
    </div>
  );
}
