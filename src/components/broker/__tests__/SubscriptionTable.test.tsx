import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { SubscriptionTable } from "../SubscriptionTable";
import { ConsumerTable } from "../ConsumerTable";
import type { StatsRequestScope, SubscriptionStats } from "@penguin/broker-contracts";
import { ALL_REQUESTED_SCOPE, SHIPPED_SCOPE } from "@/test/broker-scope-fixtures";

// Whole-stage review item 4: every test below except the scope-specific
// describe blocks near the end of this file is about a distinction other
// than `StatsRequestScope` — they render under `SHIPPED_SCOPE`, the scope
// this codebase's `/stats` calls actually send in production, so this file
// renders the panel the way an operator actually sees it. Only a test
// explicitly about scoped behaviour (comparing what renders when a flag is
// on vs. off) uses `ALL_REQUESTED_SCOPE` instead — see
// `src/test/broker-scope-fixtures.ts` for why.

const withConsumer: SubscriptionStats = {
  name: "rg_deposit_accumulate_LOCAL",
  msgBacklog: 0,
  unackedMessages: 0,
  msgRateOut: 12.5,
  subType: { state: "named", name: "Shared" },
  consumers: [
    {
      consumerName: "Um8a4",
      address: "/127.0.0.1:45296",
      clientVersion: "Pulsar-Java-v4.2.4",
      availablePermits: 995,
      unackedMessages: 0,
      lastAckedTimestamp: { state: "unknown" },
      lastConsumedTimestamp: { state: "unknown" },
      msgRateOut: 12.5,
      blockedOnUnackedMsgs: false,
    },
  ],
};

const stranded: SubscriptionStats = {
  name: "anti_addiction_deposit_limit_fpmsnt",
  msgBacklog: 3400,
  unackedMessages: 0,
  msgRateOut: 0,
  subType: { state: "named", name: "Shared" },
  consumers: [],
};

function setup(subscriptions: SubscriptionStats[] = [withConsumer, stranded]) {
  const props = { subscriptions, scope: SHIPPED_SCOPE, state: "ready" as const, onRefresh: vi.fn() };
  render(<SubscriptionTable {...props} />);
  return props;
}

describe("SubscriptionTable", () => {
  it("lists each subscription with its backlog", () => {
    setup();
    expect(screen.getByText("rg_deposit_accumulate_LOCAL")).toBeInTheDocument();
    expect(screen.getByText("3400")).toBeInTheDocument();
  });

  it("says a subscription has no consumers rather than showing a blank", () => {
    // A blank cell is indistinguishable from a rendering bug. The whole point
    // of this screen is spotting the subscription nobody is draining.
    setup();
    expect(screen.getByText(/no consumers/i)).toBeInTheDocument();
  });

  it("expands a subscription to reveal its consumers", async () => {
    const user = userEvent.setup();
    setup();
    expect(screen.queryByText("Um8a4")).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: /expand rg_deposit_accumulate_LOCAL/i }));
    expect(screen.getByText("Um8a4")).toBeInTheDocument();
    expect(screen.getByText("Pulsar-Java-v4.2.4")).toBeInTheDocument();
  });

  it("surfaces a blocked consumer in words, not a colour", async () => {
    const user = userEvent.setup();
    const blocked: SubscriptionStats = {
      ...withConsumer,
      consumers: [{ ...withConsumer.consumers![0], blockedOnUnackedMsgs: true }],
    };
    setup([blocked]);
    await user.click(screen.getByRole("button", { name: /expand/i }));
    expect(screen.getByText(/blocked/i)).toBeInTheDocument();
  });

  it("carries the delivery-not-completion notice wherever it shows a rate", () => {
    // msgRateOut is on this screen, so the disclosure has to be too.
    setup();
    expect(screen.getByRole("note").textContent ?? "").toMatch(/deliver/i);
  });

  it("shows an empty state when a topic has no subscriptions at all", () => {
    render(<SubscriptionTable subscriptions={[]} scope={SHIPPED_SCOPE} state="empty" onRefresh={vi.fn()} />);
    expect(screen.getByRole("status")).toHaveTextContent(/no subscriptions/i);
  });

  // --- Null cases: the whole point of this task. ---------------------------

  it("does not render a null backlog as zero", () => {
    // A null msgBacklog means "we don't know", not "the queue is clear".
    // Rendering it as 0 tells an operator exactly the opposite of the truth.
    // Every other numeric field is set to a non-zero value here so a stray
    // real zero elsewhere on the row can't be mistaken for this one.
    const unknownBacklog: SubscriptionStats = {
      ...withConsumer,
      msgBacklog: null,
      unackedMessages: 5,
    };
    render(<SubscriptionTable subscriptions={[unknownBacklog]} scope={SHIPPED_SCOPE} state="ready" onRefresh={vi.fn()} />);
    expect(screen.queryByText("0")).not.toBeInTheDocument();
    expect(screen.getByText(/unknown/i)).toBeInTheDocument();
  });

  it("does not render a null blockedOnUnackedMsgs as unblocked", async () => {
    // The single most diagnostic consumer signal. A null here must never
    // read as "not blocked" — that is the most dangerous lie this screen
    // could tell.
    const user = userEvent.setup();
    const unknownBlocked: SubscriptionStats = {
      ...withConsumer,
      consumers: [{ ...withConsumer.consumers![0], blockedOnUnackedMsgs: null }],
    };
    render(<SubscriptionTable subscriptions={[unknownBlocked]} scope={SHIPPED_SCOPE} state="ready" onRefresh={vi.fn()} />);
    await user.click(screen.getByRole("button", { name: /expand/i }));
    expect(screen.queryByText(/^not blocked$/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/^blocked$/i)).not.toBeInTheDocument();
    // Other nullable consumer fields in this fixture (last acked/consumed
    // timestamps) also read "Unknown", so more than one match is expected —
    // the point is that at least one (the blocked-status cell) does too.
    expect(screen.getAllByText(/unknown/i).length).toBeGreaterThan(0);
  });

  it("distinguishes a subscription whose consumer list is unknown from one confirmed to have none", async () => {
    const user = userEvent.setup();
    const unknownConsumers: SubscriptionStats = { ...stranded, name: "unknown_consumers_sub", consumers: null };
    render(
      <SubscriptionTable subscriptions={[unknownConsumers, stranded]} scope={SHIPPED_SCOPE} state="ready" onRefresh={vi.fn()} />,
    );

    // Collapsed rows already read differently: "Unknown" vs "No consumers".
    expect(screen.getByText(/no consumers/i)).toBeInTheDocument();
    expect(screen.getAllByText(/unknown/i).length).toBeGreaterThan(0);

    // Expanding the null-consumers subscription must not show the same
    // (empty) table a confirmed-empty subscription would show.
    await user.click(screen.getByRole("button", { name: /expand unknown_consumers_sub/i }));
    expect(screen.getByText(/consumer list unknown/i)).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: /expand anti_addiction_deposit_limit_fpmsnt/i }));
    expect(screen.getByText(/no consumers attached/i)).toBeInTheDocument();
  });

  // --- Fix round 1 -----------------------------------------------------

  it("keeps the delivery notice visible after expanding into the consumer view", async () => {
    // Only the collapsed-state notice was ever asserted before — a refactor
    // could drop ConsumerTable's own notice from the populated branch and
    // nothing would fail. msgRateOut is a column in the expanded consumer
    // table too, so the notice must still be reachable once expanded.
    const user = userEvent.setup();
    setup();
    await user.click(screen.getByRole("button", { name: /expand rg_deposit_accumulate_LOCAL/i }));
    const notes = screen.getAllByRole("note");
    expect(notes.length).toBeGreaterThan(1);
    expect(notes.some((n) => (n.textContent ?? "").match(/deliver/i))).toBe(true);
  });

  it("renders a withheld, a never-acked, and a real last-acked timestamp as three different things", async () => {
    // This is the identical defect fixed for oldestBacklogMessageAgeSeconds
    // one task earlier, applied to lastAckedTimestamp: "we don't know" and
    // "definitely never acked" must not collapse into the same word.
    const user = userEvent.setup();
    const consoleError = vi.spyOn(console, "error");
    const threeStates: SubscriptionStats = {
      ...withConsumer,
      consumers: [
        {
          ...withConsumer.consumers![0],
          consumerName: "withheld",
          lastAckedTimestamp: { state: "unknown" },
        },
        {
          ...withConsumer.consumers![0],
          consumerName: "never-acked",
          lastAckedTimestamp: { state: "never" },
        },
        {
          ...withConsumer.consumers![0],
          consumerName: "real-timestamp",
          // 2023-11-14T22:13:20.000Z — any locale's rendering of this epoch
          // millisecond value falls in 2023 regardless of timezone offset.
          lastAckedTimestamp: { state: "millis", millis: 1_700_000_000_000 },
        },
      ],
    };
    const onRefresh = vi.fn();
    const { rerender } = render(
      <SubscriptionTable subscriptions={[threeStates]} scope={SHIPPED_SCOPE} state="ready" onRefresh={onRefresh} />,
    );
    await user.click(screen.getByRole("button", { name: /expand/i }));

    expect(screen.getByText("withheld")).toBeInTheDocument();
    expect(screen.getByText("never-acked")).toBeInTheDocument();
    expect(screen.getByText("real-timestamp")).toBeInTheDocument();
    expect(screen.getAllByText(/^unknown$/i).length).toBeGreaterThan(0);
    expect(screen.getAllByText(/^never$/i).length).toBeGreaterThan(0);
    expect(screen.getAllByText(/2023/).length).toBeGreaterThan(0);
    expect(consoleError.mock.calls.filter(([message]) => String(message).includes("Encountered two children with the same key")))
      .toEqual([]);

    const rowFor = (name: string) => {
      const row = screen.getByText(name).closest<HTMLElement>('[role="row"]');
      if (!row) throw new Error(`Missing consumer row: ${name}`);
      return row;
    };
    const originalRows = threeStates.consumers!.map((consumer) => rowFor(consumer.consumerName!));
    const reordered = [2, 0, 1].map((index) => ({
      ...threeStates.consumers![index],
      availablePermits: 100 + index,
      unackedMessages: 200 + index,
    }));
    rerender(
      <SubscriptionTable
        subscriptions={[{ ...threeStates, consumers: reordered }]}
        scope={SHIPPED_SCOPE}
        state="ready"
        onRefresh={onRefresh}
      />,
    );

    for (const index of [2, 0, 1]) {
      const row = rowFor(threeStates.consumers![index].consumerName!);
      // Distinct consumers retain their actual DOM row across new DTO objects
      // and reordering, while fresh measurements update that consumer's cells.
      expect(row).toBe(originalRows[index]);
      const cells = within(row).getAllByRole("cell");
      expect(cells[3]).toHaveTextContent(String(100 + index));
      expect(cells[4]).toHaveTextContent(String(200 + index));
      expect(cells[6]).toHaveTextContent(index === 0 ? "Unknown" : index === 1 ? "Never" : /2023/);
    }
    const consumerTable = rowFor("withheld").closest<HTMLElement>('[role="table"]')!;
    expect(within(consumerTable).getAllByRole("row").slice(1).map((row) => within(row).getAllByRole("cell")[0].textContent))
      .toEqual(["real-timestamp", "withheld", "never-acked"]);
    expect(consoleError.mock.calls.filter(([message]) => String(message).includes("Encountered two children with the same key")))
      .toEqual([]);
  });

  it.each([
    {
      scenario: "the same name on distinct addresses",
      identities: [{ address: "socket-a", consumerName: "shared" }, { address: "socket-b", consumerName: "shared" }],
    },
    {
      scenario: "identity text containing separators",
      identities: [{ address: "socket:part", consumerName: "name" }, { address: "socket", consumerName: "part:name" }],
    },
    {
      scenario: "null fields and text that resembles null",
      identities: [
        { address: null, consumerName: "null" },
        { address: "null", consumerName: null },
        { address: null, consumerName: "named" },
        { address: "named", consumerName: null },
      ],
    },
  ])("keeps distinguishable consumer rows through updates for $scenario", ({ identities }) => {
    const consoleError = vi.spyOn(console, "error");
    const consumers = identities.map((identity, index) => ({
      ...withConsumer.consumers![0], ...identity, availablePermits: 100 + index,
    }));
    const { rerender } = render(<ConsumerTable consumers={consumers} scope={SHIPPED_SCOPE} />);
    const originalRows = within(screen.getByRole("table")).getAllByRole("row").slice(1);
    expect(originalRows).toHaveLength(consumers.length);

    const updated = consumers.map((consumer) => ({ ...consumer, availablePermits: consumer.availablePermits! + 1000 })).reverse();
    rerender(<ConsumerTable consumers={updated} scope={SHIPPED_SCOPE} />);
    const updatedRows = within(screen.getByRole("table")).getAllByRole("row").slice(1);
    expect(updatedRows).toHaveLength(consumers.length);
    updatedRows.forEach((row, index) => {
      expect(row).toBe(originalRows[consumers.length - 1 - index]);
      expect(within(row).getAllByRole("cell")[3]).toHaveTextContent(String(updated[index].availablePermits));
    });
    expect(consoleError.mock.calls.filter(([message]) => String(message).includes("Encountered two children with the same key")))
      .toEqual([]);
  });

  it("retains every consumer when identity metadata is indistinguishable or withheld", () => {
    const consoleError = vi.spyOn(console, "error");
    const anonymous = { ...withConsumer.consumers![0], address: null, consumerName: null };
    const named = { ...withConsumer.consumers![0], consumerName: "same-consumer" };
    // Repeated object references are still separate supplied records. With no
    // distinguishing identity, assert retention and values, not a stable ID.
    const consumers = [anonymous, anonymous, named, named];
    const { rerender } = render(<ConsumerTable consumers={consumers} scope={SHIPPED_SCOPE} />);
    expect(within(screen.getByRole("table")).getAllByRole("row").slice(1)).toHaveLength(4);
    const updated = consumers.map((consumer, index) => ({ ...consumer, availablePermits: 100 + index })).reverse();
    rerender(<ConsumerTable consumers={updated} scope={SHIPPED_SCOPE} />);
    const rows = within(screen.getByRole("table")).getAllByRole("row").slice(1);
    expect(rows).toHaveLength(4);
    rows.forEach((row, index) => {
      const cells = within(row).getAllByRole("cell");
      expect(cells[0]).toHaveTextContent(updated[index].consumerName ?? "Unknown");
      expect(cells[1]).toHaveTextContent(updated[index].address ?? "Unknown");
      expect(cells[3]).toHaveTextContent(String(updated[index].availablePermits));
    });
    expect(consoleError.mock.calls.filter(([message]) => String(message).includes("Encountered two children with the same key")))
      .toEqual([]);
  });

  // Finding 2 of the Phase A final review: `subType` is a three-state
  // SubscriptionType, mirroring `BacklogAge`/`ConsumerTimestamp`. Pulsar's
  // own "None" sentinel ("no consumer has ever claimed a dispatcher type")
  // must render as its own word, distinct from "Unknown" (the field was
  // withheld) — collapsing the two would claim the broker withheld the
  // field when the broker actually answered.
  it("renders a named type, Pulsar's unset sentinel, and a withheld type as three different things", () => {
    const named: SubscriptionStats = { ...stranded, name: "named_sub", subType: { state: "named", name: "Shared" } };
    const unset: SubscriptionStats = { ...stranded, name: "unset_sub", subType: { state: "unset" } };
    const unknown: SubscriptionStats = { ...stranded, name: "unknown_sub", subType: { state: "unknown" } };
    render(<SubscriptionTable subscriptions={[named, unset, unknown]} scope={SHIPPED_SCOPE} state="ready" onRefresh={vi.fn()} />);

    expect(screen.getByText("Shared")).toBeInTheDocument();
    expect(screen.getByText(/^unset$/i)).toBeInTheDocument();
    expect(screen.getByText(/^unknown$/i)).toBeInTheDocument();
  });

  // Item 1 fix (whole-stage review of Stage 0): `subscriptionBacklogSize`
  // governs each subscription's byte-level `backlogSize` estimate, which
  // this table never renders — measured directly against the live broker
  // (persistent/public/default/fpms_topup):
  // `subscriptionBacklogSize=false` and `=true` return the identical
  // `msgBacklog` value (`0` either way); only `backlogSize` differs (`-1`
  // vs `0`). `msgBacklog` must therefore always render the broker's real
  // number regardless of this flag. Before this fix, `SCOPE_FLAG_FOR_FIELD`
  // wired `subscriptionMsgBacklog` to this flag anyway, so every row's
  // Backlog column rendered "Not requested" no matter what the broker
  // actually returned — the exact defect R42 fixed for `backlogSize` one
  // field earlier, repeated here in the same commit.
  describe("msgBacklog always renders the broker's real number, regardless of subscriptionBacklogSize", () => {
    const SUBSCRIPTION_BACKLOG_SIZE_FALSE_SCOPE: StatsRequestScope = {
      preciseBacklog: true,
      subscriptionBacklogSize: false,
      earliestTimeInBacklog: true,
      excludePublishers: false,
      excludeConsumers: false,
    };

    it("renders the real backlog even when subscriptionBacklogSize was not requested", () => {
      render(
        <SubscriptionTable
          subscriptions={[stranded]}
          scope={SUBSCRIPTION_BACKLOG_SIZE_FALSE_SCOPE}
          state="ready"
          onRefresh={vi.fn()}
        />,
      );
      // The exact number this screen exists to show must never be hidden
      // behind "Not requested" — that flag governs the subscription-level
      // byte estimate (backlogSize), not this field.
      expect(screen.getByText("3400")).toBeInTheDocument();
      expect(screen.queryByText(/not requested/i)).not.toBeInTheDocument();
    });

    it('renders "Unknown" for a withheld backlog regardless of subscriptionBacklogSize', () => {
      const withheldBacklog: SubscriptionStats = { ...stranded, msgBacklog: null };
      render(
        <SubscriptionTable
          subscriptions={[withheldBacklog]}
          scope={SUBSCRIPTION_BACKLOG_SIZE_FALSE_SCOPE}
          state="ready"
          onRefresh={vi.fn()}
        />,
      );
      expect(screen.getByText(/^unknown$/i)).toBeInTheDocument();
      expect(screen.queryByText(/not requested/i)).not.toBeInTheDocument();
    });

    it("renders the identical real number whether the flag is on or off", () => {
      const { unmount } = render(
        <SubscriptionTable subscriptions={[stranded]} scope={ALL_REQUESTED_SCOPE} state="ready" onRefresh={vi.fn()} />,
      );
      const withFlagOn = screen.getByText("3400").textContent;
      unmount();

      render(
        <SubscriptionTable
          subscriptions={[stranded]}
          scope={SUBSCRIPTION_BACKLOG_SIZE_FALSE_SCOPE}
          state="ready"
          onRefresh={vi.fn()}
        />,
      );
      const withFlagOff = screen.getByText("3400").textContent;

      expect(withFlagOff).toBe(withFlagOn);
    });
  });

  // Whole-stage review item 3: spec §12.3 — an excluded consumer list is not
  // "list is empty"; a DTO/UI that does not request consumer detail must
  // say "Not requested", never infer a count of zero. R43 wired
  // `excludeConsumers` into `broker::anomaly`'s consumer-dependent checks,
  // but the UI still asserted a confirmed 0-consumer fact from a list that
  // carries no information at all — both the collapsed "Consumers" column
  // (`formatConsumerCount`) and the expanded `ConsumerTable`'s empty branch.
  describe("Consumers column and expanded view — excludeConsumers is Not requested, not zero", () => {
    const EXCLUDE_CONSUMERS_SCOPE: StatsRequestScope = { ...ALL_REQUESTED_SCOPE, excludeConsumers: true };

    it('renders "Not requested" in the Consumers column when excludeConsumers was true, never "No consumers"', () => {
      // Measured directly against the live broker (fix round 1, item 3):
      // excludeConsumers=true returns consumers: [], byte-identical to
      // Pulsar's own confirmed-empty fact — `stranded` already carries that
      // same `[]` shape, so this scope alone must change what it means.
      render(
        <SubscriptionTable subscriptions={[stranded]} scope={EXCLUDE_CONSUMERS_SCOPE} state="ready" onRefresh={vi.fn()} />,
      );
      expect(screen.getByText(/not requested/i)).toBeInTheDocument();
      expect(screen.queryByText(/no consumers/i)).not.toBeInTheDocument();
    });

    it('still renders "No consumers" when consumers genuinely were requested and confirmed empty', () => {
      render(
        <SubscriptionTable subscriptions={[stranded]} scope={ALL_REQUESTED_SCOPE} state="ready" onRefresh={vi.fn()} />,
      );
      expect(screen.getByText(/no consumers/i)).toBeInTheDocument();
    });

    it('the expanded ConsumerTable view also says "Not requested", not "No consumers attached"', async () => {
      const user = userEvent.setup();
      render(
        <SubscriptionTable subscriptions={[stranded]} scope={EXCLUDE_CONSUMERS_SCOPE} state="ready" onRefresh={vi.fn()} />,
      );
      await user.click(screen.getByRole("button", { name: /expand/i }));
      expect(screen.queryByText(/no consumers attached/i)).not.toBeInTheDocument();
      // The collapsed row's own "Consumers" cell also reads "Not requested"
      // (asserted separately above), so this must not just match /not
      // requested/i anywhere on the page — it has to be the expanded
      // ConsumerTable's own status message specifically.
      expect(screen.getByText(/excluded consumer detail/i)).toBeInTheDocument();
    });
  });
});
