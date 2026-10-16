import { useState } from "react";
import { Dialog, DialogContent } from "@/components/ui/dialog";
import { BrokerButton } from "./BrokerControls";
import { BrokerConnectionEvidence, adminEvidence, currentProbe, probeFreshness, useEvidenceClock } from "./BrokerConnectionEvidence";
import type { BrokerConnection } from "@penguin/broker-contracts";
export function BrokerStatus({ connection }: { connection: BrokerConnection | null }) {
    const [open,setOpen]=useState(false);
    const now = useEvidenceClock();
    const age = connection ? probeFreshness(connection, now) : "Not measured";
    const admin = connection ? adminEvidence(connection) : "Not measured";
    const snapshot = connection ? currentProbe(connection) : null;
    const measured = snapshot && admin !== "Not measured";
    const status = !connection ? "No active connection" : `Admin · ${admin}${measured ? ` · ${age === "Stale" ? "Needs refresh" : age}` : ""}`;
    const title = snapshot ? `Transport evidence observed: ${new Date(snapshot.probedAt).toISOString()}. Latest aggregate test: ${connection!.lastStatus}. Binary and Produce permissions have separate evidence.` : "No current Admin endpoint evidence. Binary and Produce permissions are separate.";
    return <><button type="button" className="broker-status-trigger" aria-label="Connection status details" onClick={()=>setOpen(true)}><span className="broker-connection-status" role="status" data-evidence={!measured ? "not-measured" : age !== "Measured" ? age.toLowerCase() : admin === "Reachable" ? "ok" : "error"} title={title}>
      <span className="broker-status-dot" aria-hidden="true"/>{status}
    </span></button>{open&&<Dialog open onOpenChange={setOpen}><DialogContent aria-label="Connection status details" className="broker-detail-dialog" onClose={()=>setOpen(false)}><header><h2>Connection evidence</h2><BrokerButton onClick={()=>setOpen(false)}>Close</BrokerButton></header>{connection?<><BrokerConnectionEvidence connection={connection}/><p>Admin, Binary and Produce permissions are separate observations. A saved successful check does not establish current health.</p><dl><dt>Admin URL</dt><dd>{connection.adminUrl}</dd><dt>Broker URL</dt><dd>{connection.brokerUrl}</dd><dt>Environment</dt><dd>{connection.environmentKind || "Not set"}</dd><dt>Configuration</dt><dd>{connection.configVersion}</dd></dl><details><summary>Raw endpoint evidence</summary><pre>{JSON.stringify(snapshot,null,2)}</pre></details></>:<p>Select an active connection to inspect its observations.</p>}</DialogContent></Dialog>}</>;

}
