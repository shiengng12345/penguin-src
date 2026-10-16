// These modes describe measurement instrumentation, not product parity,
// instrumentation-overhead acceptance, or a completed M2 freeze.
export function nativeMeasurementDescriptor(mode = 'diagnostic') {
  if (mode !== 'diagnostic' && mode !== 'reference') throw new TypeError('unsupported native measurement mode');
  return Object.freeze({schemaVersion:'phase-e-native-measurement-mode-v2',mode,
    surface:'broker-subtree',workspaceLifecycle:'retained-state-v2',timerInterception:mode==='diagnostic',domTextSnapshots:mode==='diagnostic',
    callbackStacks:mode==='diagnostic',predicatePollIntervalMs:16,
    searchStart:'input-action-start',searchEnd:'second-animation-frame-after-current-filtered-query-result',completeM2Pass:false});
}

export function nativeMeasurementBuildLayout(mode = 'diagnostic') {
  nativeMeasurementDescriptor(mode);
  return Object.freeze(mode==='diagnostic'
    ? {mode,dist:'dist-phase-e-native',target:'phase-e-native',productName:'Penguin Phase E Native'}
    : {mode,dist:'dist-phase-e-native-reference',target:'phase-e-native-reference',productName:'Penguin Phase E Reference'});
}

export async function measureReferenceNativeSearch({now,waitFor,getSearch,setSearch,isFiltered,nextAnimationFrame}) {
  await waitFor(()=>getSearch()!==null);
  const search=getSearch();
  if (!search) throw new Error('native reference search input is missing');
  const started=now();
  setSearch(search,'persistent://public/default/orders');
  await waitFor(isFiltered);
  await nextAnimationFrame();
  await nextAnimationFrame();
  const ended=now();
  if (!Number.isFinite(started)||!Number.isFinite(ended)||ended<started) throw new TypeError('invalid native search clock or duration');
  return {durationMs:ended-started};
}
