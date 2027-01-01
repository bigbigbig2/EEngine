import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { freemem,totalmem } from "node:os";
import { acquireGpuLock } from "../ecp/gpu-lock.mjs";
import { captureChannels, openSession, pick, REPO_ROOT } from "./browser/session.mjs";
import { captureDisplayState, engineDisplayTransform } from "./lib/engine-display.mjs";
import { flagshipLiveMeta, referenceFile, verifyFlagshipManifest } from "./lib/reference-cache.mjs";
import { sourceIdentity } from "./lib/evidence-set.mjs";
import { heroEvents,originalPath } from "./lib/hero-baseline.mjs";
import { verifyCoreBaselineReference } from "./lib/core-baseline-reference.mjs";
import { encodePng } from "./lib/png.mjs";
import { signalIdentity } from "./lib/signal-identity.mjs";
import {
  SECONDARY_CENSUS_SCHEMA,
  evaluateTransportProductQualification,
  verifySecondaryCensusLayout
} from "./lib/transport-proof.mjs";

const { values } = parseArgs({
  args: process.argv.slice(2),
  options: {
    scenes: { type: "string", default: "classroom,barcelona,lone-monk" },
    settle: { type: "string", default: "16" },
    timeout: { type: "string", default: "120000" },
    "reference-dir": { type: "string", default: ".local/validation/references" },
    "output-dir": { type: "string", default: ".local/validation/R0.20/parity" },
    "run-parity": { type: "boolean", default: true },
    "capture-only": { type: "boolean", default: false },
    "core-baseline": {type:"boolean",default:false},
    "secondary-census":{type:"boolean",default:false}, "transport-motion":{type:"boolean",default:false}, "safety-first":{type:"boolean",default:false}, "guarded":{type:"boolean",default:false},"classroom-right-terms":{type:"boolean",default:false},"lone-monk-causal":{type:"boolean",default:false},"lone-monk-causal-lightweight":{type:"boolean",default:false}
  }
});

const hostMemory=()=>({free:freemem(),total:totalmem(),ts:Date.now()});
const guard=()=>{const m=hostMemory();if(m.free<2*1024**3)throw Error("source safety stop: host free RAM "+m.free);return m;};
if(values["safety-first"]&&(!values["core-baseline"]||values["transport-motion"]))throw Error("safety-first is an actual first product only");
if(values["guarded"]&&!values["core-baseline"])throw Error("guarded is a current-source diagnostic only");
const guarded=values["safety-first"]||values["guarded"];
const scenes = values.scenes.split(",").map(s => s.trim()).filter(Boolean);
const settle = Number(values.settle);
const timeout = Number(values.timeout);
const referenceRoot = resolve(REPO_ROOT, values["reference-dir"]);
const outputRoot = resolve(REPO_ROOT, values["output-dir"]);
if (!Number.isSafeInteger(settle) || settle < 0 || !Number.isFinite(timeout) || timeout <= 0) throw new Error("invalid capture sampling/deadline");
const manifestToolchain = JSON.parse(readFileSync(resolve(REPO_ROOT, ".local/tools/toolchain-manifest.json"), "utf8"));
const pythonExe = manifestToolchain.pythonAudit?.exe;

async function waitReady(session, deadlineMs, logPath) {
  const start = Date.now(),observations=[];
  for (;;) {
    if(guarded){const mem=hostMemory();if(mem.free<2*1024**3){writeFileSync(logPath,JSON.stringify({observations,stop:mem},null,2));guard();}}
    const status = await session.page.evaluate(() => {
      const bridge = globalThis.__EENGINE_ECP__;
      const renderer = bridge?.renderer;
      if (!renderer || !globalThis.eengineSceneHost) return { ready: false, frame: 0 };
      const { queued, active, failed, compilations } = renderer.pipelinePreparationEvidence();
      const guardedLabels=jobs=>(jobs??[]).filter(j=>j.status==="active"||j.status==="queued").slice(0,24).map(j=>({jobId:j.jobId,label:j.label,caller:j.caller,status:j.status}));
      const bootstrap = renderer.sceneUsesBootstrapShading(bridge.scene);
      const gi = renderer.globalIlluminationEvidence(bridge.scene);
      const live = renderer.globalIlluminationOracleWorldState(bridge.scene);
      const requested = renderer.globalIlluminationSettings.enabled;
      const surface=renderer.inspectSurfaceProducts(),audit=renderer.inspectAuditProducts();
      const rendered=renderer.frameSubmissionEvidence()?.renderedFrameCount??0;
      const currentOwner=renderer.defaultView?.scene===bridge.scene&&renderer.defaultView?.camera===bridge.camera;
      const ready =
        rendered>=15&&!!surface&&!!audit&&audit.frameIndex===rendered&&currentOwner &&
        !bootstrap &&
        !queued &&
        !active &&
        (!requested || (gi?.worldReady === true && (gi?.screens ?? 0) > 0 && (gi?.worldUpdates ?? 0) > 0));
      const demo = globalThis.blenderDemo?.report?.();
      const gpuErrors = demo?.gpuErrors ?? [];
      const demoFailure = demo?.failure ?? null;
      const world=renderer.worldStates.get(bridge.scene)?.worldQuery?.currentSnapshot,secondary=renderer._defaultViewState?.secondaryTransport;
      const resources=globalThis.__eeSafetyCounts?{actual:globalThis.__eeSafetyCounts.snapshot(),publicationGate:renderer._lastPublicationGate,giScreens:gi?.screens??null,giWorldUpdates:gi?.worldUpdates??null,extentAdmission:renderer._defaultViewState?.reflection?.lastExtentAdmissionReceipt,currentAdmission:secondary?.lastReflectionAdmissionEvidence,currentSharedRoute:renderer._defaultViewState?.reflection?.lastCurrentSharedRouteEvidence,reflectionReservationState:(()=>{const q=world?.query,m=world?.fullMaterials?.materials,o=secondary?.owner,l=m?secondary?.localStates?.get(m.secondaryDielectric):null,b=world?.owner?.inlineAlphaBatch;return {previousReady:world?.ready,previousEpochsConsistent:world?.epochsConsistent,previousCommandClosed:world?.command?.closed,lease:world?.epochs?.leaseSerial,queryValid:q?.valid,standaloneReady:q?.standaloneTraceReady,solidSpawnReady:q?.solidSpawnTraceReady,materialValid:m?.valid,materialExact:m?.secondaryExact,materialRecordBytes:m?.secondaryRecordBytes,dielectric:m?.secondaryDielectric,ownerValid:o?.valid,ownerCapacity:o?.capacity,ownerRecordBytes:o?.recordBytes,ownerDielectric:o?.dielectric,ownerMedium:o?.medium,ownerExactReady:!!o?.exact?.ready,localCapacity:l?.capacity,localReady:!!l?.task?.ready,alphaCapacity:b?.capacity,alphaValid:b?.valid,alphaPending:!!world?.owner?.inlineAlphaPending,reservationQueryPending:!!secondary?.reservationQueryTask};})(),jsHeap:performance.memory?.usedJSHeapSize,submission:renderer.frameSubmissionEvidence(),memory:(()=>{const m=renderer.memoryEvidence();return {allocatedBytes:m.allocatedBytes,transientPoolBytes:m.transientPoolBytes,retiringBytes:m.retiringBytes,vramGovernor:m.vramGovernor};})(),query:world?.query?.lastExactQueryBindingEvidence,arena:world?.query?.lastMultiWaveArenaEvidence,material:world?.fullMaterials?.materials?.lastBindGroupReceipt,coverage:world?.coverageMaterials?.materials?.lastBindGroupReceipt,coverageCensus:world?.coverageMaterials?.materials?.coverageRouteCensus,fullMaterialCensus:world?.fullMaterials?.materials?.coverageRouteCensus,secondaryRouteCensus:world?.fullMaterials?.materials?.secondaryRouteCensus,secondaryRoutePlan:globalThis.__eeLinkedPlan?.(renderer.graphics.device),coverageRoutePlan:globalThis.__eeLinkedCoveragePlan?.(renderer.graphics.device),secondaryUnresolvedSlots:world?.fullMaterials?.materials?.secondaryUnresolvedSlots?[...world.fullMaterials.materials.secondaryUnresolvedSlots.entries()]:null,secondary:secondary?.lastCommandReceipt,reflection:renderer._defaultViewState?.reflection?.lastSharedTransportReceipt,reservedReflection:renderer._defaultViewState?.reflection?.reservedReflectionChunkSize,queryFused:world?.query?.lastSharedPassReceipt,queryWave:world?.query?.lastQueryWaveRouteEvidence,stackCertificate:world?.query?.queryStackTopologyCertificate}:null;
      return { resources,ready, frame: renderer.frame_count, rendered, surface:!!surface, auditFrame:audit?.frameIndex??null,currentOwner, bootstrap, queued, active, failed, compiling:guardedLabels(compilations), capacityFailure: gi?.capacityFailure, compileError: gi?.worldSdf?.compileError ?? null, worldReady: gi?.worldReady ?? null, hasLive: Boolean(live), ...(gpuErrors.length ? { gpuErrors } : {}), ...(demoFailure ? { demoFailure } : {}) };
    });
    if(guarded){observations.push({host:hostMemory(),status});writeFileSync(logPath,JSON.stringify({observations},null,2));}
    if (status.resources?.actual?.safetyAbort || session.consoleErrors.length || status.failed || status.capacityFailure || status.compileError || status.gpuErrors?.length || status.demoFailure) {
      throw new Error(`live C preparation failed: ${JSON.stringify({ status, console: session.consoleErrors.slice(-3) })}`);
    }
    if (status.ready) return status;
    if (Date.now() - start > deadlineMs) throw new Error(`live C preparation timeout: ${JSON.stringify(status)}`);
    await session.page.waitForTimeout(250);
  }
}

async function currentOpticalState(session){return session.page.evaluate(async()=>{
 const b=globalThis.__EENGINE_ECP__,r=b.renderer,state=r._defaultViewState,program=r.mainFrameGraphEvidence()?.program,world=r.worldStates.get(b.scene)?.worldQuery?.currentSnapshot;
 const reflectionRequired=program?.stages?.includes("sssr")??false,glassRequired=program?.request?.hasRefractiveTransmission===true;
 const reflection=state?.reflection?.lastOpticalPendingBuffer,tail=state?.reflection?.lastSharedTailDebtBuffer,retained=state?.reflection?.lastSharedRetainedCounters,rr=state?.reflection?.lastSharedTransportReceipt,glass=state?.solidGlassRefraction?.lastOpticalPendingEvidence,commandId=world?.command?.id??null;
 const read=async(buffer,offset)=>{const dst=r.device.createBuffer({size:4,usage:GPUBufferUsage.COPY_DST|GPUBufferUsage.MAP_READ});try{const e=r.device.createCommandEncoder();e.copyBufferToBuffer(buffer,offset,dst,0,4);r.device.queue.submit([e.finish()]);await dst.mapAsync(GPUMapMode.READ);const n=new Uint32Array(dst.getMappedRange())[0];dst.unmap();return n;}finally{dst.destroy();}};
 const reflCurrent=Boolean(reflection&&rr&&reflection.tag===rr.tag),glassCurrent=Boolean(glass&&commandId!==null&&glass.commandId===commandId);
 return {view:r.inspectAuditProducts()?.frameIndex,worldCommand:commandId,reflectionRequired,glassRequired,reflectionPending:reflCurrent?await read(reflection.buffer,reflection.byteOffset):reflectionRequired?null:0,reflectionTailDebt:reflCurrent&&tail?.tag===rr?.tag?await read(tail.buffer,tail.byteOffset):reflectionRequired?null:0,reflectionRetained:reflCurrent&&retained?.tag===rr?.tag?{overflow:await read(retained.buffer,retained.byteOffset),admitted:await read(retained.buffer,retained.byteOffset+4)}:null,glassPending:glassCurrent?await read(glass.buffer,0):glassRequired?null:0,reflectionReceipt:rr??null,shared:state?.secondaryTransport?.lastCommandReceipt??null,opticalQualification:r.lastOpticalQualification??null,caustics:state?.refractiveCaustics?.lastEncodeResult??null};
 });}
if(values["transport-motion"]&&!values["core-baseline"])throw Error("transport motion is a current core source observation only");
const lock = await acquireGpuLock({
  repoRoot: REPO_ROOT,
  owner: values["transport-motion"]?"CORE-RESET-TRANSPORT-current-C":values["core-baseline"]?"CORE-RESET-BASELINE-current-C":"R0.20-live-c-parity",
  waitMs: 0,
  command: `capture-flagship-live-c --scenes ${scenes.join(",")}`
});

const captured = [], failed = [];
try {
  for (const id of scenes) {
    const outDir = resolve(outputRoot, id);
    mkdirSync(outDir,{recursive:true});
    let lastStepReceipt=null,readyReceipt=null;
    try {
    const info = JSON.parse(readFileSync(resolve(REPO_ROOT, `.local/assets/blender-${id}/scene-info.json`), "utf8"));
    const [w, h] = info.resolution;
    const referenceDirectory = resolve(referenceRoot, id, "original");
    const reference = JSON.parse(readFileSync(join(referenceDirectory, "manifest.json"), "utf8"));
    const coreBaseline=values["core-baseline"];
    const referenceQualification=coreBaseline?verifyCoreBaselineReference(REPO_ROOT,referenceDirectory,reference,id):null;
    if(!coreBaseline)verifyFlagshipManifest(referenceDirectory, reference);
    const implementation = sourceIdentity(REPO_ROOT);
    const camId = heroEvents[id].camera;
    if(guarded)guard();
    const session = await openSession({ viewport: [w, h] });
    let safetyStop=null,watchClosing=null;
    const watch=guarded?setInterval(()=>{const mem=hostMemory();if(mem.free<1536*1024**2&&!watchClosing){safetyStop=mem;writeFileSync(join(outDir,"host_safety_stop.json"),JSON.stringify({protocol:"own-runner host pressure stop",mem},null,2));watchClosing=session.close().catch(()=>undefined);}},500):null;
    if(guarded)await session.page.addInitScript(()=>{
      const encoders=new WeakMap(),passes=new WeakMap(),buffers=new WeakMap();let last=[],submitCount=0,groupCount=0,bufferCount=0,bufferBytes=0,safetyAbort=null;
      const state=()=>({computePass:0,renderPass:0,indirect:0,direct:0,groups:0,copy:0,clear:0});
      const get=e=>{let a=encoders.get(e);if(!a){a=state();encoders.set(e,a);}return a;};
      const wrap=(cls,name,fn)=>{const original=cls?.prototype?.[name];if(original)cls.prototype[name]=function(...args){return fn.call(this,original,args);};};
      for(const [name,k] of [["beginComputePass","computePass"],["beginRenderPass","renderPass"]])wrap(globalThis.GPUCommandEncoder,name,function(f,args){const a=get(this);a[k]++;const p=f.apply(this,args);passes.set(p,a);return p;});
      for(const [name,k] of [["dispatchWorkgroups","direct"],["dispatchWorkgroupsIndirect","indirect"],["setBindGroup","groups"]])wrap(globalThis.GPUComputePassEncoder,name,function(f,args){const a=passes.get(this);if(a){a[k]++;if(a.indirect>16384||a.groups>32768){safetyAbort??={...a,reason:"diagnostic host safety command envelope; not product quality or P",limits:{indirect:16384,groups:32768},submitCount};throw Error("actual encoded command exceeds safety envelope before submit: "+JSON.stringify(safetyAbort));}}return f.apply(this,args);});
      for(const [name,k] of [["copyBufferToBuffer","copy"],["clearBuffer","clear"]])wrap(globalThis.GPUCommandEncoder,name,function(f,args){get(this)[k]++;return f.apply(this,args);});
      wrap(globalThis.GPUCommandEncoder,"finish",function(f,args){const out=f.apply(this,args);buffers.set(out,get(this));return out;});
      wrap(globalThis.GPUDevice,"createBindGroup",function(f,args){groupCount++;return f.apply(this,args);});
      wrap(globalThis.GPUDevice,"createBuffer",function(f,args){bufferCount++;bufferBytes+=args[0]?.size??0;return f.apply(this,args);});
      wrap(globalThis.GPUQueue,"submit",function(f,args){if(safetyAbort)throw Error("prior actual command-safety stop; no subsequent diagnostic submit");last.push({id:++submitCount,commands:Array.from(args[0]??[],b=>buffers.get(b)??null),groupCount,bufferCount,bufferBytes});if(last.length>8)last.shift();return f.apply(this,args);});
      globalThis.__eeSafetyCounts={snapshot:()=>({last,submitCount,groupCount,bufferCount,bufferBytes,safetyAbort})};
    });
    try {
      const q = new URLSearchParams({
        scene: id,
        view: camId,
        ecp: "1",
        renderScale: "1",
        fixedExposure: "1"
      });
      await session.page.goto(`${session.origin}/blender-scenes/index.html?${q}`, {
        waitUntil: "domcontentloaded",
        timeout
      });
      if(guarded)await session.page.evaluate(async ({repoRoot})=>{
        const prefix="/@fs/"+repoRoot.replace(/\\/g,"/")+"/engine/src/";
        const {setGiCoverageRouteCensusCapture}=await import(prefix+"gpu/GpuNativeMaterialScene.ts");
        setGiCoverageRouteCensusCapture(true);
        const {setGiLinkedRoutePlanCapture,giLinkedRoutePlanEvidence,giLinkedCoveragePlanEvidence}=await import(prefix+"render/gi/GiSceneMaterials.ts");
        setGiLinkedRoutePlanCapture(true);globalThis.__eeLinkedPlan=(device)=>giLinkedRoutePlanEvidence(device);globalThis.__eeLinkedCoveragePlan=(device)=>giLinkedCoveragePlanEvidence(device);
      },{repoRoot:REPO_ROOT});
      readyReceipt=await waitReady(session, timeout,join(outDir,"safety_progress.json"));

      // Pause panel loop and settle fixed original camera at exact native resolution [w, h]
      const metaCheck = await session.page.evaluate(async ({coreBaseline}) => {
        const { panelFrameControl } = await import("/shared/panel-frame-control.ts");
        panelFrameControl(globalThis.__EENGINE_ECP__.renderer).paused = true;
        const rep = globalThis.blenderDemo.report();
        if (rep.failure || rep.gpuErrors.length) throw new Error(rep.failure ?? rep.gpuErrors[0]);
        if(!coreBaseline){globalThis.__EENGINE_ECP__.renderer.bloom_enabled = false;globalThis.__EENGINE_ECP__.renderer.lens_flare_enabled = false;}
        return { sceneId: rep.sceneId, sceneInput: rep.sceneInput, source:rep.source,camera: rep.meta.cameras.find(c => c.active) };
      },{coreBaseline});
      if (metaCheck.sceneId !== id || metaCheck.sceneInput.photography.auto || metaCheck.sceneInput.photography.fixed !== 1) {
        throw new Error(`Unlocked photography or scene mismatch on ${id}`);
      }
      await session.ecp("session", "pause");
      const activeCam = metaCheck.camera;
      const aspect = w / h;
      const shiftNdc = activeCam.shiftNdc
        ? activeCam.shiftNdc
        : activeCam.shift
          ? (activeCam.sensorFit === "VERTICAL" || ((activeCam.sensorFit ?? "AUTO") === "AUTO" && aspect < 1)
              ? [(2 * activeCam.shift[0]) / aspect, 2 * activeCam.shift[1]]
              : [2 * activeCam.shift[0], 2 * activeCam.shift[1] * aspect])
          : [0, 0];
      const sample = { position: activeCam.position, target: activeCam.target, fov: activeCam.fovDegrees, shift: shiftNdc };
      // ECP session.step counts global publication/preparation commands as
      // advanced. Never count those as a settled View sample or readback.
      // Wait for the first actual requested View product/tap, not multiple
      // successful image samples; any ready accepted View missing its
      // product remains a real failure with the original owner receipt.
      const step = async (cut,pose=sample,requireTap=false) => {
        const hostBefore=guarded?guard():hostMemory();
        const result=await session.page.evaluate(async ({sample,cut,requireTap,id,repoRoot,deadlineMs,safety})=>{
          const host=globalThis.eengineSceneHost,b=globalThis.__EENGINE_ECP__,r=b.renderer;
          const prefix="/@fs/"+repoRoot.replace(/\\/g,"/")+"/engine/src/";
          const {NativeSurface}=await import(prefix+"render/surface/NativeSurface.ts");
          const {captureTapRecord}=await import(prefix+"devtools/CaptureTaps.ts");
          const {GPUCommandContext}=await import(prefix+"framegraph/GPUCommandContext.ts");
          const stagingByCommand=new Map(),oldStage=GPUCommandContext.prototype.allocateStagingSlice;
          if(safety)GPUCommandContext.prototype.allocateStagingSlice=function(...args){const slice=oldStage.apply(this,args);let rec=stagingByCommand.get(this.id);if(!rec){rec={requests:0,buffers:new Set(),bytes:0};stagingByCommand.set(this.id,rec);}rec.requests++;if(!rec.buffers.has(slice.buffer)){rec.buffers.add(slice.buffer);rec.bytes+=slice.buffer.size;}return slice;};
          const original=NativeSurface.prototype.encodeDeferredResolve,encoded=new WeakMap();
          NativeSurface.prototype.encodeDeferredResolve=function(encoder,resolve){encoded.set(this,{globalFrame:this.currentFrameIndex,commandId:resolve?.command?.id??null,phase:resolve?.frameIndex??null});return original.call(this,encoder,resolve);};
          const observations=[],started=performance.now(),event=host.apply(sample,cut);
          const count=()=>r.frameSubmissionEvidence()?.renderedFrameCount??0;
          try{
            for(;;){
              const beforeGlobal=r.frame_count,beforeView=count();
              let stepped=null,error=null;
              try{stepped=await b.invoke("session","step",{count:1,dt:1/60});}catch(e){error=String(e?.message??e);}
              const state=r._defaultViewState,surface=state?.surface,products=r.inspectSurfaceProducts(),audit=r.inspectAuditProducts(),stamp=host.evidence(),resolve=surface&&encoded.get(surface);
              const q=r.pipelinePreparationEvidence(),gi=r.globalIlluminationEvidence(b.scene),demo=globalThis.blenderDemo?.report?.(),world=r.worldStates.get(b.scene)?.worldQuery?.currentSnapshot;
              const tap= requireTap ? captureTapRecord("physical.composite") : null, tr=tap?.record;
              const currentOwner=r.defaultView?.scene===b.scene&&r.defaultView?.camera===b.camera&&demo?.sceneId===id;
              const pendingOwner=r.pendingDefaultView?.scene===b.scene&&r.pendingDefaultView?.camera===b.camera;
              const submission=r.frameSubmissionEvidence(),program=r.mainFrameGraphEvidence()?.program;
              const receipt={event,beforeGlobal,afterGlobal:r.frame_count,beforeView,afterView:count(),advanced:stepped?.advanced??0,error,deviceLost:r.deviceLost,
                 currentOwner,pendingOwner,viewId:r.defaultView?.id??null,sceneId:demo?.sceneId??null,surfaceFrame:surface?.currentFrameIndex??null,resolve:resolve??null,
                 products:!!products,auditFrame:audit?.frameIndex??null,stamp:stamp?{id:stamp.id,event:stamp.event,viewFrame:stamp.viewFrame}:null,
                 bootstrap:r.sceneUsesBootstrapShading(b.scene),queued:q.queued,active:q.active,activeLabel:q.activeLabel,failed:q.failed,
                 capacityFailure:gi?.capacityFailure??null,compileError:gi?.worldSdf?.compileError??null,gpuErrors:demo?.gpuErrors??[],demoFailure:demo?.failure??null,
                 worldCommand:world?.command?.id??null,worldReady:world?.ready??null,worldSupport:world?.support??null,
                 deferral:submission?.lastDeferral??null,programCapture:program?.request?.capturePhysicalComposite??null,
                 tap:tr?{ownerFrame:tr.ownerFrame,commitSerial:tr.commitSerial,width:tr.width,height:tr.height,sourceLabel:tr.sourceLabel}:null,tapReason:tap?.reason??null};
              if(safety){const st=stagingByCommand.get(world?.command?.id);receipt.memory=r.memoryEvidence();receipt.governor=r.graphics.vram_governor.evidence();receipt.staging=st?{requests:st.requests,buffers:st.buffers.size,bytes:st.bytes}:null;receipt.queryGroups=world?.query?.lastExactQueryBindingEvidence??null;receipt.queryArena=world?.query?.lastMultiWaveArenaEvidence??null;receipt.queryAlpha=world?.query?.lastExactAlphaRouteEvidence??null;receipt.materialGroups=world?.fullMaterials?.materials?.lastBindGroupReceipt??null;receipt.coverageGroups=world?.coverageMaterials?.materials?.lastBindGroupReceipt??null;receipt.coverageCensus=world?.coverageMaterials?.materials?.coverageRouteCensus??null;receipt.fullMaterialCensus=world?.fullMaterials?.materials?.coverageRouteCensus??null;receipt.secondaryRouteCensus=world?.fullMaterials?.materials?.secondaryRouteCensus??null;receipt.secondaryRoutePlan=globalThis.__eeLinkedPlan?.(r.graphics.device)??null;receipt.coverageRoutePlan=globalThis.__eeLinkedCoveragePlan?.(r.graphics.device)??null;receipt.secondaryUnresolvedSlots=world?.fullMaterials?.materials?.secondaryUnresolvedSlots?[...world.fullMaterials.materials.secondaryUnresolvedSlots.entries()]:null;receipt.secondary=state?.secondaryTransport?.lastCommandReceipt??null;receipt.reflection=state?.reflection?.lastSharedTransportReceipt??null;receipt.reservedReflection=state?.reflection?.reservedReflectionChunkSize??null;receipt.queryFused=world?.query?.lastSharedPassReceipt??null;receipt.queryWave=world?.query?.lastQueryWaveRouteEvidence??null;receipt.stackCertificate=world?.query?.queryStackTopologyCertificate??null;receipt.actualNative=globalThis.__eeSafetyCounts?.snapshot()??null;}
              observations.push(receipt);
              const hard=error||receipt.deviceLost||receipt.failed||receipt.capacityFailure||receipt.compileError||receipt.gpuErrors.length||receipt.demoFailure||receipt.sceneId!==id||(!currentOwner&&!pendingOwner&&r.defaultView!==null);
              if(hard)return {ok:false,reason:"real source/product failure",observations};
              const actualAdvance=receipt.afterView-beforeView;
              const actualCurrent=currentOwner&&actualAdvance===1&&products&&audit?.frameIndex===receipt.afterView&&stamp?.event===event&&stamp.viewFrame===receipt.afterView&&
                resolve?.commandId!==null&&resolve?.commandId!==undefined&&resolve.globalFrame===beforeGlobal&&surface.currentFrameIndex===beforeGlobal&&r.frame_count===beforeGlobal+1;
              const tapCurrent=!requireTap||!!tr&&tr.ownerFrame===receipt.afterView-1&&tr.width===products?.width&&tr.height===products?.height;
              if(actualCurrent&&tapCurrent)return {ok:true,stamp,observations};
              if(actualAdvance>1)return {ok:false,reason:"multiple actual View samples in one step",observations};
              // A completed View under ready production settings must not
              // be silently discarded just to find a later good image.
              const admission=receipt.bootstrap||receipt.queued>0||receipt.active>0;
              if(actualAdvance===1&&!admission)return {ok:false,reason:"ready actual View missing current NativeSurface or physical tap",observations};
              if(performance.now()-started>=deadlineMs)return {ok:false,reason:"actual View product admission timed out",observations};
              await new Promise(res=>setTimeout(res,receipt.active||receipt.queued?100:30));
            }
          }finally{NativeSurface.prototype.encodeDeferredResolve=original;if(safety)GPUCommandContext.prototype.allocateStagingSlice=oldStage;}
        },{sample:pose,cut,requireTap,id,repoRoot:REPO_ROOT,deadlineMs:Math.min(timeout,30000),safety:guarded});
        lastStepReceipt={...result,hostBefore,hostAfter:hostMemory()};
        if(guarded)writeFileSync(join(outDir,"latest_guarded_step.json"),JSON.stringify(lastStepReceipt,null,2));
        if(!result.ok)throw Error("live C actual product failed: "+JSON.stringify({reason:result.reason,last:result.observations.at(-1)}));
        return result.stamp;
      };

      await step(true);
      if(values["safety-first"]){const evidence={protocol:"actual-source-first-product-memory-safety",qualification:"FIRST_VIEW_ONLY_NOT_TRANSPORT_QUALITY_GATE",id,implementation,readyReceipt,lastStepReceipt,host:hostMemory()};writeFileSync(join(outDir,"safety_receipt.json"),JSON.stringify(evidence,null,2)+"\n");console.log("[live-c] actual first product safety "+id);continue;}
      for (let i = 0; i < settle; i++) await step(false);

      let actual;
      let linRgb;
      let physSig;
      let displayState;
      let physicalStats, actualState, displayQualification;
      try {
        if(values["secondary-census"]){await session.page.evaluate(async()=>{
          const r=globalThis.__EENGINE_ECP__.renderer,device=r.device,state=r._defaultViewState,owner=state?.secondaryTransport;if(!owner)throw Error("actual shared owner unavailable");
          const rows=[],alphaRows=[],alphaReady=[],alphaPages=[],glassBatches=[],old=owner.encode,ownEncode=Object.getOwnPropertyDescriptor(owner,"encode");let invocation=0;
          const alphaStride=Math.max(144,device.limits.minStorageBufferOffsetAlignment),alphaPageRows=256;
          const alphaModule=device.createShaderModule({code:`
@group(0) @binding(0) var<storage,read> args:array<u32>;
@group(0) @binding(1) var<storage,read> req:array<vec4u>;
@group(0) @binding(2) var<storage,read> state:array<vec4u>;
@group(0) @binding(3) var<storage,read> localResult:array<vec4f>;
@group(0) @binding(4) var<storage,read> localRequests:array<vec4u>;
@group(0) @binding(5) var<storage,read_write> result:array<atomic<u32>>;
@group(0) @binding(6) var<storage,read> frontierReceipt:array<u32>;
@compute @workgroup_size(64) fn main(@builtin(local_invocation_index) lane:u32){
 if lane==0u{atomicStore(&result[0],args[3]);atomicStore(&result[1],args[8]);atomicStore(&result[2],args[9]);if arrayLength(&frontierReceipt)==4u{for(var k=0u;k<4u;k++){atomicStore(&result[31u+k],frontierReceipt[k]);}atomicStore(&result[35],1u);}}
 let n=min(args[3],min(arrayLength(&req)/4u,arrayLength(&state)/2u));
 for(var i=lane;i<n;i+=64u){
  let phase=state[i*2u].w;let compact=state[i*2u+1u];let source=req[i*3u+2u].w;
  if phase!=2u{atomicAdd(&result[3],1u);}
  if compact.y==0xfffffffeu{
   atomicAdd(&result[4],1u);let evidence=state[i*2u];
   if evidence.x==1u{atomicAdd(&result[15],1u);if evidence.y!=0u||evidence.z!=0u{atomicAdd(&result[30],1u);}}
   else if evidence.x==2u{atomicAdd(&result[16],1u);let sampled=bitcast<f32>(evidence.z);
      if sampled<=-1.0&&sampled>=-6.0{atomicAdd(&result[18u+u32(-sampled)],1u);}else{atomicAdd(&result[25],1u);}
      atomicMax(&result[26],evidence.y);atomicMax(&result[27],0xffffffffu-evidence.y);
   }else if evidence.x==3u{atomicAdd(&result[17],1u);atomicMax(&result[28],evidence.y);atomicMax(&result[29],0xffffffffu-evidence.y);}
   else{atomicAdd(&result[18],1u);}
  }else if compact.y==0xffffffffu{atomicAdd(&result[5],1u);}else{atomicAdd(&result[6],1u);}
  if source>=arrayLength(&localRequests)/4u{atomicAdd(&result[7],1u);continue;}
  let localID=localRequests[source*4u+2u].w;
  if localID>=arrayLength(&localResult){atomicAdd(&result[8],1u);continue;}
  if localResult[localID].w==1.0{atomicAdd(&result[9],1u);if any(localResult[localID].rgb>vec3f(0.0)){atomicAdd(&result[10],1u);}}
  else{atomicAdd(&result[11],1u);if localResult[localID].w<-1.0{atomicAdd(&result[12],1u);}}
  if bitcast<f32>(localRequests[source*4u+3u].w)>-2.0{atomicAdd(&result[13],1u);}
  if (req[i*3u+2u].x&4u)!=0u{atomicAdd(&result[14],1u);}
 }
}`});
          const alphaPipeline=await device.createComputePipelineAsync({layout:"auto",compute:{module:alphaModule,entryPoint:"main"}});
          function alphaRecord(cmd,pass,e,depth,frame,product,batch){
            const row={command:cmd.id,depth,frame,product,batch,partition:e.partition,admitted:e.admitted,reason:e.reason};
            if(e.admitted){
              let page=alphaPages.at(-1);
              if(!page||page.command!==cmd.id||page.used===alphaPageRows){page={command:cmd.id,used:0,buffer:device.createBuffer({size:alphaStride*alphaPageRows,usage:GPUBufferUsage.STORAGE|GPUBufferUsage.COPY_SRC|GPUBufferUsage.COPY_DST})};alphaPages.push(page);
                const ownPage=page;cmd.onAborted.addOne(()=>{ownPage.aborted=true;ownPage.buffer.destroy();});}
              row.page=page;row.offset=alphaStride*page.used++;
              pass.setPipeline(alphaPipeline);pass.setBindGroup(0,device.createBindGroup({layout:alphaPipeline.getBindGroupLayout(0),entries:[e.alphaArgs,e.alphaRequests,e.alphaState,e.localResults,e.localRequests,page.buffer,e.frontierReceipt??e.alphaArgs].map((buffer,binding)=>({binding,resource:{buffer,...(binding===5?{offset:row.offset,size:144}:{})}}))}));pass.dispatchWorkgroups(1);
            }
            alphaRows.push(row);
          }
          const module=device.createShaderModule({code:`
@group(0) @binding(0) var<uniform> args:vec4u;
@group(0) @binding(1) var<storage,read> hits:array<u32>;
@group(0) @binding(2) var<storage,read> legacy:array<u32>;
@group(0) @binding(3) var<storage,read> exact:array<u32>;
@group(0) @binding(4) var<storage,read> local:array<vec4f>;
@group(0) @binding(5) var<storage,read> paths:array<u32>;
@group(0) @binding(6) var<storage,read> outgoing:array<vec4f>;
@group(0) @binding(7) var<storage,read> mapping:array<u32>;
@group(0) @binding(8) var<storage,read_write> result:array<atomic<u32>>;
@group(0) @binding(9) var<uniform> nextArgs:vec4u;
@group(0) @binding(10) var<uniform> config:vec4u;
@group(0) @binding(11) var<storage,read> origins:array<vec4f>;
@group(0) @binding(12) var<storage,read> boundsHeader:array<u32>;
@group(0) @binding(13) var<storage,read> localRequests:array<u32>;
@group(0) @binding(14) var<uniform> localArgs:vec4u;
@group(0) @binding(15) var<storage,read> censusRays:array<u32>;
fn ray_receipt(at:u32,lane:u32,original:u32){for(var j=0u;j<12u;j++){atomicStore(&result[at+j],censusRays[lane*12u+j]);}let oo=bitcast<vec4u>(origins[original]);for(var j=0u;j<4u;j++){atomicStore(&result[at+12u+j],oo[j]);}}
fn add(i:u32){atomicAdd(&result[i],1u);}
// Capture only a small bounded sample of actual first dead material lanes.
// Record includes original compact owner and complete exact ray hit/closure.
fn material_failure(lane:u32,original:u32,h:u32,m:u32,p:u32){
 let slot=atomicAdd(&result[80],1u);if slot>=16u{return;}let out=81u+slot*80u;
 atomicStore(&result[out],lane);atomicStore(&result[out+1u],original);atomicStore(&result[out+2u],legacy[lane*12u+3u]);atomicStore(&result[out+3u],paths[p]);
 for(var j=0u;j<48u;j++){atomicStore(&result[out+4u+j],hits[h+j]);}
 for(var j=0u;j<24u;j++){atomicStore(&result[out+52u+j],exact[m+j]);}
 if lane<arrayLength(&local){let v=bitcast<vec4u>(local[lane]);for(var j=0u;j<4u;j++){atomicStore(&result[out+76u+j],v[j]);}}
 let extra=1489u+slot*8u;let off=select(0u,36u,(config.z&1u)!=0u);
 atomicStore(&result[extra],bitcast<u32>(outgoing[original].x));atomicStore(&result[extra+1u],paths[p]);
 atomicStore(&result[extra+2u],paths[p+2u]);atomicStore(&result[extra+3u],exact[m+15u]);
 if (config.z&2u)!=0u{atomicStore(&result[extra+4u],paths[p+off+19u]);atomicStore(&result[extra+5u],paths[p+off+23u]);}
 atomicStore(&result[extra+6u],exact[m+19u]);atomicStore(&result[extra+7u],config.z);
 ray_receipt(1954u+slot*16u,lane,original);

}
@compute @workgroup_size(32) fn main(@builtin(global_invocation_id) id:vec3u){let i=id.x;if (config.z&16u)!=0u&&i<localArgs.w&&i<arrayLength(&localRequests)/16u{let k=i*16u;let dst=localRequests[k+11u];add(70u);if dst>=arrayLength(&local){add(76u);}else if local[dst].w!=1.0{add(71u);let v=bitcast<f32>(localRequests[k+15u]);if v>=0.0{add(72u);}else if v<=-2.0{add(73u);}else if v==-1.0{add(74u);}else{add(75u);}}}
 let i0=i;if i0==0u{atomicStore(&result[20],nextArgs.w);if (config.z&8u)!=0u{atomicStore(&result[22],boundsHeader[0]);atomicStore(&result[23],boundsHeader[1]);atomicStore(&result[24],boundsHeader[2]);atomicStore(&result[68],boundsHeader[3]);}} if i>=args.w{return;}if config.x==0u&&origins[i].w!=1.0{add(21u);}
 if config.x==0u&&(config.z&32u)!=0u&&origins[i].w==1.0{
  let h=i*48u;let marker=hits[h+19u];let why=marker&255u;
  if (marker&0xffff0000u)==0x474c0000u&&why>=1u&&why<=15u{
   add(1617u+why);let slot=atomicAdd(&result[1633],1u);
   if slot<16u{let at=1634u+slot*20u;atomicStore(&result[at],i);
    for(var j=0u;j<4u;j++){atomicStore(&result[at+1u+j],hits[h+j]);atomicStore(&result[at+5u+j],hits[h+4u+j]);atomicStore(&result[at+9u+j],hits[h+16u+j]);atomicStore(&result[at+13u+j],hits[h+8u+j]);}
    atomicStore(&result[at+17u],hits[h+15u]);atomicStore(&result[at+18u],exact[i*24u+15u]);atomicStore(&result[at+19u],exact[i*24u+23u]);ray_receipt(2210u+slot*16u,i,i);
   }
  }
 }

 var original=i;if config.x>0u{original=mapping[i];}let p=original*config.y;let h=i*48u;let m=i*24u;
 add(0u);if outgoing[original].w==2.0{add(1u);return;}
 let status=paths[p];let stage=paths[p+2u];
 // Old state=1 alone is not next queue ownership. Actual stage increment and true compact count required.
 if status==1u&&stage==config.x+1u&&paths[p+1u]<nextArgs.w{add(2u);return;}
 add(3u);
 let seedReason=outgoing[original].x;let sr=select(0u,u32(seedReason),seedReason>=1.0&&seedReason<32.0);
 add(1361u+sr);let state=paths[p];add(1410u+min(state,4u));
 let k=exact[m+15u];add(1417u+min(k,8u));
 let ao=bitcast<f32>(exact[m+19u]);add(1433u+select(select(2u,1u,ao>=0.0&&ao<1.0),0u,ao==1.0));
 if (config.z&2u)!=0u{let off=select(0u,36u,(config.z&1u)!=0u);
  let st=bitcast<f32>(paths[p+off+19u]);let tt=bitcast<f32>(paths[p+off+23u]);
  add(1393u+select(0u,u32(st),st>=1.0&&st<=3.0));
  add(1401u+select(0u,u32(tt),tt>=1.0&&tt<=3.0));}
 if i<arrayLength(&local){let w=local[i].w;add(1441u+select(select(3u,2u,w==0.0),select(1u,0u,w==1.0),w==1.0||w==-1.0));}
 let hit=hits[h];if hit==0u{add(4u);}else if hit!=1u{add(5u);let why=hits[h+19u];if why>=1u&&why<=4u{add(24u+why);}else{add(29u);}if why==2u{let work=hits[h+18u];let cause=work>>10u;if cause<=13u{add(32u+cause);}atomicMax(&result[46],hits[h+16u]);atomicMax(&result[47],hits[h+17u]);atomicMax(&result[48],work&1023u);}}else if hits[h+27u]==0u{add(6u);}else if bitcast<f32>(exact[m+23u])==0.0{add(7u);let why=bitcast<f32>(legacy[i*12u+3u]);if why<0.0&&why>=-6.0{add(8u+u32(-why));if why==-1.0{material_failure(i,original,h,m,p);}}}else{add(8u);}
 if (config.z&4u)!=0u{if i>=arrayLength(&local)||local[i].w!=1.0{add(15u);if i<arrayLength(&local){let w=local[i].w;if w==-1.0{add(49u);if hit==1u&&bitcast<f32>(exact[m+23u])==1.0{material_failure(i,original,h,m,p);}}else if w==0.0{add(50u);}else{add(51u);}}
 let ew=bitcast<f32>(exact[m+23u]);if ew==0.0{add(52u);}else if ew==1.0{add(53u);}else if ew==2.0{add(54u);}else{add(55u);}let ao=bitcast<f32>(exact[m+19u]);if !(ao>=0.0&&ao<=1.0){add(56u);}let kind=exact[m+15u];if kind<=7u{add(57u+kind);}let flags=hits[h+3u];if (flags&64u)!=0u{add(65u);}if (flags&4u)!=0u{add(66u);}if (flags&4096u)!=0u{add(67u);}}}
 if sr>0u&&hit==1u&&bitcast<f32>(exact[m+23u])==1.0&&
   ((config.z&4u)==0u||i>=arrayLength(&local)||local[i].w!=-1.0){material_failure(i,original,h,m,p);}
 if (config.z&1u)!=0u&&paths[p+18u]!=1u{add(16u);}
 if (config.z&2u)!=0u{let offset=select(0u,36u,(config.z&1u)!=0u);let a=bitcast<f32>(paths[p+offset+19u]);let b=bitcast<f32>(paths[p+offset+23u]);if a!=b||(a!=1.0&&a!=2.0&&a!=3.0){add(17u);}}
 if status==3u{add(18u);}if status==1u{add(19u);}
}`});const p=await device.createComputePipelineAsync({layout:"auto",compute:{module,entryPoint:"main"}});
          owner.encode=function(command,input,...rest){const refl=state.reflection,glass=state.solidGlassRefraction?.sharedGlass;
            const product=input.primaryCameraPresentation===true?"glass":input.consumerDomain==="reflection"?"reflection":null;
            if(!product)return old.call(this,command,input,...rest);
            const batch=invocation++;
            if(product==="glass"){
              if(!glass||glass.args!==input.primaryArgs||!glass.count||!glass.opticalPending)throw Error("actual Glass adapter/solver primary args identity");
              const buffer=device.createBuffer({size:64,usage:GPUBufferUsage.COPY_DST|GPUBufferUsage.MAP_READ});
              const enc=command.gpu_encoder;enc.copyBufferToBuffer(glass.args,0,buffer,0,32);enc.copyBufferToBuffer(glass.count,0,buffer,32,16);enc.copyBufferToBuffer(glass.opticalPending,0,buffer,48,16);
              const row={command:command.id,frame:input.frameIndex,product,batch,capacity:input.count,tileCapacity:glass.tileCapacity,primaryVacuumQualified:input.primaryVacuumQualified===true,mediumEnabled:input.mediumEnabled===true,applyPrimaryMedium:input.applyPrimaryMedium===true,buffer};glassBatches.push(row);
              command.onAborted.addOne(()=>{row.aborted=true;buffer.destroy();});
            }
            const oldPrepare=this.prepareLocal,oldReady=input.query.diagnosticInlineAlphaResolution,hooks=new Map();let alphaDepth=0;
            input.query.diagnosticInlineAlphaResolution=(cmd,reason,wantedLanes)=>{alphaReady.push({command:cmd.id,depth:alphaDepth,frame:input.frameIndex,product,batch,reason,wantedLanes});oldReady?.(cmd,reason,wantedLanes);};
            this.prepareLocal=function(...args){const local=oldPrepare.apply(this,args);if(local&&!hooks.has(local)){hooks.set(local,local.diagnosticAlphaReplay);local.diagnosticAlphaReplay=(cmd,pass,e)=>alphaRecord(cmd,pass,e,alphaDepth,input.frameIndex,product,batch);}return local;};
            try{return old.call(this,command,{...input,diagnosticCensus:(cmd,x)=>{alphaDepth=x.depth+1;const buffer=device.createBuffer({size:9864,usage:GPUBufferUsage.STORAGE|GPUBufferUsage.COPY_SRC|GPUBufferUsage.COPY_DST});const config=device.createBuffer({size:16,usage:GPUBufferUsage.UNIFORM|GPUBufferUsage.COPY_DST});device.queue.writeBuffer(config,0,new Uint32Array([x.depth,x.pathWords,Number(x.dielectric)|Number(x.medium)*2|Number(x.directDemand)*4|Number(x.bounds!==null)*8|Number(x.localRequests!==null&&x.localArgs!==null)*16|Number(product==="glass")*32,0]));const pass=cmd.beginComputePass({label:"capture-only actual secondary status census"},400);pass.setPipeline(p);const entries=[x.args,x.hits,x.legacy,x.exact,x.local,x.paths,x.outgoing,x.map??x.paths,buffer,x.nextArgs,config,x.origins,x.bounds??x.paths,x.localRequests??x.paths,x.localArgs??x.args,x.rays].map((buffer,binding)=>({binding,resource:{buffer,...([0,9,10,12,14].includes(binding)?{size:16}:{})}}));pass.setBindGroup(0,device.createBindGroup({layout:p.getBindGroupLayout(0),entries}));pass.dispatchWorkgroupsIndirect(x.args,0);pass.end();const row={command:cmd.id,depth:x.depth,count:x.count,frame:input.frameIndex,product,batch,primaryCameraPresentation:input.primaryCameraPresentation===true,primaryVacuumQualified:input.primaryVacuumQualified===true,applyPrimaryMedium:input.applyPrimaryMedium===true,pathWords:x.pathWords,dielectric:x.dielectric,medium:x.medium,directDemand:x.directDemand,hasBounds:x.bounds!==null,buffer,config};rows.push(row);cmd.onAborted.addOne(()=>{row.aborted=true;buffer.destroy();config.destroy();});}},...rest);}finally{this.prepareLocal=oldPrepare;input.query.diagnosticInlineAlphaResolution=oldReady;for(const [local,hook] of hooks)local.diagnosticAlphaReplay=hook;}};
          globalThis.__eeSecondaryCensus={owner,old,ownEncode,rows,alphaRows,alphaReady,alphaPages,glassBatches};
        });}
        await session.ecp("visual", "set_capture_taps", { taps: values["secondary-census"]?["physical.composite","taa.input"]:["physical.composite"] });
        if (coreBaseline || values["secondary-census"]) {
          await session.page.evaluate(() => {
            globalThis.__EENGINE_ECP__?.renderer?.armOpticalQualificationReadback?.(true);
          });
        }
        try {
          actual = await step(false,sample,true);
          if (coreBaseline || values["secondary-census"]) {
            await session.page.evaluate(async () => {
              await globalThis.__EENGINE_ECP__?.renderer?.awaitLastOpticalQualification?.();
            });
          }
        } finally {
          if (coreBaseline || values["secondary-census"]) {
            await session.page.evaluate(() => {
              globalThis.__EENGINE_ECP__?.renderer?.armOpticalQualificationReadback?.(false);
            });
          }
        }
        const channels = await captureChannels(session, values["secondary-census"]?["physical_composite","pre_taa_hdr","sssr_raw"]:["physical_composite"], { float32: false });
        if(values["secondary-census"]){const census=await session.page.evaluate(async()=>{const h=globalThis.__eeSecondaryCensus,r=globalThis.__EENGINE_ECP__.renderer,state=r._defaultViewState,rr=state.reflection?.lastSharedTransportReceipt,world=r.worldStates.get(globalThis.__EENGINE_ECP__.scene)?.worldQuery?.currentSnapshot;if(h.ownEncode)Object.defineProperty(h.owner,"encode",h.ownEncode);else delete h.owner.encode;const rows=h.rows.filter(x=>!x.aborted&&x.command===world?.command?.id);const alphaRows=h.alphaRows.filter(x=>x.command===world?.command?.id&&!x.page?.aborted),alphaReady=h.alphaReady.filter(x=>x.command===world?.command?.id);const alphaBase=rows.length*9864;const dst=r.device.createBuffer({size:Math.max(9864,alphaBase+alphaRows.length*144),usage:GPUBufferUsage.COPY_DST|GPUBufferUsage.MAP_READ});try{const e=r.device.createCommandEncoder();rows.forEach((x,i)=>e.copyBufferToBuffer(x.buffer,0,dst,i*9864,9864));alphaRows.forEach((x,i)=>{if(x.page)e.copyBufferToBuffer(x.page.buffer,x.offset,dst,alphaBase+i*144,144);});r.device.queue.submit([e.finish()]);await dst.mapAsync(GPUMapMode.READ);const data=new Uint32Array(dst.getMappedRange());const counts=rows.map((x,i)=>({schemaVersion:2,mediumIdentityVersion:3,mediumCertHeaderVec4s:4,recordBytes:96,boundsCertCount:x.hasBounds?data[i*2466+68]:0,depth:x.depth,count:x.count,frame:x.frame,product:x.product,batch:x.batch,primaryCameraPresentation:x.primaryCameraPresentation,primaryVacuumQualified:x.primaryVacuumQualified,applyPrimaryMedium:x.applyPrimaryMedium,pathWords:x.pathWords,dielectric:x.dielectric,medium:x.medium,directDemand:x.directDemand,hasBounds:x.hasBounds,
 words:Array.from(data.slice(i*2466,i*2466+80)),
 seedReasonCounts:Array.from(data.slice(i*2466+1361,i*2466+1393)),
 segmentSTags:Array.from(data.slice(i*2466+1393,i*2466+1397)),segmentTTags:Array.from(data.slice(i*2466+1401,i*2466+1405)),
 pathStateCounts:Array.from(data.slice(i*2466+1410,i*2466+1415)),kindCounts:Array.from(data.slice(i*2466+1417,i*2466+1426)),
 aoCounts:Array.from(data.slice(i*2466+1433,i*2466+1436)),localStatusCounts:Array.from(data.slice(i*2466+1441,i*2466+1445)),glassQualificationReasons:Array.from(data.slice(i*2466+1617,i*2466+1633)),glassQualificationSampleCount:data[i*2466+1633],glassQualificationSamples:Array.from({length:Math.min(16,data[i*2466+1633])},(_,j)=>{const at=i*2466+1634+j*20,raw=Array.from(data.slice(at,at+20));const rayRaw=Array.from(data.slice(i*2466+2210+j*16,i*2466+2210+(j+1)*16)),rayFloat=new Float32Array(Uint32Array.from(rayRaw).buffer);return{rayRaw,rayOrigin:[...rayFloat.slice(0,4)],rayDirectionFar:[...rayFloat.slice(4,8)],rayRules:rayRaw.slice(8,12),truePrimaryOrigin:[...rayFloat.slice(12,16)],lane:raw[0],identity:raw.slice(1,5),geometry:raw.slice(5,9),work:raw.slice(9,13),surfaceBits:raw.slice(13,17),actualPrimitive:raw[17]&127,kind:raw[18],exactStatusBits:raw[19],reason:raw[12]&255,sourceHitState:(raw[12]>>>8)&255,rasterDepthBits:(raw[12]&255)===14?raw[9]:null,queryDepthBits:(raw[12]&255)===14?raw[10]:null,rasterKey:(raw[12]&255)===14?null:raw.slice(9,11),expected:raw[11]};})}));const materialFailures=[],directFailures=[],seedFailures=[];const failureSlots=new Set();
              for(let i=0;i<rows.length;i++){const base=i*2466,n=data[base+80];for(let j=0;j<Math.min(16,n);j++){const at=base+81+j*80,raw=Array.from(data.slice(at,at+80)),hit=raw.slice(4,52),exact=raw.slice(52,76),floats=new Float32Array(Uint32Array.from(hit).buffer);failureSlots.add(hit[2]);const extra=Array.from(data.slice(base+1489+j*8,base+1489+(j+1)*8));const ef=new Float32Array(Uint32Array.from(extra).buffer);const seedReason=ef[0];const rayRaw=Array.from(data.slice(base+1954+j*16,base+1954+(j+1)*16)),rayFloat=new Float32Array(Uint32Array.from(rayRaw).buffer);
 const direct=exact[23]===0x3f800000&&raw[79]===0xbf800000;const directReason=direct?new Float32Array(Uint32Array.of(raw[76]).buffer)[0]:null;(direct?directFailures:seedReason>0&&exact[23]===0x3f800000?seedFailures:materialFailures).push({rayRaw,rayOrigin:[...rayFloat.slice(0,4)],rayDirectionFar:[...rayFloat.slice(4,8)],rayRules:rayRaw.slice(8,12),truePrimaryOrigin:[...rayFloat.slice(12,16)],directReason,seedReason,pathStateExact:extra[1],pathDepth:extra[2],kind:extra[3],segmentS:ef[4],segmentT:ef[5],actualAO:ef[6],profileFlags:extra[7],product:rows[i].product,batch:rows[i].batch,frame:rows[i].frame,depth:rows[i].depth,count:n,lane:raw[0],originalLane:raw[1],legacyBits:raw[2],pathState:raw[3],identity:hit.slice(0,4),geometry:hit.slice(4,8),surface:[...floats.slice(8,12)],geometric:[...floats.slice(24,28)],normal:[...floats.slice(28,32)],outgoing:[floats[31],floats[42],floats[43]],uv1Center:[...floats.slice(40,44)],uv1Footprint:[...floats.slice(44,48)],hitRaw:hit,exactRaw:exact,localRaw:raw.slice(76,80)});}if(n>16)materialFailures.push({product:rows[i].product,batch:rows[i].batch,frame:rows[i].frame,depth:rows[i].depth,omitted:n-16});}
              const native=r.graphics.render_world.runtime(globalThis.__EENGINE_ECP__.scene)?.nativeMaterials;
              const named=native?.materialSources??[];const leaseSources=world?.fullMaterials?.materials?.lease?.sources??[];
              const failedMaterialSources=[...failureSlots].map(slot=>{const source=leaseSources.find(s=>s.materialSlot===slot),label=named.find(s=>s.materialSlot===slot)?.material,p=source?.program;return {slot,label:label?.name??null,publicationRevision:world?.fullMaterials?.materials?.lease?.revision??null,bindingSet:source?.bindingSet??null,shadowOptics:source?.shadowOptics??null,surfaceSummary:source?.surfaceSummary??null,parameters:source?.parameters??null,inputs:p?.inputs?.map(x=>({name:x.name,domain:x.domain}))??null,outputs:p?Object.keys(p.outputs):null,textureQueries:p?.textureQueries??null,productQueries:p?.productQueries??null,sourceMaterial:label?{transmission:label.transmission_factor,thickness:label.thickness_factor,coat:label.clearcoat_factor,coatRoughness:label.clearcoat_roughness_factor,metallic:label.metallic_factor,roughness:label.roughness_factor,ior:label.ior_factor,specular:label.specular_factor,thinFilm:label.thin_film_weight,fuzz:label.fuzz_weight,eon:label.diffuse_roughness_factor}:null};});
              const alphaReplay=alphaRows.map(({page,offset,...x},i)=>({...x,words:page?Array.from(data.slice(alphaBase/4+i*36,alphaBase/4+(i+1)*36)):null}));const rawWords=Array.from(data);dst.unmap();
 const glassBatchRows=[];for(const x of h.glassBatches.filter(x=>!x.aborted&&x.command===world?.command?.id)){await x.buffer.mapAsync(GPUMapMode.READ);const words=Array.from(new Uint32Array(x.buffer.getMappedRange()));x.buffer.unmap();const {buffer,...info}=x;glassBatchRows.push({...info,words,lanes:words[3],tiles:words[8],pendingBeforeSolve:words[12]});}
 const glassEvidence=state.solidGlassRefraction?.lastOpticalPendingEvidence;let glassFinal=null;if(glassEvidence?.commandId===world?.command?.id){const b=r.device.createBuffer({size:16,usage:GPUBufferUsage.COPY_DST|GPUBufferUsage.MAP_READ});try{const cmd=r.device.createCommandEncoder();cmd.copyBufferToBuffer(glassEvidence.buffer,0,b,0,16);r.device.queue.submit([cmd.finish()]);await b.mapAsync(GPUMapMode.READ);glassFinal=Array.from(new Uint32Array(b.getMappedRange()));b.unmap();}finally{b.destroy();}}
 const totalTiles=glassBatchRows[0]?.tiles??null,admittedTiles=glassBatchRows.reduce((a,b)=>a+b.lanes/64,0);
 const glass={command:glassEvidence?.commandId??null,batches:glassBatchRows,totalTiles,admittedTiles,overflowTiles:totalTiles===null?null:totalTiles-admittedTiles,consistent:glassBatchRows.every(x=>x.tiles===totalTiles&&x.lanes%64===0&&x.lanes<=x.capacity&&x.words[7]===x.lanes),finalPending:glassFinal};
 return {schemaVersion:2,mediumIdentityVersion:3,mediumCertHeaderVec4s:4,glassQualificationReasonNames:["unused","invalid raster key","actual query hit","exact material incomplete","raster directory or instance index","non dielectric closure kind","descriptor metadata range","descriptor generation","physical ordinal","descriptor product","instance product","instance generation","cluster","primitive","depth","mapped normal"],rawWords,command:world?.command?.id,reflection:rr,glass,counts,materialFailures,directFailures,seedFailures,seedReasonNames:["unknown","missing medium profile","medium segment invalid","prior path state","actual hit/closure/normal","non-unity material AO","direct source unavailable","direct result pending","medium stack","primary origin","Beer","exact tail range","dielectric interface","dielectric sample","solid transition","volume sigma","sample invalid","accumulated value","RR value","solid spawn encoding","next queue overflow","local radiance"],directReasonNames:["unknown","medium segment","actual hit/closure/normal","medium stack","local source count","celestial values","moon cloud support","source selection","incident value","incident direction","volume phase","dielectric interface","dielectric eval","solid transition","Beer","gas transmittance","typed infinite Air","Air transmittance","weighted value","unshadowed interior","source distance","offset endpoint","request overflow","exact tail range"],failedMaterialSources,alphaReady,alphaReplay,alphaWordNames:["actualLanes","candidates","overflow","unfinishedPhase","unresolved","miss","hit","invalidRequest","invalidDestination","resolvedConsumer","positiveConsumer","pendingConsumer","strictInsidePending","wrongInitialMarker","includesTransparent","queryUnresolved","coverageUnresolved","lastCandidateRejected","unknownUnresolvedProvenance","coverageUnsupportedInput","coverageMissingSlot","coverageDegenerateFootprint","coverageTransparent","coverageMissingBinding","coverageMissingCoverage","coverageOther","coverageMaxSlot","coverageMinSlotComplement","rejectionLimitMaxSlot","rejectionLimitMinSlotComplement","queryAfterProvedRejection","frontierDebtLanes","frontierCandidates","frontierOverflow","frontierDebtHighWater","reserved","frontierActuallyAdmitted"]};}finally{dst.destroy();for(const x of h.rows)if(!x.aborted){x.buffer.destroy();x.config.destroy();}for(const page of h.alphaPages)if(!page.aborted)page.buffer.destroy();for(const x of h.glassBatches)if(!x.aborted)x.buffer.destroy();delete globalThis.__eeSecondaryCensus;}});for(const row of census.counts??[]){const check=verifySecondaryCensusLayout(row);if(!check.valid)throw Error("live-c secondary census schema mismatch: "+check.reasons.join("; "));}census.schema=SECONDARY_CENSUS_SCHEMA;writeFileSync(join(outDir,"secondary_census.json"),JSON.stringify(census,null,2));for(const name of ["pre_taa_hdr","sssr_raw"]){const c=channels[name];if(c?.available)writeFileSync(join(outDir,name+".f32"),Buffer.from(c.data.buffer,c.data.byteOffset,c.data.byteLength));}}
        if (!channels.physical_composite?.available) {
          throw new Error(`physical_composite unavailable on ${id}: ${channels.physical_composite?.reason}`);
        }
        physSig = signalIdentity("physical_composite", channels.physical_composite);
        if(coreBaseline) {actualState=await session.page.evaluate(()=>{const b=globalThis.__EENGINE_ECP__,r=b.renderer,s=b.scene;return {view:r.inspectAuditProducts()?.frameIndex,device:r.adapter_info,features:[...r.device.features].sort(),startup:r.initializationEvidence(s),submission:r.frameSubmissionEvidence(),gi:r.globalIlluminationEvidence(s),geometry:r.geometryStreamingEvidence(s),world:r.gpuRenderWorldEvidence(),memory:r.memoryEvidence(),governor:r.graphics.vram_governor.evidence(),resolution:r.resolutionEvidence(),opticalQualification:r.lastOpticalQualification??null};});actualState.transportQualification=evaluateTransportProductQualification({opticalQualification:actualState.opticalQualification},{requireGpuVerified:true,requireExactOptical:true});if(values["transport-motion"])actualState.transportOptical=await currentOpticalState(session);actualState.productReadiness=lastStepReceipt;}
        if (actual.viewFrame !== physSig.view) {
          throw new Error(`viewFrame mismatch on ${id}: ${actual.viewFrame} !== ${physSig.view}`);
        }
        if (channels.physical_composite.width !== w || channels.physical_composite.height !== h) {
          throw new Error(`grid mismatch on ${id}: ${channels.physical_composite.width}x${channels.physical_composite.height} !== ${w}x${h}`);
        }
        linRgb = pick(channels.physical_composite, [0, 1, 2]);
        // Core baseline keeps the actual default post stack. Persist the
        // physical raw result even if the independent display transform does
        // not model bloom/lens flare. Never disable real effects to make that
        // diagnostic contract pass.
        if(coreBaseline) {
          writeFileSync(join(outDir,"live_linear.f32"),Buffer.from(linRgb.buffer,linRgb.byteOffset,linRgb.byteLength));
          await session.page.locator("#viewport").screenshot({path:join(outDir,"live_canvas.png"),timeout:10000});
          try { displayState=await captureDisplayState(session);displayQualification={status:"NATIVE_DISPLAY_ONLY",reason:"Natural post stack not rebuilt by independent analytic transform in baseline",viewFrame:physSig.view,actualPhotography:actual.photography}; }
          catch(error){displayQualification={status:"INDEPENDENT_DISPLAY_TRANSFORM_UNAVAILABLE",reason:String(error.message),viewFrame:physSig.view,actualPhotography:actual.photography};}
        } else {
          displayState=await captureDisplayState(session);
          await session.page.locator("#viewport").screenshot({path:join(outDir,"live_canvas.png"),timeout:10000});
        }
        if(displayState&&displayState.viewFrame!==physSig.view)throw Error("display state belongs to another view");
      } finally {
        const off = await session.ecp("visual", "clear_capture_taps");
        if (off.armed || off.stagingBytes !== 0) throw new Error(`Retained capture taps on ${id}`);
      }

      // Preserve the true current capture before optional diagnostic motion. A
      // later AO probe failure must not erase the already captured main source.
      if(coreBaseline){
        if(actualState?.view!==physSig.view)throw Error("mixed current flagship view");
        let valid=0,invalid=0,min=Infinity,max=-Infinity,sum=0;for(const v of linRgb){if(Number.isFinite(v)){valid++;min=Math.min(min,v);max=Math.max(max,v);sum+=v;}else invalid++;}
        writeFileSync(join(outDir,"live_physical_observation.json"),JSON.stringify({protocol:"core-reset-current-c-observation-v1/main-before-motion",qualification:"CURRENT_C_OBSERVED_NOT_FULL_PHYSICAL_EQUIVALENCE",currentInput:metaCheck,referenceQualification,actualState,signal:physSig,physicalStats:{validScalars:valid,invalidScalars:invalid,min,max,mean:sum/valid},displayQualification,outputs:{"live_linear.f32":referenceFile(join(outDir,"live_linear.f32")),"live_canvas.png":referenceFile(join(outDir,"live_canvas.png"))},renderSource:sourceIdentity(REPO_ROOT,["engine","examples"])},null,2)+"\n");
      }

      if((values["lone-monk-causal"]||values["lone-monk-causal-lightweight"])&&id==="lone-monk"){
        const {captureLoneMonkCausalTransport}=await import("./lib/lone-monk-causal-transport.mjs");
        await captureLoneMonkCausalTransport({session,step,pose:sample,captureChannels,outDir,repoRoot:REPO_ROOT,lightweight:values["lone-monk-causal-lightweight"]});
      }
      const observedScalarAo=(c,p)=>{
        const grid=c.meta?.internalResolution;
        if(c.colorSpace!=="linear-scalar-01"||c.meta?.viewFrame!==p.view||c.meta?.frameCount!==p.frame||!Array.isArray(grid)||grid.length!==2||c.width!==grid[0]||c.height!==grid[1]||!Number.isSafeInteger(c.stride)||c.stride<1||c.data.length!==c.width*c.height*c.stride)throw Error("AO diagnostic scalar/grid/frame identity mismatch");
        let min=1,max=0;for(let i=0;i<c.data.length;i+=c.stride){const v=c.data[i];if(!Number.isFinite(v)||v<0||v>1)throw Error("AO diagnostic scalar outside 0..1");min=Math.min(min,v);max=Math.max(max,v);}
        return {name:"ao",stage:"diagnostic-reevaluation",units:c.colorSpace,grid,frame:p.frame,view:p.view,min,max,qualification:"ECP_DIAGNOSTIC_REEVALUATION_SAME_RECEIVER_NOT_PRODUCTION_HALF_AO_CONSUMER"};
      };
      if(values["classroom-right-terms"]&&id==="classroom"){
        const {captureClassroomRightOpeningTerms}=await import("./lib/classroom-right-terms-extension.mjs");
        await captureClassroomRightOpeningTerms(session,captureChannels,join(outDir,"right-opening-terms"),guarded?guard:()=>{});
      }
      let transportMotion=null;
      if(values["transport-motion"]&&id==="classroom"){
         // One short original camera trajectory (not fifth-stage long temporal
         // matrix); genuine full grid and source effects retained.
         const path=originalPath(id,activeCam,h,8),records=[];
         await session.ecp("visual","set_capture_taps",{taps:["physical.composite"]});
         try{for(const [index,pose] of path.entries()){const stamp=await step(false,{...pose,shift:pose.shift??shiftNdc},[0,4,7].includes(index));if(![0,4,7].includes(index))continue;const channels=await captureChannels(session,["physical_composite","ao"],{float32:false}),state=await currentOpticalState(session),outputs={};for(const [name,c] of Object.entries(channels)){if(!c.available){outputs[name]={available:false,reason:c.reason};continue;}const file=join(outDir,`transport-motion-${index}-${name}.f32`);writeFileSync(file,Buffer.from(c.data.buffer,c.data.byteOffset,c.data.byteLength));outputs[name]={available:true,width:c.width,height:c.height,stride:c.stride,signal:name==="ao"?observedScalarAo(c,signalIdentity("physical_composite",channels.physical_composite)):signalIdentity(name,c),file:referenceFile(file),...(name==="ao"?{qualification:"ECP_DIAGNOSTIC_REEVALUATION_SAME_RECEIVER_NOT_PRODUCTION_HALF_AO_CONSUMER"}:{})};}if(state.view!==stamp.viewFrame)throw Error("mixed actual transport motion frame");records.push({index,stamp,state,outputs});}}finally{const off=await session.ecp("visual","clear_capture_taps");if(off.armed||off.stagingBytes!==0)throw Error("retained transport motion tap");}
         transportMotion={status:"ACTUAL_SOURCE_MOTION_OBSERVED_NOT_TEMPORAL_GATE",path,records};
       }
      const f32Path = join(outDir, "live_linear.f32");
      writeFileSync(f32Path, Buffer.from(linRgb.buffer, linRgb.byteOffset, linRgb.byteLength));
      const engineView=!coreBaseline&&displayState?await engineDisplayTransform(REPO_ROOT,displayState):null;
      const dispPath=join(outDir,"live_engine_display.png");
      if(engineView)writeFileSync(dispPath,encodePng(w,h,engineView.apply(linRgb,w,h)));
      if (JSON.stringify(sourceIdentity(REPO_ROOT)) !== JSON.stringify(implementation)) throw new Error("source changed during live capture");
      const displayStatePath = join(outDir, "live_display_state.json");
      writeFileSync(displayStatePath,JSON.stringify(displayState??displayQualification,null,2)+"\n");
      const capMeta = flagshipLiveMeta({ sceneId: id, reference:coreBaseline?{linearKey:referenceQualification.linearKey,canonicalKey:referenceQualification.canonicalKey}:reference, camera: activeCam, actual, signal: physSig,
        displayTransform: engineView?.info??displayQualification, implementation, sampling: { settleFrames: settle, dt: 1 / 60 },
        outputs: { "live_linear.f32": referenceFile(f32Path), ...(engineView?{"live_engine_display.png":referenceFile(dispPath)}:{}),
          "live_canvas.png": referenceFile(join(outDir, "live_canvas.png")), "live_display_state.json": referenceFile(displayStatePath) } });
      if(coreBaseline){
        if(actualState?.view!==physSig.view)throw Error("mixed current flagship view");
        let valid=0,invalid=0,min=Infinity,max=-Infinity,sum=0;for(let i=0;i<linRgb.length;i++){const v=linRgb[i];if(Number.isFinite(v)){valid++;min=Math.min(min,v);max=Math.max(max,v);sum+=v;}else invalid++;}
        physicalStats={validScalars:valid,invalidScalars:invalid,min,max,mean:sum/valid};
        writeFileSync(join(outDir,"live_meta.json"),JSON.stringify({protocol:"core-reset-current-c-observation-v1",observation:capMeta,referenceQualification,actualState,transportMotion,currentInput:metaCheck,physicalStats,renderSource:sourceIdentity(REPO_ROOT,["engine","examples"]),qualification: "CURRENT_C_OBSERVED_NOT_FULL_PHYSICAL_EQUIVALENCE"},null,2)+"\n");
      }else writeFileSync(join(outDir, "live_meta.json"), JSON.stringify(capMeta, null, 2) + "\n");
      captured.push({ id, outDir, f32Path, dispPath, w, h });
      console.log(`[live-c] Captured ${id} ${w}x${h} viewFrame=${actual.viewFrame}`);
    } finally {
      if(watch)clearInterval(watch);
      if(watchClosing)await watchClosing;else await session.close();
    }
    } catch(error){
      if(!values["core-baseline"])throw error;
      const failure={protocol:"core-reset-current-c-failure-v1",scene:id,implementation:sourceIdentity(REPO_ROOT),renderSource:sourceIdentity(REPO_ROOT,["engine","examples"]),status:"CURRENT_C_UNAVAILABLE",error:String(error.stack??error),readyReceipt,lastStepReceipt};
      failed.push(failure);
      writeFileSync(join(outDir,"live_failure.json"),JSON.stringify(failure,null,2)+"\n");
      console.error("[live-c] real failure "+id+" "+error.message);
    }
  }
  if(failed.length)process.exitCode=1;

  // JOD evaluation may use CUDA. Keep the same device lock through the entire
  // capture/score transaction, including the Python child process.
  if (!values["core-baseline"] && !values["capture-only"] && values["run-parity"] && pythonExe && existsSync(pythonExe)) {
    const results = [];
    for (const item of captured) {
      const refDir = resolve(referenceRoot, item.id, "original");
      const r = spawnSync(
        pythonExe,
        [
          resolve(REPO_ROOT, "tools/diagnostics/compare-flagship-abc.py"),
          "--scene",
          item.id,
          "--ref-dir",
          refDir,
          "--live-f32",
          item.f32Path,
          "--live-png",
          item.dispPath,
          "--out-dir",
          item.outDir
        ],
        { cwd: REPO_ROOT, encoding: "utf8", timeout: 180000 }
      );
      if (r.status !== 0) {
        throw new Error(`compare-flagship-abc.py failed for ${item.id}:\n${r.stderr}\n${r.stdout}`);
      }
      results.push(JSON.parse(r.stdout));
    }
    console.log("\n========== FLAGSHIP A <-> B <-> C PARITY ==========");
    console.log(JSON.stringify(results, null, 2));
  }
} finally {
  lock.release();
}
