import type {BrokerExplorerBranch} from "@/hooks/useBrokerExplorer";
import {evidenceAge} from "./BrokerConnectionEvidence";

/** Presentation only: keep branch eligibility, original timestamps and raw failures intact. */
export function resourceEvidence(branch:BrokerExplorerBranch<unknown>,now:number) {
 const envelope=branch.envelope;
 const age=evidenceAge(envelope?Date.parse(envelope.observedAt):null,now);
 const skew=envelope?.cacheObservation?.freshness==="skewed"||age==="Skew";
 const stale=branch.state==="stale"||envelope?.cacheObservation?.freshness==="stale"||age==="Stale";
 const saved=stale||skew||envelope?.source==="cache";
 const label=branch.blocked?"Access denied":branch.state==="error"?"Read failed":skew?"Clock skew":stale?"Needs refresh":branch.state==="empty"?(saved?"Cached empty":"Empty observation"):branch.state==="ready"?(saved?"Cached observation":"Observed topics"):branch.state==="loading"?"Loading":branch.state==="unloaded"?"Not observed":branch.state;
 return {label,saved,stale,skew};
}
