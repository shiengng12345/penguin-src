import type { ReactNode } from "react";
import type { ConsoleTabView } from "@/hooks/useConsoleWorkspace";
import { InfoTip } from "../primitives/InfoTip";

type Tone = "grey" | "red" | "amber";

/** One sentence, at most one action, and an ⓘ only when the tab carries real
 *  evidence beyond the sentence. None of these states reads from the broker:
 *  only the open rule (after confirm) does. */
export function WorkspaceStates({ tab, onOpen, onClose }: { tab: ConsoleTabView; onOpen(): void; onClose(): void }) {
  const status = tab.status;
  const line = (text: string, tone: Tone, role: "alert" | "status" | undefined, evidence: ReactNode, action?: [string, () => void]) => (
    <div className="bc-ws-state">
      <p className="bc-sentence" data-tone={tone} role={role}>{text}</p>
      {evidence && <InfoTip label="Tab state">{evidence}</InfoTip>}
      {action && <button type="button" className="bc-button" onClick={action[1]}>{action[0]}</button>}
    </div>
  );
  switch (status.state) {
    case "restored":
      return line("Not opened in this session.", "grey", undefined, null, ["Open", onOpen]);
    case "opening":
      return <div className="bc-ws-state"><p role="status" className="bc-sentence" data-tone="grey">Opening…</p></div>;
    case "confirm":
      // The alertdialog announces itself; this line is not a second announcement.
      return line("Waiting for your confirmation to open this topic.", "amber", undefined, null);
    case "notFound":
      return line("This topic no longer exists.", "red", "alert", status.evidence, ["Close tab", onClose]);
    case "failed":
      return line(status.message, "red", "alert", status.evidence, ["Retry", onOpen]);
    case "gone":
      return line(status.sentence, "amber", "status", status.evidence, ["Close tab", onClose]);
    default:
      return null;
  }
}
