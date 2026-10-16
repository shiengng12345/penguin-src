// Internal validators shared by the Phase 1 console contracts (console.ts,
// console-workspace.ts). Deliberately NOT re-exported from index.ts: the
// package surface is the DTO types, the parsers and ConsoleContractError.

export class ConsoleContractError extends Error {
  constructor(message: string) { super(message); this.name = "ConsoleContractError"; }
}
export const fail = (message: string): never => { throw new ConsoleContractError(message); };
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
export function contractCount(value: unknown, context: string): void {
  if (!(Number.isSafeInteger(value) && (value as number) >= 0)) fail(`${context} must be a non-negative integer`);
}
export function contractBool(value: unknown, context: string): void {
  if (typeof value !== "boolean") fail(`${context} must be a boolean`);
}

/** Every `TopicLoadState` (console.ts), in Rust declaration order. */
export const LOAD_STATES = ["loaded", "partial", "idle", "unknown", "partitionsDeleted"] as const;
