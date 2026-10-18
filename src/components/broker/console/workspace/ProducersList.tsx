import type { PublisherStats } from "@penguin/broker-contracts";

const SHOWN = 5;

/** The one Producers list (Ruling E13): truncated with "+N more", never silently. */
export function ProducersList({ publishers, limit = SHOWN }: { publishers: PublisherStats[] | null | undefined; limit?: number }) {
  if (!publishers) return <p className="bc-sentence" data-tone="grey">Publisher detail was not returned.</p>;
  if (publishers.length === 0) return <p className="bc-sentence" data-tone="grey">No producers connected.</p>;
  return (
    <>
      <ul className="bc-plain-list">{publishers.slice(0, limit).map((publisher, index) => (
        <li key={index} className="bc-mono">{publisher.producerName ?? "—"}{publisher.address ? ` · ${publisher.address}` : ""}</li>
      ))}</ul>
      {publishers.length > limit && <p className="bc-sentence" data-tone="grey">+{publishers.length - limit} more</p>}
    </>
  );
}
