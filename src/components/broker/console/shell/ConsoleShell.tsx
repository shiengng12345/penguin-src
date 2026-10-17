import type { ReactNode } from "react";
import type { ConsoleDestination } from "@/lib/broker-console/workspace-state";
import { ConsoleNav } from "./ConsoleNav";
import "../console.css";

/** Top bar (48px) + nav (176px, icons under 1100px) + page, with the single
 *  shared right drawer layered inside the page area (spec §3, §5). */
export function ConsoleShell({ topBar, destination, onNavigate, density, drawer, children }: {
  topBar: ReactNode; destination: ConsoleDestination; onNavigate(destination: ConsoleDestination): void;
  density: "compact" | "comfortable"; drawer?: ReactNode; children: ReactNode;
}) {
  return (
    <section className="broker-console" aria-label="Broker console" data-density={density}>
      {topBar}
      <div className="bc-shell">
        <ConsoleNav destination={destination} onNavigate={onNavigate} />
        <main className="bc-shell-main" data-destination={destination}>
          {children}
          {drawer}
        </main>
      </div>
    </section>
  );
}
