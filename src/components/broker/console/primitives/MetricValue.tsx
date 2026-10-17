import { cn } from "@/lib/utils";
import { valuePrefix, type DisplayValue } from "@/lib/broker-console/values";
import { InfoTip } from "./InfoTip";

/** Measured, approximate (≈), lower bound (≥) and unavailable (— + ⓘ) never
 *  look alike (spec §3.2, Invariant 6). A lower bound already says "at
 *  least", so it never also carries ≈; a lower bound of "<0.1" renders "<0.1". */
export function MetricValue({ value, label, className }: { value: DisplayValue; label: string; className?: string }) {
  if (value.kind === "unavailable") {
    return (
      <span className={cn("bc-num bc-unavailable", className)} data-value-state="unavailable">
        <span aria-hidden="true">—</span>
        <span className="sr-only">Unavailable</span>
        <InfoTip label={label}>{value.reason}</InfoTip>
      </span>
    );
  }
  const state = value.kind === "lowerBound" ? "lowerBound" : value.approximate ? "approximate" : "measured";
  return <span className={cn("bc-num", className)} data-value-state={state}>{valuePrefix(value)}{value.text}</span>;
}
