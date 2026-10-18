// Partial partition coverage of an opened partitioned topic's refresh (spec §4.2, Invariant 6;
// Plan 1b `metricsAreLowerBounds`, final review I4): an aggregate over only some partitions gives
// lower bounds, shown with "≥" and one coverage sentence, never as complete.
import type { ObservedTopicWorkspace } from "@penguin/broker-contracts";

export function partitionCoverage(data: ObservedTopicWorkspace): string | null {
  if (!data.metricsAreLowerBounds) return null;
  const listed = data.partitionsListed ?? 0;
  return data.partitionCount === null
    ? `Covers ${listed} listed partitions; the partition count is unknown.`
    : `Covers ${listed} of ${data.partitionCount} partitions.`;
}
