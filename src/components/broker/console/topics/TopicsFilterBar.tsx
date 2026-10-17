import { Star } from "lucide-react";
import type { TopicsFilters } from "@/lib/broker-console/workspace-state";
import { ConsoleSelect } from "../primitives/ConsoleSelect";

const KINDS = [
  { value: "all", label: "All kinds" },
  { value: "persistent", label: "Persistent" },
  { value: "non-persistent", label: "Non-persistent" },
];

export function TopicsFilterBar({ filters, onChange, caption }: { filters: TopicsFilters; onChange(next: TopicsFilters): void; caption: string }) {
  return (
    <div className="bc-filter-bar">
      <input className="bc-input" aria-label="Filter topics" placeholder="Filter or paste a topic URI" value={filters.text}
        onChange={(event) => onChange({ ...filters, text: event.target.value })} />
      <button type="button" className="bc-chip" aria-pressed={filters.problemsOnly} onClick={() => onChange({ ...filters, problemsOnly: !filters.problemsOnly })}>Problems only</button>
      <ConsoleSelect label="Persistence" value={filters.kind} options={KINDS} onChange={(kind) => onChange({ ...filters, kind: kind as TopicsFilters["kind"] })} />
      <button type="button" className="bc-chip" aria-label="Favorites only" aria-pressed={filters.favoritesOnly} onClick={() => onChange({ ...filters, favoritesOnly: !filters.favoritesOnly })}>
        <Star size={13} aria-hidden="true" fill={filters.favoritesOnly ? "currentColor" : "none"} />
      </button>
      {/* The caption wraps (never ellipsis) and the title repeats it whole, so the partial suffix is never lost. */}
      <span className="bc-caption" role="status" title={caption}>{caption}</span>
    </div>
  );
}
