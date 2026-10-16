// ConnectionForm — the only place a broker token is ever typed.
//
// THE PROPERTY THIS FILE EXISTS TO PROTECT: the plaintext of a token crosses
// the JS/Rust boundary exactly once, on its way to the keychain adapter via
// `broker_upsert_connection`'s `secret` parameter, and never comes back.
// (The adapter's production implementation stores that plaintext in the
// platform secure credential store; see `src-tauri/src/rest/keychain.rs`.
// This component never sees or stores the value after save.)
// Concretely:
//  - a brand-new connection defaults to `readOnly: true` — this project
//    measured that the broker accepts every write from anyone,
//    unauthenticated, so the read-only flag is the only thing standing
//    between a careless click and an irreversible change.
//  - the Token field only renders for an `authType` that actually uses one
//    ("jwt" / "oauth2"); it starts (and on every re-render of an existing
//    connection, stays) empty — `secret` is local component state, never
//    seeded from `initial.secretHandleId`, because the plaintext lives only
//    behind the keychain adapter and this component has no way to read it
//    back.
//  - `onSave` receives the token as a separate `secret` field on the draft;
//    every other field on that draft is safe to log, persist, or round-trip
//    through app_kv.
import { useLayoutEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import type { BrokerConnectionDraft, BrokerEnvironmentKind } from "@penguin/broker-contracts";
import { BrokerInput as Input, BrokerButton as Button } from "./workspace/BrokerControls";
import { Switch } from "@/components/ui/switch";
const AUTH_TYPES: {
    value: BrokerConnectionDraft["authType"];
    label: string;
}[] = [
    { value: "none", label: "None" },
    { value: "jwt", label: "JWT" },
    { value: "oauth2", label: "OAuth2 (binary unsupported)" },
    { value: "tls", label: "mTLS (binary unsupported)" },
];
// V-C… auth types that require a bearer credential rather than a certificate
// or nothing at all.
const TOKEN_AUTH_TYPES = new Set<BrokerConnectionDraft["authType"]>(["jwt", "oauth2"]);
const ENVIRONMENT_KINDS: {
    value: BrokerEnvironmentKind;
    label: string;
}[] = [
    { value: "unknown", label: "Unknown / not classified" },
    { value: "local", label: "Local" },
    { value: "fixture", label: "Fixture" },
    { value: "development", label: "Development" },
    { value: "qat", label: "QAT" },
    { value: "staging", label: "Staging" },
    { value: "production", label: "Production" },
    { value: "external", label: "External" },
];
// The binary URL is not optional: timeline and replay both depend on the
// binary transport, and a connection without it is half-built.
const PULSAR_URL_PATTERN = /^pulsar(\+ssl)?:\/\//i;
function isLoopbackAdminUrl(value: string): boolean {
    try {
        const url = new URL(value);
        const hostname = url.hostname.replace(/^\[|\]$/g, "").toLowerCase();
        return hostname === "::1" || hostname.startsWith("127.");
    }
    catch {
        return false;
    }
}
export interface ConnectionFormProps {
    initial?: BrokerConnectionDraft;
    onSave: (draft: BrokerConnectionDraft) => Promise<void>;
    onCancel: () => void;
    onDirtyChange?: (dirty: boolean) => void;
}
interface FormErrors {
    adminUrl?: string;
    brokerUrl?: string;
    tlsCaPath?: string;
}
export function ConnectionForm({ initial, onSave, onCancel, onDirtyChange }: ConnectionFormProps) {
    const [name, setName] = useState(initial?.name ?? "");
    const [color, setColor] = useState(initial?.color ?? "blue");
    const [environmentKind, setEnvironmentKind] = useState<BrokerEnvironmentKind>(initial?.environmentKind ?? "unknown");
    const [adminUrl, setAdminUrl] = useState(initial?.adminUrl ?? "");
    const [brokerUrl, setBrokerUrl] = useState(initial?.brokerUrl ?? "");
    const [authType, setAuthType] = useState<BrokerConnectionDraft["authType"]>(initial?.authType ?? "none");
    // Deliberately never initialised from `initial` — see file header note.
    const [secret, setSecret] = useState("");
    const [produceSecret, setProduceSecret] = useState("");
    const [produceNamespaceAllowlist, setProduceNamespaceAllowlist] = useState(initial?.produceNamespaceAllowlist?.join("\n") ?? "");
    const [produceTopicAllowlist, setProduceTopicAllowlist] = useState(initial?.produceTopicAllowlist?.join("\n") ?? "");
    const [defaultTenant, setDefaultTenant] = useState(initial?.defaultTenant ?? "public");
    const [defaultNamespace, setDefaultNamespace] = useState(initial?.defaultNamespace ?? "default");
    // Defaults to true even when editing an already-writable connection would
    // pass `false` through `initial` — that path only runs once `initial` is
    // actually supplied, so an existing writable connection stays writable,
    // but a brand-new one always starts locked down.
    const [readOnly, setReadOnly] = useState(initial?.readOnly ?? true);
    const [tlsVerify, setTlsVerify] = useState(initial?.tlsVerify ?? true);
    const [tlsCaPath, setTlsCaPath] = useState(initial?.tlsCaPath ?? "");
    const [timeoutMs, setTimeoutMs] = useState(initial?.timeoutMs ?? 10000);
    const [errors, setErrors] = useState<FormErrors>({});
    const savingRef = useRef(false);
    const [saving, setSaving] = useState(false);
    const [saveError, setSaveError] = useState<string | null>(null);
    // Only this ephemeral form owns field text, including secrets. Its parent
    // receives a boolean; presentation navigation never persists a draft.
    const fields = JSON.stringify([name, color, environmentKind, adminUrl, brokerUrl, authType, secret, produceSecret,
        produceNamespaceAllowlist, produceTopicAllowlist, defaultTenant, defaultNamespace, readOnly, tlsVerify, tlsCaPath, timeoutMs]);
    const baseline = useRef(fields);
    // Publish only dirtiness before this form commit becomes interactive.
    useLayoutEffect(() => { onDirtyChange?.(fields !== baseline.current); }, [fields, onDirtyChange]);
    const needsToken = TOKEN_AUTH_TYPES.has(authType);
    const hasStoredSecret = Boolean(initial?.secretHandleId);
    const hasStoredProduceSecret = Boolean(initial?.produceSecretHandleId);
    function validate(): FormErrors {
        const next: FormErrors = {};
        if (!adminUrl.trim()) {
            next.adminUrl = "Admin URL is required.";
        }
        if (authType === "jwt" && /^http:\/\//i.test(adminUrl.trim()) && !isLoopbackAdminUrl(adminUrl.trim())) {
            next.adminUrl = "JWT authentication requires HTTPS Admin REST outside loopback.";
        }
        if (!brokerUrl.trim()) {
            next.brokerUrl = "Broker URL is required.";
        }
        else if (!PULSAR_URL_PATTERN.test(brokerUrl.trim())) {
            next.brokerUrl = "Broker URL must start with pulsar:// or pulsar+ssl://.";
        }
        if (authType === "jwt" && !/^pulsar\+ssl:\/\//i.test(brokerUrl.trim())) {
            next.brokerUrl = "JWT authentication requires a pulsar+ssl:// Broker URL.";
        }
        if (tlsCaPath.trim() && !/^pulsar\+ssl:\/\//i.test(brokerUrl.trim())) {
            next.tlsCaPath = "A custom CA path requires a pulsar+ssl:// Broker URL.";
        }
        return next;
    }
    async function handleSubmit(event: FormEvent) {
        event.preventDefault();
        if (savingRef.current)
            return;
        const nextErrors = validate();
        setErrors(nextErrors);
        if (Object.keys(nextErrors).length > 0)
            return;
        const draft: BrokerConnectionDraft = {
            kind: "pulsar",
            environmentKind,
            name: name.trim(),
            color,
            adminUrl: adminUrl.trim(),
            brokerUrl: brokerUrl.trim(),
            authType,
            // The backend owns the handle id; the form only ever forwards the one
            // it was given (editing) or leaves it unset (a brand-new connection
            // gets one only after its first secret write).
            secretHandleId: initial?.secretHandleId ?? null,
            produceSecretHandleId: initial?.produceSecretHandleId ?? null,
            produceNamespaceAllowlist: splitAllowlist(produceNamespaceAllowlist),
            produceTopicAllowlist: splitAllowlist(produceTopicAllowlist),
            defaultTenant: defaultTenant.trim() || "public",
            defaultNamespace: defaultNamespace.trim() || "default",
            readOnly,
            tlsVerify,
            tlsCaPath: tlsCaPath.trim() || null,
            timeoutMs,
            secret: needsToken && secret.trim() ? secret : undefined,
            produceSecret: needsToken && produceSecret.trim() ? produceSecret : undefined,
        };
        savingRef.current = true;
        setSaving(true);
        setSaveError(null);
        try {
            await onSave(draft);
        }
        catch (error) {
            setSaveError(error instanceof Error ? error.message : String(error));
        }
        finally {
            savingRef.current = false;
            setSaving(false);
        }
    }
    return (<form onSubmit={handleSubmit} className="broker-connection-form">
      <fieldset disabled={saving} className="broker-connection-fields">
        <fieldset className="broker-form-group"><legend>General</legend>
      <Field label="Name" htmlFor="conn-name">
        <Input id="conn-name" value={name} onChange={(e) => setName(e.target.value)}/>
      </Field>

      <Field label="Environment" htmlFor="conn-environment">
        <select id="conn-environment" className="flex h-9 w-full rounded-md border border-input bg-transparent px-3 py-1 text-sm" value={environmentKind} onChange={(e) => setEnvironmentKind(e.target.value as BrokerEnvironmentKind)}>
          {ENVIRONMENT_KINDS.map((option) => (<option key={option.value} value={option.value}>
              {option.label}
            </option>))}
        </select>
        <p className="text-xs text-muted-foreground">
          This label scopes local templates, history and diagnostics; it is not proof that the broker is reachable.
        </p>
      </Field>

      <Field label="Admin URL" htmlFor="conn-admin-url" error={errors.adminUrl}>
        <Input id="conn-admin-url" placeholder="http://localhost:8080" value={adminUrl} onChange={(e) => setAdminUrl(e.target.value)}/>
      </Field>

      <Field label="Broker URL" htmlFor="conn-broker-url" error={errors.brokerUrl}>
        <Input id="conn-broker-url" placeholder="pulsar://localhost:6650" value={brokerUrl} onChange={(e) => setBrokerUrl(e.target.value)}/>
      </Field>

        </fieldset>
        <fieldset className="broker-form-group"><legend>Authentication</legend>
      {(authType === "oauth2" || authType === "tls") && (<p className="text-sm text-destructive">
          The current Phase A binary adapter does not support this authentication type. Saving is
          allowed for future compatibility, but connection testing will report it as unsupported.
        </p>)}

      <Field label="Auth type" htmlFor="conn-auth">
        <select id="conn-auth" className="flex h-9 w-full rounded-md border border-input bg-transparent px-3 py-1 text-sm" value={authType} onChange={(e) => setAuthType(e.target.value as BrokerConnectionDraft["authType"])}>
          {AUTH_TYPES.map((option) => (<option key={option.value} value={option.value}>
              {option.label}
            </option>))}
        </select>
      </Field>

      {needsToken && (<Field label="Token" htmlFor="conn-token">
          <Input id="conn-token" type="password" autoComplete="off" value={secret} onChange={(e) => setSecret(e.target.value)} placeholder={hasStoredSecret ? "Leave blank to keep the stored token" : undefined}/>
          {hasStoredSecret && (<p className="text-xs text-muted-foreground">
              A token is already stored in keychain. Leave blank to keep it.
            </p>)}
        </Field>)}

      {needsToken && (<Field label="Produce credential (separate)" htmlFor="conn-produce-credential">
          <Input id="conn-produce-credential" type="password" autoComplete="off" value={produceSecret} onChange={(e) => setProduceSecret(e.target.value)} placeholder={hasStoredProduceSecret ? "Leave blank to keep the stored credential" : "Required before Send"}/>
          {hasStoredProduceSecret && (<p className="text-xs text-muted-foreground">
              A separate Produce credential is already stored in keychain. Leave blank to keep it.
            </p>)}
        </Field>)}

        </fieldset>
        <fieldset className="broker-form-group"><legend>TLS</legend>
      <Field label="TLS CA PEM path (optional)" htmlFor="conn-tls-ca-path" error={errors.tlsCaPath}>
        <Input id="conn-tls-ca-path" placeholder="/path/to/ca.cert.pem" value={tlsCaPath} onChange={(e) => setTlsCaPath(e.target.value)}/>
        <p className="text-xs text-muted-foreground">
          Used for Admin HTTPS and pulsar+ssl://. Keep certificate verification enabled unless your
          approved environment explicitly requires otherwise.
        </p>
      </Field>

      <div className="flex items-center justify-between">
        <p className="text-sm font-medium">Verify TLS certificate</p>
        <Switch checked={tlsVerify} onCheckedChange={setTlsVerify} aria-label="Verify TLS certificate"/>
      </div>

        </fieldset>
        <fieldset className="broker-form-group"><legend>Access</legend>
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        <Field label="Approved Produce scope entries (one per line)" htmlFor="conn-produce-namespaces">
          <textarea id="conn-produce-namespaces" className="min-h-20 w-full rounded-md border border-input bg-transparent px-3 py-2 text-sm" value={produceNamespaceAllowlist} onChange={(e) => setProduceNamespaceAllowlist(e.target.value)} placeholder="public/approved"/>
        </Field>
        <Field label="Approved exact Topic entries (one per line)" htmlFor="conn-produce-topics">
          <textarea id="conn-produce-topics" className="min-h-20 w-full rounded-md border border-input bg-transparent px-3 py-2 text-sm" value={produceTopicAllowlist} onChange={(e) => setProduceTopicAllowlist(e.target.value)} placeholder="persistent://public/default/orders"/>
        </Field>
      </div>
      <p className="text-xs text-muted-foreground">
        Send is fail-closed: an empty allowlist grants no Produce access. The Send screen can only
        select an existing observed topic; these fields define the administrator-approved scope.
      </p>

      <div className="flex items-center justify-between">
        <div>
          <p className="text-sm font-medium">Read-only</p>
          <p className="text-xs text-muted-foreground">
            Blocks Prepare and Send locally. Backend permissions and explicit Produce scope also apply.
          </p>
        </div>
        <Switch checked={readOnly} onCheckedChange={setReadOnly} aria-label="Read-only"/>
      </div>

        </fieldset>
        <details className="broker-form-advanced"><summary>Advanced</summary><fieldset className="broker-form-group"><legend>Advanced</legend>
      <div className="grid grid-cols-2 gap-4">
        <Field label="Default tenant" htmlFor="conn-tenant">
          <Input id="conn-tenant" value={defaultTenant} onChange={(e) => setDefaultTenant(e.target.value)}/>
        </Field>
        <Field label="Default NS" htmlFor="conn-namespace">
          <Input id="conn-namespace" placeholder="namespace" value={defaultNamespace} onChange={(e) => setDefaultNamespace(e.target.value)}/>
        </Field>
      </div>

      <div className="grid grid-cols-2 gap-4">
        <Field label="Color" htmlFor="conn-color">
          <Input id="conn-color" value={color} onChange={(e) => setColor(e.target.value)}/>
        </Field>
        <Field label="Timeout (ms)" htmlFor="conn-timeout">
          <Input id="conn-timeout" type="number" min={0} value={timeoutMs} onChange={(e) => setTimeoutMs(Number(e.target.value) || 0)}/>
        </Field>
      </div>

        </fieldset></details>
      </fieldset>
      {saveError && <p role="alert" className="text-sm text-destructive">{saveError}</p>}
      <div className="broker-form-actions">
        <Button type="button" variant="outline" disabled={saving} onClick={onCancel}>
          Cancel
        </Button>
        <Button type="submit" variant="default" disabled={saving}>{saving ? "Saving…" : "Save"}</Button>
      </div>
    </form>);
}
function Field({ label, htmlFor, error, children, }: {
    label: string;
    htmlFor: string;
    error?: string;
    children: ReactNode;
}) {
    return (<div className="flex flex-col gap-1">
      <label htmlFor={htmlFor} className="text-sm font-medium">
        {label}
      </label>
      {children}
      {error && <p className="text-sm text-destructive">{error}</p>}
    </div>);
}
function splitAllowlist(value: string): string[] {
    return value
        .split(/\r?\n/)
        .map((entry) => entry.trim())
        .filter(Boolean);
}
