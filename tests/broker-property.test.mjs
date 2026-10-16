import assert from "node:assert/strict";
import { test } from "node:test";
import fc from "fast-check";
import { foldTopics, mapHttpError, mapTransportError, paginate } from "@penguin/broker-core";

const topicSegment = fc.stringMatching(/^[a-z][a-z0-9-]{0,12}$/);
const topicCase = fc.uniqueArray(
  fc.record({
    name: topicSegment,
    partitions: fc.integer({ min: 0, max: 6 }),
  }),
  { selector: (value) => value.name, maxLength: 24 },
);

test("property: partition folding preserves one logical row and valid partition ownership", () => {
  fc.assert(
    fc.property(topicCase, (cases) => {
      const allTopics = [];
      const partitionedTopics = [];
      for (const item of cases) {
        if (item.partitions === 0) {
          allTopics.push(`persistent://public/default/${item.name}`);
        } else {
          partitionedTopics.push(`persistent://public/default/${item.name}`);
          for (let index = 0; index < item.partitions; index += 1) {
            allTopics.push(`persistent://public/default/${item.name}-partition-${index}`);
          }
        }
      }

      const folded = foldTopics(allTopics, partitionedTopics);
      assert.equal(folded.length, cases.length);
      assert.equal(new Set(folded.map((topic) => topic.fullName)).size, folded.length);

      for (const topic of folded) {
        assert.equal(new Set(topic.partitionNames).size, topic.partitionNames.length);
        assert.equal(topic.partitions, topic.partitionNames.length);
        for (const partition of topic.partitionNames) {
          assert.match(partition, new RegExp(`${topic.fullName}-partition-[0-9]+$`));
        }
      }

      for (let index = 1; index < folded.length; index += 1) {
        assert.ok(
          folded[index - 1].fullName.localeCompare(folded[index].fullName) <= 0,
          "folded topics must have a deterministic order",
        );
      }
    }),
    { numRuns: 250, seed: 20260918 },
  );
});

test("property: arbitrary HTTP failure shapes always produce an actionable typed error", () => {
  fc.assert(
    fc.property(
      fc.integer({ min: 100, max: 599 }),
      fc.string({ maxLength: 256 }),
      fc.string({ maxLength: 120 }),
      (status, reason, path) => {
        const error = mapHttpError(status, reason || null, path);
        assert.equal(typeof error.code, "string");
        assert.ok(error.code.length > 0);
        assert.equal(typeof error.message, "string");
        assert.ok(error.message.length > 0);
        assert.equal(typeof error.retryable, "boolean");
      },
    ),
    { numRuns: 500, seed: 20260919 },
  );
});

test("property: transport taxonomy stays closed for every diagnostic message", () => {
  const kinds = ["connect", "timeout", "tls", "read", "parse", "unknown"];
  fc.assert(
    fc.property(fc.constantFrom(...kinds), fc.string({ maxLength: 256 }), (kind, message) => {
      const error = mapTransportError({ kind, message });
      assert.equal(typeof error.code, "string");
      assert.ok(error.code.length > 0);
      assert.equal(typeof error.retryable, "boolean");
      assert.ok(error.message.length > 0);
    }),
    { numRuns: 300, seed: 20260920 },
  );
});

test("property: pagination keeps filtered totals and bounded page slices", () => {
  const item = fc.record({
    id: fc.integer({ min: 0, max: 100_000 }),
    name: fc.string({ maxLength: 48 }),
  });
  fc.assert(
    fc.property(
      fc.array(item, { maxLength: 160 }),
      fc.string({ maxLength: 24 }),
      fc.integer({ min: -40, max: 240 }),
      fc.integer({ min: -8, max: 64 }),
      (items, search, offset, limit) => {
        const page = paginate(
          items,
          { search, sortBy: "name", sortDir: "asc", offset, limit },
          (value) => value.name,
          (value) => value.name,
        );
        const needle = search.trim().toLowerCase();
        const expected = items
          .filter((value) => needle === "" || value.name.toLowerCase().includes(needle))
          .slice()
          .sort((left, right) => {
            if (left.name === right.name) return 0;
            return left.name < right.name ? -1 : 1;
          });
        const expectedOffset = Math.max(0, offset);
        const expectedLimit = Math.max(1, limit);

        assert.equal(page.total, expected.length);
        assert.equal(page.offset, expectedOffset);
        assert.equal(page.limit, expectedLimit);
        assert.deepEqual(
          page.items,
          expected.slice(expectedOffset, expectedOffset + expectedLimit),
        );
      },
    ),
    { numRuns: 300, seed: 20260921 },
  );
});
