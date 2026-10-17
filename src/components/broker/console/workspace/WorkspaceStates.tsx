import type { ReactNode } from "react";
import type { ConsoleTabView } from "@/hooks/useConsoleWorkspace";
import { InfoTip } from "../primitives/InfoTip";

type Tone = "grey" | "red" | "amber";

/** One sentence, one ⓘ with the evidence, at most one action. None of these
 *  states reads from the broker: only the open rule (after confirm) does. */
export function WorkspaceStates({ tab, onOpen, onClose }: { tab: ConsoleTabView; onOpen(): void; onClose(): void }) {
  const status = tab.status;
  const line = (text: string, tone: Tone, role: "alert" | "status" | undefined, evidence: ReactNode, action?: [string, () => void]) => (
    <div className="bc-ws-state">
      <p className="bc-sentence" data-tone={tone} role={role}>{text}</p>
      <InfoTip label="Tab state">{evidence}</InfoTip>
      {action && <button type="button" className="bc-button" onClick={action[1]}>{action[0]}</button>}
    </div>
  );
  switch (status.state) {
    case "restored":
      return line("Not opened in this session.", "grey", undefined, "Tabs come back by name only; nothing is read from the broker until you open the topic.", ["Open", onOpen]);
    case "opening":
      return <div className="bc-ws-state"><p role="status" className="bc-sentence" data-tone="grey">Opening…</p></div>;
    case "confirm":
      return line("Waiting for your confirmation to open this topic.", "amber", "status", "Opening an unloaded topic can make the broker load it; nothing is read until you confirm.");
    case "notFound":
      return line("This topic no longer exists.", "red", "alert", "The broker reported no such topic when it was opened.", ["Close tab", onClose]);
    case "failed":
      return line(status.message, "red", "alert", "The topic was not opened and no messages were read. Retry opens it again.", ["Retry", onOpen]);
    case "gone":
      return line(status.sentence, "amber", "status", "The broker reported this topic missing while it was open; its session was closed and refreshing stopped.", ["Close tab", onClose]);
    default:
      return null;
  }
}
