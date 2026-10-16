import { useState } from "react";
import { createRoot } from "react-dom/client";
import type { SubscriptionStats } from "@penguin/broker-contracts";
import { SubscriptionTable } from "@/components/broker/SubscriptionTable";
import { SHIPPED_SCOPE } from "@/test/broker-scope-fixtures";
import "@/index.css";

const populated: SubscriptionStats = {
  name: "subscription-a", msgBacklog: 0, unackedMessages: 0, msgRateOut: 0,
  subType: { state: "named", name: "Exclusive" },
  consumers: [{ consumerName: "owned-layout-consumer", address: "/127.0.0.1:12345",
    clientVersion: "fixture", availablePermits: 1000, unackedMessages: 0, msgRateOut: 0,
    lastAckedTimestamp: { state: "never" }, lastConsumedTimestamp: { state: "never" },
    blockedOnUnackedMsgs: false }],
};
const empty: SubscriptionStats = { ...populated, name: "subscription-b", consumers: [] };

function LayoutFixture() {
  const [rows, setRows] = useState([populated, empty]);
  return <main style={{ padding: 16, width: 1100 }}>
    <button onClick={() => setRows(rows.map(row => ({ ...row })))}>Refresh snapshot</button>
    <SubscriptionTable subscriptions={rows} scope={SHIPPED_SCOPE} state="ready" onRefresh={() => {}}/>
  </main>;
}
createRoot(document.getElementById("root")!).render(<LayoutFixture/>);
