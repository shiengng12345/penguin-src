import { fireEvent, render, screen, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { BrokerTopicRef } from "@/lib/broker-workspace";
import type { ConsoleTabView, TabStatus } from "@/hooks/useConsoleWorkspace";
import { goneEvidence, goneSentence } from "@/lib/broker-console/inactive-policy-copy";
import { OPEN_CONFIRM } from "@/test/console-fixtures";
import { OpenConfirmDialog } from "../shell/OpenConfirmDialog";
import { WorkspaceStates } from "../workspace/WorkspaceStates";
import { MessagesTab } from "../workspace/MessagesTab";

const target: BrokerTopicRef = { connectionId: "c1", configVersion: 1, environmentFingerprint: "fp-1", fullName: "persistent://public/p1/idle", tenant: "public", namespace: "p1", shortName: "idle", persistent: true };
const tab = (status: TabStatus): ConsoleTabView => ({ key: "idle", target, tab: "overview", scrollTop: 0, status });

describe("OpenConfirmDialog (spec §4.2; 1c shell confirm)", () => {
  it("states the policy's consequence and opens only on Open anyway", () => {
    const onConfirm = vi.fn(), onCancel = vi.fn();
    render(<OpenConfirmDialog pending={tab({ state: "confirm", result: OPEN_CONFIRM as never })} onConfirm={onConfirm} onCancel={onCancel} />);
    const dialog = screen.getByRole("alertdialog", { name: "Open idle?" });
    expect(dialog).toHaveAccessibleDescription(/\.$/);
    expect(within(dialog).getByRole("button", { name: "Cancel" })).toHaveFocus();
    expect(within(dialog).queryByRole("button", { name: "Policy: details" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Open anyway" }));
    expect(onConfirm).toHaveBeenCalledWith("idle");
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(onCancel).toHaveBeenCalledWith("idle");
  });

  it("puts an unknown policy's reason behind ⓘ, outside the sentence, and still focuses Cancel first", () => {
    const unknownPolicy = { ...OPEN_CONFIRM, policy: { status: "forbidden", reason: "Namespace inactive-topic policy unreadable (Forbidden: denied)" } };
    render(<OpenConfirmDialog pending={tab({ state: "confirm", result: unknownPolicy as never })} onConfirm={vi.fn()} onCancel={vi.fn()} />);
    const dialog = screen.getByRole("alertdialog", { name: "Open idle?" });
    expect(within(dialog).getByRole("button", { name: "Policy: details" })).toHaveAccessibleDescription("Namespace inactive-topic policy unreadable (Forbidden: denied)");
    expect(dialog).toHaveAccessibleDescription(/\(policy unknown\)\.$/);
    expect(within(dialog).getByRole("button", { name: "Cancel" })).toHaveFocus();
  });

  it("renders nothing for a tab that is not waiting for a confirm", () => {
    const { container } = render(<OpenConfirmDialog pending={tab({ state: "restored" })} onConfirm={vi.fn()} onCancel={vi.fn()} />);
    expect(container).toBeEmptyDOMElement();
  });
});

describe("WorkspaceStates", () => {
  it.each([
    [{ state: "restored" }, "Not opened in this session.", "Open"],
    [{ state: "notFound", evidence: "The broker answered NOT_FOUND." }, "This topic no longer exists.", "Close tab"],
    [{ state: "failed", message: "Admin request timed out.", evidence: "TIMEOUT: no answer in 30 s" }, "Admin request timed out.", "Retry"],
  ] as Array<[TabStatus, string, string]>)("%o says one line and one action", (status, sentence, action) => {
    const onOpen = vi.fn(), onClose = vi.fn();
    render(<WorkspaceStates tab={tab(status)} onOpen={onOpen} onClose={onClose} />);
    expect(screen.getByText(sentence)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: action }));
    expect(action === "Close tab" ? onClose : onOpen).toHaveBeenCalledOnce();
  });

  it("shows the real evidence behind ⓘ, and no ⓘ when there is none", () => {
    const expiring = "This topic's session keeps expiring; open it again to retry.";
    const { rerender } = render(<WorkspaceStates tab={tab({ state: "failed", message: expiring, evidence: "Rust refused the session twice within 60 s (stale session)." })} onOpen={vi.fn()} onClose={vi.fn()} />);
    const tip = screen.getByRole("button", { name: /details$/ });
    expect(tip).toHaveAccessibleDescription("Rust refused the session twice within 60 s (stale session).");
    expect(tip).not.toHaveAccessibleDescription(/not opened/i);
    rerender(<WorkspaceStates tab={tab({ state: "failed", message: "x" })} onOpen={vi.fn()} onClose={vi.fn()} />);
    expect(screen.queryByRole("button", { name: /details$/ })).toBeNull();
    rerender(<WorkspaceStates tab={tab({ state: "restored" })} onOpen={vi.fn()} onClose={vi.fn()} />);
    expect(screen.queryByRole("button", { name: /details$/ })).toBeNull();
  });

  it.each([
    ["gone", true], ["gone", false], ["gone", null],
    ["partitionsDeleted", true], ["partitionsDeleted", false], ["partitionsDeleted", null],
  ] as const)("%s with deleted-by-policy %s renders its sentence, ⓘ and Close tab", (state, verdict) => {
    const sentence = goneSentence(state, verdict);
    const onClose = vi.fn(), onOpen = vi.fn();
    render(<WorkspaceStates tab={tab({ state: "gone", sentence, evidence: goneEvidence(state, verdict) })} onOpen={onOpen} onClose={onClose} />);
    expect(screen.getByRole("status")).toHaveTextContent(sentence);
    expect(screen.getByRole("button", { name: /details$/ })).toHaveAccessibleDescription(goneEvidence(state, verdict));
    fireEvent.click(screen.getByRole("button", { name: "Close tab" }));
    expect(onClose).toHaveBeenCalledOnce();
    expect(onOpen).not.toHaveBeenCalled();
  });

  it("gone and partitionsDeleted evidence differ and state the verdict", () => {
    expect(goneEvidence("partitionsDeleted", true)).toMatch(/partitions/i);
    expect(goneEvidence("partitionsDeleted", true)).toMatch(/inactive-topic policy/);
    expect(goneEvidence("gone", true)).not.toBe(goneEvidence("partitionsDeleted", true));
    expect(new Set([true, false, null].map((v) => goneEvidence("gone", v))).size).toBe(3);
    expect(new Set([true, false, null].map((v) => goneEvidence("partitionsDeleted", v))).size).toBe(3);
    expect(goneEvidence("gone", null)).toMatch(/unknown|not known|could not/i);
  });

  it("alerts for a failure and a missing topic, and only reports status otherwise", () => {
    const { rerender } = render(<WorkspaceStates tab={tab({ state: "failed", message: "Nope." })} onOpen={vi.fn()} onClose={vi.fn()} />);
    expect(screen.getByRole("alert")).toHaveTextContent("Nope.");
    rerender(<WorkspaceStates tab={tab({ state: "notFound" })} onOpen={vi.fn()} onClose={vi.fn()} />);
    expect(screen.getByRole("alert")).toHaveTextContent("This topic no longer exists.");
    rerender(<WorkspaceStates tab={tab({ state: "restored" })} onOpen={vi.fn()} onClose={vi.fn()} />);
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("shows progress while opening, with no action", () => {
    render(<WorkspaceStates tab={tab({ state: "opening" })} onOpen={vi.fn()} onClose={vi.fn()} />);
    expect(screen.getByRole("status")).toHaveTextContent("Opening…");
    expect(screen.queryByRole("button")).toBeNull();
  });

  it("waits for the confirm dialog without opening anything itself", () => {
    const onOpen = vi.fn();
    render(<WorkspaceStates tab={tab({ state: "confirm", result: OPEN_CONFIRM as never })} onOpen={onOpen} onClose={vi.fn()} />);
    expect(screen.getByText("Waiting for your confirmation to open this topic.")).toBeInTheDocument();
    expect(screen.queryByRole("status")).toBeNull();
    expect(screen.queryByRole("button", { name: /^(Open|Retry)$/ })).toBeNull();
    expect(onOpen).not.toHaveBeenCalled();
  });

  it("renders nothing for an opened tab", () => {
    const { container } = render(<WorkspaceStates tab={tab({ state: "opened", result: OPEN_CONFIRM as never })} onOpen={vi.fn()} onClose={vi.fn()} />);
    expect(container).toBeEmptyDOMElement();
  });
});

describe("MessagesTab (Phase 1 shows the notice and nothing else)", () => {
  it("is exactly one sentence", () => {
    const { container } = render(<MessagesTab />);
    expect(container.textContent).toBe("Reading messages is not available yet.");
    expect(container.querySelectorAll("button, input, table")).toHaveLength(0);
  });
});
