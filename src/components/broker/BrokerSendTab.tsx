import { useEffect, useState } from "react";
import type { BrokerConnection } from "@penguin/broker-contracts";
import { useBrokerPlayground, type BrokerPlaygroundController } from "@/hooks/useBrokerPlayground";
import { brokerTargetKey, type BrokerTopicRef } from "@/lib/broker-workspace";
import { BrokerPlayground } from "./workspace/BrokerPlayground";
interface Props {
    connection: BrokerConnection | null;
    initialTarget?: BrokerTopicRef | null;
    controller?: BrokerPlaygroundController;
    onTarget?(target: BrokerTopicRef): void;
    onConnections?(): void;
}
/** Production gets the unconditional BrokerPage owner. Standalone entry is for
 * isolated consumers and fixtures; it does not create a second production owner. */
export function BrokerSendTab(props: Props) { return props.controller ? <BrokerPlayground connection={props.connection} controller={props.controller} onTarget={props.onTarget!} onConnections={props.onConnections}/> : <StandaloneSendTab {...props}/>; }
function StandaloneSendTab({ connection, initialTarget = null, onConnections }: Props) {
    const [selection, setSelection] = useState<BrokerTopicRef | null>(initialTarget);
    const initialKey=initialTarget?brokerTargetKey(initialTarget):null;
    useEffect(()=>setSelection(initialTarget),[initialKey]);
    const controller = useBrokerPlayground(connection, selection);
    return <BrokerPlayground connection={connection} controller={controller} onTarget={setSelection} onConnections={onConnections}/>;
}
