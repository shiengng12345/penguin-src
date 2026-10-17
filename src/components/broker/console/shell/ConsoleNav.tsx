import { Cable, ListTree, Users, type LucideIcon } from "lucide-react";
import type { ConsoleDestination } from "@/lib/broker-console/workspace-state";

const ITEMS: Array<[ConsoleDestination, string, LucideIcon]> = [
  ["topics", "Topics", ListTree],
  ["subscriptions", "Subscriptions", Users],
  ["connections", "Connections", Cable],
];

/** Native buttons in DOM order: Tab reaches each, Enter/Space activates. */
export function ConsoleNav({ destination, onNavigate }: { destination: ConsoleDestination; onNavigate(destination: ConsoleDestination): void }) {
  return (
    <nav className="bc-nav" aria-label="Broker destinations">
      {ITEMS.map(([value, label, Icon]) => (
        <button key={value} type="button" aria-label={label} title={label} aria-current={destination === value ? "page" : undefined} onClick={() => onNavigate(value)}>
          <Icon size={16} aria-hidden="true" /><span className="bc-nav-label">{label}</span>
        </button>
      ))}
    </nav>
  );
}
