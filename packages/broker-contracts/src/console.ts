// packages/broker-contracts/src/console.ts
//
// Phase 1 console DTOs. Mirrors src-tauri/src/broker/{runtime_settings,
// inactive_policy,topic_summary}.rs and commands/summaries.rs field-for-field
// (camelCase). Parsers reject unknown fields and never invent defaults.
import type { SubscriptionType } from "./topic-detail.js";

export type InactiveTopicDeleteMode = "delete_when_no_subscriptions" | "delete_when_subscriptions_caught_up";

export interface BrokerRuntimeSettings {
  statsUpdateFrequencySecs: number | null;
  deleteInactiveTopicsEnabled: boolean | null;
  deleteInactiveTopicsMode: InactiveTopicDeleteMode | null;
  deleteInactiveTopicsFrequencySecs: number | null;
  deleteInactiveTopicsMaxInactiveDurationSecs: number | null;
  deleteInactivePartitionedTopicMetadataEnabled: boolean | null;
}

export class ConsoleContractError extends Error {
  constructor(message: string) { super(message); this.name = "ConsoleContractError"; }
}
const fail = (message: string): never => { throw new ConsoleContractError(message); };
export function contractRecord(value: unknown, context: string, allowed: readonly string[]): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) fail(`${context} must be an object`);
  const object = value as Record<string, unknown>;
  for (const key of Object.keys(object)) if (!allowed.includes(key)) fail(`${context} has an unknown field: ${key}`);
  for (const key of allowed) if (!Object.prototype.hasOwnProperty.call(object, key)) fail(`${context} is missing ${key}`);
  return object;
}
export function contractNullableCount(value: unknown, context: string): void {
  if (value !== null && !(Number.isSafeInteger(value) && (value as number) >= 0)) fail(`${context} must be a non-negative integer or null`);
}
export function contractNullableNumber(value: unknown, context: string): void {
  if (value !== null && !(typeof value === "number" && Number.isFinite(value))) fail(`${context} must be a finite number or null`);
}
export function contractNullableBool(value: unknown, context: string): void {
  if (value !== null && typeof value !== "boolean") fail(`${context} must be a boolean or null`);
}
export function contractText(value: unknown, context: string): void {
  if (typeof value !== "string" || value.length === 0) fail(`${context} must be a non-empty string`);
}
export function contractOneOf<T extends string>(value: unknown, options: readonly T[], context: string): T {
  if (typeof value !== "string" || !(options as readonly string[]).includes(value)) fail(`${context} must be one of ${options.join(", ")}`);
  return value as T;
}
export function contractSubscriptionType(value: unknown, context: string): SubscriptionType {
  if (typeof value !== "object" || value === null) return fail(`${context} must be an object`);
  const state = (value as { state?: unknown }).state;
  if (state === "named") { const o = contractRecord(value, context, ["state", "name"]); contractText(o.name, `${context}.name`); }
  else if (state === "unset" || state === "unknown") contractRecord(value, context, ["state"]);
  else fail(`${context}.state is invalid`);
  return value as SubscriptionType;
}

const DELETE_MODES = ["delete_when_no_subscriptions", "delete_when_subscriptions_caught_up"] as const;

export function parseBrokerRuntimeSettings(input: unknown): BrokerRuntimeSettings {
  const o = contractRecord(input, "broker runtime settings", [
    "statsUpdateFrequencySecs", "deleteInactiveTopicsEnabled", "deleteInactiveTopicsMode",
    "deleteInactiveTopicsFrequencySecs", "deleteInactiveTopicsMaxInactiveDurationSecs",
    "deleteInactivePartitionedTopicMetadataEnabled",
  ]);
  contractNullableCount(o.statsUpdateFrequencySecs, "statsUpdateFrequencySecs");
  contractNullableBool(o.deleteInactiveTopicsEnabled, "deleteInactiveTopicsEnabled");
  if (o.deleteInactiveTopicsMode !== null) contractOneOf(o.deleteInactiveTopicsMode, DELETE_MODES, "deleteInactiveTopicsMode");
  contractNullableCount(o.deleteInactiveTopicsFrequencySecs, "deleteInactiveTopicsFrequencySecs");
  contractNullableCount(o.deleteInactiveTopicsMaxInactiveDurationSecs, "deleteInactiveTopicsMaxInactiveDurationSecs");
  contractNullableBool(o.deleteInactivePartitionedTopicMetadataEnabled, "deleteInactivePartitionedTopicMetadataEnabled");
  return input as BrokerRuntimeSettings;
}
