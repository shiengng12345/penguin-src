import { Profiler, StrictMode } from "react";
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import type { BrokerConnection, BrokerConnectionDraft } from "@penguin/broker-contracts";
import { ConnectionActions } from "../ConnectionActions";

const base: BrokerConnection = { id: "a", kind: "pulsar", name: "Alpha", environmentKind: "fixture", configVersion: 1, environmentFingerprint: "f", color: "blue", adminUrl: "http://localhost:8080", brokerUrl: "pulsar://localhost:6650", authType: "none", secretHandleId: null, produceSecretHandleId: null, produceNamespaceAllowlist: [], produceTopicAllowlist: [], defaultTenant: "public", defaultNamespace: "default", readOnly: true, tlsVerify: true, tlsCaPath: null, timeoutMs: 10000, lastStatus: "unknown", lastCheckedAt: null, brokerVersion: null, capabilities: null, createdAt: 1, updatedAt: 1 };
function setup(save = vi.fn(async (_draft: BrokerConnectionDraft) => {}), remove = vi.fn(async () => {})) {
  const setActive = vi.fn(), test = vi.fn(async () => {});
  render(<ConnectionActions connections={[base, { ...base, id: "b", name: "Beta" }]} activeId="a" state="ready" save={save} remove={remove} setActive={setActive} test={test}/>);
  return { save, remove, setActive, test, user: userEvent.setup() };
}
describe("Connections master/detail", () => {
  it.each(["Name", "Token", "Produce credential (separate)"])("guards a genuinely committed %s edit before passive effects", async (field) => {
    const user = userEvent.setup();
    let guard: ((continuation: () => void) => void) | null = null;
    let armed = false;
    const continuation = vi.fn();
    const atCommit = vi.fn();
    const register = (value: typeof guard) => { guard = value; };
    const save = vi.fn(async () => {}), setActive = vi.fn(), test = vi.fn(async () => {});
    render(<Profiler id="actual-connection-owner" onRender={() => {
      const input = document.querySelector<HTMLInputElement>(field === "Name" ? "#conn-name" : field === "Token" ? "#conn-token" : "#conn-produce-credential");
      if (armed && input?.value === "synthetic-committed-draft") {
        armed = false;
        atCommit(input.isConnected, Boolean(guard));
        guard!(continuation);
      }
    }}><ConnectionActions connections={[{ ...base, authType: "jwt" }]} activeId="a" state="ready"
      save={save} remove={vi.fn(async () => {})} setActive={setActive} test={test} onRegisterNavigationGuard={register}/></Profiler>);
    await user.click(screen.getByRole("button", { name: "Edit" }));
    const input = screen.getByLabelText(field, { exact: true });
    input.focus();
    armed = true;
    // This actual input handler commits the changed field. Profiler then
    // invokes the installed owner guard before passive dirty reporting.
    fireEvent.input(input, { target: { value: "synthetic-committed-draft" } });
    expect(atCommit).toHaveBeenCalledExactlyOnceWith(true, true);
    expect(continuation).not.toHaveBeenCalled();
    expect(screen.getByRole("dialog", { name: "Discard connection changes?" })).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Keep editing" }));
    expect(input).toHaveValue("synthetic-committed-draft");
    expect(input).toHaveFocus();
    act(() => guard!(continuation));
    await user.click(screen.getByRole("button", { name: "Discard changes" }));
    expect(continuation).toHaveBeenCalledOnce();
    expect(screen.queryByLabelText(field, { exact: true })).not.toBeInTheDocument();
    expect(save).not.toHaveBeenCalled(); expect(setActive).not.toHaveBeenCalled(); expect(test).not.toHaveBeenCalled();
  });
  it("registers one navigation owner through StrictMode and releases it on unmount", () => {
    const register = vi.fn();
    const props = { connections: [base], activeId: "a", state: "ready" as const, save: vi.fn(async () => {}), remove: vi.fn(async () => {}), test: vi.fn(async () => {}), setActive: vi.fn() };
    const view = render(<StrictMode><ConnectionActions {...props} onRegisterNavigationGuard={register}/></StrictMode>);
    const firstGuard = register.mock.calls.at(-1)![0];
    expect(firstGuard).toEqual(expect.any(Function));
    const replacement = vi.fn();
    view.rerender(<StrictMode><ConnectionActions {...props} onRegisterNavigationGuard={replacement}/></StrictMode>);
    expect(register).toHaveBeenLastCalledWith(null);
    expect(replacement).toHaveBeenLastCalledWith(firstGuard);
    view.unmount();
    expect(replacement).toHaveBeenLastCalledWith(null);
  });
  it("discards a dirty new form before beginning another new connection", async () => {
    const { user, save, setActive, test } = setup();
    await user.click(screen.getByRole("button", { name: "Add connection" }));
    await user.type(screen.getByLabelText("Name"), "Synthetic new draft");
    await user.selectOptions(screen.getByLabelText("Auth type"), "jwt");
    await user.type(screen.getByLabelText("Token", { exact: true }), "synthetic-ephemeral-token");
    await user.click(screen.getByRole("button", { name: "Add connection" }));
    await user.click(screen.getByRole("button", { name: "Keep editing" }));
    expect(screen.getByLabelText("Name")).toHaveValue("Synthetic new draft");
    expect(screen.getByLabelText("Token", { exact: true })).toHaveValue("synthetic-ephemeral-token");
    await user.click(screen.getByRole("button", { name: "Add connection" }));
    await user.click(screen.getByRole("button", { name: "Discard changes" }));
    expect(screen.getByLabelText("Name")).toHaveValue("");
    expect(screen.getByLabelText("Auth type")).toHaveValue("none");
    expect(screen.queryByLabelText("Token", { exact: true })).not.toBeInTheDocument();
    expect(screen.getByRole("switch", { name: "Read-only" })).toBeChecked();
    expect(save).not.toHaveBeenCalled(); expect(setActive).not.toHaveBeenCalled(); expect(test).not.toHaveBeenCalled();
  });
  it("retains a dirty editor on guarded navigation and explicitly discards exactly once", async () => {
    const user = userEvent.setup();
    let guard: ((continuation: () => void) => void) | null = null;
    const register = vi.fn((value: typeof guard) => { guard = value; });
    const save = vi.fn(async () => {}), setActive = vi.fn(), test = vi.fn(async () => {});
    render(<ConnectionActions connections={[base, { ...base, id: "b", name: "Beta" }]} activeId="a" state="ready"
      save={save} remove={vi.fn(async () => {})} setActive={setActive} test={test} onRegisterNavigationGuard={register} />);
    await user.click(screen.getByRole("button", { name: "Edit" }));
    await user.type(screen.getByLabelText("Name"), " unsaved");
    const continuation = vi.fn();
    expect(guard).not.toBeNull();
    act(() => guard!(continuation));
    expect(continuation).not.toHaveBeenCalled();
    await user.click(screen.getByRole("button", { name: "Keep editing" }));
    expect(screen.getByLabelText("Name")).toHaveValue("Alpha unsaved");
    expect(screen.getByLabelText("Name")).toHaveFocus();
    act(() => guard!(continuation));
    await user.click(screen.getByRole("button", { name: "Discard changes" }));
    expect(continuation).toHaveBeenCalledOnce();
    expect(screen.queryByLabelText("Name")).not.toBeInTheDocument();
    expect(save).not.toHaveBeenCalled(); expect(setActive).not.toHaveBeenCalled(); expect(test).not.toHaveBeenCalled();
  });
  it("supports keyboard selection without probing and explicit active switching", async () => {
    const { user, setActive, test } = setup();
    expect(screen.queryByRole("button", { name: "Active target" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Set active" })).not.toBeInTheDocument();
    screen.getByRole("option", { name: /Alpha/ }).focus();
    await user.keyboard("{End}");
    expect(screen.getByRole("option", { name: /Beta/ })).toHaveFocus();
    expect(screen.getByRole("option", { name: /Beta/ })).toHaveAttribute("aria-selected", "true");
    expect(test).not.toHaveBeenCalled();
    await user.click(screen.getByRole("button", { name: "Set active" }));
    expect(setActive).toHaveBeenCalledExactlyOnceWith("b");
    expect(test).not.toHaveBeenCalled();
    await user.click(screen.getByRole("button", { name: "Edit" }));
    expect(screen.getByLabelText("Name")).toHaveValue("Beta");
    await user.click(screen.getByText("Advanced", { selector: "summary" }));
    for (const name of ["General", "Authentication", "TLS", "Access", "Advanced"]) expect(screen.getByRole("group", { name })).toBeInTheDocument();
  });
  it("keeps a rejected save in the editor and only returns to saved detail on success", async () => {
    let reject!: (e: Error) => void;
    const save = vi.fn((_draft: BrokerConnectionDraft) => new Promise<void>((_, fail) => { reject = fail; }));
    const { user } = setup(save);
    await user.click(screen.getByRole("button", { name: "Edit" }));
    await user.clear(screen.getByLabelText("Name")); await user.type(screen.getByLabelText("Name"), "Edited draft");
    await user.click(screen.getByRole("button", { name: "Save" }));
    expect(screen.getByRole("button", { name: "Saving…" })).toBeDisabled();
    expect(screen.getByRole("option", { name: /Beta/ })).toBeDisabled();
    await act(async () => reject(new Error("Storage rejected")));
    expect(screen.getByRole("alert")).toHaveTextContent("Storage rejected");
    expect(screen.getByLabelText("Name")).toHaveValue("Edited draft");
    save.mockResolvedValueOnce();
    await user.click(screen.getByRole("button", { name: "Save" }));
    expect(screen.queryByLabelText("Name")).not.toBeInTheDocument();
    expect(save.mock.calls[1][0]).toMatchObject({ name: "Edited draft", readOnly: true, tlsVerify: true });
  });
  it("requires an explicit delete confirmation, retaining the dialog on failure", async () => {
    const remove = vi.fn(async () => { throw new Error("Delete denied"); });
    const { user } = setup(undefined, remove);
    await user.click(screen.getByRole("button", { name: "Delete" }));
    expect(remove).not.toHaveBeenCalled();
    const dialog = screen.getByRole("dialog");
    expect(dialog).toHaveTextContent("Delete Alpha?");
    await user.click(within(dialog).getByRole("button", { name: "Delete" }));
    expect(remove).toHaveBeenCalledExactlyOnceWith("a");
    expect(within(dialog).getByRole("alert")).toHaveTextContent("Delete denied");
    await user.click(within(dialog).getByRole("button", { name: "Cancel" }));
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });
});
