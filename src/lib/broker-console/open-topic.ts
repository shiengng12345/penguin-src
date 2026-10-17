// The single way a console surface opens a topic by its full name (spec §4.2):
// parse it against the connection, then hand it to the workspace's open, which
// owns the open rule, the confirm and every IPC. A name that is not a topic of
// this connection opens nothing. A rejected open is reported through `onError`
// (the caller's error path), never dropped.
import type { BrokerConnection } from "@penguin/broker-contracts";
import { parseBrokerFullTopicName, type BrokerTopicRef } from "@/lib/broker-workspace";

export function openByFullName(
  connection: BrokerConnection | null,
  openTopic: (topic: BrokerTopicRef) => unknown,
  fullName: string,
  onError: (message: string) => void = () => undefined,
): boolean {
  const target = connection ? parseBrokerFullTopicName(connection, fullName) : null;
  if (!target) return false;
  const report = (error: unknown) => onError(error instanceof Error ? error.message : String(error));
  try {
    Promise.resolve(openTopic(target)).catch(report);
  } catch (error) {
    report(error);
  }
  return true;
}
