// Typed IPC for the Phase 1 console commands (Plans 1a/1b). Every DTO is
// parsed by the strict contract parser before a component sees it: a field
// the backend did not promise, or an idle row carrying metrics, is an error,
// never a rendered value (Invariant 6).
//
// Invariant 9: the only loading command this client exposes is
// `broker_get_topic_workspace` (a topic opened in this session); the only
// write is the explicit `broker_create_topic` action. Every other command is
// local or non-loading (ipc-classes.ts).
import { invoke } from "@tauri-apps/api/core";
import {
  parseCreateTopicResult, parseEffectiveInactivePolicy, parseObserveValue, parseOpenTopicResult,
  parseTopicExistence, parseTopicNames, parseTopicSummaries, parseTopicWorkspace,
  type CreateTopicRequest, type CreateTopicResult, type EffectiveInactivePolicy, type ObserveValue,
  type OpenTopicResult, type ResultEnvelope, type TopicExistence, type TopicName, type TopicSummaries,
  type TopicWorkspace, type WorkspaceRequest,
} from "@penguin/broker-contracts";

export interface ConsoleTopicRef { tenant: string; namespace: string; topic: string; persistent: boolean }

/** A failed envelope carries no `data`; it passes through unparsed. */
function parsed<T>(raw: ResultEnvelope<unknown>, parse: (value: unknown) => T): ResultEnvelope<T> {
  if (raw.data === undefined) return raw as ResultEnvelope<T>;
  return { ...raw, data: parse(raw.data) };
}

function parsePolicyObservation(value: unknown): ObserveValue<EffectiveInactivePolicy> {
  const observation = parseObserveValue<EffectiveInactivePolicy>(value);
  if (observation.status === "known") parseEffectiveInactivePolicy(observation.value);
  return observation;
}

/** `includeSnapshot: false` lists names only and issues no `broker-stats/topics`
 *  read (Ruling F1: a poller stops repeating a snapshot read that got 401/403). */
export async function getTopicSummaries(
  connectionId: string, tenant: string, namespace: string, includeNonPersistent: boolean, includeSnapshot = true,
): Promise<ResultEnvelope<TopicSummaries>> {
  const raw = await invoke<ResultEnvelope<unknown>>("broker_get_topic_summaries", { connectionId, tenant, namespace, includeNonPersistent, includeSnapshot });
  return parsed(raw, parseTopicSummaries);
}

export async function findTopic(connectionId: string, ref: ConsoleTopicRef): Promise<ResultEnvelope<TopicExistence>> {
  return parsed(await invoke<ResultEnvelope<unknown>>("broker_find_topic", { connectionId, ...ref }), parseTopicExistence);
}

export async function listTopicNames(
  connectionId: string, tenant: string, namespace: string, includeNonPersistent: boolean,
): Promise<ResultEnvelope<TopicName[]>> {
  const raw = await invoke<ResultEnvelope<unknown>>("broker_list_topic_names", { connectionId, tenant, namespace, includeNonPersistent });
  return parsed(raw, parseTopicNames);
}

export function beginTopicSession(connectionId: string): Promise<string> {
  return invoke<string>("broker_begin_topic_session", { connectionId });
}

export async function openTopic(
  connectionId: string, sessionId: string, ref: ConsoleTopicRef, confirmed: boolean,
): Promise<ResultEnvelope<OpenTopicResult>> {
  const raw = await invoke<ResultEnvelope<unknown>>("broker_open_topic", { connectionId, sessionId, ...ref, confirmed });
  return parsed(raw, parseOpenTopicResult);
}

export function closeTopic(sessionId: string, fullName: string): Promise<void> {
  return invoke<void>("broker_close_topic", { sessionId, fullName });
}

export async function getTopicWorkspace(
  connectionId: string, sessionId: string, ref: ConsoleTopicRef, partitioned: boolean, request: WorkspaceRequest,
): Promise<ResultEnvelope<TopicWorkspace>> {
  const raw = await invoke<ResultEnvelope<unknown>>("broker_get_topic_workspace", { connectionId, sessionId, ...ref, partitioned, request });
  return parsed(raw, parseTopicWorkspace);
}

export async function getCreateTopicPolicy(
  connectionId: string, tenant: string, namespace: string,
): Promise<ResultEnvelope<ObserveValue<EffectiveInactivePolicy>>> {
  const raw = await invoke<ResultEnvelope<unknown>>("broker_get_create_topic_policy", { connectionId, tenant, namespace });
  return parsed(raw, parsePolicyObservation);
}

export async function createTopic(connectionId: string, request: CreateTopicRequest): Promise<ResultEnvelope<CreateTopicResult>> {
  return parsed(await invoke<ResultEnvelope<unknown>>("broker_create_topic", { connectionId, request }), parseCreateTopicResult);
}
