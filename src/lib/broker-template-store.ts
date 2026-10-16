import { getPersistedValue, hydratePersistedValues, setPersistedValueConfirmed } from "./app-persistence";
import type { BrokerEnvironmentIdentity, BrokerPayloadTemplate } from "./broker-phase-d";

const TEMPLATE_KEY_PREFIX = "broker:templates:";
const MAX_TEMPLATES_PER_ENVIRONMENT = 50;
const MAX_TEMPLATE_PAYLOAD_BYTES = 256 * 1024;
const mutations = new Map<string, Promise<void>>();
function serialized(key: string, mutation: () => Promise<void>): Promise<void> {
  const next = (mutations.get(key) ?? Promise.resolve()).catch(() => undefined).then(mutation);
  mutations.set(key, next);
  return next.finally(() => { if (mutations.get(key) === next) mutations.delete(key); });
}

export async function listBrokerTemplates(
  environment: BrokerEnvironmentIdentity,
): Promise<BrokerPayloadTemplate[]> {
  await hydratePersistedValues();
  const raw = getPersistedValue(storageKey(environment));
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(isBrokerPayloadTemplate).slice(-MAX_TEMPLATES_PER_ENVIRONMENT);
  } catch {
    return [];
  }
}

export async function saveBrokerTemplate(template: BrokerPayloadTemplate): Promise<void> {
  if (!isBrokerPayloadTemplate(template)) throw new Error("template is invalid");
  if (new TextEncoder().encode(template.payload).byteLength > MAX_TEMPLATE_PAYLOAD_BYTES) {
    throw new Error(`template payload exceeds ${MAX_TEMPLATE_PAYLOAD_BYTES} bytes`);
  }
  return serialized(storageKey(template.environment), async () => {
  const templates = await listBrokerTemplates(template.environment);
  const next = [
    ...templates.filter((candidate) => candidate.id !== template.id),
    template,
  ].slice(-MAX_TEMPLATES_PER_ENVIRONMENT);
  await setPersistedValueConfirmed(storageKey(template.environment), JSON.stringify(next));
  });
}

export async function deleteBrokerTemplate(
  environment: BrokerEnvironmentIdentity,
  templateId: string,
): Promise<void> {
  return serialized(storageKey(environment), async () => {
  const templates = await listBrokerTemplates(environment);
  await setPersistedValueConfirmed(
    storageKey(environment),
    JSON.stringify(templates.filter((template) => template.id !== templateId)),
  );
  });
}

function storageKey(environment: BrokerEnvironmentIdentity): string {
  return `${TEMPLATE_KEY_PREFIX}${encodeURIComponent(environment.fingerprint)}`;
}

function isBrokerPayloadTemplate(value: unknown): value is BrokerPayloadTemplate {
  if (!isRecord(value) || !isRecord(value.environment) || !isRecord(value.topic)) return false;
  return typeof value.id === "string"
    && value.id.length > 0
    && typeof value.name === "string"
    && value.name.length > 0
    && isEnvironmentIdentity(value.environment)
    && typeof value.topic.tenant === "string"
    && typeof value.topic.namespace === "string"
    && typeof value.topic.topic === "string"
    && typeof value.topic.persistent === "boolean"
    && (value.schemaVersion === null || typeof value.schemaVersion === "string")
    && (value.payloadEncoding === "utf8" || value.payloadEncoding === "json" || value.payloadEncoding === "base64")
    && typeof value.payload === "string"
    && new TextEncoder().encode(value.payload).byteLength <= MAX_TEMPLATE_PAYLOAD_BYTES
    && JSON.stringify(value).length <= 2 * 1024 * 1024
    && (value.key === null || typeof value.key === "string")
    && (value.keyEncoding === "utf8" || value.keyEncoding === "base64")
    && Array.isArray(value.properties)
    && value.properties.every(isProperty)
    && (value.eventTimeMs === null || typeof value.eventTimeMs === "number")
    && typeof value.createdAt === "number"
    && typeof value.updatedAt === "number";
}

function isEnvironmentIdentity(value: unknown): value is BrokerEnvironmentIdentity {
  if (!isRecord(value)) return false;
  return typeof value.connectionId === "string"
    && typeof value.configVersion === "number"
    && typeof value.environmentKind === "string"
    && typeof value.displayName === "string"
    && typeof value.fingerprint === "string";
}

function isProperty(value: unknown): boolean {
  return isRecord(value) && typeof value.key === "string" && typeof value.value === "string";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
