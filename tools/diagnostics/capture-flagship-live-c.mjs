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
import { heroEvents } from "./lib/hero-baseline.mjs";
import { verifyCoreBaselineReference } from "./lib/core-baseline-reference.mjs";
import { encodePng } from "./lib/png.mjs";
import { signalIdentity } from "./lib/signal-identity.mjs";

const { values } = parseArgs({
  args: process.argv.slice(2),
  allowNegative: true,
  options: {
    scenes: { type: "string", default: "classroom,barcelona,lone-monk" },
    settle: { type: "string", default: "16" },
    timeout: { type: "string", default: "120000" },
    "reference-dir": { type: "string", default: ".local/validation/references" },
    "output-dir": { type: "string", default: ".local/validation/flagship-live-" + new Date().toISOString().replace(/[:.]/g, "-") },
    "run-parity": { type: "boolean", default: true },
    "capture-only": { type: "boolean", default: false },
    "core-baseline": {type:"boolean",default:true},
    "safety-first":{type:"boolean",default:false}, "guarded":{type:"boolean",default:false},"classroom-right-terms":{type:"boolean",default:false},"lone-monk-causal":{type:"boolean",default:false},"lone-monk-causal-lightweight":{type:"boolean",default:false}
  }
});

const hostMemory=()=>({free:freemem(),total:totalmem(),ts:Date.now()});
const guard=()=>{const m=hostMemory();if(m.free<2*1024**3)throw Error("source safety stop: host free RAM "+m.free);return m;};
if(values["safety-first"]&&!values["core-baseline"])throw Error("safety-first is an actual first product only");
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

const lock = await acquireGpuLock({
  repoRoot: REPO_ROOT,
  owner: "flagship-live-capture",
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
        await session.ecp("visual", "set_capture_taps", { taps: ["physical.composite"] });
        actual = await step(false,sample,true);
        const channels = await captureChannels(session, ["physical_composite"], { float32: false });
        if (!channels.physical_composite?.available) {
          throw new Error(`physical_composite unavailable on ${id}: ${channels.physical_composite?.reason}`);
        }
        physSig = signalIdentity("physical_composite", channels.physical_composite);
        if(coreBaseline) {actualState=await session.page.evaluate(()=>{const b=globalThis.__EENGINE_ECP__,r=b.renderer,s=b.scene;return {view:r.inspectAuditProducts()?.frameIndex,device:r.adapter_info,features:[...r.device.features].sort(),startup:r.initializationEvidence(s),submission:r.frameSubmissionEvidence(),gi:r.globalIlluminationEvidence(s),geometry:r.geometryStreamingEvidence(s),world:r.gpuRenderWorldEvidence(),memory:r.memoryEvidence(),governor:r.graphics.vram_governor.evidence(),resolution:r.resolutionEvidence(),opticalQualification:r.lastOpticalQualification??null};});actualState.productReadiness=lastStepReceipt;}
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
      if(values["classroom-right-terms"]&&id==="classroom"){
        const {captureClassroomRightOpeningTerms}=await import("./lib/classroom-right-terms-extension.mjs");
        await captureClassroomRightOpeningTerms(session,captureChannels,join(outDir,"right-opening-terms"),guarded?guard:()=>{});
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
        writeFileSync(join(outDir,"live_meta.json"),JSON.stringify({protocol:"core-reset-current-c-observation-v1",observation:capMeta,referenceQualification,actualState,currentInput:metaCheck,physicalStats,renderSource:sourceIdentity(REPO_ROOT,["engine","examples"]),qualification: "CURRENT_C_OBSERVED_NOT_FULL_PHYSICAL_EQUIVALENCE"},null,2)+"\n");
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
