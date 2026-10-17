import type { ReactNode } from "react";
import { InfoTip } from "./InfoTip";

export type BadgeTone = "green" | "red" | "amber" | "grey" | "blue";

export function StateBadge({ tone, children, info, infoLabel }: { tone: BadgeTone; children: ReactNode; info?: string; infoLabel?: string }) {
  return (
    <span className="bc-badge" data-tone={tone}>
      {children}
      {info && <InfoTip label={infoLabel ?? (typeof children === "string" ? children : "Status")}>{info}</InfoTip>}
    </span>
  );
}
