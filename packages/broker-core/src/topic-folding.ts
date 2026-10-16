// packages/broker-core/src/topic-folding.ts
import type { TopicSummary } from "@penguin/broker-contracts";

const PARTITION_SUFFIX = /-partition-(\d+)$/;
const MAX_U64 = 18_446_744_073_709_551_615n;
const UTF8_ENCODER = new TextEncoder();

interface PartitionSuffix {
  parent: string;
  index: bigint;
}

function parsePartitionSuffix(name: string): PartitionSuffix | null {
  const match = name.match(PARTITION_SUFFIX);
  if (!match || match.index === undefined) return null;
  const index = BigInt(match[1]);
  if (index > MAX_U64) return null;
  return { parent: name.slice(0, match.index), index };
}

/** Rust's `String::cmp` compares UTF-8 bytes. JavaScript's `<` and
 * `localeCompare` do not guarantee that order for non-ASCII or locale data,
 * so the two implementations use this explicit deterministic comparator. */
function compareUtf8Bytes(left: string, right: string): number {
  const a = UTF8_ENCODER.encode(left);
  const b = UTF8_ENCODER.encode(right);
  const length = Math.min(a.length, b.length);
  for (let index = 0; index < length; index += 1) {
    if (a[index] !== b[index]) return a[index] - b[index];
  }
  return a.length - b.length;
}

function parse(fullName: string): Omit<TopicSummary, "partitions" | "partitionNames"> {
  // persistent://tenant/namespace/short
  const separator = fullName.indexOf("://");
  const scheme = separator >= 0 ? fullName.slice(0, separator) : fullName;
  const rest = separator >= 0 ? fullName.slice(separator + 3) : "";
  const [tenant, namespace, ...shortParts] = (rest ?? "").split("/");
  return {
    fullName,
    shortName: shortParts.join("/"),
    tenant: tenant ?? "",
    namespace: namespace ?? "",
    persistent: scheme === "persistent",
  };
}

/**
 * Admin REST's topic list returns expanded partitions
 * (`events-partition-0..2`) while only `/partitioned` knows the logical topic
 * (`events`). Rendering the raw list shows one topic as N rows. This folds them.
 *
 * Membership is decided by the `/partitioned` list, never by the name pattern
 * alone — a topic legitimately named `my-partition-plan` must survive intact.
 */
export function foldTopics(allTopics: string[], partitionedTopics: string[]): TopicSummary[] {
  const parents = new Set(partitionedTopics);
  const byParent = new Map<string, string[]>();
  const standalone: string[] = [];
  const seenTopics = new Set<string>();

  for (const name of allTopics) {
    // Admin REST arrays can repeat entries during a concurrent topology
    // change. A raw topic name is one physical identity, so consume it once.
    if (seenTopics.has(name)) continue;
    seenTopics.add(name);

    // Some brokers return both the logical parent and its expanded
    // partitions. The parent is represented by the folded row below; keeping
    // it as a standalone row would duplicate one logical topic.
    if (parents.has(name)) continue;

    const suffix = parsePartitionSuffix(name);
    const candidateParent = suffix?.parent ?? null;

    if (candidateParent && parents.has(candidateParent)) {
      const list = byParent.get(candidateParent) ?? [];
      list.push(name);
      byParent.set(candidateParent, list);
    } else {
      standalone.push(name);
    }
  }

  const folded: TopicSummary[] = standalone.map((name) => ({
    ...parse(name),
    partitions: 0,
    partitionNames: [],
  }));

  for (const parent of parents) {
    // Rust port: this relies on Array.prototype.sort being a STABLE sort
    // (guaranteed by spec since ES2019). Use `sort_by`, not `sort_unstable_by`.
    const partitionNames = (byParent.get(parent) ?? []).sort((a, b) => {
      const ai = parsePartitionSuffix(a)?.index ?? 0n;
      const bi = parsePartitionSuffix(b)?.index ?? 0n;
      return ai < bi ? -1 : ai > bi ? 1 : 0;
    });
    // A `/partitioned` entry with no matching expanded partitions in
    // `allTopics` (e.g. Admin REST returned it but the topic list call raced
    // or was scoped differently) still gets a row here, with partitions: 0
    // and partitionNames: []. This is deliberate: it surfaces the mismatch
    // instead of silently dropping the logical topic. The Rust port must
    // reproduce this rather than filtering such parents out.
    folded.push({ ...parse(parent), partitions: partitionNames.length, partitionNames });
  }

  return folded.sort((a, b) => compareUtf8Bytes(a.fullName, b.fullName));
}
