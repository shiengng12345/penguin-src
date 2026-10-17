// The single way a console surface opens a topic by its full name (spec §4.2):
// parse it against the connection, then hand it to the workspace's open, which
// owns the open rule, the confirm and every IPC. A name that is not a topic of
// this connection opens nothing.
import type { BrokerConnection } from "@penguin/broker-contracts";
import { parseBrokerFullTopicName, type BrokerTopicRef } from "@/lib/broker-workspace";

export function openByFullName(connection: BrokerConnection | null, openTopic: (topic: BrokerTopicRef) => unknown, fullName: string): boolean {
  const target = connection ? parseBrokerFullTopicName(connection, fullName) : null;
  if (!target) return false;
  void openTopic(target);
  return true;
}
