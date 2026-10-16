export type NativeMeasurementMode = 'diagnostic' | 'reference';
export function nativeMeasurementDescriptor(mode?: unknown): Readonly<{
  schemaVersion:'phase-e-native-measurement-mode-v2'; mode:NativeMeasurementMode; surface:'broker-subtree'; workspaceLifecycle:'retained-state-v2';
  timerInterception:boolean; domTextSnapshots:boolean; callbackStacks:boolean; predicatePollIntervalMs:16;
  searchStart:'input-action-start'; searchEnd:'second-animation-frame-after-current-filtered-query-result'; completeM2Pass:false;
}>;
export function nativeMeasurementBuildLayout(mode?: unknown): Readonly<{
  mode:NativeMeasurementMode; dist:string; target:string; productName:string;
}>;
export function measureReferenceNativeSearch<T>(options:{
  now:()=>number; waitFor:(predicate:()=>boolean)=>Promise<void>; getSearch:()=>T|null;
  setSearch:(search:T,value:string)=>void; isFiltered:()=>boolean; nextAnimationFrame:()=>Promise<unknown>;
}):Promise<{durationMs:number}>;
