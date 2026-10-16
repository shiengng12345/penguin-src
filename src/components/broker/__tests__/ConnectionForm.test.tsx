import { act, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { ConnectionForm } from "../ConnectionForm";

async function pasteInto(
  user: ReturnType<typeof userEvent.setup>,
  element: HTMLElement,
  value: string,
) {
  await user.click(element);
  await user.paste(value);
}

describe("ConnectionForm", () => {
  it("reports genuine dirty state without exposing either secure credential", async () => {
    const user = userEvent.setup();
    const dirty = vi.fn();
    render(<ConnectionForm onSave={vi.fn()} onCancel={vi.fn()} onDirtyChange={dirty} initial={{
      kind: "pulsar", environmentKind: "fixture", name: "Secure fixture", color: "blue",
      adminUrl: "https://fixture.invalid", brokerUrl: "pulsar+ssl://fixture.invalid:6651",
      authType: "jwt", secretHandleId: "observe-handle", produceSecretHandleId: "produce-handle",
      produceNamespaceAllowlist: ["public/default"], produceTopicAllowlist: [],
      defaultTenant: "public", defaultNamespace: "default", readOnly: true, tlsVerify: true, tlsCaPath: null, timeoutMs: 10000,
    }} />);
    expect(dirty).toHaveBeenLastCalledWith(false);
    await user.type(screen.getByLabelText(/^Name$/), " changed");
    expect(dirty).toHaveBeenLastCalledWith(true);
    await user.clear(screen.getByLabelText(/^Name$/)); await user.type(screen.getByLabelText(/^Name$/), "Secure fixture");
    expect(dirty).toHaveBeenLastCalledWith(false);
    await user.type(screen.getByLabelText(/^Token$/), "synthetic-unsaved-token");
    expect(dirty).toHaveBeenLastCalledWith(true);
    await user.clear(screen.getByLabelText(/^Token$/));
    expect(dirty).toHaveBeenLastCalledWith(false);
    expect(dirty.mock.calls.every(([value]) => typeof value === "boolean")).toBe(true);
    expect(screen.getByLabelText(/Produce credential/)).toHaveValue("");
  });
  it("freezes a pending save and retains every draft field on rejection", async () => {
    let reject!: (error: Error) => void;
    const pending = new Promise<void>((_, fail) => { reject = fail; });
    // Attach a handler so the old implementation's lost Promise is a rendered failure, not an unhandled rejection.
    void pending.catch(() => undefined);
    const onSave = vi.fn(() => pending);
    const user = userEvent.setup();
    render(<ConnectionForm onSave={onSave} onCancel={vi.fn()} />);
    await user.type(screen.getByLabelText(/^Name$/), "Retain me");
    await user.type(screen.getByLabelText(/^Admin URL$/), "https://synthetic-fixture.invalid:8080");
    await user.type(screen.getByLabelText(/^Broker URL$/), "pulsar+ssl://synthetic-fixture.invalid:6650");
    await user.selectOptions(screen.getByLabelText(/^Auth type$/), "jwt");
    await user.type(screen.getByLabelText(/^Token$/), "synthetic-observe-pending");
    await user.type(screen.getByLabelText(/produce credential/i), "synthetic-produce-pending");
    await user.click(screen.getByRole("button", { name: "Save" }));
    expect(screen.getByRole("button", { name: /saving/i })).toBeDisabled();
    expect(screen.getByLabelText(/^Name$/)).toBeDisabled();
    expect(screen.getByLabelText(/^Token$/)).toBeDisabled();
    expect(screen.getByLabelText(/^Token$/)).toHaveValue("synthetic-observe-pending");
    expect(screen.getByLabelText(/produce credential/i)).toHaveValue("synthetic-produce-pending");
    await act(async () => reject(new Error("Keychain write failed")));
    expect(screen.getByRole("alert")).toHaveTextContent("Keychain write failed");
    expect(screen.getByLabelText(/^Name$/)).toHaveValue("Retain me");
    expect(screen.getByLabelText(/^Auth type$/)).toHaveValue("jwt");
    expect(screen.getByLabelText(/^Token$/)).toHaveValue("synthetic-observe-pending");
    expect(screen.getByLabelText(/produce credential/i)).toHaveValue("synthetic-produce-pending");
    expect(screen.getByRole("button", { name: "Save" })).toBeEnabled();
  });
  it("defaults a new connection to read-only", () => {
    // The spec's most important default: local Pulsar accepts every write,
    // so a connection must not be writable unless the user opts in.
    render(<ConnectionForm onSave={vi.fn()} onCancel={vi.fn()} />);
    expect(screen.getByRole("switch", { name: /read.?only/i })).toBeChecked();
  });

  it("requires both an admin URL and a broker URL", async () => {
    const user = userEvent.setup();
    const onSave = vi.fn();
    render(<ConnectionForm onSave={onSave} onCancel={vi.fn()} />);

    await pasteInto(user, screen.getByLabelText(/name/i), "Local");
    await user.click(screen.getByRole("button", { name: /save/i }));

    expect(onSave).not.toHaveBeenCalled();
    // The binary URL is not optional: timeline and replay depend on it.
    expect(screen.getByText(/broker url is required/i)).toBeInTheDocument();
  });

  it("rejects a broker URL that is not a pulsar:// address", async () => {
    const user = userEvent.setup();
    render(<ConnectionForm onSave={vi.fn()} onCancel={vi.fn()} />);
    await pasteInto(user, screen.getByLabelText(/broker url/i), "http://localhost:6650");
    await user.click(screen.getByRole("button", { name: /save/i }));
    expect(screen.getByText(/must start with pulsar/i)).toBeInTheDocument();
  });

  it("shows a token field only when auth type needs one", async () => {
    const user = userEvent.setup();
    render(<ConnectionForm onSave={vi.fn()} onCancel={vi.fn()} />);
    expect(screen.queryByLabelText(/token/i)).not.toBeInTheDocument();
    await user.selectOptions(screen.getByLabelText(/auth/i), "jwt");
    expect(screen.getByLabelText(/token/i)).toBeInTheDocument();
  });

  it("passes the token to onSave once and never echoes it back", async () => {
    const user = userEvent.setup();
    const onSave = vi.fn();
    render(<ConnectionForm onSave={onSave} onCancel={vi.fn()} />);

    await pasteInto(user, screen.getByLabelText(/name/i), "Secure");
    await pasteInto(user, screen.getByLabelText(/admin url/i), "http://127.0.0.1:8081");
    await pasteInto(user, screen.getByLabelText(/broker url/i), "pulsar+ssl://localhost:6651");
    await user.selectOptions(screen.getByLabelText(/auth/i), "jwt");
    await pasteInto(user, screen.getByLabelText(/token/i), "super-secret");
    await user.click(screen.getByRole("button", { name: /save/i }));

    expect(onSave).toHaveBeenCalledOnce();
    const [draft] = onSave.mock.calls[0];
    expect(draft.secret).toBe("super-secret");
    // The token must never be persisted into the rendered draft that round-trips.
    expect(JSON.stringify({ ...draft, secret: undefined })).not.toContain("super-secret");
  });

  it("keeps the Produce credential separate and serializes explicit scopes", async () => {
    const user = userEvent.setup();
    const onSave = vi.fn();
    render(<ConnectionForm onSave={onSave} onCancel={vi.fn()} />);

    await pasteInto(user, screen.getByLabelText(/admin url/i), "http://127.0.0.1:8080");
    await pasteInto(user, screen.getByLabelText(/broker url/i), "pulsar+ssl://localhost:6651");
    await user.selectOptions(screen.getByLabelText(/auth/i), "jwt");
    await pasteInto(user, screen.getByLabelText(/^token$/i), "observe-secret");
    await pasteInto(user, screen.getByLabelText(/produce credential/i), "produce-secret");
    await pasteInto(user, screen.getByLabelText(/produce scope entries/i), "public/default\npublic/approved");
    await pasteInto(user, screen.getByLabelText(/exact topic entries/i), "persistent://public/default/orders");
    await user.click(screen.getByRole("button", { name: /save/i }));

    expect(onSave).toHaveBeenCalledOnce();
    const [draft] = onSave.mock.calls[0];
    expect(draft.secret).toBe("observe-secret");
    expect(draft.produceSecret).toBe("produce-secret");
    expect(draft.produceNamespaceAllowlist).toEqual(["public/default", "public/approved"]);
    expect(draft.produceTopicAllowlist).toEqual(["persistent://public/default/orders"]);
    const safeDraft = { ...draft, secret: undefined, produceSecret: undefined };
    expect(JSON.stringify(safeDraft)).not.toContain("observe-secret");
    expect(JSON.stringify(safeDraft)).not.toContain("produce-secret");
  });

  it("persists a custom CA path without putting certificate contents in the draft", async () => {
    const user = userEvent.setup();
    const onSave = vi.fn();
    render(<ConnectionForm onSave={onSave} onCancel={vi.fn()} />);

    await pasteInto(user, screen.getByLabelText(/admin url/i), "https://localhost:8443");
    await pasteInto(user, screen.getByLabelText(/broker url/i), "pulsar+ssl://localhost:6651");
    await pasteInto(user, screen.getByLabelText(/tls ca pem path/i), "/tmp/ca.cert.pem");
    await user.click(screen.getByRole("button", { name: /save/i }));

    expect(onSave).toHaveBeenCalledOnce();
    expect(onSave.mock.calls[0][0].tlsCaPath).toBe("/tmp/ca.cert.pem");
    expect(JSON.stringify(onSave.mock.calls[0][0])).not.toContain("BEGIN CERTIFICATE");
  });

  it("rejects a custom CA path on a plaintext broker URL", async () => {
    const user = userEvent.setup();
    const onSave = vi.fn();
    render(<ConnectionForm onSave={onSave} onCancel={vi.fn()} />);

    await pasteInto(user, screen.getByLabelText(/admin url/i), "http://localhost:8080");
    await pasteInto(user, screen.getByLabelText(/broker url/i), "pulsar://localhost:6650");
    await pasteInto(user, screen.getByLabelText(/tls ca pem path/i), "/tmp/ca.cert.pem");
    await user.click(screen.getByRole("button", { name: /save/i }));

    expect(onSave).not.toHaveBeenCalled();
    expect(screen.getByText(/requires a pulsar\+ssl/i)).toBeInTheDocument();
  });

  it("rejects JWT authentication on a plaintext broker URL", async () => {
    const user = userEvent.setup();
    const onSave = vi.fn();
    render(<ConnectionForm onSave={onSave} onCancel={vi.fn()} />);

    await pasteInto(user, screen.getByLabelText(/admin url/i), "http://localhost:8080");
    await pasteInto(user, screen.getByLabelText(/broker url/i), "pulsar://localhost:6650");
    await user.selectOptions(screen.getByLabelText(/auth/i), "jwt");
    await pasteInto(user, screen.getByLabelText(/token/i), "secret-token");
    await user.click(screen.getByRole("button", { name: /save/i }));

    expect(onSave).not.toHaveBeenCalled();
    expect(screen.getByText(/JWT authentication requires a pulsar\+ssl/i)).toBeInTheDocument();
  });

  it("rejects JWT credentials sent to a remote plaintext Admin URL", async () => {
    const user = userEvent.setup();
    const onSave = vi.fn();
    render(<ConnectionForm onSave={onSave} onCancel={vi.fn()} />);

    await pasteInto(user, screen.getByLabelText(/admin url/i), "http://broker.example:8080");
    await pasteInto(user, screen.getByLabelText(/broker url/i), "pulsar+ssl://broker.example:6651");
    await user.selectOptions(screen.getByLabelText(/auth/i), "jwt");
    await pasteInto(user, screen.getByLabelText(/token/i), "secret-token");
    await user.click(screen.getByRole("button", { name: /save/i }));

    expect(onSave).not.toHaveBeenCalled();
    expect(screen.getByText(/requires HTTPS Admin REST outside loopback/i)).toBeInTheDocument();
  });

  it("editing an existing connection does not prefill the token", () => {
    // The plaintext is in the keychain and is never read back into the webview.
    render(
      <ConnectionForm
        onSave={vi.fn()}
        onCancel={vi.fn()}
        initial={{
          name: "Secure", adminUrl: "http://localhost:8081", brokerUrl: "pulsar://localhost:6651",
          authType: "jwt", secretHandleId: "handle-1", kind: "pulsar", environmentKind: "unknown", color: "blue",
          defaultTenant: "public", defaultNamespace: "default",
          readOnly: true, tlsVerify: true, tlsCaPath: null, timeoutMs: 10000,
        }}
      />,
    );
    expect(screen.getByLabelText(/token/i)).toHaveValue("");
    expect(screen.getByText(/stored in keychain/i)).toBeInTheDocument();
  });
});
