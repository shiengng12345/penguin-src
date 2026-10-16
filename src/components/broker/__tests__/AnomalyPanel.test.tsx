// AnomalyPanel tests — the Overview surface answers "what is wrong", never
// "how many topics exist" (ruling D-A3). Every test here guards one of the
// three states this panel must keep apart: genuinely all-clear, "some
// checks could not run" (which must never read as all-clear), and "the
// query itself failed" (which must never read as good news because the
// anomaly list happens to be empty). The truncation tests guard a fourth,
// related trap: an empty result over a partial sample is not a clean bill
// of health for the whole namespace.
import { fireEvent, render, screen, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { Anomaly, IndeterminateCheck } from "@penguin/broker-contracts";
import { AnomalyPanel } from "../AnomalyPanel";

// Typed explicitly against `Anomaly`/`IndeterminateCheck` rather than left
// to inference: a bare object literal infers `kind: string`, which lets a
// PascalCase or otherwise-wrong `AnomalyKind` slip through every UI test
// (Vitest transpiles without typechecking) and fail only `pnpm typecheck` —
// exactly the trap task-13-brief.md's controller correction calls out.
const anomalies: Anomaly[] = [
  {
    kind: "backlogWithNoConsumer", // camelCase on the wire — see anomaly.ts
    topic: "persistent://public/default/fpms_topup",
    subscription: "anti_addiction_deposit_limit_fpmsnt",
    detail: "subscription has a backlog but no connected consumer",
    observedValue: "3400 messages",
  },
];

const indeterminate: IndeterminateCheck[] = [
  {
    kind: "consumerBlockedOnUnacked",
    topic: "persistent://public/default/fpms_topup",
    subscription: "rg_deposit_accumulate_LOCAL",
    reason: "Pulsar did not report blockedOnUnackedMsgs for this consumer",
  },
];

describe("AnomalyPanel", () => {
  it.each(["empty", "stale"] as const)("preserves namespace findings alongside %s topic coverage", (state) => {
    const namespaceFailure: Anomaly = { kind: "capabilityProbeFailed", topic: "public/default", subscription: null, detail: "Version probe forbidden", observedValue: "Forbidden" };
    render(<AnomalyPanel anomalies={[namespaceFailure]} indeterminate={[{ ...namespaceFailure, reason: "Namespace check unavailable" }]} topicsSampled={0} topicsTotal={0} topicsUnavailable={0} state={state} onRefresh={vi.fn()} topicAction={() => vi.fn()}/>);
    expect(screen.getByRole("alert")).toHaveTextContent("Version probe forbidden");
    expect(screen.getByText(/Namespace check unavailable/)).toBeInTheDocument();
    expect(screen.getByText(/No topic checks ran/)).toBeInTheDocument();
    expect(screen.queryByText(/Nothing was checked|Every check ran/)).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Open topic" })).not.toBeInTheDocument();
  });
  it("shows the measured value, not just the rule that fired", () => {
    // "has a backlog" is a rule. "3400 messages" is what an operator acts on.
    render(<AnomalyPanel anomalies={anomalies} indeterminate={[]} topicsUnavailable={0} state="ready" onRefresh={vi.fn()} />);
    expect(screen.getByText(/3400 messages/)).toBeInTheDocument();
  });

  it("names the subscription and topic involved", () => {
    render(<AnomalyPanel anomalies={anomalies} indeterminate={[]} topicsUnavailable={0} state="ready" onRefresh={vi.fn()} />);
    expect(screen.getByText(/anti_addiction_deposit_limit_fpmsnt/, {selector:"span"})).toBeInTheDocument();
  });

  it("says no anomalies found rather than rendering nothing", () => {
    // A blank panel cannot be told apart from a failed query. The whole point
    // of this surface is that silence means something specific.
    render(<AnomalyPanel anomalies={[]} indeterminate={[]} topicsUnavailable={0} state="ready" onRefresh={vi.fn()} />);
    expect(screen.getByRole("status")).toHaveTextContent(/no anomalies/i);
  });

  it("does not claim all-clear when the query failed", () => {
    render(
      <AnomalyPanel
        anomalies={[]}
        indeterminate={[]}
        topicsUnavailable={0}
        state="error"
        errorMessage="Connection refused"
        onRefresh={vi.fn()}
      />,
    );
    expect(screen.getByRole("alert")).toHaveTextContent("Connection refused");
    expect(screen.queryByText(/no anomalies/i)).not.toBeInTheDocument();
  });

  // The case the plan never wrote (controller correction, task-13-brief.md):
  // an empty `anomalies` array next to a non-empty `indeterminate` is not
  // "checked and clear" — it is "some checks had nothing to look at". That
  // distinction is the entire point of five backend tasks.
  it("does not read empty anomalies as all-clear when checks could not run", () => {
    render(
      <AnomalyPanel anomalies={[]} indeterminate={indeterminate} topicsUnavailable={0} state="ready" onRefresh={vi.fn()} />,
    );
    expect(screen.queryByText(/no anomalies/i)).not.toBeInTheDocument();
    // The unrunnable check must be reported as a status, never an alarm —
    // an IndeterminateCheck is not a problem found.
    const notice = screen.getByRole("status");
    expect(notice).not.toHaveTextContent(/no anomalies/i);
    expect(notice).toHaveTextContent(/rg_deposit_accumulate_LOCAL/);
    expect(notice).toHaveTextContent(/not evaluated/i);
  });

  it("never uses role=alert for an indeterminate check — it is not an alarm", () => {
    render(
      <AnomalyPanel anomalies={[]} indeterminate={indeterminate} topicsUnavailable={0} state="ready" onRefresh={vi.fn()} />,
    );
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  // `truncated` plus the two counts are what stop "no anomalies" being
  // misread as "the namespace is clean" when only the first N of the
  // namespace's topics were actually sampled.
  //
  // Phase A final review, finding 1: `state="ready"` is unreachable here in
  // production. `build_overview` (topic_detail.rs) always pushes a
  // truncation warning when `truncated` is true, and `deriveOverviewResult`
  // turns any non-empty `warnings` into `state: "stale"` — so a truncated,
  // "ready" overview cannot actually happen. Uses the reachable combination.
  it("surfaces truncation so an empty result is not read as a full sweep", () => {
    render(
      <AnomalyPanel
        anomalies={[]}
        indeterminate={[]}
        topicsUnavailable={0}
        truncated={true}
        topicsSampled={50}
        topicsTotal={120}
        state="stale"
        warnings={["Sampled 50 of 120 topics in public/default (cap: 100)"]}
        onRefresh={vi.fn()}
      />,
    );
    const note = screen.getByRole("note");
    expect(note).toHaveTextContent(/50/);
    expect(note).toHaveTextContent(/120/);
  });

  it("does not mention truncation when the sample covered every topic", () => {
    render(
      <AnomalyPanel
        anomalies={[]}
        indeterminate={[]}
        topicsUnavailable={0}
        truncated={false}
        topicsSampled={12}
        topicsTotal={12}
        state="ready"
        onRefresh={vi.fn()}
      />,
    );
    expect(screen.queryByText(/first 12/i)).not.toBeInTheDocument();
  });

  it("shows a loading status instead of rendering nothing while the query is in flight", () => {
    render(<AnomalyPanel anomalies={[]} indeterminate={[]} topicsUnavailable={0} state="loading" onRefresh={vi.fn()} />);
    expect(screen.getByRole("status")).toHaveTextContent(/loading/i);
  });

  // Fix round 1, item 2: a namespace with zero topics is not the same fact
  // as "every check ran and found nothing" — zero checks ran because there
  // was nothing to check. Asserting a sweep happened is the same defect as
  // the indeterminate case, in different clothes.
  it("says no topics rather than claiming every check ran when the namespace is empty", () => {
    render(<AnomalyPanel anomalies={[]} indeterminate={[]} topicsUnavailable={0} state="empty" onRefresh={vi.fn()} />);
    const status = screen.getByRole("status");
    expect(status).toHaveTextContent(/no topics/i);
    expect(status).not.toHaveTextContent(/every check ran/i);
  });

  // Phase A final review, finding 1: a per-topic stats failure is a third
  // way the sweep can be incomplete, alongside truncation and indeterminate
  // checks. `topicsUnavailable > 0` must suppress "every check ran" exactly
  // like those two already do, even though `anomalies` and `indeterminate`
  // are both genuinely empty.
  it("does not claim every check ran when a sampled topic's stats were unavailable", () => {
    render(
      <AnomalyPanel
        anomalies={[]}
        indeterminate={[]}
        topicsUnavailable={1}
        state="stale"
        warnings={['topic "orders": stats unavailable (timed out)']}
        onRefresh={vi.fn()}
      />,
    );
    expect(screen.queryByText(/no anomalies found\. every check ran/i)).not.toBeInTheDocument();
    const status = screen.getAllByRole("status").find((el) => /could not be checked/i.test(el.textContent ?? ""));
    expect(status).toBeDefined();
  });

  it("still claims every check ran when nothing was truncated or unavailable", () => {
    render(
      <AnomalyPanel anomalies={[]} indeterminate={[]} topicsUnavailable={0} truncated={false} state="ready" onRefresh={vi.fn()} />,
    );
    expect(screen.getByRole("status")).toHaveTextContent(/every check ran/i);
  });
});


describe("friendly finding layers", () => {
  it("leads with an observed finding and keeps exact evidence and target action", () => {
    const open = vi.fn();
    render(<AnomalyPanel compact anomalies={anomalies} indeterminate={[]} topicsSampled={1} topicsTotal={1} topicsUnavailable={0} state="ready" onRefresh={vi.fn()} topicAction={topic => topic === anomalies[0].topic ? open : undefined}/>);
    const finding = screen.getByRole("alert");
    expect(within(finding).getByText("Backlog without a connected consumer")).toBeVisible();
    expect(finding.querySelector(".font-medium")?.textContent).not.toBe(anomalies[0].kind);
    const evidence = within(finding).getByText("Finding evidence", {selector:"summary"});
    expect(evidence.parentElement).not.toHaveAttribute("open");
    fireEvent.click(evidence);
    expect(JSON.parse(evidence.parentElement!.querySelector("pre")!.textContent!)).toEqual(anomalies[0]);
    fireEvent.click(within(finding).getByRole("button", {name:"Open topic"}));
    expect(open).toHaveBeenCalledOnce();
  });
  it("labels an unevaluated check without claiming an observed blocked consumer", () => {
    render(<AnomalyPanel compact anomalies={[]} indeterminate={indeterminate} topicsSampled={1} topicsUnavailable={0} state="ready" onRefresh={vi.fn()}/>);
    const check = screen.getByRole("status");
    expect(within(check).getByText("Consumer blocking check — not evaluated")).toBeVisible();
    expect(within(check).queryByText("Consumer blocked by unacknowledged messages")).not.toBeInTheDocument();
    const summary = within(check).getByText("Check evidence", {selector:"summary"});
    fireEvent.click(summary);
    expect(JSON.parse(summary.parentElement!.querySelector("pre")!.textContent!)).toEqual(indeterminate[0]);
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });
  it("keeps zero-topic namespace failures readable and retains their original evidence", () => {
    const failure:Anomaly={kind:"capabilityProbeFailed",topic:"public/default",subscription:null,detail:"Version probe forbidden",observedValue:"Forbidden"};
    render(<AnomalyPanel anomalies={[failure]} indeterminate={[]} topicsSampled={0} topicsTotal={0} topicsUnavailable={0} state="empty" onRefresh={vi.fn()} topicAction={()=>vi.fn()}/>);
    expect(screen.getByText("Namespace capability check failed")).toBeVisible();
    expect(screen.getByText(/No topic checks ran/)).toBeVisible();
    const evidence=screen.getByText("Finding evidence", {selector:"summary"});fireEvent.click(evidence);
    expect(JSON.parse(evidence.parentElement!.querySelector("pre")!.textContent!)).toEqual(failure);
    expect(screen.queryByRole("button", {name:"Open topic"})).not.toBeInTheDocument();
    expect(screen.queryByText(/Every check ran/)).not.toBeInTheDocument();
  });
});
