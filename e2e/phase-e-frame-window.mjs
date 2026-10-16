// Observe the existing rAF stall proxy only during one measured action. Idle
// periods have no outstanding recursive frame callback from this collector.
export function createPhaseEFrameWindow({requestFrame,cancelFrame,now}) {
  if ([requestFrame,cancelFrame,now].some(value=>typeof value!=='function')) throw new TypeError('frame observation functions required');
  let active=false,epoch=0,frameId=null,previous=null,gaps=[],error=null;
  return {
    get active(){return active;},
    start(){
      if(active)throw new Error('frame observation window is already active');
      const startedAt=now();
      if(!Number.isFinite(startedAt)||startedAt<0)throw new TypeError('finite frame window start time required');
      active=true;previous=startedAt;gaps=[];error=null;
      const generation=++epoch;
      const observe=timestamp=>{
        if(!active||generation!==epoch)return;
        frameId=null;
        if(!Number.isFinite(timestamp)||timestamp<previous){
          error=new Error('frame observation time is invalid or moved backwards');active=false;return;
        }
        gaps.push(timestamp-previous);previous=timestamp;
        frameId=requestFrame(observe);
      };
      frameId=requestFrame(observe);
    },
    stop(){
      active=false;epoch++;
      if(frameId!==null)cancelFrame(frameId);
      frameId=null;
      if(error)throw error;
      return [...gaps];
    },
  };
}
