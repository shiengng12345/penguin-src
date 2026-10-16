import type { TopicDetail } from "@penguin/broker-contracts";
import { defaultTopicObserve } from "@/test/broker-observe-fixtures";
import { describe, expect, it } from "vitest";
import { BrokerDiagnosticFixture } from "@/../e2e/broker-diagnostic-fixture";
import { buildPhaseDDiagnosticExport, buildPhaseDDiagnosticSummary, buildTopicDiagnosticSnapshot } from "../broker-diagnostics";

function document() {
  const topic={fullName:"persistent://public/default/orders",shortName:"orders",tenant:"public",namespace:"default",persistent:true};
  const detail:TopicDetail={topic:topic.fullName,stats:{msgRateIn:null,msgRateOut:null,msgThroughputIn:null,msgThroughputOut:null,averageMsgSize:null,storageSize:null,backlogSize:null,msgInCounter:null,msgOutCounter:null,ownerBroker:null,publishers:null,oldestBacklogMessageAge:{state:"unknown"},subscriptions:[],statsRequestScope:{preciseBacklog:false,subscriptionBacklogSize:false,earliestTimeInBacklog:false,excludePublishers:false,excludeConsumers:false}},internal:{entriesAddedCounter:null,numberOfEntries:null,lastConfirmedEntry:null,cursors:[]},anomalies:[],indeterminate:[],observe:defaultTopicObserve()};
  const snapshot=buildTopicDiagnosticSnapshot({connectionId:"fixture",topic,envelope:{source:"pulsar-admin-rest",observedAt:"2026-10-14T00:00:00Z",freshnessMs:0,warnings:["token=sensitive"]},detail,state:"error"});
  return buildPhaseDDiagnosticExport({snapshot,summary:buildPhaseDDiagnosticSummary({snapshot,detail,fullTopicName:topic.fullName,environment:{brokerVersion:null}}),environment:{connectionId:"fixture",configVersion:2,environmentKind:"fixture",displayName:"Isolated fixture",fingerprint:"fixture-fingerprint"},capabilityMatrix:[],schemaDiff:[],policyEvidence:[]});
}
describe("isolated diagnostic transport",()=>{
  const connection={id:"fixture",configVersion:2,environmentFingerprint:"fixture-fingerprint"};
  it("requires the exact preview format and document before simulated export and honors cancel",()=>{
    const fixture=new BrokerDiagnosticFixture();const captured=document();
    expect(()=>fixture.export({document:captured,format:"json",defaultName:"fixture.json"},connection,true)).toThrow(/preview/i);
    const preview=fixture.preview({document:captured,format:"markdown"},connection);
    expect(preview).toContain("Observed at");expect(preview).not.toContain("sensitive");
    expect(()=>fixture.export({document:captured,format:"json",defaultName:"fixture.json"},connection,true)).toThrow(/preview/i);
    expect(fixture.export({document:captured,format:"markdown",defaultName:"fixture.md"},connection,true)).toMatchObject({cancelled:true,path:null,bytes:0,format:"markdown"});
    fixture.preview({document:captured,format:"json"},connection);
    expect(fixture.export({document:captured,format:"json",defaultName:"fixture.json"},connection,false)).toMatchObject({cancelled:false,format:"json"});
  });
  it("rejects configuration drift and obsolete renderer versions at the fixture boundary",()=>{
    const fixture=new BrokerDiagnosticFixture();const captured=document();fixture.preview({document:captured,format:"json"},connection);
    expect(()=>fixture.export({document:captured,format:"json",defaultName:"fixture.json"},{...connection,configVersion:3},false)).toThrow(/identity/i);
    expect(()=>fixture.preview({document:{...captured,exportVersion:"obsolete"},format:"json"},connection)).toThrow(/version/i);
    expect(()=>fixture.preview({document:captured,format:"csv"},connection)).toThrow(/format/i);
  });
});
