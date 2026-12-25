/** R5 oracle-only readiness. Never infer an active GI world route from a
 * submitted fallback frame or arbitrary readiness frame count. The owner
 * jobs are actual existing promises; the final predicate also requires the
 * same submitted frame's CWBVH flag, ready source lease and cache owner. */
export async function awaitWithin(p,deadline,label){
 const remaining=deadline-performance.now();if(remaining<=0)throw Error(label+": wall deadline exceeded");let timer;
 try{return await Promise.race([Promise.resolve(p),new Promise((_,reject)=>{timer=setTimeout(()=>reject(Error(label+": wall deadline exceeded")),remaining);})]);}finally{clearTimeout(timer);}
}
export async function awaitR5ActualReady({renderer,scene,frame,actualScreen,label,physical=false,sunVsm=false,minGeneration=0}){
 const started=performance.now(),deadline=started+120000,history=[];let fallback=0;
 const observe=()=>{
  const g=renderer.globalIlluminationEvidence(scene),w=renderer.globalIlluminationOracleWorldState(scene),gi=renderer.worldStates?.get(scene)?.gi;
  const screen=w?.screenProbes,cache=w?.surfaceCache,actual=actualScreen();
  const actualPhysical=actual?.physical??physical;
  const screenReady=screen?.isReadyFor("performance",actualPhysical,true)===true;
  const cacheReady=cache?.isReadyFor(actualPhysical,true,sunVsm)===true;
  const pending=[gi?.worldSdfPending,gi?.surfaceCachePending,gi?.screenProbesPending,...(screen?.pendingJobs??[]),...(cache?.pendingJobs??[])].filter(Boolean);
  const sameFrame=actual?.submittedFrame===renderer.frame_count;
  const realCwbvh=sameFrame&&((actual.params[15]&2048)!==0);
  const state={frame:renderer.frame_count,worldReady:g?.worldReady??false,screens:g?.screens??0,screenBytes:g?.screenBytes??0,lease:g?.leaseGeneration??0,leaseDomain:g?.leaseDomain??null,worldUpdates:g?.worldUpdates??0,buildBacklog:g?.buildBacklog??null,capacityFailure:g?.capacityFailure??null,screenReady,cacheReady,pendingJobs:pending.length,sameFrame,realCwbvh,actualFrame:actual?.submittedFrame??null,actualParams:actual?.params?.slice(0,16)??null,cache:cache?.diagnostics??null,worldSdf:w?.worldSdf?.diagnostics??null};
  const pass=state.worldReady&&state.screens>0&&state.screenBytes>0&&state.lease>minGeneration&&state.worldUpdates>0&&screenReady&&cacheReady&&realCwbvh;
  return {state,pass,pending};
 };
 try{
  while(performance.now()<deadline){
   await frame(deadline);const first=observe();history.push(first.state);
   if(first.pass){const receipt={label,elapsedMs:performance.now()-started,fallback,ready:first.state,tail:history.slice(-4)};console.log("R5_ACTUAL_READY="+JSON.stringify(receipt));return receipt;}
   fallback++;
   // The next render attempts real publication/owner work. Await only
   // current in-flight work (not invented readiness or a fixed frame count).
   await awaitWithin(Promise.allSettled([renderer.waitForPendingPipelines(),...first.pending]),deadline,label+" actual pending pipeline jobs");
  }
 }catch(e){const last=observe().state;console.log("R5_ACTUAL_READY_FAILURE="+JSON.stringify({label,elapsedMs:performance.now()-started,fallback,last,tail:history.slice(-4),error:String(e)}));throw e;}
 const last=observe().state;const message={label,elapsedMs:performance.now()-started,fallback,last,tail:history.slice(-4)};console.log("R5_ACTUAL_READY_FAILURE="+JSON.stringify(message));throw Error("R5 actual GI readiness timeout "+JSON.stringify(message));
}
