import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { acquireGpuLock } from "../ecp/gpu-lock.mjs";
import { captureChannels, openSession, REPO_ROOT } from "./browser/session.mjs";
import { rendererInput, verifyInput } from "./lib/capture-identity.mjs";
import { shortFrame, checkSequence, compareShort, replayShort } from "./lib/short-frame.mjs";
import { heroEvents, heroBaseline, compareHero } from "./lib/hero-baseline.mjs";
import { installDispatchProbe } from "./lib/dispatch-probe.mjs";
import { sourceIdentity } from "./lib/evidence-set.mjs";
import { signalIdentity } from "./lib/signal-identity.mjs";
import { abbaNetWin, timingInvalidReason } from "./lib/roofline-model.mjs";
import { sampleGpuClocks, clockInvalidReason } from "./lib/gpu-clock.mjs";
import {
  SECONDARY_CENSUS_SCHEMA,
  attributeSecondaryTransportWaveWork,
  evaluateTransportProductQualification,
  verifySecondaryCensusLayout
} from "./lib/transport-proof.mjs";

const json = path => JSON.parse(readFileSync(path, "utf8"));
const digest = data => createHash("sha256").update(data).digest("hex");
const git = (...args) => execFileSync("git", args, { cwd: REPO_ROOT, maxBuffer: 16777216 });

export function shortOptions(command, args) {
  const fields = ["scene", "pose", "event", "frames", "seed", "scale", "timeout", "mode", "scope", "size", "variable", "left", "right", "card", "reference", "reference-dir", "gv-preflight", "gv-product", "gv-local", "transport-census", "transport-scope", "transport-baseline"];
  fields.push("transport-readiness-bytes","transport-candidate-probe","transport-budget-bytes");
  const { values } = parseArgs({ args, options: Object.fromEntries(fields.map(key => [key, { type: "string" }])) });
  if (command === "compare") {
    if (!values.left || !values.right || Object.keys(values).length !== 2) throw new Error("compare --left receipt --right receipt");
    return values;
  }
  const options = { scene: "hello-standard", pose: "atrium", event: "rings", frames: 4, seed: 0, scale: 0.67,
    timeout: 120000, mode: "ordinary", scope: 241, size: "1920x1080", card: "R0.07", ...values };
  for (const field of ["frames", "seed", "scale", "timeout", "scope"]) options[field] = Number(options[field]);
  options.viewport = options.size.split("x").map(Number);
  const hero = Object.hasOwn(heroEvents, options.scene);
  if (hero) {
    options.pose = values.pose ?? "original";
    options.event = values.event ?? "original-stop";
    if (!values.size) options.viewport = [640, 360];
    if (options.pose !== "original" || options.event !== "original-stop" || options.mode !== "ordinary" || command !== "quick" ||
        options.seed !== 0 || options.viewport[0] * options.viewport[1] > 1920 * 1080) throw new Error("invalid flagship probe");
    options.size = options.viewport.join("x");
  }
  if (!hero && options["reference-dir"]) throw new Error("reference-dir requires a flagship probe");
  const maxTimeout = options.event === "core-transport" ? 900000 : hero || options.event === "core-gv" ? 300000 : 120000;
  if ((!hero && (options.scene !== "hello-standard" || !["atrium", "sculpture"].includes(options.pose))) ||
      (!hero && !["rings", "static", "stop", "pan-stop", "work-cycle", "coat", "core-baseline", "core-gv", "core-transport"].includes(options.event)) || !["ordinary", "split", "counts", "sandwich", "baseline-diagnostics"].includes(options.mode) ||
      ![241, 342, 378, 379, 390, 393, 396].includes(options.scope) || options.viewport.length !== 2 ||
      !options.viewport.every(side => Number.isInteger(side) && side >= 320 && side <= 4096) ||
      !Number.isInteger(options.frames) || options.frames < 1 || options.frames > 48 ||
      !Number.isInteger(options.timeout) || options.timeout <= 0 || options.timeout > maxTimeout ||
      !Number.isSafeInteger(options.seed) || options.seed < 0 || options.seed > 65535 ||
      !(options.scale > 0 && options.scale <= 1) || values.left || values.right) throw new Error("invalid short probe input");
  if (options.event === "core-baseline" && (command !== "quick" || !["ordinary","baseline-diagnostics"].includes(options.mode) || options.pose !== "atrium" || options.frames !== 32 || options.seed !== 0 || options.size !== "1920x1080" || ![1,0.67].includes(options.scale))) throw new Error("core-baseline requires natural atrium, 32 frames, 1920x1080, native or .67");
  if (options.event === "core-gv" && (command !== "quick" || options.mode !== "ordinary" || options.pose !== "atrium" || options.frames !== 32 || options.seed !== 0 || options.size !== "1920x1080" || ![1,0.67].includes(options.scale) || values.variable)) throw new Error("core-gv requires ordinary natural atrium, 32 frames, 1920x1080, native or .67");
  const candidateProbe=values["transport-candidate-probe"];
  if(candidateProbe==="lumen-field")throw Error("Retired in-process whole-architecture comparison. Preserve current run; use separately pinned pre-refactor Git source 0e63b9eb as the historical reference. No mixed-chain GPU rerun.");
  if(candidateProbe==="chart-closure"||candidateProbe==="optical-source")throw Error("Retired optics diagnostics: preserve quick-1798406660288.json and quick-1798409212031.json; no natural rerun.");
  if(candidateProbe==="lobe-closure")throw Error("Retired joint optical lobe estimator: preserve quick-1798412153842.json and both raw arms; no natural rerun.");
  if(candidateProbe==="observation")throw Error("Retired optical observation estimator: preserve quick-1798415189079.json and independent raw; no natural rerun.");
  if(candidateProbe!==undefined&&(options.event!=="core-transport"||!["both","owner-first","secondary-fanout","current"].includes(candidateProbe)||options.frames!==8||Object.keys(values).some(k=>k.startsWith("transport-")&&k!=="transport-candidate-probe"&&k!=="transport-budget-bytes")))throw Error("transport candidate probe is diagnostic only: native/.67 atrium, exactly 8 frames per leg, no formal preflight/census or other comparison");
  if (options.event === "core-transport" && (command !== "quick" || options.mode !== "ordinary" || options.pose !== "atrium" || options.frames !== (candidateProbe?8:32) || options.seed !== 0 || options.size !== "1920x1080" || ![1,0.67].includes(options.scale) || values.variable)) throw Error("core-transport requires same-source ordinary natural atrium, 32 formal or 8 explicitly diagnostic frames, native or .67");
  if(values["transport-census"]!==undefined&&(options.event!=="core-transport"||!["1","2"].includes(values["transport-census"])))throw Error("transport-census 1/2 requires core-transport");
  if(values["transport-budget-bytes"]!==undefined){
    const cap=Number(values["transport-budget-bytes"]);
    if(options.event!=="core-transport"||!Number.isSafeInteger(cap)||cap<=0||values["transport-readiness-bytes"]!==undefined)throw Error("transport budget requires core-transport, explicit positive byte ceiling, no readiness probe");
  }
  if (values["transport-readiness-bytes"] !== undefined) {
    const cap = Number(values["transport-readiness-bytes"]);
    if (options.event !== "core-transport" || !Number.isSafeInteger(cap) || cap <= 0 || values["transport-census"] !== undefined) {
      throw Error("transport readiness requires core-transport, positive byte limit and no census");
    }
  }
  if (values["transport-scope"] !== undefined &&
      (options.event !== "core-transport" || !["full", "opaque", "reflection"].includes(values["transport-scope"]))) {
    throw Error("transport-scope requires core-transport and must be full, opaque or reflection");
  }
  if (values["transport-baseline"] !== undefined &&
      (options.event !== "core-transport" || !["legacy", "coherent"].includes(values["transport-baseline"]))) {
    throw Error("transport-baseline requires core-transport and must be legacy or coherent");
  }
  if(values["gv-preflight"]!==undefined&&(options.event!=="core-gv"||values["gv-preflight"]!=="1"))throw Error("gv-preflight 1 is only valid for core-gv");
  if(values["gv-product"]!==undefined&&(options.event!=="core-gv"||values["gv-product"]!=="1"))throw Error("gv-product 1 is only valid for core-gv");
  if(values["gv-local"]!==undefined&&(values["gv-product"]!=="1"||values["gv-local"]!=="1"))throw Error("gv-local 1 requires the complete core-gv product comparator");
  if (options.mode === "baseline-diagnostics" && options.event !== "core-baseline") throw Error("baseline diagnostics mode requires core-baseline");
  if (options.event === "coat" && (command !== "quick" || options.mode !== "ordinary" || options.pose !== "atrium" ||
      options.viewport[0] * options.viewport[1] > 960 * 540)) throw new Error("coat requires ordinary atrium up to 960x540");
  if (options.event === "work-cycle") {
    if (options.mode !== "counts" || options.frames !== 3 || command !== "quick") throw new Error("work-cycle requires quick --mode counts --frames 3");
    options.scope = [241, 390, 393, 396];
  }
  if (options.event === "pan-stop" && (options.scale !== 1 || options.pose !== "atrium" || command !== "quick" || options.mode !== "ordinary" || options.seed !== 0)) throw new Error("pan-stop requires ordinary native atrium, seed 0");
  if (command === "abba") {
    if (!["ao", "gi", "ssr"].includes(values.variable) || options.mode !== "ordinary") throw new Error("abba requires one ordinary --variable ao|gi|ssr");
  } else if (values.variable) throw new Error("variable only valid for abba");
  return options;
}

async function recordPage({ frames, mode, pose, seed, event, timeout, variable, value, gvProbe = null, transportProbe = null, "transport-census":transportCensusOption, "transport-baseline":transportBaselineOption, "transport-candidate-probe":candidateProbe, transportDensity=false, "gv-product":gvProductOption, "gv-local":gvLocalOption, atlasLayout=null }) {
  const bridge = globalThis.__EENGINE_ECP__;
  const renderer = bridge.renderer;
  const host = globalThis.eengineSceneHost;
  const preset = pose === "original" ? globalThis.blenderDemo.report().meta.cameras.find(camera => camera.active) :
    (await import("/modules/hello-standard/scene.ts")).HELLO_STANDARD_VIEWS[pose];
  const { panelFrameControl } = await import("/shared/panel-frame-control.ts");
  panelFrameControl(renderer).paused = true;
  await bridge.invoke("session", "pause");
  if (!renderer.device.features.has("timestamp-query")) throw new Error("timestamp-query unavailable; no GPU timing claim");
  if (variable === "gi") renderer.setGlobalIlluminationSettings({ enabled: Boolean(value) });
  if (variable === "ao") renderer.setAmbientOcclusionSettings({ enabled: Boolean(value) });
  if (variable === "ssr") renderer.setScreenSpaceReflectionsSettings({ enabled: Boolean(value) });
  const coreGv = event === "core-gv", gvProduct=coreGv&&gvProductOption==="1";
  const sun = coreGv ? renderer._sunShadowPass : null;
  const gvLocal=gvProduct&&gvLocalOption==="1";
  const localVsm=coreGv?renderer._localVsmPass:null;
  const queryOwner=()=>renderer.worldStates?.get(bridge.scene)?.worldQuery;
  const sourceClass=gvProduct?queryOwner()?.generation?.source?.constructor:null;
  if (coreGv) {
    if (!sun || typeof sun.lastUsedTileCandidatePipeline !== "boolean") throw Error("actual Sun route witness unavailable");
    sun.tileCandidateTraversalEnabled = !gvProduct&&value===1;
    sun.leanOpaqueTraversalEnabled=gvProduct&&value===1;
    if(localVsm)localVsm.subgroupDemandEnabled=gvLocal&&value===1;
    if(gvLocal&&value===1&&(!localVsm||!await localVsm.prepareSubgroupDemand()))throw Error("actual subgroup demand specialization unavailable");
    if(gvProduct){
      if(!sourceClass||typeof sourceClass.fullRefreshForComparison!=="boolean")throw Error("current exact geometry publication comparator unavailable");
      sourceClass.fullRefreshForComparison=value===0;sourceClass.captureRefreshEvidence=true;
    }
  }
  const coreTransport=event==="core-transport";
  const coherentTransport=coreTransport&&(transportBaselineOption==="coherent"||Boolean(candidateProbe));
  if(coreTransport && transportProbe !== "next"){
    const state=renderer._defaultViewState;
    if(!state?.reflection||typeof state.secondaryTransport?.gateActualCountClear!=="boolean")throw Error("actual shared transport comparison owner missing");
    state.secondaryTransport.gateActualCountClear=coherentTransport?true:value===1;
    const candidateOff=(value===0&&candidateProbe?[
      ...(candidateProbe!=="secondary-fanout"?["revert.transport-owner-first"]:[]),
      ...(candidateProbe!=="owner-first"?["revert.transport-secondary-fanout"]:[])
    ]:[]);
    await bridge.invoke("visual","set_capture_overrides",{off:candidateProbe?candidateOff:!coherentTransport&&value===0?["revert.transport-direct-demand-skip","revert.transport-exact-zero-alpha","revert.transport-coverage-fanout","revert.transport-coverage-clear",...(transportDensity?["revert.gi-receiver-budget"]:[])]:[]});
    // Both independent inputs start with the same empty physical cache.
    // Otherwise a reference leg's deliberately disabled field rows could
    // collide with the candidate's actual source/hash publication.

    if(transportDensity){
      // Both arms start from a fresh receiver allocation on the real same
      // paused view and its last GPU fence. No ordinary timed-frame readback.
      const probes=renderer.globalIlluminationOracleWorldState(bridge.scene)?.screenProbes;
      const view=probes?.views?.keys().next().value;
      if(!view||probes.views.size!==1||typeof probes.resetReceiverBudgetForDiagnostic!=="function")throw Error("actual single GI receiver owner unavailable");
      await probes.resetReceiverBudgetForDiagnostic(view,renderer.device.queue.onSubmittedWorkDone());
    }
  }
  const canonicalOwners=()=>{
    const live=renderer.globalIlluminationOracleWorldState(bridge.scene),q=renderer.pipelinePreparationEvidence();
    const world=live?.surfaceCache?.lastCanonicalSourceOwner??null,screen=live?.screenProbes?.lastCanonicalSourceOwner??null;
    const command=queryOwner()?.currentSnapshot?.command?.id??null;
    const owner=renderer._defaultViewState?.secondaryTransport;
    const actualSource=(domain)=>{
      const p=owner?.sourceExactPrimaryReadiness?.get(domain),t=owner?.sourceExactTaskReceipts?.get(domain);
      const c=owner?.sourceExactQualificationCounters?.get(domain);
      const dispatched=Boolean(p?.commandId===command&&p.profileReady&&p.capacity>0&&!p.skippedColdPrimary&&t?.commandId===command&&t.cpuEncodedCount>0);
      const verified=t?.gpuWorkState==="gpu-verified"&&t.gpuPendingCount===0;
      const ready=dispatched&&(verified||!p.qualificationRequested&&t.gpuWorkState==="gpu-indirect-unread");
      const detailNames=["unsupportedRawSource","proofPending","outgoingPending","nonfinitePending","pathUnstarted","pathActive","pathDone","pathInvalid","firstInvalidReason","boundaryPending","ordinaryResidualPending","otherSourcePending","exactSolved","fieldSolved","trueInitialTail","trueFinalTail","firstInvalidSourceTag","firstInvalidMaterial","noHitProof","materialProof","distanceProof","closureProof","sourceIdentityProof","boundaryIdentityProof","firstInvalidDepth","proofChecked","proofQualified","proofRejected"];
      const qualification=c?.commandId===command?{...c,detail:c.detail?Object.fromEntries(detailNames.map((k,i)=>[k,c.detail[i]])):null}:null;
      return {ready,dispatched,profile:p??null,qualification,task:t?{commandId:t.commandId,taskState:t.taskState,cpuEncodedCount:t.cpuEncodedCount,gpuWorkState:t.gpuWorkState,actual:t.gpuActualWorkCount,completed:t.gpuCompletedCount,pending:t.gpuPendingCount,reason:t.reason}:null};
    };
    const actualWorld=actualSource("world"),actualScreen=actualSource("screen"),raster=live?.screenProbes?.lastRasterFieldOwner??null;
    const reflectionRaster=renderer._defaultViewState?.reflection?.lastCurrentSharedRouteEvidence;
    const rasterReady=!!(raster?.commandId===command&&raster.active&&reflectionRaster?.rasterFieldCommandId===command&&reflectionRaster?.rasterFieldActive);
    // This native target includes an actual eligible closed optical source.
    // Do not time a merely compiled local profile with the old Native owner.
    const localGlass=owner?.lastCommandReceipt?.commandId===command?owner.lastCommandReceipt.broadReadiness?.glass??null:null;
    const localGlassReady=!!(localGlass?.routeLocal&&localGlass?.localPrepared&&localGlass?.solidOptical&&localGlass?.multiInterfacePrefixReady&&localGlass?.localSolidSources>0);
    const primaryReflection=owner?.lastCommandReceipt?.commandId===command?owner.lastCommandReceipt.broadReadiness?.reflection??null:null;
    // The default narrow reflection must actually issue its current unique
    // triangle route; an optional broad terminal route is not the default.
    const reflectionAddressReady=primaryReflection?.canonicalPrimaryAddress===true;
    const cardOwnersReady=world?.directCardsActive===true&&screen?.directCardsActive===true&&actualWorld.profile?.cardOwnerReady===true&&actualScreen.profile?.cardOwnerReady===true;
    const ready=Boolean(rasterReady&&localGlassReady&&reflectionAddressReady&&cardOwnersReady&&command!==null&&world?.active&&screen?.active&&world.commandId===command&&screen.commandId===command&&world.legacyOrdinaryDispatches===0&&screen.legacyOrdinaryDispatches===0&&actualWorld.dispatched&&actualScreen.dispatched&&!q.active&&!q.queued&&!q.failed);
    // Timing readiness is only the actual production chain, never a
    // correctness/quality certificate. Genuine unsupported/remaining
    // current precise samples remain explicitly RED in this diagnostic.
    const sourceQualificationReady=ready&&actualWorld.ready&&actualScreen.ready;
    return {ready,sourceQualificationReady,world,screen,actualWorld,actualScreen,raster,rasterReady,localGlass,localGlassReady,primaryReflection,reflectionAddressReady,cardOwnersReady,reflectionRaster:reflectionRaster?{active:reflectionRaster.rasterFieldActive,current:reflectionRaster.rasterFieldCurrent,command:reflectionRaster.rasterFieldCommandId}:null,command,pipelines:{queued:q.queued,active:q.active,failed:q.failed,completed:q.completed,activeLabel:q.activeLabel}};
  };
  const transportWitness=()=>{
    const state=renderer._defaultViewState, direct=state?.surface?.deferredLighting?.lastDirectDemandReceipt;
    const reflection=state?.reflection?.lastSharedTransportReceipt,shared=state?.secondaryTransport?.lastCommandReceipt;
    const glassRequired=renderer.mainFrameGraphEvidence()?.program.request?.hasRefractiveTransmission===true;
    const glass=state?.solidGlassRefraction?.lastOpticalPendingEvidence;
    const probes=renderer.globalIlluminationOracleWorldState(bridge.scene)?.screenProbes;
    const rr=probes?.oracleViewResources(),viewResources=probes?.views?.values().next().value;
    const receiver=rr?{...rr.receiverDenseAdmission,fineCapacity:rr.receiverFineCapacity,allocatedBytes:rr.receiverAllocatedBytes,baseBytes:viewResources?.bytes-rr.receiverAllocatedBytes}:null;
    const snapshot=queryOwner()?.currentSnapshot, support=snapshot?.support, alpha=snapshot?.query?.lastExactAlphaRouteEvidence;
    const materialOwners=new Set([snapshot?.fullMaterials?.materials,snapshot?.coverageMaterials?.materials].filter(Boolean));
    const coverageFanout=[...materialOwners].map(owner=>owner.lastBindGroupReceipt?.primary).filter(x=>x?.commandId===snapshot?.command?.id).map(x=>({commandId:x.commandId,coverageCalls:x.coverageCalls,fanoutCalls:x.coverageFanoutCalls??0,fanoutDispatches:x.coverageFanoutDispatches??0,avoidedDispatches:x.coverageFanoutAvoidedDispatches??0}));
    const secondaryFanout=candidateProbe?[...materialOwners].map(owner=>({routes:owner.secondaryRouteCount,receipt:owner.lastBindGroupReceipt?.secondary})).filter(x=>x.receipt&&x.receipt.commandId===snapshot?.command?.id).map(x=>({routes:x.routes,calls:x.receipt.secondaryFanoutCalls??0,dispatches:x.receipt.secondaryFanoutDispatches??0,avoided:x.receipt.secondaryFanoutAvoidedDispatches??0})):[];
    const d=direct?{active:direct.active,hybrid:direct.hybrid,allStoch:direct.allStoch,detProducer:direct.detProducer,requestedOld:direct.revertDemandSkip,commandId:direct.commandId,frameIndex:direct.frameIndex,width:direct.width,height:direct.height,demandWords:direct.demandWords,demandOffsetBytes:direct.demandOffsetBytes,bufferSize:direct.buffer?.size??0}:null;
    return {value,coherent:coherentTransport,opticalQualification:renderer.lastOpticalQualification,direct:d,coverageFanout,...(candidateProbe?{candidateProbe,canonicalOwners:canonicalOwners(),secondaryFanout,reflectionRoute:state?.reflection?.lastCurrentSharedRouteEvidence??null,reflectionAdmission:state?.secondaryTransport?.lastReflectionAdmissionEvidence??null}:{}),reflection:reflection?{...reflection}:null,shared:shared?{...shared}:null,alpha:alpha&&alpha.commandId===snapshot?.command?.id?{...alpha}:null,glassRequired,glass:glass?{commandId:glass.commandId,adaptiveCandidate:glass.adaptiveCandidate===true,historyCandidate:glass.historyCandidate===true,rasterActivation:glass.rasterActivation??null}:null,receiver,surfaceFrame:state?.surface?.currentFrameIndex??null,phase:state?state.frameCount-1-state.samplePhaseBase:null,
      world:snapshot?{commandId:snapshot.command?.id??null,ready:snapshot.ready,inlineReady:snapshot.inlineReady,epochsConsistent:snapshot.epochsConsistent,support:support?{...support}:null}:null};
  };
  const gvProofs=[];
  const finishGvProofs=async()=>{if(!coreGv)return;await Promise.all(gvProofs.map(async({row,proof})=>{
    let timer;try{row.actualGeometryResolved=await Promise.race([proof,new Promise(resolve=>{timer=setTimeout(()=>resolve(false),5000);})]);}
    finally{clearTimeout(timer);}
  }));};
  const gvWitness = () => {
    const state = renderer._defaultViewState;
    const snapshot = renderer.worldStates?.get(bridge.scene)?.worldQuery?.currentSnapshot;
    const q = snapshot?.inlineQuery;
    const support = snapshot?.support;
    const init = renderer.initializationEvidence(bridge.scene);
    const generation=queryOwner()?.generation,sourceWork=generation?.source?.lastRefreshEvidence,topWork=generation?.query?.lastTopBuildEvidence;
    const currentCommand=snapshot?.command?.id;
    const row={ requested: gvProduct?sun.leanOpaqueTraversalEnabled:sun.tileCandidateTraversalEnabled, active: gvProduct?sun.lastUsedLeanOpaquePipeline:sun.lastUsedTileCandidatePipeline,actualGeometryResolved:false,
      ...(gvProduct?{productWork:{fullRefresh:sourceClass.fullRefreshForComparison,sourceCount:generation?.source?.count??null,copy:sourceWork?.commandId===currentCommand?sourceWork:null,top:topWork?.commandId===currentCommand?topWork:null}}:{}),
      ...(gvLocal?{localPageRoute:{requested:localVsm.subgroupDemandEnabled,active:localVsm.lastUsedSubgroupDemand,words:localVsm.lastDemandWordCount}}:{}),
      samplePhase: state ? state.frameCount - 1 - state.samplePhaseBase : null,
      world: snapshot ? { frameSerial: snapshot.frameSerial, ready: snapshot.ready, inlineReady: snapshot.inlineReady,
        epochsConsistent: snapshot.epochsConsistent, qualificationFailure: snapshot.qualificationFailure ?? null,
        unreadyReason: snapshot.unreadyReason, support: support ? { ...support } : null,
        alpha: q?.hasAlphaTestedShadowCasters ?? null, wind: q?.hasWindGeometry ?? null, partial: q?.hasMissingSubtrees ?? null,
        transparent: q?.hasTransparentShadowCasters ?? null } : null,
      firstOptical: init.firstFullOpticalCompletedAtMs,
      opticalReceipt: init.lastOpticalReceipt ?? null };
    // Existing ordinary missing-leaf feedback, no extra GPU copy/submit or
    // wait interleaved with measured frames. Globally partial does not mean
    // physically incomplete if all actual admitted ray support is resolved.
    const queries=new Set([snapshot?.query,q].filter(Boolean));
    const proof=queries.size&&snapshot?.command?Promise.all([...queries].map(owner=>owner.missingGeometryQualification(snapshot.command))).then(values=>values.every(Boolean),()=>false):Promise.resolve(false);
    gvProofs.push({row,proof});
    return row;
  };
  const step = async (index, record) => {
    const phase = candidateProbe?Math.max(0,index):(event === "core-baseline" || coreGv || coreTransport) ? Math.max(0, Math.min(16,index-7)) : event === "pan-stop" || event === "work-cycle" ? -1 : event === "static" ? 0 : event === "stop" ? Math.min(index, Math.floor(frames / 2)) : index;
    const sample = { position: preset.position, target: preset.target, fov: preset.fovDegrees, animT: (seed + phase + 1) / 60 };
    if (pose === "original") {
      delete sample.animT;
      if (preset.shiftNdc) sample.shift = preset.shiftNdc;
    }
    const rendererIndex = renderer.frame_count;
    if (event === "work-cycle" && index >= 1) sample.sun = [8, 64];
    host.apply(sample, index === -1 || (event === "work-cycle" && index === 2));
    if (record) globalThis.shortProbe?.arm(renderer.device);
    const submitted = await bridge.invoke("session", "step", { count: 1, dt: 1 / 60 });
    if (submitted.advanced !== 1) throw new Error("step deferred");
    const work = record && globalThis.shortProbe ? await globalThis.shortProbe.drain() : { dispatches: [] };
    const witness = host.evidence();
    if (!witness || witness.id !== host.id || witness.camera.position.some((value, axis) => Math.abs(value - sample.position[axis]) > 1e-5)) {
      throw new Error("pose not consumed");
    }
    return { rendererIndex, view: witness.viewFrame, sample, ...work, camera: witness.camera, ...((event === "core-baseline" || coreGv || coreTransport) ? { lighting:witness.lighting,photography:witness.photography,effects:witness.effects } : {}), ...(coreGv ? { gv: gvWitness() } : {}),...(coreTransport?{transport:transportWitness()}: {}) };
  };
  if (transportProbe !== "next") await step(-1, false);
  if(coreTransport){
    // Native exact owner publication can require another live frame. Bound
    // actual readiness, never stall on a global promise or time a PSO swap.
    const deadline=performance.now()+60000;for(;;){const q=renderer.pipelinePreparationEvidence();if(q.failed)throw Error("actual transport PSO failure "+JSON.stringify(q));if(!q.active&&!q.queued)break;if(performance.now()>deadline)throw Error("actual transport PSO readiness "+JSON.stringify(q));await step(0,false);await new Promise(r=>setTimeout(r,25));}
  }else await renderer.waitForPendingPipelines();
  if(coreGv&&value===1){
    // Await the actual opt-in variant demanded by this frame (not just the
    // scene prewarm set). The witness still rejects any ineligible fallback.
    const demanded=[...sun.cwbvhPipelines.entries()].filter(([key])=>key.split("/")[gvProduct?9:6]==="1");
    await Promise.all(demanded.map(([,entry])=>entry.ready));
  }
  if (event === "core-baseline" || coreGv || (coreTransport && transportProbe !== "next")) for(let i=0;i<((8));i++) await step(0,false);

  if(coreTransport && ["preflight", "raw", "next"].includes(transportProbe)){
    const censusRequested=(transportCensusOption==="1"||transportCensusOption==="2")&&transportProbe==="preflight";
    let witness;
    if (transportProbe !== "next") {
      for (let i = 0; i < 23; i++) witness = await step(i, false);
    }
    if(censusRequested){await (async()=>{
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
fn compact()->bool{return (config.z&64u)!=0u;}
fn path_common(original:u32)->u32{return 4u+original*16u;}
fn path_medium(original:u32)->u32{return 4u+paths[0]*16u+original*4u;}
fn path_sky(original:u32)->u32{return 4u+paths[0]*(config.y-16u)+original*4u;}
fn legacy_status(lane:u32)->u32{if compact(){return 0u;}return legacy[lane*12u+3u];}
fn hit_word(lane:u32,word:u32)->u32{
 if !compact(){return hits[lane*48u+word];}
 if word<20u{return hits[lane*20u+word];}
 if word>=24u&&word<28u{return hits[hits[arrayLength(&hits)-3u]+lane*4u+word-24u];}
 if word==31u{return bitcast<u32>(-bitcast<f32>(censusRays[lane*12u+4u]));}
 if word==42u{return bitcast<u32>(-bitcast<f32>(censusRays[lane*12u+5u]));}
 if word==43u{return bitcast<u32>(-bitcast<f32>(censusRays[lane*12u+6u]));}
 return 0u; // absent decoded attribute, explicitly marked by receipt schema
}
fn add(i:u32){atomicAdd(&result[i],1u);}
// Capture only a small bounded sample of actual first dead material lanes.
// Record includes original compact owner and complete exact ray hit/closure.
fn material_failure(lane:u32,original:u32,h:u32,m:u32,p:u32){
 let slot=atomicAdd(&result[80],1u);if slot>=16u{return;}let out=81u+slot*80u;
 atomicStore(&result[out],lane);atomicStore(&result[out+1u],original);atomicStore(&result[out+2u],legacy_status(lane));atomicStore(&result[out+3u],paths[p]);
 for(var j=0u;j<48u;j++){atomicStore(&result[out+4u+j],hit_word(lane,j));}
 for(var j=0u;j<24u;j++){atomicStore(&result[out+52u+j],exact[m+j]);}
 if lane<arrayLength(&local){let v=bitcast<vec4u>(local[lane]);for(var j=0u;j<4u;j++){atomicStore(&result[out+76u+j],v[j]);}}
 let extra=1489u+slot*8u;
 atomicStore(&result[extra],bitcast<u32>(outgoing[original].x));atomicStore(&result[extra+1u],paths[p]);
 atomicStore(&result[extra+2u],paths[p+2u]);atomicStore(&result[extra+3u],exact[m+15u]);
 if (config.z&2u)!=0u{atomicStore(&result[extra+4u],paths[path_sky(original)+2u]);atomicStore(&result[extra+5u],0u);}
 atomicStore(&result[extra+6u],exact[m+19u]);atomicStore(&result[extra+7u],config.z);
 ray_receipt(1954u+slot*16u,lane,original);

}
@compute @workgroup_size(32) fn main(@builtin(global_invocation_id) id:vec3u){let i=id.x;if (config.z&16u)!=0u&&i<localArgs.w&&i<arrayLength(&localRequests)/16u{let k=i*16u;let dst=localRequests[k+11u];add(70u);if dst>=arrayLength(&local){add(76u);}else if local[dst].w!=1.0{add(71u);let v=bitcast<f32>(localRequests[k+15u]);if v>=0.0{add(72u);}else if v<=-2.0{add(73u);}else if v==-1.0{add(74u);}else{add(75u);}}}
 let i0=i;if i0==0u{atomicStore(&result[20],nextArgs.w);if (config.z&8u)!=0u{atomicStore(&result[22],boundsHeader[0]);atomicStore(&result[23],boundsHeader[1]);atomicStore(&result[24],boundsHeader[2]);atomicStore(&result[68],boundsHeader[3]);}} if i>=args.w{return;}if config.x==0u&&origins[i].w!=1.0{add(21u);}
 if config.x==0u&&(config.z&32u)!=0u&&origins[i].w==1.0{
  let h=i*48u;let marker=hit_word(i,19u);let why=marker&255u;
  if (marker&0xffff0000u)==0x474c0000u&&why>=1u&&why<=15u{
   add(1617u+why);let slot=atomicAdd(&result[1633],1u);
   if slot<16u{let at=1634u+slot*20u;atomicStore(&result[at],i);
    for(var j=0u;j<4u;j++){atomicStore(&result[at+1u+j],hit_word(i,j));atomicStore(&result[at+5u+j],hit_word(i,4u+j));atomicStore(&result[at+9u+j],hit_word(i,16u+j));atomicStore(&result[at+13u+j],hit_word(i,8u+j));}
    atomicStore(&result[at+17u],hit_word(i,15u));atomicStore(&result[at+18u],exact[i*24u+15u]);atomicStore(&result[at+19u],exact[i*24u+23u]);ray_receipt(2210u+slot*16u,i,i);
   }
  }
 }

 var original=i;if config.x>0u{original=mapping[i]&0x7fffffffu;}let p=path_common(original);let h=i*48u;let m=i*24u;
 add(0u);if outgoing[original].w==2.0{add(1u);return;}
 let status=paths[p];let stage=paths[p+2u];
 // Old state=1 alone is not next queue ownership. Actual stage increment and true compact count required.
 if status==1u&&stage==config.x+1u&&paths[p+1u]<nextArgs.w{add(2u);return;}
 add(3u);
 let seedReason=outgoing[original].x;let sr=select(0u,u32(seedReason),seedReason>=1.0&&seedReason<32.0);
 add(1361u+sr);let state=paths[p];add(1410u+min(state,4u));
 let k=exact[m+15u];add(1417u+min(k,8u));
 let ao=bitcast<f32>(exact[m+19u]);add(1433u+select(select(2u,1u,ao>=0.0&&ao<1.0),0u,ao==1.0));
 if (config.z&2u)!=0u{
  let st=bitcast<f32>(paths[path_sky(original)+2u]);
  add(1393u+select(0u,u32(st),st>=1.0&&st<=3.0));
}
 if i<arrayLength(&local){let w=local[i].w;add(1441u+select(select(3u,2u,w==0.0),select(1u,0u,w==1.0),w==1.0||w==-1.0));}
 let hit=hit_word(i,0u);if hit==0u{add(4u);}else if hit!=1u{add(5u);let why=hit_word(i,19u);if why>=1u&&why<=4u{add(24u+why);}else{add(29u);}if why==2u{let work=hit_word(i,18u);let cause=work>>10u;if cause<=13u{add(32u+cause);}atomicMax(&result[46],hit_word(i,16u));atomicMax(&result[47],hit_word(i,17u));atomicMax(&result[48],work&1023u);}}else if hit_word(i,27u)==0u{add(6u);}else if bitcast<f32>(exact[m+23u])==0.0{add(7u);let why=bitcast<f32>(legacy_status(i));if compact(){material_failure(i,original,h,m,p);}else if why<0.0&&why>=-6.0{add(8u+u32(-why));if why==-1.0{material_failure(i,original,h,m,p);}}}else{add(8u);}
 if (config.z&4u)!=0u{if i>=arrayLength(&local)||local[i].w!=1.0{add(15u);if i<arrayLength(&local){let w=local[i].w;if w==-1.0{add(49u);if hit==1u&&bitcast<f32>(exact[m+23u])==1.0{material_failure(i,original,h,m,p);}}else if w==0.0{add(50u);}else{add(51u);}}
 let ew=bitcast<f32>(exact[m+23u]);if ew==0.0{add(52u);}else if ew==1.0{add(53u);}else if ew==2.0{add(54u);}else{add(55u);}let ao=bitcast<f32>(exact[m+19u]);if !(ao>=0.0&&ao<=1.0){add(56u);}let kind=exact[m+15u];if kind<=7u{add(57u+kind);}let flags=hit_word(i,3u);if (flags&64u)!=0u{add(65u);}if (flags&4u)!=0u{add(66u);}if (flags&4096u)!=0u{add(67u);}}}
 if sr>0u&&hit==1u&&bitcast<f32>(exact[m+23u])==1.0&&
   ((config.z&4u)==0u||i>=arrayLength(&local)||local[i].w!=-1.0){material_failure(i,original,h,m,p);}
 if (config.z&1u)!=0u&&paths[path_medium(original)+2u]!=1u{add(16u);}
 if (config.z&2u)!=0u{let a=bitcast<f32>(paths[path_sky(original)+2u]);if (a!=1.0&&a!=2.0&&a!=3.0){add(17u);}}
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
            try{return old.call(this,command,{...input,diagnosticCensus:(cmd,x)=>{alphaDepth=x.depth+1;const buffer=device.createBuffer({size:9864,usage:GPUBufferUsage.STORAGE|GPUBufferUsage.COPY_SRC|GPUBufferUsage.COPY_DST});const config=device.createBuffer({size:16,usage:GPUBufferUsage.UNIFORM|GPUBufferUsage.COPY_DST});device.queue.writeBuffer(config,0,new Uint32Array([x.depth,x.pathWords,Number(x.dielectric)|Number(x.medium)*2|Number(x.directDemand)*4|Number(x.bounds!==null)*8|Number(x.localRequests!==null&&x.localArgs!==null)*16|Number(product==="glass")*32|Number(x.compactFacts&&x.compactMaterials)*64|Number(x.uniformStack)*128,0]));const pass=cmd.beginComputePass({label:"capture-only actual secondary status census"},400);pass.setPipeline(p);const entries=[x.args,x.hits,x.legacy,x.exact,x.local,x.paths,x.outgoing,x.map??x.paths,buffer,x.nextArgs,config,x.origins,x.bounds??x.paths,x.localRequests??x.paths,x.localArgs??x.args,x.rays].map((buffer,binding)=>({binding,resource:{buffer,...([0,9,10,12,14].includes(binding)?{size:16}:{})}}));pass.setBindGroup(0,device.createBindGroup({layout:p.getBindGroupLayout(0),entries}));pass.dispatchWorkgroupsIndirect(x.args,0);pass.end();const row={command:cmd.id,depth:x.depth,count:x.count,frame:input.frameIndex,product,batch,primaryCameraPresentation:input.primaryCameraPresentation===true,primaryVacuumQualified:input.primaryVacuumQualified===true,applyPrimaryMedium:input.applyPrimaryMedium===true,pathWords:x.pathWords,uniformStack:x.uniformStack,mixedStack:x.mixedStack,compactFacts:x.compactFacts,compactMaterials:x.compactMaterials,pathArenaVersion:x.pathArenaVersion,dielectric:x.dielectric,medium:x.medium,directDemand:x.directDemand,hasBounds:x.bounds!==null,buffer,config};rows.push(row);cmd.onAborted.addOne(()=>{row.aborted=true;buffer.destroy();config.destroy();});}},...rest);}finally{this.prepareLocal=oldPrepare;input.query.diagnosticInlineAlphaResolution=oldReady;for(const [local,hook] of hooks)local.diagnosticAlphaReplay=hook;}};
          globalThis.__eeSecondaryCensus={owner,old,ownEncode,rows,alphaRows,alphaReady,alphaPages,glassBatches};
    })();}
    const prevOpticalReadback = renderer.opticalQualificationReadbackEnabled === true;
    renderer.armOpticalQualificationReadback?.(true);
    try {
      witness=await step(23,false);
      if (typeof renderer.awaitLastOpticalQualification === "function") {
        const settledOptical = await renderer.awaitLastOpticalQualification();
        if (witness?.transport && settledOptical) {
          witness.transport.opticalQualification = settledOptical;
        }
      }
    } finally {
      renderer.armOpticalQualificationReadback?.(prevOpticalReadback);
    }
    const direct=renderer._defaultViewState?.surface?.deferredLighting?.lastDirectDemandReceipt;
    if(!direct?.buffer||direct.demandWords<=0)throw Error("current direct demand bitset unavailable");
    const device=renderer.device,n=direct.demandWords*4,read=device.createBuffer({size:n+36,usage:GPUBufferUsage.MAP_READ|GPUBufferUsage.COPY_DST});
    const receiver=renderer.globalIlluminationOracleWorldState(bridge.scene)?.screenProbes?.views?.values().next().value?.receiverCounter;
    const optical=renderer._defaultViewState?.reflection?.lastOpticalPendingBuffer;
    const opticalCurrent=optical&&optical.tag===witness.transport.reflection?.tag;
    const tail=renderer._defaultViewState?.reflection?.lastSharedTailDebtBuffer,retained=renderer._defaultViewState?.reflection?.lastSharedRetainedCounters;
    const tailCurrent=tail&&tail.tag===witness.transport.reflection?.tag,retainedCurrent=retained&&retained.tag===witness.transport.reflection?.tag;
    const glass=renderer._defaultViewState?.solidGlassRefraction?.lastOpticalPendingEvidence;
    const glassCurrent=glass&&glass.commandId===witness.transport.direct?.commandId;
    try{
      const e=device.createCommandEncoder();e.copyBufferToBuffer(direct.buffer,direct.demandOffsetBytes,read,0,n);
      if(receiver)e.copyBufferToBuffer(receiver,0,read,n,16);
      if(opticalCurrent)e.copyBufferToBuffer(optical.buffer,optical.byteOffset,read,n+16,4);
      if(glassCurrent)e.copyBufferToBuffer(glass.buffer,0,read,n+20,4);
      if(tailCurrent)e.copyBufferToBuffer(tail.buffer,tail.byteOffset,read,n+24,4);
      if(retainedCurrent)e.copyBufferToBuffer(retained.buffer,retained.byteOffset,read,n+28,8);
      device.queue.submit([e.finish()]);
      await read.mapAsync(GPUMapMode.READ);const mapped=new Uint32Array(read.getMappedRange()),words=Array.from(mapped.subarray(0,n/4)),receiverCounts=receiver?Array.from(mapped.subarray(n/4,n/4+4)):null,opticalPending=opticalCurrent?mapped[n/4+4]:null,glassPending=glassCurrent?mapped[n/4+5]:witness.transport.glassRequired?null:0,reflectionTailDebt=tailCurrent?mapped[n/4+6]:null,reflectionRetained=retainedCurrent?{overflow:mapped[n/4+7],admitted:mapped[n/4+8]}:null;read.unmap();
      let census=null;
      if(censusRequested)census=await (async()=>{const h=globalThis.__eeSecondaryCensus,r=globalThis.__EENGINE_ECP__.renderer,state=r._defaultViewState,rr=state.reflection?.lastSharedTransportReceipt,world=r.worldStates.get(globalThis.__EENGINE_ECP__.scene)?.worldQuery?.currentSnapshot;if(h.ownEncode)Object.defineProperty(h.owner,"encode",h.ownEncode);else delete h.owner.encode;const rows=h.rows.filter(x=>!x.aborted&&x.command===world?.command?.id);const alphaRows=h.alphaRows.filter(x=>x.command===world?.command?.id&&!x.page?.aborted),alphaReady=h.alphaReady.filter(x=>x.command===world?.command?.id);const alphaBase=rows.length*9864;const dst=r.device.createBuffer({size:Math.max(9864,alphaBase+alphaRows.length*144),usage:GPUBufferUsage.COPY_DST|GPUBufferUsage.MAP_READ});try{const e=r.device.createCommandEncoder();rows.forEach((x,i)=>e.copyBufferToBuffer(x.buffer,0,dst,i*9864,9864));alphaRows.forEach((x,i)=>{if(x.page)e.copyBufferToBuffer(x.page.buffer,x.offset,dst,alphaBase+i*144,144);});r.device.queue.submit([e.finish()]);await dst.mapAsync(GPUMapMode.READ);const data=new Uint32Array(dst.getMappedRange());const counts=rows.map((x,i)=>({schemaVersion:3,mediumIdentityVersion:3,mediumCertHeaderVec4s:4,recordBytes:96,boundsCertCount:x.hasBounds?data[i*2466+68]:0,depth:x.depth,count:x.count,frame:x.frame,product:x.product,batch:x.batch,primaryCameraPresentation:x.primaryCameraPresentation,primaryVacuumQualified:x.primaryVacuumQualified,applyPrimaryMedium:x.applyPrimaryMedium,pathWords:x.pathWords,uniformStack:x.uniformStack,mixedStack:x.mixedStack,compactFacts:x.compactFacts,compactMaterials:x.compactMaterials,pathArenaVersion:x.pathArenaVersion,dielectric:x.dielectric,medium:x.medium,directDemand:x.directDemand,hasBounds:x.hasBounds,
 words:Array.from(data.slice(i*2466,i*2466+80)),
 seedReasonCounts:Array.from(data.slice(i*2466+1361,i*2466+1393)),
 mediumSourceTags:Array.from(data.slice(i*2466+1393,i*2466+1397)),
 pathStateCounts:Array.from(data.slice(i*2466+1410,i*2466+1415)),kindCounts:Array.from(data.slice(i*2466+1417,i*2466+1426)),
 aoCounts:Array.from(data.slice(i*2466+1433,i*2466+1436)),localStatusCounts:Array.from(data.slice(i*2466+1441,i*2466+1445)),glassQualificationReasons:Array.from(data.slice(i*2466+1617,i*2466+1633)),glassQualificationSampleCount:data[i*2466+1633],glassQualificationSamples:Array.from({length:Math.min(16,data[i*2466+1633])},(_,j)=>{const at=i*2466+1634+j*20,raw=Array.from(data.slice(at,at+20));const rayRaw=Array.from(data.slice(i*2466+2210+j*16,i*2466+2210+(j+1)*16)),rayFloat=new Float32Array(Uint32Array.from(rayRaw).buffer);return{rayRaw,rayOrigin:[...rayFloat.slice(0,4)],rayDirectionFar:[...rayFloat.slice(4,8)],rayRules:rayRaw.slice(8,12),truePrimaryOrigin:[...rayFloat.slice(12,16)],lane:raw[0],identity:raw.slice(1,5),geometry:raw.slice(5,9),work:raw.slice(9,13),surfaceBits:raw.slice(13,17),actualPrimitive:raw[17]&127,kind:raw[18],exactStatusBits:raw[19],reason:raw[12]&255,sourceHitState:(raw[12]>>>8)&255,rasterDepthBits:(raw[12]&255)===14?raw[9]:null,queryDepthBits:(raw[12]&255)===14?raw[10]:null,rasterKey:(raw[12]&255)===14?null:raw.slice(9,11),expected:raw[11]};})}));const materialFailures=[],directFailures=[],seedFailures=[];const failureSlots=new Set();
              for(let i=0;i<rows.length;i++){const base=i*2466,n=data[base+80];for(let j=0;j<Math.min(16,n);j++){const at=base+81+j*80,raw=Array.from(data.slice(at,at+80)),hit=raw.slice(4,52),exact=raw.slice(52,76),floats=new Float32Array(Uint32Array.from(hit).buffer);failureSlots.add(hit[2]);const extra=Array.from(data.slice(base+1489+j*8,base+1489+(j+1)*8));const ef=new Float32Array(Uint32Array.from(extra).buffer);const seedReason=ef[0];const rayRaw=Array.from(data.slice(base+1954+j*16,base+1954+(j+1)*16)),rayFloat=new Float32Array(Uint32Array.from(rayRaw).buffer);
 const direct=exact[23]===0x3f800000&&raw[79]===0xbf800000;const directReason=direct?new Float32Array(Uint32Array.of(raw[76]).buffer)[0]:null;(direct?directFailures:seedReason>0&&exact[23]===0x3f800000?seedFailures:materialFailures).push({rayRaw,rayOrigin:[...rayFloat.slice(0,4)],rayDirectionFar:[...rayFloat.slice(4,8)],rayRules:rayRaw.slice(8,12),truePrimaryOrigin:[...rayFloat.slice(12,16)],directReason,seedReason,pathStateExact:extra[1],pathDepth:extra[2],kind:extra[3],mediumSourceTag:ef[4],actualAO:ef[6],profileFlags:extra[7],product:rows[i].product,batch:rows[i].batch,frame:rows[i].frame,depth:rows[i].depth,count:n,lane:raw[0],originalLane:raw[1],legacyBits:rows[i].compactMaterials?null:raw[2],hitAttributeAvailability:rows[i].compactFacts?"fact-geometric-actual-ray":"full",pathState:raw[3],identity:hit.slice(0,4),geometry:hit.slice(4,8),surface:[...floats.slice(8,12)],geometric:[...floats.slice(24,28)],normal:rows[i].compactFacts?null:[...floats.slice(28,32)],outgoing:[floats[31],floats[42],floats[43]],uv1Center:rows[i].compactFacts?null:[...floats.slice(40,44)],uv1Footprint:rows[i].compactFacts?null:[...floats.slice(44,48)],hitRaw:hit,exactRaw:exact,localRaw:raw.slice(76,80)});}if(n>16)materialFailures.push({product:rows[i].product,batch:rows[i].batch,frame:rows[i].frame,depth:rows[i].depth,omitted:n-16});}
              const native=r.graphics.render_world.runtime(globalThis.__EENGINE_ECP__.scene)?.nativeMaterials;
              const named=native?.materialSources??[];const leaseSources=world?.fullMaterials?.materials?.lease?.sources??[];
              const failedMaterialSources=[...failureSlots].map(slot=>{const source=leaseSources.find(s=>s.materialSlot===slot),label=named.find(s=>s.materialSlot===slot)?.material,p=source?.program;return {slot,label:label?.name??null,publicationRevision:world?.fullMaterials?.materials?.lease?.revision??null,bindingSet:source?.bindingSet??null,shadowOptics:source?.shadowOptics??null,surfaceSummary:source?.surfaceSummary??null,parameters:source?.parameters??null,inputs:p?.inputs?.map(x=>({name:x.name,domain:x.domain}))??null,outputs:p?Object.keys(p.outputs):null,textureQueries:p?.textureQueries??null,productQueries:p?.productQueries??null,sourceMaterial:label?{transmission:label.transmission_factor,thickness:label.thickness_factor,coat:label.clearcoat_factor,coatRoughness:label.clearcoat_roughness_factor,metallic:label.metallic_factor,roughness:label.roughness_factor,ior:label.ior_factor,specular:label.specular_factor,thinFilm:label.thin_film_weight,fuzz:label.fuzz_weight,eon:label.diffuse_roughness_factor}:null};});
              const alphaReplay=alphaRows.map(({page,offset,...x},i)=>({...x,words:page?Array.from(data.slice(alphaBase/4+i*36,alphaBase/4+(i+1)*36)):null}));const rawWords=Array.from(data);dst.unmap();
 const glassBatchRows=[];for(const x of h.glassBatches.filter(x=>!x.aborted&&x.command===world?.command?.id)){await x.buffer.mapAsync(GPUMapMode.READ);const words=Array.from(new Uint32Array(x.buffer.getMappedRange()));x.buffer.unmap();const {buffer,...info}=x;glassBatchRows.push({...info,words,lanes:words[3],tiles:words[8],pendingBeforeSolve:words[12]});}
 const glassEvidence=state.solidGlassRefraction?.lastOpticalPendingEvidence;let glassFinal=null;if(glassEvidence?.commandId===world?.command?.id){const b=r.device.createBuffer({size:16,usage:GPUBufferUsage.COPY_DST|GPUBufferUsage.MAP_READ});try{const cmd=r.device.createCommandEncoder();cmd.copyBufferToBuffer(glassEvidence.buffer,0,b,0,16);r.device.queue.submit([cmd.finish()]);await b.mapAsync(GPUMapMode.READ);glassFinal=Array.from(new Uint32Array(b.getMappedRange()));b.unmap();}finally{b.destroy();}}
 const totalTiles=glassBatchRows[0]?.tiles??null,admittedTiles=glassBatchRows.reduce((a,b)=>a+b.lanes/64,0);
 const glass={command:glassEvidence?.commandId??null,batches:glassBatchRows,totalTiles,admittedTiles,overflowTiles:totalTiles===null?null:totalTiles-admittedTiles,consistent:glassBatchRows.every(x=>x.tiles===totalTiles&&x.lanes%64===0&&x.lanes<=x.capacity&&x.words[7]===x.lanes),finalPending:glassFinal};
 return {schemaVersion:3,mediumIdentityVersion:3,mediumCertHeaderVec4s:4,glassQualificationReasonNames:["unused","invalid raster key","actual query hit","exact material incomplete","raster directory or instance index","non dielectric closure kind","descriptor metadata range","descriptor generation","physical ordinal","descriptor product","instance product","instance generation","cluster","primitive","depth","mapped normal"],rawWords,command:world?.command?.id,reflection:rr,glass,counts,materialFailures,directFailures,seedFailures,seedReasonNames:["unknown","missing medium profile","medium segment invalid","prior path state","actual hit/closure/normal","non-unity material AO","direct source unavailable","direct result pending","medium stack","primary origin","Beer","exact tail range","dielectric interface","dielectric sample","solid transition","volume sigma","sample invalid","accumulated value","RR value","solid spawn encoding","next queue overflow","local radiance"],directReasonNames:["unknown","medium segment","actual hit/closure/normal","medium stack","local source count","celestial values","moon cloud support","source selection","incident value","incident direction","volume phase","dielectric interface","dielectric eval","solid transition","Beer","gas transmittance","typed infinite Air","Air transmittance","weighted value","unshadowed interior","source distance","offset endpoint","request overflow","exact tail range"],failedMaterialSources,alphaReady,alphaReplay,alphaWordNames:["actualLanes","candidates","overflow","unfinishedPhase","unresolved","miss","hit","invalidRequest","invalidDestination","resolvedConsumer","positiveConsumer","pendingConsumer","strictInsidePending","wrongInitialMarker","includesTransparent","queryUnresolved","coverageUnresolved","lastCandidateRejected","unknownUnresolvedProvenance","coverageUnsupportedInput","coverageMissingSlot","coverageDegenerateFootprint","coverageTransparent","coverageMissingBinding","coverageMissingCoverage","coverageOther","coverageMaxSlot","coverageMinSlotComplement","rejectionLimitMaxSlot","rejectionLimitMinSlotComplement","queryAfterProvedRejection","frontierDebtLanes","frontierCandidates","frontierOverflow","frontierDebtHighWater","reserved","frontierActuallyAdmitted"]};}finally{dst.destroy();for(const x of h.rows)if(!x.aborted){x.buffer.destroy();x.config.destroy();}for(const page of h.alphaPages)if(!page.aborted)page.buffer.destroy();for(const x of h.glassBatches)if(!x.aborted)x.buffer.destroy();delete globalThis.__eeSecondaryCensus;}})();
      if(censusRequested&&(!census.counts.length||census.command!==witness.transport.world.commandId||census.reflection?.tag!==witness.transport.reflection?.tag||census.counts.some(x=>x.frame!==witness.transport.surfaceFrame)||!census.counts.some(x=>x.product==="reflection")||(witness.transport.glassRequired&&(!census.counts.some(x=>x.product==="glass")||census.glass.command!==witness.transport.world.commandId||!census.glass.consistent||census.glass.finalPending?.[0]!==glassPending))))throw Error("current actual secondary census absent or identity mismatch");
      return {witness,words,receiverCounts,opticalPending,glassPending,reflectionTailDebt,reflectionRetained,...(censusRequested?{census}: {})};
    }finally{read.destroy();}
  }
  if(coreGv&&gvProbe==="preflight"){const witness=await step(0,false);await finishGvProofs();return {witness,pending:renderer.pipelinePreparationEvidence()};}
  if (coreGv && gvProbe === "raw") {
    let witness; for(let i=0;i<=23;i++) witness=await step(i,false);
    await finishGvProofs();
    const a=sun.tileEvidenceAudit; const source=a.rawVisDistBuffer;
    if(!source||!(a.width>0&&a.height>0)) throw Error("actual Sun raw buffer unavailable");
    const n=a.width*a.height*4;
    const tmp=renderer.device.createBuffer({size:n,usage:GPUBufferUsage.COPY_DST|GPUBufferUsage.MAP_READ});
    try {
      const enc=renderer.device.createCommandEncoder();enc.copyBufferToBuffer(source,0,tmp,0,n);renderer.device.queue.submit([enc.finish()]);
      await tmp.mapAsync(GPUMapMode.READ);const bytes=new Uint8Array(tmp.getMappedRange());
      const words=new Uint32Array(bytes.buffer,bytes.byteOffset,bytes.byteLength/4);let pending=0;
      for(const word of words) if((word&0x80000000)!==0)pending++;
      let binary="";for(let i=0;i<bytes.length;i+=8192)binary+=String.fromCharCode(...bytes.subarray(i,i+8192));
        const auditProducts=renderer.inspectAuditProducts(), projection=auditProducts?.jitteredProjectionMatrix;
      const lightDb=renderer._environments.get(bridge.scene)?.lights;
      const localDemand=Boolean((lightDb?.activeLocalLightIds.length??0)+(lightDb?.directionalLights.count??0));
      const localTexture=auditProducts?.surface?.deferredLocalDirect;
      let local=null;
      if(localTexture){
        // Actual ordinary product sampled only during the distinct raw replay.
        // No texture permission/producer changes, no timing samples here.
        const device=renderer.device;
        let pipeline=globalThis.__coreGvLocalValidityPipeline;
        if(!pipeline){
          const code=`
@group(0) @binding(0) var source:texture_2d<f32>;
@group(0) @binding(1) var<storage,read_write> counts:array<atomic<u32>,3>;
var<workgroup> sums:array<atomic<u32>,3>;
@compute @workgroup_size(8,8)
fn main(@builtin(global_invocation_id) id:vec3u,@builtin(local_invocation_index) lid:u32) {
 if lid<3u{atomicStore(&sums[lid],0u);}workgroupBarrier();
 if all(id.xy<textureDimensions(source,0)) {
  let v=textureLoad(source,vec2i(id.xy),0);
  if v.a<0.0{atomicAdd(&sums[0],1u);}
  if any((bitcast<vec4u>(v)&vec4u(0x7f800000u))==vec4u(0x7f800000u)){atomicAdd(&sums[1],1u);}
  if any(v.rgb>vec3f(0.0)){atomicAdd(&sums[2],1u);}
 }
 workgroupBarrier();if lid<3u{atomicAdd(&counts[lid],atomicLoad(&sums[lid]));}
}`;
          pipeline=await device.createComputePipelineAsync({label:"GV local validity diagnostic",layout:"auto",compute:{module:device.createShaderModule({code}),entryPoint:"main"}});
          globalThis.__coreGvLocalValidityPipeline=pipeline;
        }
        const counter=device.createBuffer({size:12,usage:GPUBufferUsage.STORAGE|GPUBufferUsage.COPY_SRC|GPUBufferUsage.COPY_DST});
        const staging=device.createBuffer({size:12,usage:GPUBufferUsage.COPY_DST|GPUBufferUsage.MAP_READ});
        try{
          const read=device.createCommandEncoder();read.clearBuffer(counter);
          const pass=read.beginComputePass();pass.setPipeline(pipeline);
          pass.setBindGroup(0,device.createBindGroup({layout:pipeline.getBindGroupLayout(0),entries:[{binding:0,resource:localTexture.createView()},{binding:1,resource:{buffer:counter}}]}));
          pass.dispatchWorkgroups(Math.ceil(localTexture.width/8),Math.ceil(localTexture.height/8));pass.end();
          read.copyBufferToBuffer(counter,0,staging,0,12);device.queue.submit([read.finish()]);
          await staging.mapAsync(GPUMapMode.READ);const words=new Uint32Array(staging.getMappedRange());
          local={pending:words[0],nonfinite:words[1],positive:words[2],width:localTexture.width,height:localTexture.height};staging.unmap();
        }finally{counter.destroy();staging.destroy();}
      }
      let localPages=null;
      if(gvLocal){
        const source=localVsm.resources.getBuffer("requestedBits"),n=localVsm.lastDemandWordCount*4,device=renderer.device;
        if(n<=0||n>source.size)throw Error("actual LocalVSM current request word domain unavailable");
        const staging=device.createBuffer({size:n,usage:GPUBufferUsage.COPY_DST|GPUBufferUsage.MAP_READ});
        try{const read=device.createCommandEncoder();read.copyBufferToBuffer(source,0,staging,0,n);device.queue.submit([read.finish()]);await staging.mapAsync(GPUMapMode.READ);localPages=Array.from(new Uint32Array(staging.getMappedRange()));staging.unmap();}
        finally{staging.destroy();}
      }
      return {witness,width:a.width,height:a.height,projection:projection?Array.from(projection):null,pending,localDemand,local,localPages,raw:btoa(binary)};
    } finally {tmp.unmap();tmp.destroy();}
  }
  if (variable) {
    await step(-1, false);
    await renderer.waitForPendingPipelines();
  }
  if (event === "work-cycle") {
    const responseWindow = 36;
    const staticHistory = 8;
    for (let index = 0; index < responseWindow + staticHistory; index++) await step(0, false);
  }
  // Hard pre-record rule: actual current world AND screen owner encoded,
  // old anonymous routes absent, no asynchronous pipeline replacement.
  // This is preparation, not another natural timing window.
  const candidateTailPreflight=[];
  if(candidateProbe==="current"){
    const deadline=performance.now()+60000;let stable=0;
    for(;;){
      let pre=canonicalOwners();
      const owesRead=(q)=>[q.actualWorld,q.actualScreen].some(r=>r.dispatched&&r.profile.qualificationRequested&&!r.qualification);
      if(owesRead(pre)){
        await renderer.device.queue.onSubmittedWorkDone();const readDeadline=performance.now()+3000;
        while(owesRead(pre)&&performance.now()<readDeadline){await new Promise(r=>setTimeout(r,10));pre=canonicalOwners();}
        if(owesRead(pre))throw Error("actual current source qualification readback missing: no timing "+JSON.stringify(pre));
      }
      if(pre.pipelines.failed||pre.actualWorld.profile?.cardOwnerFailed||pre.actualScreen.profile?.cardOwnerFailed)throw Error("canonical owner PSO failed during preparation "+JSON.stringify(pre));
      const ownersActive=pre.ready;
      if(ownersActive&&candidateTailPreflight.length<2){
        // Exactly one same-current production frame with the original
        // source field enabled, and the real before/after survivor counts.
        const owner=renderer._defaultViewState.secondaryTransport,device=renderer.device;owner.sourceExactQualificationDetailsEnabled=true;
        // In this same untimed qualification frame, copy the real local-prefix
        // counters before its scratch can be reused. The callback intentionally
        // disables pass coalescing only for this diagnostic invocation.
        const oldEncode=owner.encode,ownEncode=Object.prototype.hasOwnProperty.call(owner,"encode"),prefixReads=[];
        owner.encode=function(command,input,...rest){
          if(input.consumerDomain!=="glass")return oldEncode.call(this,command,input,...rest);
          return oldEncode.call(this,command,{...input,diagnosticLocalRoute:(cmd,x)=>{
            if(!x.localDebt)return;
            const read=device.createBuffer({size:64,usage:GPUBufferUsage.COPY_DST|GPUBufferUsage.MAP_READ});
            cmd.copyBufferToBuffer(x.localDebt,0,read,0,64);
            const row={read,depth:x.depth,aborted:false};prefixReads.push(row);cmd.onAborted.addOne(()=>{row.aborted=true;read.destroy();});
          }},...rest);
        };
        const prefixProof={encodedSlices:0,actualPaths:0,physicalEvents:0,sourceDebts:0,multiInterfaceEvents:0};
        let observed;
        try{
          observed=await step(0,false);await device.queue.onSubmittedWorkDone();
          for(const row of prefixReads){if(row.aborted)continue;await row.read.mapAsync(GPUMapMode.READ);
            const v=new Uint32Array(row.read.getMappedRange());prefixProof.encodedSlices++;prefixProof.actualPaths+=v[13];prefixProof.physicalEvents+=v[12];prefixProof.sourceDebts+=v[7];row.read.unmap();}
          prefixProof.multiInterfaceEvents=prefixProof.physicalEvents-prefixProof.actualPaths;
        }finally{
          owner.sourceExactQualificationDetailsEnabled=false;if(ownEncode)owner.encode=oldEncode;else delete owner.encode;
          for(const row of prefixReads)if(!row.aborted)row.read.destroy();
        }
        const expected=observed.transport.canonicalOwners.command;
        const until=performance.now()+3000;
        while(performance.now()<until&&["world","screen"].some(d=>owner.sourceExactQualificationCounters?.get(d)?.commandId!==expected||!owner.sourceExactQualificationCounters?.get(d)?.detail))await new Promise(r=>setTimeout(r,10));
        const actual={...canonicalOwners(),actualLocalPrefix:prefixProof};
        candidateTailPreflight.push(actual);
        if(!prefixProof.actualPaths||!prefixProof.physicalEvents)throw Error("actual multi-interface local prefix produced no event; no timing "+JSON.stringify(actual));
        // Both actual ordinary products and original source proof must
        // exist. A real remaining complex tail is evidence, not a reason
        // to retime, reseed, or silently replace an unknown sample.
        const validOrdinary=[actual.actualWorld,actual.actualScreen].every(r=>{
          const c=r.qualification,d=c?.detail;
          return d&&c.overflow===0&&c.footprintPending===0&&d.ordinaryResidualPending===0&&d.nonfinitePending===0&&d.unsupportedRawSource===0;
        });
        if(!actual.ready||!validOrdinary)throw Error("actual ordinary source owner or proof incomplete; no timing "+JSON.stringify(actual));
        if(candidateTailPreflight.length===2)break;
        continue;
      }
      if(pre.ready){if(++stable===2)break;}else stable=0;
      if(performance.now()>deadline)throw Error("canonical ordinary owners unavailable: no timing "+JSON.stringify(pre));
      await step(0,false);await renderer.device.queue.onSubmittedWorkDone();
    }
  }
  const observations = [];
  const capture = bridge.invoke("perf", "capture", { frames, warmup: 0, includeDocument: true, timeoutMs: timeout,
    conditions: { scene: host.id, camera: pose, residency: "observed", thermal: "uncontrolled" } });
  const runtime = renderer.devtools;
  while (runtime.captureState !== "recording") {
    const stopped = await Promise.race([capture.then(() => true), new Promise(resolve => setTimeout(() => resolve(false), 5))]);
    if (stopped) throw new Error("capture stopped before recording");
  }
  await renderer.device.queue.onSubmittedWorkDone();
  const activeClockBefore =
    (coreGv || coreTransport) && typeof globalThis.__eeSampleActiveGpuClock === "function"
      ? await globalThis.__eeSampleActiveGpuClock()
      : null;
  for (let index = 0; index < frames; index++){
    if(candidateProbe==="current"&&!canonicalOwners().ready)throw Error("canonical ordinary owner changed; no timing claim "+JSON.stringify(canonicalOwners()));
    const observation=await step(index,true);observations.push(observation);
    if(candidateProbe==="current"&&!observation.transport?.canonicalOwners?.ready)throw Error("canonical ordinary owner changed during recording; no timing claim "+JSON.stringify(observation.transport?.canonicalOwners));
  }
  await renderer.device.queue.onSubmittedWorkDone();
  if(candidateProbe==="current"){
    const until=performance.now()+3000;let final=canonicalOwners();
    while(performance.now()<until&&[final.actualWorld,final.actualScreen].some(r=>r.dispatched&&r.profile.qualificationRequested&&!r.qualification)){await new Promise(r=>setTimeout(r,10));final=canonicalOwners();}
    observations.at(-1).transport.canonicalOwners=final;
    if(!final.ready)throw Error("actual canonical owner changed after timed window "+JSON.stringify(final));
  }
  const activeClockAfter =
    (coreGv || coreTransport) && typeof globalThis.__eeSampleActiveGpuClock === "function"
      ? await globalThis.__eeSampleActiveGpuClock()
      : null;
  const report = await capture;
  // Candidate only: copy actual final ordinary counter banks after the timing
  // window. If the final frame was the independent pilot, obtain just ONE
  // separate current adaptive frame, never include it in ordinary timing.
  let candidatePostFrame=null;
  if(candidateProbe==="current"){
    const collect=async(witness,extraFrame)=>{
      const state=renderer._defaultViewState,device=renderer.device;
      // Post-window actual source occupancy/readiness from the existing bank.
      // The layout is passed from the same compiled production ABI, not a
      // second persistent counter owner or per-frame timing instrumentation.
      const field=renderer.globalIlluminationOracleWorldState(bridge.scene)?.surfaceCache?.lookupResources;
      let atlasCoverage=null;
      if(atlasLayout&&field?.geometry&&field?.keys){
        const {capacity,slots,rowWords,mapWords,magic}=atlasLayout;
        const coverageCode=`
@group(0) @binding(0) var<storage,read> geometry:array<u32>;
@group(0) @binding(1) var<storage,read> keys:array<u32>;
@group(0) @binding(2) var<storage,read_write> counts:array<atomic<u32>>;
const CAP=${capacity}u;const ATLAS=${slots}u;const WORDS=${rowWords}u;const MAP=${mapWords}u;
@compute @workgroup_size(64) fn main(@builtin(global_invocation_id) id:vec3u){
 if id.x>=CAP/32u||arrayLength(&geometry)<16u||arrayLength(&keys)<CAP+CAP/32u{return;}
 let h=arrayLength(&geometry)-16u;if geometry[h]!=${magic}u||geometry[h+1u]!=CAP||(geometry[h+15u]&16u)==0u{return;}
 if id.x==0u{atomicStore(&counts[20],geometry[h+3u]);atomicStore(&counts[21],geometry[h+14u]);atomicStore(&counts[22],geometry[h+2u]);atomicStore(&counts[23],1u);}
 let fieldBase=h-MAP-CAP*WORDS;var bits=keys[CAP+id.x];
 while bits!=0u{let k=firstTrailingBit(bits);bits&=bits-1u;let slot=id.x*32u+k;let b=fieldBase+slot*WORDS;
  atomicAdd(&counts[0],1u);if slot>=ATLAS{atomicAdd(&counts[1],1u);continue;}
  atomicAdd(&counts[2],1u);let tier=(geometry[(CAP+slot)*4u+3u]>>3u)&7u;if tier<5u{atomicAdd(&counts[14u+tier],1u);}
  if keys[slot]==1u{atomicAdd(&counts[3],1u);continue;}
  let f=geometry[b+1u];if (f&8u)==0u||geometry[CAP*9u+slot*7u]!=geometry[h+2u]{atomicAdd(&counts[4],1u);continue;}
  atomicAdd(&counts[5],1u);if geometry[b+25u]!=geometry[h+14u]{atomicAdd(&counts[6],1u);continue;}
  let stamp=geometry[b];let owned=(f&(2u|16384u))==(2u|16384u)&&stamp>0u&&stamp<=geometry[h+3u]+1u&&geometry[b+11u]>0u;
  if owned{if (f&65536u)!=0u{atomicAdd(&counts[19],1u);}else{atomicAdd(&counts[7],1u);if ((geometry[b+27u]>>8u)&255u)>=2u{atomicAdd(&counts[8],1u);}else{atomicAdd(&counts[9],1u);}}}
  let d=geometry[b+28u];if (f&(64u|128u|1024u))==(64u|128u|1024u)&&d>0u&&d<=geometry[h+3u]+1u{atomicAdd(&counts[10],1u);if (f&2048u)==0u{atomicAdd(&counts[11],1u);}}
  if (f&1u)!=0u{atomicAdd(&counts[12],1u);}if (f&4u)!=0u{atomicAdd(&counts[13],1u);}
 }
}`;
        const p=await device.createComputePipelineAsync({label:"Untimed actual coarse atlas occupancy",layout:"auto",compute:{module:device.createShaderModule({code:coverageCode}),entryPoint:"main"}});
        const out=device.createBuffer({size:96,usage:GPUBufferUsage.STORAGE|GPUBufferUsage.COPY_SRC}),read=device.createBuffer({size:96,usage:GPUBufferUsage.COPY_DST|GPUBufferUsage.MAP_READ});
        try{const c=device.createCommandEncoder(),pass=c.beginComputePass();pass.setPipeline(p);pass.setBindGroup(0,device.createBindGroup({layout:p.getBindGroupLayout(0),entries:[field.geometry,field.keys,out].map((buffer,binding)=>({binding,resource:{buffer}}))}));pass.dispatchWorkgroups(Math.ceil(capacity/32/64));pass.end();c.copyBufferToBuffer(out,0,read,0,96);device.queue.submit([c.finish()]);await read.mapAsync(GPUMapMode.READ);const v=Array.from(new Uint32Array(read.getMappedRange()));read.unmap();
          atlasCoverage=Object.fromEntries(["active","preciseActive","atlasActive","claiming","noCurrentSource","sourceSupport","wrongEpoch","independentIndirect","matureIndirect","coldIndirect","directReady","nonRasterDirect","fullRow","legacyOutgoing","lod0","lod1","lod2","lod3","lod4","dirtyPredictorOnly","frame","epoch","lease","layoutVerified"].map((k,i)=>[k,v[i]]));
        }finally{out.destroy();read.destroy();}
      }
      const r=state?.reflection?.lastOpticalPendingBuffer,g=state?.solidGlassRefraction?.lastOpticalPendingEvidence;
      const parts=[];
      if(r?.buffer?.size>=406*4)parts.push({key:"reflection392to405",buffer:r.buffer,offset:392*4,size:14*4});
      if(r?.buffer?.size>=409*4)parts.push({key:"reflectionBroad406to408",buffer:r.buffer,offset:406*4,size:3*4});
      const giScreen=renderer.globalIlluminationOracleWorldState(bridge.scene)?.screenProbes?.oracleViewResources();
      if(giScreen?.counters?.size>=16)parts.push({key:"giBroadWorldQueue",buffer:giScreen.counters,offset:0,size:16});
      if(g?.buffer?.size>=20)parts.push({key:"glassPending",buffer:g.buffer,offset:0,size:20});
      if(g?.countBuffer?.size>=16)parts.push({key:"glassCurrentReceiverCounts",buffer:g.countBuffer,offset:0,size:16});
      if(g?.rasterRouteBuffer?.size>=16)parts.push({key:"glassRasterRouting",buffer:g.rasterRouteBuffer,offset:0,size:16});
      const bytes=parts.reduce((n,x)=>n+x.size,0),banks={};
      if(bytes>0){const staging=device.createBuffer({size:bytes,usage:GPUBufferUsage.COPY_DST|GPUBufferUsage.MAP_READ});try{
        const enc=device.createCommandEncoder({label:"post-window actual transport source counters"});let at=0;
        for(const row of parts){enc.copyBufferToBuffer(row.buffer,row.offset,staging,at,row.size);at+=row.size;}
        device.queue.submit([enc.finish()]);await staging.mapAsync(GPUMapMode.READ);const words=new Uint32Array(staging.getMappedRange());at=0;
        for(const row of parts){banks[row.key]=Array.from(words.slice(at/4,(at+row.size)/4));at+=row.size;}staging.unmap();
      }finally{staging.destroy();}}
      const memory=renderer.memoryEvidence();const giDemand=Array.from(state?.secondaryTransport?.sourceExactDemandFeedback?.values()??[]);const selection=banks.giBroadWorldQueue;
      const giScreenSelection=selection?{world:selection[0],screenCandidates:selection[1],originalWorld:selection[2],attempted:selection[3]&0x7fffffff,sparse:!!(selection[3]>>>31),supported:Math.max(0,selection[1]-Math.max(0,selection[0]-selection[2]))}:null;
      // Only the already present untimed extra frame: actual pre-temporal
      // samples, original world rays and canonical source identities. Do not
      // manufacture a same-ray screen/world counterfactual from different rays.
      let rawScreenRoutes=null;
      const probes=renderer.globalIlluminationOracleWorldState(bridge.scene)?.screenProbes;
      if(extraFrame&&giScreen&&giScreenSelection&&probes){
        const pv=probes.views.values().next().value,facts=pv?.sourcePrimaryScratch?.facts;
        const modeFlags=new Uint32Array(probes.paramsData)[15];const k=giScreenSelection;
        if(facts&&k.world<=giScreen.maxRays&&k.screenCandidates<=giScreen.maxRays){
          const buffers=[{b:giScreen.sortedMissQueue,offset:0,size:k.world*32},{b:giScreen.hitQueue,offset:giScreen.hitQueue.size-k.screenCandidates*32,size:k.screenCandidates*32},{b:giScreen.raySamples,offset:0,size:giScreen.raySamples.size},{b:giScreen.rayDirs,offset:0,size:giScreen.rayDirs.size},{b:facts,offset:0,size:k.world*80},{b:giScreen.cwbvhHits,offset:0,size:k.world*32}];
          let bytes=0;for(const r of buffers){r.at=bytes;bytes+=r.size;}
          const read=device.createBuffer({size:bytes,usage:GPUBufferUsage.COPY_DST|GPUBufferUsage.MAP_READ});
          try{const enc=device.createCommandEncoder({label:"Untimed actual GI raw source/visibility routes"});for(const r of buffers)if(r.size)enc.copyBufferToBuffer(r.b,r.offset,read,r.at,r.size);device.queue.submit([enc.finish()]);await read.mapAsync(GPUMapMode.READ);
            const raw=read.getMappedRange(),v=buffers.map(r=>new Uint32Array(raw,r.at,r.size/4)),f32=buffers.map(r=>new Float32Array(raw,r.at,r.size/4));
            const [world,screen,samples,dirs,fact,hit]=v,seen=new Set();
            const routes=Object.fromEntries(["adaptiveBypass","screenMiss","screenCandidateRejected","brickOrOtherDirect","acceptedScreen"].map(name=>[name,{actual:0,knownRaw:0,unknownRaw:0,worldSurface:0,worldEscape:0,worldUnresolved:0,nearSurface:0,examples:[],nearExamples:[]} ]));
            const known=i=>((samples[i*2+1]>>>16)&0x8000)===0;
            const finish=(route,i,record,near=false)=>{const r=routes[route];r.actual++;if(known(i))r.knownRaw++;else r.unknownRaw++;if(r.examples.length<3)r.examples.push(record);if(near&&r.nearExamples.length<4)r.nearExamples.push(record);};
            let duplicateWorld=0,invalidWorld=0;
            for(let j=0;j<k.world;j++){const w=j*8,at=j*20,i=world[w+3];if(i>=giScreen.maxRays){invalidWorld++;continue;}if(seen.has(i))duplicateWorld++;seen.add(i);
              const direct=world[w+7]===0;const brick=(modeFlags&8388608)!==0&&i%giScreen.spp===0;
              const route=j>=k.originalWorld?"screenCandidateRejected":direct?(k.sparse&&!brick?"adaptiveBypass":"brickOrOtherDirect"):"screenMiss";
              const row=routes[route],status=fact[at],distance=f32[4][at+8],near=status===1&&distance>0&&distance<.2;
              if(status===1)row.worldSurface++;else if(status===0)row.worldEscape++;else row.worldUnresolved++;if(near)row.nearSurface++;
              finish(route,i,{rayIndex:i,rayOrigin:Array.from(f32[0].subarray(w,w+3)),rayDirection:Array.from(f32[0].subarray(w+4,w+7)),missWord:world[w+7],sourceIdentity:Array.from(fact.subarray(at,at+4)),sourceGeometry:Array.from(fact.subarray(at+4,at+8)),closestDistance:distance,frontFace:f32[4][at+11],actualFinalHitInfo:Array.from(hit.subarray(w,w+4)),actualFinalHitTag:hit[w+7],rawSample:Array.from(samples.subarray(i*2,i*2+2)),rayCellAndWeight:dirs[i]},near);
            }
            for(let j=0;j<k.screenCandidates;j++){const at=j*8,i=screen[at+3];if(i>=giScreen.maxRays||seen.has(i))continue;finish("acceptedScreen",i,{rayIndex:i,screenPoint:Array.from(f32[1].subarray(at,at+3)),rayDirection:Array.from(f32[1].subarray(at+4,at+7)),currentSourcePixel:screen[at+7],rawSample:Array.from(samples.subarray(i*2,i*2+2)),rayCellAndWeight:dirs[i]});}
            const sha=Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256",raw)),x=>x.toString(16).padStart(2,"0")).join("");
            rawScreenRoutes={rawPreTemporalSha256:sha,bytes,modeFlags,duplicateWorld,invalidWorld,routes,acceptedScreenAvoidedActualWorldQueries:routes.acceptedScreen.actual,actualAcceptedScreenEqualCount:routes.acceptedScreen.actual===k.supported,comparison:"different current rays; no same-ray screen/world visibility or radiance equivalence claim"};
            read.unmap();
          }finally{if(read.mapState==="mapped")read.unmap();read.destroy();}
        }
      }
      return {extraFrame,view:witness.view,rendererIndex:witness.rendererIndex,transport:witness.transport,banks,giScreenSelection,rawScreenRoutes,giDemand,atlasCoverage,glassFields:{receiverCounts:["fresh","actual","overflow","reused"],pending:["unfinished","completedFresh","continuation","reuseReceipt","provisional"]},reflectionFields:["worldRequests",null,null,null,"pending", "tailDebt","retainedOverflow","retained", "provisionalIncident","legacyCamera", "suppressed","reconstructed","fallbackRequested","eligibleStrata"],memory:{allocatedBytes:memory.allocatedBytes,retiringBytes:memory.retiringBytes,vramGovernor:memory.vramGovernor}};
    };
    candidatePostFrame=await collect(observations.at(-1),false);
    // Same one existing untimed post-window diagnostic frame also retains
    // raw physical image evidence. No taps or readback in the eight timed frames.
    const qualityTap=await bridge.invoke("visual","set_capture_taps",{taps:["physical.composite"]});
    if(!qualityTap.armed)throw Error("current physical image tap not armed after ordinary timing");
    if(candidatePostFrame.transport?.reflection?.adaptiveStratumActive!==true){
      // Capture the actual indirect world frontier only in the ONE already
      // untimed extra frame. No sorting, diagnostic shader or readback enters
      // the ordinary timing window. Count source bins and original warp bins,
      // including selected-world lanes after the true Glass local interface.
      const state=renderer._defaultViewState,device=renderer.device,owner=state.secondaryTransport;
      const code=/*wgsl*/`
struct Ray{originNear:vec4f,directionFar:vec4f,rules:vec4u}
@group(0) @binding(0) var<uniform> actual:vec4u;
@group(0) @binding(1) var<storage,read> rays:array<Ray>;
@group(0) @binding(2) var<storage,read> selected:array<u32>;
@group(0) @binding(3) var<storage,read> map:array<u32>;
@group(0) @binding(4) var<storage,read> outgoing:array<vec4f>;
@group(0) @binding(5) var<uniform> next:vec4u;
@group(0) @binding(6) var<storage,read_write> result:array<atomic<u32>>;
@group(0) @binding(7) var<uniform> cfg:vec4u;
var<workgroup> hist:array<atomic<u32>,64>;var<workgroup> masks:array<atomic<u32>,4>;var<workgroup> octs:array<atomic<u32>,2>;
@compute @workgroup_size(64) fn main(@builtin(global_invocation_id) id:vec3u,@builtin(local_invocation_index) lid:u32){
 atomicStore(&hist[lid],0u);if lid<4u{atomicStore(&masks[lid],0u);}if lid<2u{atomicStore(&octs[lid],0u);}workgroupBarrier();
 if id.x<actual.w{
   let i=select(id.x,selected[id.x+16u],cfg.x!=0u);
   atomicAdd(&result[65],1u);
   if i<arrayLength(&rays){
     let ray=rays[i];let d=ray.directionFar.xyz;let p=ray.originNear.xyz;
     if all(abs(d)<=vec3f(1.0001))&&dot(d,d)>=.99&&all(abs(p)<vec3f(1.0e8)){
       let oct=select(0u,1u,d.x<0.0)|select(0u,2u,d.y<0.0)|select(0u,4u,d.z<0.0);
       let q=vec3u(vec3i(floor(p*.25))&vec3i(1));let bin=(oct<<3u)|q.x|(q.y<<1u)|(q.z<<2u);
       atomicAdd(&hist[bin],1u);atomicOr(&masks[(lid>>5u)*2u+(bin>>5u)],1u<<(bin&31u));atomicOr(&octs[lid>>5u],1u<<oct);
     }else{atomicAdd(&result[64],1u);}
     let path=select(i,map[i]&0x7fffffffu,cfg.y!=0u);
     if path<arrayLength(&outgoing){let w=outgoing[path].w;
       if w==3.0{atomicAdd(&result[73],1u);}else if w==2.0{atomicAdd(&result[74],1u);}else{atomicAdd(&result[75],1u);}}
   }else{atomicAdd(&result[64],1u);}
 }
 workgroupBarrier();let n=atomicLoad(&hist[lid]);if n>0u{atomicAdd(&result[lid],n);}
 if lid<2u{
   let a=atomicLoad(&masks[lid*2u]);let b=atomicLoad(&masks[lid*2u+1u]);let k=countOneBits(a)+countOneBits(b);
   if k>0u{atomicAdd(&result[66],k);atomicAdd(&result[67],1u);atomicMax(&result[68],k);atomicAdd(&result[76],countOneBits(atomicLoad(&octs[lid])));}
 }
 if lid==0u{
   let k=countOneBits(atomicLoad(&masks[0])|atomicLoad(&masks[2]))+countOneBits(atomicLoad(&masks[1])|atomicLoad(&masks[3]));
   if k>0u{atomicAdd(&result[69],k);atomicAdd(&result[70],1u);atomicMax(&result[71],k);}
   if id.x==0u{atomicStore(&result[72],next.w);}
 }
}`;
      const pipeline=await device.createComputePipelineAsync({label:"Actual world frontier distribution, untimed",layout:"auto",compute:{module:device.createShaderModule({code}),entryPoint:"main"}});
      const original=owner.encode,own=Object.prototype.hasOwnProperty.call(owner,"encode"),rows=[],localRouteRows=[];let batch=0;
      owner.encode=function(command,input,...rest){
        const b=batch++,product=input.consumerDomain??"source";
        return original.call(this,command,{...input,diagnosticLocalRoute:(cmd,x)=>{
          const read=device.createBuffer({size:x.localDebt?192:128,usage:GPUBufferUsage.COPY_DST|GPUBufferUsage.MAP_READ});
          cmd.copyBufferToBuffer(x.world,0,read,0,64);cmd.copyBufferToBuffer(x.material,0,read,64,48);cmd.copyBufferToBuffer(x.actual,0,read,112,16);if(x.localDebt)cmd.copyBufferToBuffer(x.localDebt,0,read,128,64);
          const row={product,batch:b,depth:x.depth,command:cmd.id,read,prefix:!!x.localDebt,aborted:false};localRouteRows.push(row);cmd.onAborted.addOne(()=>{row.aborted=true;read.destroy();});
        },diagnosticCensus:(cmd,x)=>{
          const world=x.broadRoute??x.args,selected=x.broadRoute!==undefined;
          const result=device.createBuffer({size:80*4,usage:GPUBufferUsage.STORAGE|GPUBufferUsage.COPY_SRC}),cfg=device.createBuffer({size:16,usage:GPUBufferUsage.UNIFORM|GPUBufferUsage.COPY_DST}),read=device.createBuffer({size:80*4,usage:GPUBufferUsage.COPY_DST|GPUBufferUsage.MAP_READ});
          device.queue.writeBuffer(cfg,0,Uint32Array.of(Number(selected),Number(x.map!==null),0,0));
          const buffers=[world,x.rays,x.broadRoute??x.args,x.map??x.paths,x.outgoing,x.nextArgs,result,cfg];
          const pass=cmd.beginComputePass({label:"Untimed actual world frontier bins"},400);pass.setPipeline(pipeline);
          pass.setBindGroup(0,device.createBindGroup({layout:pipeline.getBindGroupLayout(0),entries:buffers.map((buffer,binding)=>({binding,resource:{buffer,...([0,5,7].includes(binding)?{size:16}:{})}}))}));
          pass.dispatchWorkgroupsIndirect(world,16);pass.end();cmd.copyBufferToBuffer(result,0,read,0,80*4);
          const row={product,batch:b,depth:x.depth,frame:input.frameIndex,command:cmd.id,selectedWorld:selected,capacity:x.count,result,cfg,read,aborted:false};rows.push(row);
          cmd.onAborted.addOne(()=>{row.aborted=true;result.destroy();cfg.destroy();read.destroy();});
        }},...rest);
      };
      // Observe GI raw canonical endpoint routing immediately before its one
      // remaining exact owner, only during this untimed extra frame. The
      // actual published optical tag, not a guessed material family, is read.
      const eonCode=`@group(0) @binding(0) var<storage,read> facts:array<u32>;
 @group(0) @binding(1) var<storage,read> hits:array<u32>;
 @group(0) @binding(2) var<storage,read> counts:array<u32>;
 @group(0) @binding(3) var<storage,read> optics:array<u32>;
 @group(0) @binding(4) var<storage,read_write> result:array<atomic<u32>>;
 @compute @workgroup_size(64) fn main(@builtin(global_invocation_id) id:vec3u){let i=id.x;let f=i*20u;let h=i*8u;if i>=counts[0]||f+19u>=arrayLength(&facts)||h+7u>=arrayLength(&hits){return;}
 atomicAdd(&result[0],1u);if facts[f]!=1u||(facts[f+17u]&0x80000000u)==0u{return;}atomicAdd(&result[1],1u);
 let m=facts[f+2u];if m>=arrayLength(&optics)/12u||optics[m*12u+5u]!=0x454f4e31u{return;}atomicAdd(&result[2],1u);
 let t=hits[h+7u];if t==0x4649454cu||t==0x46494545u{atomicAdd(&result[3],1u);}else if t==0x46534451u{atomicAdd(&result[4],1u);}else if t==0x46534d52u{atomicAdd(&result[5],1u);}else if t==0x46454f4eu{atomicAdd(&result[6],1u);}else{atomicAdd(&result[7],1u);}
 }`;
      const eonPipe=await device.createComputePipelineAsync({label:"Actual GI before exact, untimed",layout:"auto",compute:{module:device.createShaderModule({code:eonCode}),entryPoint:"main"}});
      const eonRows=[],sourceHooks=[];
      const sourceCensus=(command,d,context)=>{if(!d.primaryFacts||!context.worldQuery.shadowOpticsBuffer)return;const result=device.createBuffer({size:36,usage:GPUBufferUsage.STORAGE|GPUBufferUsage.COPY_SRC}),read=device.createBuffer({size:36,usage:GPUBufferUsage.COPY_DST|GPUBufferUsage.MAP_READ});
        const pass=command.beginComputePass({label:"Untimed GI canonical source family routing"},400);pass.setPipeline(eonPipe);pass.setBindGroup(0,device.createBindGroup({layout:eonPipe.getBindGroupLayout(0),entries:[d.primaryFacts,d.hits,d.counts,context.worldQuery.shadowOpticsBuffer,result].map((buffer,binding)=>({binding,resource:{buffer}}))}));pass.dispatchWorkgroupsIndirect(d.dispatch,0);pass.end();command.copyBufferToBuffer(result,0,read,0,36);
        const row={domain:d.domain,command:command.id,result,read,aborted:false};eonRows.push(row);command.onAborted.addOne(()=>{row.aborted=true;result.destroy();read.destroy();});};
      for(const name of ["encodeGiSourceExact","encodeGiSourceExactBatch"]){const original=owner[name],own=Object.prototype.hasOwnProperty.call(owner,name);sourceHooks.push([name,original,own]);owner[name]=function(command,domain,context,...rest){for(const d of Array.isArray(domain)?domain:[domain])sourceCensus(command,d,context);return original.call(this,command,domain,context,...rest);};}
      // The actual exact adapter's private source map is valid inside the
      // leaf encode only; another range/domain can immediately reuse it.
      // Read it in the already-untimed frame, not in ordinary timed frames.
      const exactFallback=owner.sourceExactFallback,nativeRows=[];
      const nativeCode=`
struct Item{point:vec3f,index:u32,direction:vec3f,flags:u32}
@group(0) @binding(0) var<uniform> args:vec4u;
@group(0) @binding(1) var<storage,read> ids:array<vec4u>;
@group(0) @binding(2) var<storage,read> rays:array<Item>;
@group(0) @binding(3) var<storage,read> counts:array<u32>;
@group(0) @binding(4) var<uniform> mode:vec4u;
@group(0) @binding(5) var<storage,read_write> out:array<atomic<u32>>;
@compute @workgroup_size(32) fn main(@builtin(global_invocation_id) id:vec3u){
 if id.x>=args.w||id.x>=arrayLength(&ids){return;}atomicAdd(&out[4],1u);
 let k=ids[id.x].x&0x7fffffffu;if k>=counts[0]||k>=arrayLength(&rays){atomicAdd(&out[5],1u);return;}
 let ray=rays[k];let brick=(mode.x&8388608u)!=0u&&ray.index%max(1u,mode.y)==0u;
 let route=select(select(1u,select(3u,0u,(counts[3]&0x80000000u)!=0u&&!brick),ray.flags==0u),2u,k>=counts[2]);
 atomicAdd(&out[route],1u);
}`;
      const nativePipe=await device.createComputePipelineAsync({label:"Untimed GI exact source paid route",layout:"auto",compute:{module:device.createShaderModule({code:nativeCode}),entryPoint:"main"}});
      const fallbackOriginal=exactFallback?.encode,fallbackOwn=exactFallback&&Object.prototype.hasOwnProperty.call(exactFallback,"encode");let fallbackSerial=0;
      if(exactFallback&&fallbackOriginal)exactFallback.encode=function(command,domain,context,transport,batch,range){
        const serial=++fallbackSerial;const answer=fallbackOriginal.call(this,command,domain,context,transport,batch,range);
        if(answer&&serial===fallbackSerial&&domain.domain==="screen"&&!batch&&this.owner){
          const p=renderer.globalIlluminationOracleWorldState(bridge.scene)?.screenProbes,resources=p?.oracleViewResources();
          if(resources){const mode=new Uint32Array(p.paramsData)[15];const cfg=device.createBuffer({size:16,usage:GPUBufferUsage.UNIFORM|GPUBufferUsage.COPY_DST}),result=device.createBuffer({size:32,usage:GPUBufferUsage.STORAGE|GPUBufferUsage.COPY_SRC}),read=device.createBuffer({size:32,usage:GPUBufferUsage.COPY_DST|GPUBufferUsage.MAP_READ});device.queue.writeBuffer(cfg,0,Uint32Array.of(mode,resources.spp,0,0));
            const bind=[this.owner.args,this.owner.map,domain.rays,domain.counts,cfg,result];const pass=command.beginComputePass({label:"Untimed actual GI exact source paid by selection"},400);pass.setPipeline(nativePipe);pass.setBindGroup(0,device.createBindGroup({layout:nativePipe.getBindGroupLayout(0),entries:bind.map((buffer,binding)=>({binding,resource:{buffer,...(binding===0?{size:16}:{})}}))}));pass.dispatchWorkgroupsIndirect(this.owner.args,0);pass.end();command.copyBufferToBuffer(result,0,read,0,32);
            const row={command:command.id,range:range??null,result,cfg,read,aborted:false};nativeRows.push(row);command.onAborted.addOne(()=>{row.aborted=true;result.destroy();cfg.destroy();read.destroy();});
          }
        }return answer;
      };
      let extra,frontiers=[],eonRouting=[],localRoutes=[],nativeRouting=[];
      try{extra=await step(frames,false);await device.queue.onSubmittedWorkDone();
        for(const row of nativeRows){if(row.aborted)continue;await row.read.mapAsync(GPUMapMode.READ);const v=Array.from(new Uint32Array(row.read.getMappedRange()));row.read.unmap();nativeRouting.push({command:row.command,range:row.range,adaptiveBypass:v[0],screenMiss:v[1],screenCandidateRejected:v[2],brickOrOtherDirect:v[3],actualExactSourceMap:v[4],invalid:v[5]});}
        for(const row of eonRows){if(row.aborted)continue;await row.read.mapAsync(GPUMapMode.READ);const v=Array.from(new Uint32Array(row.read.getMappedRange()));row.read.unmap();eonRouting.push({domain:row.domain,command:row.command,canonicalLanes:v[0],actualSurfaceFacts:v[1],actualEonSources:v[2],fieldOutgoing:v[3],coldSourceDemand:v[4],exactResidual:v[5],unresolvedMarker:v[6],other:v[7]});}
        for(const row of localRouteRows){if(row.aborted)continue;await row.read.mapAsync(GPUMapMode.READ);const v=Array.from(new Uint32Array(row.read.getMappedRange()));row.read.unmap();localRoutes.push({product:row.product,batch:row.batch,depth:row.depth,command:row.command,actual:v[31],worldResidual:v[3],nativeResidual:v[19],localGeometry:row.prefix?v[44]:v[13],localSolidEvents:row.prefix?v[44]:v[12],...(row.prefix?{localPrefixPaths:v[45],localSourceDebts:v[39],multiInterfacePrefix:true}:{})});}
        for(const row of rows){if(row.aborted)continue;await row.read.mapAsync(GPUMapMode.READ);const v=Array.from(new Uint32Array(row.read.getMappedRange()));row.read.unmap();
          const {product,batch,depth,frame,command,selectedWorld,capacity}=row;
          frontiers.push({product,batch,depth,frame,command,selectedWorld,capacity,bins:v.slice(0,64),invalid:v[64],actual:v[65],warpBinSum:v[66],warps:v[67],warpBinMax:v[68],groupBinSum:v[69],groups:v[70],groupBinMax:v[71],survivors:v[72],fieldComplete:v[73],exactComplete:v[74],pendingOrContinued:v[75],warpOctantSum:v[76]});
        }
      }finally{if(exactFallback&&fallbackOriginal){if(fallbackOwn)exactFallback.encode=fallbackOriginal;else delete exactFallback.encode;}for(const r of nativeRows)if(!r.aborted){r.result.destroy();r.cfg.destroy();r.read.destroy();}if(own)owner.encode=original;else delete owner.encode;for(const [name,original,own] of sourceHooks){if(own)owner[name]=original;else delete owner[name];}for(const r of rows)if(!r.aborted){r.result.destroy();r.cfg.destroy();r.read.destroy();}for(const r of eonRows)if(!r.aborted){r.result.destroy();r.read.destroy();}for(const r of localRouteRows)if(!r.aborted)r.read.destroy();}
      candidatePostFrame={...await collect(extra,true),ordinaryFinal:candidatePostFrame,untimedActualWorldFrontiers:frontiers,untimedActualEonSourceRouting:eonRouting,untimedActualLocalOpticalRoutes:localRoutes,untimedActualScreenExactPaid:nativeRouting,qualityTapArmed:true};
    }else{
      const extra=await step(frames,false);await renderer.device.queue.onSubmittedWorkDone();
      candidatePostFrame={...await collect(extra,true),ordinaryFinal:candidatePostFrame,qualityTapArmed:true};
    }
    // Instrumented post-window work may request a different PSO. Allow a
    // bounded asynchronous settlement without any new renders; a genuine
    // unresolved/failed pipeline must still stay RED in the existing gate.
    const settleDeadline=performance.now()+3000;
    let post=renderer.pipelinePreparationEvidence();
    while(!post.failed&&(post.active||post.queued)&&performance.now()<settleDeadline){await new Promise(r=>setTimeout(r,20));post=renderer.pipelinePreparationEvidence();}
  }
  await finishGvProofs();
  const { document, timestampResolution, state, reasons } = report;
  const { queued, active, failed } = renderer.pipelinePreparationEvidence();
  return { observations, frames: document.frames.map(({ key, context, timings, outcome, finalization, incompleteReasons }) =>
    ({ key, context, timings, outcome, finalization, incompleteReasons })), catalog: document.catalogs.scopes,
    device: renderer.adapter_info, features: [...renderer.device.features].sort(), timestampResolution, state, reasons,
    pending: { queued, active, failed }, bootstrap: renderer.sceneUsesBootstrapShading(bridge.scene), mode,
    ...(activeClockBefore && activeClockAfter ? { activeClock: { before: activeClockBefore, after: activeClockAfter } } : {}),
    ...(event === "core-baseline" ? { fullDocument:document } : {}),...(candidatePostFrame?{candidatePostFrame}:{}) ,...(candidateTailPreflight.length?{candidateTailPreflight,candidateQualification:"CURRENT_OWNER_DIAGNOSTIC_NOT_C_OR_P"}:{}) };
}

// The new baseline needs actual physical pixels and producer/consumer context, not
// just timings. This separate diagnostic replay is deliberately outside the two
// ordinary timing windows; it is never used as a performance sample.
async function coreBaselineDiagnostics(session, directory, options) {
  const marks = new Map([[7,"static"],[23,"moving"],[31,"stopped"]]);
  const evidence = [];
  mkdirSync(directory,{recursive:true});
  async function step(index,cut=false) {
    return session.page.evaluate(async({index,cut})=>{
      const bridge=globalThis.__EENGINE_ECP__, renderer=bridge.renderer, host=globalThis.eengineSceneHost;
      const preset=(await import("/modules/hello-standard/scene.ts")).HELLO_STANDARD_VIEWS.atrium;
      host.apply({position:preset.position,target:preset.target,fov:preset.fovDegrees,animT:(Math.max(0,Math.min(16,index-7))+1)/60},cut);
      const result=await bridge.invoke("session","step",{count:1,dt:1/60});
      if(result.advanced!==1) throw Error("baseline diagnostic step deferred");
      const witness=host.evidence(); if(!witness)throw Error("baseline frame not consumed");
      return witness;
    },{index,cut});
  }
  await step(-1,true);
  for(let i=0;i<8;i++) await step(0);
  for(let i=0;i<32;i++){
    const phase=marks.get(i);
    if(!phase){await step(i);continue;}
    const tap=await session.ecp("visual","set_capture_taps",{taps:["physical.composite","present.input"]});
    if(!tap.armed)throw Error("baseline physical capture not armed");
    try {
      const witness=await step(i);
      const state=await session.page.evaluate(()=>{
        const b=globalThis.__EENGINE_ECP__,r=b.renderer,s=b.scene;
        const p=r.inspectAuditProducts(),w=r.globalIlluminationOracleWorldState(s);
        return {view:p?.frameIndex,init:r.initializationEvidence(s),submission:r.frameSubmissionEvidence(),
          geometry:r.geometryStreamingEvidence(s),gpuWorld:r.gpuRenderWorldEvidence(),gi:r.globalIlluminationEvidence(s),
          temporal:r.temporalHistoryEvidence(),memory:r.memoryEvidence(),governor:r.graphics.vram_governor.evidence(),
          nativeSettings:{effects:[r.globalIlluminationSettings,r.ambientOcclusionSettings,r.screenSpaceReflectionsSettings],
          shadow:r.shadowVisibilityEnabled},worldQualification:w?{sdfReady:w.worldSdf?.ready,cacheReady:w.surfaceCache?.ready,screenReady:w.screenProbes?.ready,inlineReady:w.generation?.query?.shadowInlineReady}:null};
      });
      if(state.view!==witness.viewFrame)throw Error("mixed baseline diagnostics view");
      const channels=[];
      for(const name of ["physical_composite","post_translucency_hdr",...(phase==="moving"?["instance_id","depth_linear"]:[])]){
        const res=await session.ecp("visual","capture_aov_float",{channels:[name],float32:false});
        const {channels:planes,...meta}=res,c=planes?.[name];
        if(!c?.available) {channels.push({name,available:false,reason:c?.reason??"unavailable"});continue;}
        const {dataBase64,...info}=c;
        if(meta.viewFrame!==witness.viewFrame || !dataBase64)throw Error("mixed/raw baseline channel "+name);
        const identity=name==="physical_composite"||name==="post_translucency_hdr"?signalIdentity(name,{...info,meta}):null;
        const bytes=Buffer.from(dataBase64,"base64");
        const out=join(directory,phase+"-"+name+".bin");writeFileSync(out,bytes);
        channels.push({name,available:true,file:out,bytes:bytes.length,sha256:digest(bytes),identity,info,meta});
      }
      const memory=await session.ecp("perf","audit_memory");
      const row={phase,index:i,witness,state,channels,memory};
      evidence.push(row);
      writeFileSync(join(directory,phase+".json"),JSON.stringify(row));
    }finally{
      const off=await session.ecp("visual","clear_capture_taps");
      if(off.armed||off.stagingBytes!==0)throw Error("baseline taps retained");
    }
  }
  return {kind:"diagnostics-not-ordinary",evidence};
}

function coreGvQualified(row, value) {
  const g = row?.gv, w = g?.world, q = w?.support;
  return g?.requested === (value === 1) && g?.active === (value === 1) &&
    w?.ready === true && w?.inlineReady === true && w?.epochsConsistent === true &&
    g?.actualGeometryResolved===true && w?.wind === false && w?.alpha === false &&
    q?.unrepresentedAssetCount === 0 && q?.unmatchedInstanceCount === 0 &&
    q?.pendingInstanceCount === 0 && (!g.productWork||g.productWork.fullRefresh===(value===0)) &&
    (!g.localPageRoute||(g.localPageRoute.requested===(value===1)&&g.localPageRoute.active===(value===1)&&g.localPageRoute.words>0));
}

async function coreGvRawDiagnostics(session, directory, options) {
  mkdirSync(directory,{recursive:true});
  const evidence=[], arrays=[];
  for (const [index,value] of [0,0,1].entries()) {
    const {raw,...row}=await session.page.evaluate(recordPage,{...options,value,gvProbe:"raw"});
    const bytes=Buffer.from(raw,"base64"), file=join(directory,`phase23-${index}-${value}.bin`);
    writeFileSync(file,bytes);arrays.push(bytes);
    evidence.push({...row,value,file,bytes:bytes.length,sha256:digest(bytes),qualified:coreGvQualified(row.witness,value)});
  }
  const compare=(a,b)=>{if(a.length!==b.length)return null;let differingWords=0;for(let i=0;i<a.length;i+=4)if(a.readUInt32LE(i)!==b.readUInt32LE(i))differingWords++;return {words:a.length/4,differingWords};};
  const identity=e=>JSON.stringify({size:[e.width,e.height],sample:e.witness.sample,camera:e.witness.camera,phase:e.witness.gv.samplePhase,projection:e.projection});
  const samePhase=evidence.every(e=>e.projection!==null&&identity(e)===identity(evidence[0]));
  const aa=compare(arrays[0],arrays[1]), ab=compare(arrays[0],arrays[2]);
  const localQualified=evidence.every(e=>!e.localDemand||(e.local&&e.local.pending===0&&e.local.nonfinite===0&&e.local.positive>0));
  const localPagesExact=options["gv-local"]!=="1"||Boolean(evidence[0].localPages?.some(x=>x!==0)&&evidence.every(e=>JSON.stringify(e.localPages)===JSON.stringify(evidence[0].localPages)));
  const status=samePhase&&localQualified&&localPagesExact&&evidence.every(e=>e.qualified&&e.pending===0)&&aa?.differingWords===0&&ab?.differingWords===0?"PASS":"RED";
  return {kind:"same-phase raw diagnostics, not ordinary samples",status,samePhase,localQualified,localPagesExact,aa,ab,evidence};
}

function coreGvNet(legs) {
  const samples=l=>({frameSamplesMs:l.frames.map(f=>f.commandMs)});
  const arms=(offset)=>({A1:samples(legs[offset]),B1:samples(legs[offset+1]),B2:samples(legs[offset+2]),A2:samples(legs[offset+3])});
  const mean=x=>x.reduce((a,b)=>a+b,0)/x.length;
  const nullArms=arms(0), activeArms=arms(4);
  const mn=a=>mean(a.frameSamplesMs);
  const nullResidualMs=Math.abs((mn(nullArms.B1)+mn(nullArms.B2)-mn(nullArms.A1)-mn(nullArms.A2))/2);
  const nullResult=abbaNetWin(nullArms), candidate=abbaNetWin(activeArms,{nullResidualMs});
  const directionMeans=[mn(activeArms.B1)-mn(activeArms.A1),mn(activeArms.B2)-mn(activeArms.A2)];
  const timingIssues=legs.map((l,i)=>({leg:i,reason:timingInvalidReason(l)})).filter(x=>x.reason!==null);
  const spanClockIssue=clockInvalidReason({samples:legs.flatMap(l=>[l.clock.before,l.clock.after])});
  return {nullResidualMs,nullResult,candidate,directionMeans,timingIssues,spanClockIssue,
    status:candidate.status==="PASS"&&candidate.upperMs<0&&directionMeans.every(v=>v<0)&&timingIssues.length===0&&!spanClockIssue?"PASS":"UNCOVERED"};
}

function coreTransportQualified(row,value,density=false){
  const r=row?.transport,d=r?.direct,f=r?.reflection,w=r?.world,q=w?.support,t=r?.shared;
  const effValue = r?.coherent ? 1 : value;
  const productCheck = evaluateTransportProductQualification(row);
  if (!productCheck.valid) return false;
  const hybrid=d?.hybrid===true&&d?.allStoch===false&&d?.detProducer===true;
  const allStochastic=d?.hybrid===false&&d?.allStoch===true&&d?.detProducer===false;
  return r?.value===value&&d?.active===true&&(hybrid||allStochastic)&&d.requestedOld===(effValue===0)&&
    Number.isSafeInteger(d.commandId)&&d.commandId===w?.commandId&&d.frameIndex===r.phase&&
    d.demandWords===Math.ceil(d.width*d.height/32)&&d.demandOffsetBytes>=0&&d.bufferSize>=d.demandOffsetBytes+4*d.demandWords&&
    f!=null&&f.gbufFrameIndex===r.surfaceFrame&&f.encodedChunks>0&&f.unresolvedChunks===0&&
    t!=null&&t.commandId===d.commandId&&t.mode===(effValue===1?"actual-count":"admitted-capacity")&&t.chunks>0&&
    r.alpha!==null&&r.alpha.commandId===d.commandId&&r.alpha.traceCalls>0&&
    (r.coverageFanout??[]).every(c=>c.commandId===d.commandId&&c.fanoutCalls<=c.coverageCalls&&c.avoidedDispatches===4*c.fanoutCalls&&(effValue===1||c.fanoutCalls===0))&&(effValue===1||r.alpha.coverageClearSkips===0)&&r.alpha.skippedCalls===(effValue===1?r.alpha.qualifiedCalls:0)&&r.alpha.maskCalls===r.alpha.traceCalls-r.alpha.skippedCalls&&
    (!r.glassRequired||r.glass?.commandId===d.commandId)&&
    (!density||(r.receiver!==null&&r.receiver.dense===(effValue===1)))&&
    w?.ready===true&&w.inlineReady===true&&w.epochsConsistent===true&&q?.unrepresentedAssetCount===0&&q.unmatchedInstanceCount===0&&q.pendingInstanceCount===0;
}

// Gate B is deliberately narrower than the full Transport acceptance route.
// It proves only the opaque direct/GI producer-to-consumer closure. Reflection,
// alpha, glass and media remain out of scope until their dedicated slices.
function coreOpaqueTransportQualified(row, value, density=false) {
  const r = row?.transport, d = r?.direct, w = r?.world, q = w?.support, t = r?.shared;
  const hybrid = d?.hybrid === true && d?.allStoch === false && d?.detProducer === true;
  const allStochastic = d?.hybrid === false && d?.allStoch === true && d?.detProducer === false;
  return r?.value === value && d?.active === true && (hybrid || allStochastic) &&
    d.requestedOld === (value === 0) && Number.isSafeInteger(d.commandId) &&
    d.commandId === w?.commandId && d.frameIndex === r.phase &&
    d.demandWords === Math.ceil(d.width * d.height / 32) && d.demandOffsetBytes >= 0 &&
    d.bufferSize >= d.demandOffsetBytes + 4 * d.demandWords && t != null &&
    t.commandId === d.commandId && t.mode === (value === 1 ? "actual-count" : "admitted-capacity") &&
    t.chunks > 0 && w?.ready === true && w.inlineReady === true &&
    w.epochsConsistent === true && q?.unrepresentedAssetCount === 0 &&
    q.unmatchedInstanceCount === 0 && q.pendingInstanceCount === 0 &&
    (!density || r.receiver !== null);
}

// Gate D1 adds the actual reflection/alpha closure while keeping glass,
// medium and transparent continuation for their later dedicated slices.
function coreReflectionTransportQualified(row, value, density=false) {
  const r = row?.transport, d = r?.direct, f = r?.reflection, w = r?.world, q = w?.support, t = r?.shared;
  const hybrid = d?.hybrid === true && d?.allStoch === false && d?.detProducer === true;
  const allStochastic = d?.hybrid === false && d?.allStoch === true && d?.detProducer === false;
  return r?.value === value && d?.active === true && (hybrid || allStochastic) &&
    d.requestedOld === (value === 0) && Number.isSafeInteger(d.commandId) &&
    d.commandId === w?.commandId && d.frameIndex === r.phase &&
    d.demandWords === Math.ceil(d.width * d.height / 32) && d.demandOffsetBytes >= 0 &&
    d.bufferSize >= d.demandOffsetBytes + 4 * d.demandWords && f != null &&
    f.gbufFrameIndex === r.surfaceFrame && f.encodedChunks > 0 && f.unresolvedChunks === 0 &&
    t != null && t.commandId === d.commandId && t.mode === (value === 1 ? "actual-count" : "admitted-capacity") &&
    t.chunks > 0 && r.alpha !== null && r.alpha.commandId === d.commandId && r.alpha.traceCalls > 0 &&
    (r.coverageFanout ?? []).every(c => c.commandId === d.commandId && c.fanoutCalls <= c.coverageCalls &&
      c.avoidedDispatches === 4 * c.fanoutCalls && (value === 1 || c.fanoutCalls === 0)) &&
    (value === 1 || r.alpha.coverageClearSkips === 0) &&
    r.alpha.skippedCalls === (value === 1 ? r.alpha.qualifiedCalls : 0) &&
    r.alpha.maskCalls === r.alpha.traceCalls - r.alpha.skippedCalls &&
    (!density || (r.receiver !== null && r.receiver.dense === (value === 1))) &&
    w?.ready === true && w.inlineReady === true && w.epochsConsistent === true &&
    q?.unrepresentedAssetCount === 0 && q.unmatchedInstanceCount === 0 && q.pendingInstanceCount === 0;
}
function transportDemandQualified(d,counts){
  return d?.allStoch===true&&d.hybrid===false&&d.detProducer===false?counts.positive===0&&counts.zero===counts.total:
    d?.allStoch===false&&d.hybrid===true&&d.detProducer===true&&counts.positive>0;
}
function transportDemandCounts(words,width,height){
  let positive=0,emptyGroups=0,mixedGroups=0,fullGroups=0;
  for(let by=0;by<height;by+=16)for(let bx=0;bx<width;bx+=16){
    let demand=0,total=0;
    for(let y=by;y<Math.min(height,by+16);y++)for(let x=bx;x<Math.min(width,bx+16);x++){
      const i=y*width+x;total++;demand+=(words[i>>>5]>>>(i&31))&1;
    }
    positive+=demand;if(demand===0)emptyGroups++;else if(demand===total)fullGroups++;else mixedGroups++;
  }
  return {positive,zero:width*height-positive,emptyGroups,mixedGroups,fullGroups,total:width*height};
}
function sameTransportMotion(a,b){
  return a.frames.every((f,i)=>{
    const g=b.frames[i];
    return ["hybrid","allStoch","detProducer"].every(k=>f.observed.transport.direct[k]===g.observed.transport.direct[k])&&f.observed.transport.phase===g.observed.transport.phase&&JSON.stringify(f.observed.lighting)===JSON.stringify(g.observed.lighting)&&JSON.stringify(f.observed.effects)===JSON.stringify(g.observed.effects);
  });
}
function transportUnion(leg,frame,match){
  const names=new Map(leg.catalog.map(c=>[c.id,c.name]));
  const spans=frame.rows.filter(r=>r.status==="available"&&r.rawStartNs!==null&&r.rawEndNs!==null&&match(names.get(r.id)??"")).map(r=>[BigInt(r.rawStartNs),BigInt(r.rawEndNs)]).sort((a,b)=>a[0]<b[0]?-1:a[0]>b[0]?1:0);
  let start=null,end=null,sum=0n;
  for(const [a,b] of spans){if(start===null){start=a;end=b;}else if(a>end){sum+=end-start;start=a;end=b;}else if(b>end)end=b;}
  if(start!==null)sum+=end-start;return Number(sum)/1e6;
}
export function classifyTransportComparisonLegs(legs) {
  if (!Array.isArray(legs) || legs.length === 0) {
    return "INVALID";
  }
  const effectiveValues = legs.map((leg) => {
    const firstTransport = leg?.frames?.[0]?.observed?.transport;
    if (firstTransport?.coherent === true) {
      return 1;
    }
    return leg?.value;
  });
  const first = effectiveValues[0];
  if (effectiveValues.every((v) => v === first)) {
    return "AA_NOISE_BASELINE";
  }
  return "AB_PAIRED_COMPARISON";
}

export function coreTransportNet(legs){
  const comparisonKind = classifyTransportComparisonLegs(legs);
  const full=coreGvNet(legs),domains={
    direct:n=>["MegaLights/","Opaque deferred/local","Opaque deferred/ReSTIR","Opaque directional/","LocalLightWorkGenerator/"].some(p=>n.startsWith(p)),
    gi:n=>["GI/","Opaque deferred/GI","Opaque deferred/VBAO"].some(p=>n.startsWith(p)),
    reflection:n=>n.startsWith("HybridReflectionsRuntime/Refl"),
    media:n=>["Fog/","FogView/","Volumetric","Transparency/","Caustics/","Camera joint transmission","SharedShadowVolume/","EnvironmentResolve","Environment/Sky-Only"].some(p=>n.startsWith(p)),
    shared:n=>n.startsWith("Shared secondary/")
  };
  const measure=match=>coreGvNet(legs.map(l=>({...l,frames:l.frames.map(f=>({...f,commandMs:transportUnion(l,f,match)}))})));
  const frameUncoveredMs = (f) =>
    typeof f.uncoveredMs === "number" && Number.isFinite(f.uncoveredMs)
      ? f.uncoveredMs
      : Math.max(0, (f.commandMs ?? 0) - (f.unionMs ?? 0));
  const uncovered = coreGvNet(
    legs.map((l) => ({
      ...l,
      frames: l.frames.map((f) => ({ ...f, commandMs: frameUncoveredMs(f) }))
    }))
  );
  const product=measure(n=>Object.values(domains).some(test=>test(n)));
  const productPlusUncovered = coreGvNet(
    legs.map((l) => ({
      ...l,
      frames: l.frames.map((f) => ({
        ...f,
        commandMs: transportUnion(l, f, (n) => Object.values(domains).some((test) => test(n))) + frameUncoveredMs(f)
      }))
    }))
  );
  const breakdown=Object.fromEntries(Object.entries(domains).map(([name,test])=>[name,{
    ...measure(test),activeScopes:[...new Set(legs.flatMap(l=>l.frames.flatMap(f=>f.rows.filter(r=>r.status==="available"&&test(l.catalog.find(c=>c.id===r.id)?.name??"")).map(r=>r.id))))].sort((a,b)=>a-b)
  }]));
  if (comparisonKind === "AA_NOISE_BASELINE") {
    return {
      comparisonKind,
      full,
      product,
      uncovered,
      productPlusUncovered,
      breakdown,
      status: "AA_NOISE_BASELINE_ONLY",
      note: "Repeated runs of the identical configuration serve solely as A/A stability and noise baseline; never eligible as A1/B architectural net-win proof."
    };
  }
  return {
    comparisonKind,
    full,
    product,
    uncovered,
    productPlusUncovered,
    breakdown,
    status: full.status === "PASS" && (product.status === "PASS" || productPlusUncovered.status === "PASS") ? "PASS" : "UNCOVERED",
    note: "Exact union of actual domain GPU timestamp intervals plus uncovered non-pass encoder work (e.g. clearBuffer), no summed overlapping scope gains. Necessary physical repair common to both legs."
  };
}
async function coreTransportRaw(session,directory,options){
  mkdirSync(directory,{recursive:true});
  const rows=[];
  const isCoherentAaOnly = options["transport-baseline"] === "coherent";
  const rawSequence = isCoherentAaOnly ? [1, 1, 1] : [0, 0, 1];
  for(const [index,value] of rawSequence.entries()){
    const r=await session.page.evaluate(recordPage,{...options,value,transportProbe:"raw"});
    const row={...r,value,qualified:coreTransportQualified(r.witness,value,options.transportDensity),channels:[]};
    const channels=["local_direct","sssr_raw","indirect_diffuse","linear_hdr"];
    const out=await session.ecp("visual","capture_aov_float",{channels,float32:true,includeBinary:true});
    for(const channel of channels){
      const c=out.channels?.[channel];
      if(!c?.available){row.channels.push({channel,available:false,reason:c?.reason??"unavailable"});continue;}
      const {dataBase64,...info}=c; if(!dataBase64||out.viewFrame!==r.witness.view)throw Error("transport raw mixed frame "+channel);
      const data=Buffer.from(dataBase64,"base64"),file=join(directory,`${index}-${value}-${channel}.bin`);writeFileSync(file,data);
      row.channels.push({channel,available:true,file,bytes:data.length,sha256:digest(data),info});
    }
    rows.push(row);writeFileSync(join(directory,`${index}-${value}.json`),JSON.stringify(row));
  }
  const identity=r=>JSON.stringify({sample:r.witness.sample,camera:r.witness.camera,phase:r.witness.transport.phase});
  const samePhase=rows.every(r=>identity(r)===identity(rows[0]));
  const exact=samePhase&&rows.every(r=>r.qualified&&JSON.stringify(r.words)===JSON.stringify(rows[0].words));
  const d=rows[0].witness.transport.direct,counts=transportDemandCounts(rows[0].words,d.width,d.height);
  const channelStats={};for(const name of ["local_direct","sssr_raw","indirect_diffuse","linear_hdr"]){
    const records=rows.map(r=>r.channels.find(c=>c.channel===name));
    if(records.some(r=>!r?.available))continue;
    const arrays=records.map(r=>{const b=readFileSync(r.file);return new Float32Array(b.buffer,b.byteOffset,b.length/4);});
    const compare=(a,b)=>{let n=0,max=0,sum=0,invalid=0;for(let i=0;i<a.length;i++){if(!Number.isFinite(a[i])||!Number.isFinite(b[i])){invalid++;continue;}const e=Math.abs(a[i]-b[i]);if(e!==0)n++;max=Math.max(max,e);sum+=e;}return {count:a.length,different:n,invalid,max,meanAbsolute:sum/a.length};};
    channelStats[name] = isCoherentAaOnly
      ? { aa: compare(arrays[0], arrays[1]), aaRepeat: compare(arrays[0], arrays[2]) }
      : { aa: compare(arrays[0], arrays[1]), ab: compare(arrays[0], arrays[2]) };
  }
  const receiverEvidence=rows.map(r=>({value:r.value,counts:r.receiverCounts,admission:r.witness.transport.receiver}));
  const opticalResolved=rows.every(r=>r.opticalPending===0&&r.glassPending===0);
  const finiteProducts=["local_direct","sssr_raw","indirect_diffuse","linear_hdr"].every((k) => {
    const stat = channelStats[k];
    if (!stat) return false;
    const secondLeg = isCoherentAaOnly ? stat.aaRepeat : stat.ab;
    return stat.aa.invalid === 0 && secondLeg.invalid === 0;
  });
  const receiverExact=!options.transportDensity||receiverEvidence.every(r=>r.counts&&r.counts[0]===r.counts[1]+r.counts[2]&&r.counts[1]<=r.counts[3]&&(r.value===0?r.counts[2]>0:r.counts[2]===0))&&receiverEvidence.every(r=>r.counts[0]===receiverEvidence[0].counts[0]);
  const demandQualified=rows.every(r=>{const x=r.witness.transport.direct;return transportDemandQualified(x,transportDemandCounts(r.words,x.width,x.height))&&["hybrid","allStoch","detProducer"].every(k=>x[k]===d[k]);});
  const passStatus = isCoherentAaOnly ? "AA_DEMAND_BITWISE_OBSERVED" : "DEMAND_BITWISE_OBSERVED";
  return {
    comparisonKind: isCoherentAaOnly ? "AA_STABILITY_ONLY" : "AB_PAIRED_RAW",
    demandQualified,
    status: exact && demandQualified && receiverExact && opticalResolved && finiteProducts ? passStatus : "RED",
    samePhase,
    counts,
    receiverEvidence,
    receiverExact,
    opticalResolved,
    finiteProducts,
    rows,
    channelStats,
    note: "Natural raw same-frame optical qualification and finite complete products. A/A and A/B stochastic differences retained; exact same-input direct/compact/receiver controls separately required. Never promote mean similarity to equality."
  };
}

// Diagnostic only. Read each committed view before advancing the paused scene.
// Optical completion remains separate from admission and from ordinary timing.
async function transportReadiness(session, options, report) {
  const capBytes = Number(options["transport-readiness-bytes"]);
  const rows = [];
  report.readiness = { slice: "A", capBytes, rows, status: "BLOCKED", timing: null };
  let previous;
  for (const transportProbe of ["preflight", "next", "next"]) {
    const frame = await session.page.evaluate(recordPage, { ...options, value: 1, transportProbe });
    const { witness, words, ...pending } = frame;
    const direct = witness.transport.direct;
    const counts = transportDemandCounts(words, direct.width, direct.height);
    const state = await session.page.evaluate(async () => {
      const { renderer, scene } = globalThis.__EENGINE_ECP__;
      const world = renderer.worldStates.get(scene).worldQuery.currentSnapshot;
      const view = renderer._defaultViewState;
      if (!world.command.wasSubmitted) throw Error("unsubmitted world command");
      await world.command.gpuDone;
      const accounting = renderer.graphics.resource_accounting;
      return {
        commandId: world.command.id, lease: world.epochs.leaseSerial, gpuDone: true,
        route: view.reflection.lastCurrentSharedRouteEvidence,
        admission: view.secondaryTransport.lastReflectionAdmissionEvidence,
        device: renderer.adapter_info, governor: renderer.graphics.vram_governor.evidence(),
        reservedBytes: renderer.graphics.vram_governor.transportReservedBytes,
        retiredBytes: accounting.currentRetiredBytes, owners: accounting.snapshot().owners
      };
    });
    const grid = verifyInput(await session.page.evaluate(rendererInput), options.scale, previous);
    const row = { witness, counts, ...pending, state, grid };
    rows.push(row);
    if (grid.viewFrame !== witness.view || (previous && grid.viewFrame !== previous.viewFrame + 1)) {
      throw Error("transport readiness mixed or non-consecutive view");
    }
    previous = grid;
    const { linear_hdr: hdr } = await captureChannels(session, ["linear_hdr"]);
    if (!hdr.available || hdr.meta.viewFrame !== witness.view || hdr.stride < 3 ||
        hdr.width !== grid.output[0] || hdr.height !== grid.output[1] || !hdr.data.every(Number.isFinite)) {
      throw Error("transport readiness missing, mixed or invalid linear HDR");
    }
    const raw = Buffer.from(hdr.data.buffer, hdr.data.byteOffset, hdr.data.byteLength);
    row.hdr = { width: hdr.width, height: hdr.height, stride: hdr.stride, sha256: digest(raw) };
    const route = state.route;
    row.admitted = coreTransportQualified(witness, 1) && transportDemandQualified(direct, counts) &&
      state.commandId === direct.commandId && state.admission?.commandId === direct.commandId &&
      state.admission.lease === state.lease && state.admission.reason === "ready" &&
      route?.gbufFrameIndex === witness.transport.surfaceFrame && route.sharedProfileReady === true &&
      route.sharedPrerequisitesReady && route.currentShadowIdentity && route.currentMaterialIdentity &&
      route.routeCwbvh && (!route.needsMaterialFeedback || route.feedbackReady) &&
      state.governor.budgetBytes === capBytes && state.governor.peakBytes <= capBytes;
    row.opticalResolved = pending.opticalPending === 0 && pending.glassPending === 0 &&
      pending.reflectionTailDebt === 0 && pending.reflectionRetained?.overflow === 0;
  }
  if (session.consoleErrors.length || JSON.stringify(sourceIdentity(REPO_ROOT)) !== JSON.stringify(report.implementation)) {
    throw Error("transport readiness source changed or browser errors");
  }
  report.readiness.status = rows.every(row => row.admitted) ? "CURRENT_VIEWS_CAPTURED" : "BLOCKED";
}

async function preparePage(session, options, report) {
  const { page } = session;
  const query = new URLSearchParams({ ecp: "1", view: options.pose, renderScale: String(options.scale) });
  const physicalBudget=options["transport-budget-bytes"]??options["transport-readiness-bytes"];
  if(physicalBudget)query.set("transportBudgetBytes",physicalBudget);
  if(options["transport-readiness-bytes"]||options["transport-candidate-probe"]){
    // Capture the actual validation message even when initialization fails
    // before the demo installs its bridge. This is read-only diagnostic data.
    await page.addInitScript(() => {
      const request = GPUAdapter.prototype.requestDevice;
      GPUAdapter.prototype.requestDevice = async function (...args) {
        const device = await request.apply(this, args);
        device.addEventListener("uncapturederror", event => {
          (globalThis.transportErrors ??= []).push(event.error.message);
        });
        return device;
      };
    });
  }
  if (options.event === "pan-stop" || options.event === "coat") query.set("fixedExposure", "1");
  if (options.mode === "counts") await page.addInitScript(installDispatchProbe, { target: options.scope, mode: "counts" });
  let route = "/modules/hello-standard/index.html";
  if (options.pose === "original") {
    const url = new URL(options.page, session.origin);
    route = url.pathname;
    query.set("scene", options.scene);
    query.set("view", heroEvents[options.scene].camera);
    query.set("fixedExposure", "1");
  }
  await page.goto(session.origin + route + "?" + query, { waitUntil: "domcontentloaded", timeout: options.timeout });
  const began = Date.now();
  report.wait = [];
  for (;;) {
    const status = await page.evaluate(() => {
      const bridge = globalThis.__EENGINE_ECP__;
      const renderer = bridge?.renderer;
      const phase = document.getElementById("phase")?.textContent;
      if (!renderer || !globalThis.eengineSceneHost) return { phase, frame: 0,gpuErrors:globalThis.transportErrors??[] };
      const { queued, active, failed, activeLabel } = renderer.pipelinePreparationEvidence();
      const bootstrap = renderer.sceneUsesBootstrapShading(bridge.scene);
      const gi = renderer.globalIlluminationEvidence(bridge.scene);
      const live = renderer.globalIlluminationOracleWorldState(bridge.scene);
      const owners = live && { sdf: live.worldSdf?.ready??null, pages: gi.worldSdf?.tilesComposed, rows: gi.worldSdf?.directoryRows,
        compileError: gi.worldSdf?.compileError, materials: Boolean(live.materials), cache: live.surfaceCache?.ready,
        probes: live.screenProbes?.ready, inline: live.generation.query.shadowInlineReady,
        steps: gi.worldUpdates, screenCount: gi.screens };
      const requested = renderer.globalIlluminationSettings.enabled;
      const q=renderer.worldStates.get(bridge.scene)?.worldQuery?.currentSnapshot;
      const ready = renderer.frame_count >= 15 && !bootstrap && !queued && !active && (!requested || (gi?.worldReady === true && owners?.screenCount > 0 && owners.steps > 0));
      const state=renderer._defaultViewState;
      const sourcePublication=q?{ready:q.ready,reason:q.unreadyReason,qualificationFailure:q.qualificationFailure,commandId:q.command?.id,epochs:q.epochs}:null;
      const sharedAdmission=state?.secondaryTransport?.lastReflectionAdmissionEvidence??null;
      const demo = globalThis.blenderDemo?.report?.();
      const gpuErrors = [...(demo?.gpuErrors??[]),...(globalThis.transportErrors??[])];
      const demoFailure = demo?.failure ?? null;
      return { ready, phase, owners, frame: renderer.frame_count, bootstrap, queued, active, failed, activeLabel,
        requested, world: gi?.worldReady ?? null, backlog: gi?.buildBacklog, capacityFailure: gi?.capacityFailure, generation: gi?.leaseGeneration,sourcePublication,sharedAdmission,
        ...(gpuErrors.length ? { gpuErrors } : {}), ...(demoFailure ? { demoFailure } : {}) };
    });
    report.lastWait = status;
    const elapsed = Date.now() - began;
    if (elapsed >= report.wait.length * 5000) report.wait.push({ elapsed, ...status });
    if (session.consoleErrors.length || status.failed || status.capacityFailure || status.gpuErrors?.length || status.demoFailure) throw new Error("page preparation failed: " + JSON.stringify(status));
    if (status.ready) break;
    if(options["transport-candidate-probe"]&&report.wait.length>=6){
      const recent=report.wait.slice(-6);
      const first=recent[0],last=recent.at(-1);
      if(last.elapsed-first.elapsed>=24000&&recent.every(x=>x.queued===0&&x.active===0&&x.requested&&x.world===false&&x.sourcePublication?.reason==="stale-epoch"&&x.backlog===first.backlog&&x.owners?.steps===first.owners?.steps&&x.owners?.pages===first.owners?.pages))throw Error("current actual geometry/source publication made no progress across six settled samples: "+JSON.stringify(last));
    }
    if (status.owners?.compileError) throw new Error("GI compilation failure: " + status.owners.compileError);
    if (elapsed >= (options.event==="core-gv"?Math.min(90000,options.timeout):options.timeout)) throw new Error("page preparation timeout");
    await page.waitForTimeout(250);
  }
}

async function recordLeg(session, options, mode, value, leg, candidateRawDir=null) {
  const { page } = session;
  if (options.event === "pan-stop") leg.timingAfterDisarm = "static-atrium";
  if (mode === "split") await page.evaluate(installDispatchProbe, { target: options.scope, mode });
  let atlasLayout=null;
  if(options["transport-candidate-probe"]==="current"){
    // Same source-verified test build as the L1 GPU fixture, never guess the
    // private atlas layout from a previous raw receipt.
    const abi=await import("../../engine/.test-dist/shaders/gi/gi_current_lighting_field.js");
    const surface=await import("../../engine/.test-dist/shaders/gi/gi_surface_attachment.js");
    atlasLayout={capacity:abi.GI_CURRENT_LIGHTING_FIELD_CAPACITY,slots:surface.GI_COARSE_SURFACE_ATLAS.slots,rowWords:abi.GI_CURRENT_LIGHTING_FIELD_WORDS,mapWords:abi.GI_CLF_SPATIAL_BYTES/4,magic:abi.GI_CURRENT_LIGHTING_FIELD_MAGIC};
  }
  const result = await page.evaluate(recordPage, { ...options, mode, value, atlasLayout });
  if (mode === "split") await page.evaluate(() => globalThis.shortProbe.uninstall());
  const { observations, frames, catalog, activeClock, ...detail } = result;
  if (activeClock?.before && activeClock?.after) {
    leg.clock = activeClock;
  }
  const input = verifyInput(await page.evaluate(rendererInput), options.scale);
  const { viewFrame, configHash, ...grid } = input;
  if (options.variable && grid.effects[options.variable] !== Boolean(value)) throw new Error("variable not consumed");
  Object.assign(leg, detail, { expected: options.frames, viewFrame, configHash, catalog: catalog.filter(scope => scope.domain === "gpu"),
    condition: { scene: options.scene, input: options.inputHash ?? null, pose: options.pose, event: options.event, seed: options.seed, reference: options.reference ?? null,
      device: result.device, features: result.features, browser: session.chromeVersion, grid, samples: observations.map(({ sample, camera }) => ({ sample, camera })) },
    frames: frames.map(frame => shortFrame(catalog, frame, observations.find(row => row.rendererIndex === frame.context.rendererFrameIndex), mode, options.scope)) });
  if(candidateRawDir&&result.candidatePostFrame?.qualityTapArmed){
    const expectedView=result.candidatePostFrame.view,channels=[];
    mkdirSync(candidateRawDir,{recursive:true});
    leg.rawCandidate={kind:"same untimed current diagnostic frame; no physical quality or P equivalence claim",view:expectedView,channels};
    try{
      for(const name of ["physical_composite","sssr_raw","indirect_diffuse","instance_id"]){
        try{
          const res=await session.ecp("visual","capture_aov_float",{channels:[name],float32:false});
          const {channels:planes,...meta}=res,c=planes?.[name];
          if(!c?.available){channels.push({name,available:false,reason:c?.reason??"unavailable"});continue;}
          const {dataBase64,...info}=c;
          if(meta.viewFrame!==expectedView||!dataBase64)throw Error("mixed or missing current raw channel");
          const identity=name==="physical_composite"?signalIdentity(name,{...info,meta}):null;
          const bytes=Buffer.from(dataBase64,"base64"),file=join(candidateRawDir,name+".bin");
          writeFileSync(file,bytes);channels.push({name,available:true,file,bytes:bytes.length,sha256:digest(bytes),identity,info,meta});
        }catch(error){channels.push({name,available:false,reason:String(error.message)});}
      }
      try{const path=join(candidateRawDir,"current.png");await page.screenshot({path});leg.rawCandidate.screenshot=path;}
      catch(error){leg.rawCandidate.screenshotError=String(error.message);}
    }finally{const off=await session.ecp("visual","clear_capture_taps");if(off.armed||off.stagingBytes!==0)throw Error("current raw capture retained taps");}
  }
  checkSequence(leg.frames, options.frames);
  if (options.event === "work-cycle") {
    const { dispatchWork } = await import("./lib/dispatch-work.mjs");
    leg.work = leg.frames.map(frame => dispatchWork(frame, input.internal));
    if (leg.work[0].gi.response || leg.work[0].gi.reset || !leg.work[0].gi.checkerboard || !leg.work[1].gi.response || !leg.work[2].gi.reset) throw new Error("work-cycle state not consumed");
  }
  const expectedScope = { gi: 241, ssr: 184, ao: 377 }[options.variable];
  if (expectedScope && leg.frames.some(frame => frame.rows.some(row => row.id === expectedScope) !== Boolean(value))) {
    throw new Error("scope consumption mismatch: " + expectedScope);
  }
  if (viewFrame !== (result.candidatePostFrame?.extraFrame?result.candidatePostFrame.view:observations.at(-1).view) || result.state !== "finalized" || result.bootstrap || Object.values(result.pending).some(Boolean) ||
      session.consoleErrors.length) throw new Error("unstable capture: " + JSON.stringify([result.pending, result.reasons, session.consoleErrors.slice(-2)]));
}

export async function shortBench(command, args, inspectScene) {
  const options = shortOptions(command, args);
  if (command === "compare") {
    const reports = [options.left, options.right].map(json);
    const [left, right] = reports.map(replayShort);
    const event = reports.some(report => report.baseline) ? compareHero(reports[0].baseline, reports[1].baseline) : null;
    console.log(JSON.stringify({ ...compareShort(left, right), event }));
    return;
  }
  const scene = options.pose === "original" ? inspectScene(options.scene, {
    referenceRoot: options["reference-dir"] ? resolve(REPO_ROOT, options["reference-dir"]) : undefined
  }) : null;
  if (scene) {
    if (scene.files !== "READY") throw new Error("missing flagship release: " + scene.id);
    if (options["reference-dir"] && scene.reference !== "READY") throw new Error("selected flagship reference is not verified: " + scene.referenceReason);
    Object.assign(options, {
      page: scene.page,
      inputHash: scene.inputHash,
      reference: options.reference ?? (scene.reference === "READY" ? (scene.sourceKey ?? "READY") : null)
    });
  }
  const start = Date.now();
  const report = { options, command, status: "INVALID", legs: [] };
  if(options.event==="core-gv")report.coreGv={status:"RED",reason:"actual qualification not completed"};
  if(["core-baseline","core-gv","core-transport"].includes(options.event)) {report.implementation=sourceIdentity(REPO_ROOT);report.renderSource=sourceIdentity(REPO_ROOT,["engine","examples"]);}
  report.probeHash = digest(["short-bench.mjs", "lib/short-frame.mjs", "lib/dispatch-probe.mjs", "lib/dispatch-work.mjs", "lib/coat-lab.mjs", "lib/hero-baseline.mjs", "lib/temporal-replay.mjs", "lib/temporal-lab.mjs", ...(["core-gv","core-transport"].includes(options.event)?["lib/roofline-model.mjs","lib/gpu-clock.mjs"]:[]), ...(options.event==="core-transport"?["lib/transport-proof.mjs"]:[])].map(path =>
    readFileSync(join(import.meta.dirname, path), "utf8")).join("\n"));
  const directory = join(REPO_ROOT, ".local/validation/short-bench");
  const file = join(directory, command + "-" + start + ".json");
  const lock = await acquireGpuLock({ repoRoot: REPO_ROOT, owner: options.card, waitMs: 0, command: "bench " + command });
  let session, timer;
  const cleanups = [];
  try {
    mkdirSync(directory, { recursive: true });
    report.head = git("rev-parse", "HEAD").toString().trim();
    report.diff = digest(git("diff", "--no-color", "HEAD", "--", "engine/src", "examples", "tools/diagnostics"));
    const modes = options.mode === "sandwich" ? ["ordinary", "split", "ordinary"] : [options.mode];
    const candidateProbe=options["transport-candidate-probe"];
    const sequence = candidateProbe==="current"?[1]:(candidateProbe?[0,1,1,0]:command === "abba" ? [1, 0, 0, 1] : options.mode === "baseline-diagnostics" ? [] : options.event === "core-transport" && options["transport-baseline"] === "coherent" ? [1,1,1,1,1,1,1,1] : ["core-gv","core-transport"].includes(options.event) ? [0,0,0,0,0,1,1,0] : options.event === "core-baseline" ? [null,null] : modes.map(() => null));
    let cancelled = false;
    const run = async () => {
      session = await openSession({ viewport: options.viewport });
      if (cancelled) return session.close();
      if (["core-gv", "core-transport"].includes(options.event)) {
        await session.page.exposeFunction("__eeSampleActiveGpuClock", () => sampleGpuClocks());
      }
      if (options.event === "coat") {
        const { installCoatLab } = await import("./lib/coat-lab.mjs");
        await session.page.addInitScript(installCoatLab);
      }
      await preparePage(session, options, report);
      report.prepareMs = Date.now() - start;
      if (options["transport-readiness-bytes"]) {
        await transportReadiness(session, options, report);
        return;
      }
      if(options.event==="core-gv") {
        const preflight=await session.page.evaluate(recordPage,{...options,value:1,gvProbe:"preflight"});
        report.coreGv={status:"RED",preflight};
        const qualified=coreGvQualified(preflight.witness,1);
        if(options["gv-preflight"]==="1"){
          report.coreGv.status=qualified?"PREFLIGHT_QUALIFIED":"RED";
          report.coreGv.reason="preflight only, zero ordinary performance legs";
          if(!qualified)throw Error("core-gv B preflight actual route/full source not qualified; no P");
          return;
        }
        if(!qualified) throw Error("core-gv B preflight actual route/full source not qualified; no P");
      }
      if(options.event==="core-transport"&&!candidateProbe){
        const preflight=await session.page.evaluate(recordPage,{...options,value:1,transportProbe:"preflight"});
        const d=preflight.witness.transport.direct,counts=transportDemandCounts(preflight.words,d.width,d.height);
        const receiver=preflight.witness.transport.receiver;
        // Exercise dense admission only when ordinary native B has actually
        // admitted full history beyond the old local budget. No forced memory.
        options.transportDensity=options.scale===1&&receiver?.dense===true&&receiver.baseBytes+receiver.allocatedBytes>receiver.localBudget;
        report.coreTransport={preflight:{...preflight,counts,transportDensity:options.transportDensity,transportQualification:evaluateTransportProductQualification(preflight.witness,{requireGpuVerified:true})}};
        const opaqueScope = options["transport-scope"] === "opaque";
        const reflectionScope = options["transport-scope"] === "reflection";
        const routeQualified = (opaqueScope ? coreOpaqueTransportQualified(preflight.witness, 1, options.transportDensity) :
          reflectionScope ? coreReflectionTransportQualified(preflight.witness, 1, options.transportDensity) :
          (coreTransportQualified(preflight.witness, 1, options.transportDensity) &&
           report.coreTransport.preflight.transportQualification.valid === true)) && transportDemandQualified(d, counts);
        report.coreTransport.preflight.routeQualified=routeQualified;
        report.coreTransport.preflight.scope = opaqueScope ? "opaque" : reflectionScope ? "reflection" : "full";
        if (opaqueScope || reflectionScope) {
          report.coreTransport.optical = {
            scope: reflectionScope ? "reflection" : "out-of-scope",
            reflectionPending: preflight.opticalPending,
            glassPending: preflight.glassPending,
            reflectionTailDebt: preflight.reflectionTailDebt,
            reflectionRetainedOverflow: preflight.reflectionRetained?.overflow ?? null
          };
          if (!routeQualified) throw Error(`${reflectionScope ? "reflection/alpha" : "opaque direct/GI"} route preflight did not qualify current shared work`);
          if (reflectionScope && (preflight.opticalPending !== 0 || preflight.reflectionTailDebt !== 0 || preflight.reflectionRetained?.overflow !== 0)) {
            throw Error("current reflection/alpha source support is incomplete: " + JSON.stringify({
              reflectionPending: preflight.opticalPending,
              reflectionTailDebt: preflight.reflectionTailDebt,
              retainedOverflow: preflight.reflectionRetained?.overflow ?? null,
              glassPending: preflight.glassPending
            }));
          }
          report.coreTransport.status = reflectionScope ? "REFLECTION_PREFLIGHT_CAPTURED" : "OPAQUE_PREFLIGHT_CAPTURED";
          return;
        }
        if(options["transport-census"]==="1"||options["transport-census"]==="2"){
          if (preflight.census?.counts) {
            for (const row of preflight.census.counts) {
              const layoutCheck = verifySecondaryCensusLayout(row);
              if (!layoutCheck.valid) {
                throw Error("secondary census schema validation failed: " + layoutCheck.reasons.join("; "));
              }
            }
          }
          report.coreTransport.censusSchema = SECONDARY_CENSUS_SCHEMA;
          if (preflight.census?.counts) {
            report.coreTransport.waveAttribution = attributeSecondaryTransportWaveWork(preflight.census, {
              secondaryDomains: preflight.witness?.transport?.opticalQualification?.secondaryDomains,
              sharedReceipt: preflight.witness?.transport?.shared
            });
          }
          report.coreTransport.opticalResolved=preflight.opticalPending===0&&preflight.glassPending===0;
          if(JSON.stringify(sourceIdentity(REPO_ROOT))!==JSON.stringify(report.implementation))throw Error("transport census source changed");
          if(options["transport-census"]==="1"||!routeQualified||!report.coreTransport.opticalResolved){report.coreTransport.status="CENSUS_CAPTURED_NO_P";return;}
          // The preflight restored every diagnostic hook and destroyed its readbacks.
          // Only now begin the existing ordinary independent timing legs.
          report.coreTransport.status="CENSUS_CAPTURED_CONTINUE_ORDINARY";
        }
        if(!routeQualified)throw Error("actual transport B demand/route preflight no qualified current shared work");
        if(preflight.opticalPending!==0||preflight.glassPending!==0)throw Error("actual current reflection/Glass source support is incomplete; no ordinary P legs: "+JSON.stringify({reflection:preflight.opticalPending,glass:preflight.glassPending}));
      }
      if (scene) report.baseline = await heroBaseline(session, scene, join(directory, scene.id + "-" + start), options.frames >= 32 ? 32 : 8, {
        onCleanup: fn => cleanups.push(fn)
      });
      if (options.event === "coat") {
        const path = "/@fs/" + REPO_ROOT.replaceAll("\\", "/") + "/engine/src/render/reflections/SssrAbi.ts";
        report.coat = await session.page.evaluate(async path => {
          const { REFL_TRACE_DIAGNOSTICS: trace, REFL_COMPOSITE_DIAGNOSTICS: composite } = await import(path);
          return globalThis.coatLab({ trace, composite, compositeMask: Object.values(composite).reduce((mask, bit) => mask | bit, 0) });
        }, path);
      }
      if (options.event === "pan-stop") {
        const { temporalLab } = await import("./lib/temporal-lab.mjs");
        report.eventLab = await temporalLab(session, join(directory, "pan-stop-" + start));
      }
      for (const [index, value] of sequence.entries()) {
        const mode = modes[index] ?? "ordinary";
        const leg = { mode, value };
        report.legs.push(leg);
        if (cancelled) return;
        const began = Date.now();
        if(["core-gv","core-transport"].includes(options.event))leg.clock={before:sampleGpuClocks()};
        await recordLeg(session, options, mode, value, leg,candidateProbe==="current"?join(directory,command+"-"+start+"-raw"):null);

        if(options.event==="core-gv"){
          leg.clock.after ??= sampleGpuClocks();
          leg.qualified=leg.state==="finalized"&&leg.bootstrap===false&&!Object.values(leg.pending).some(Boolean)&&leg.frames.every(f=>coreGvQualified(f.observed,value));
          if(!leg.qualified)throw Error(`core-gv leg ${index} did not consume the actual requested route/full world support`);
          compareShort(report.legs[0],leg);
        }
        if(options.event==="core-transport"){
          leg.clock.after ??= sampleGpuClocks();
          if(candidateProbe){leg.qualified=false;leg.diagnosticCaptured=true;compareShort(report.legs[0],leg);}
          else{leg.qualified=leg.frames.every(f=>coreTransportQualified(f.observed,value,options.transportDensity));if(!leg.qualified)throw Error("actual transport route did not activate "+index);compareShort(report.legs[0],leg);if(!sameTransportMotion(report.legs[0],leg))throw Error("actual transport sample/lighting phase mismatch "+index);}
        }
        leg.wallMs = Date.now() - began;
      }
      if(options.event==="core-baseline"){
        report.baselineDiagnostics=await coreBaselineDiagnostics(session,join(directory,"core-baseline-"+start),options);
        if(JSON.stringify(sourceIdentity(REPO_ROOT))!==JSON.stringify(report.implementation))throw Error("baseline source changed");
      }
      if(options.event==="core-gv"){
        const net=coreGvNet(report.legs);
        report.coreGv.net=net;
        if(options["gv-product"]==="1"){
          const summarize=legs=>{const rows=legs.flatMap(l=>l.frames.map(f=>f.observed.gv.productWork));return {polledFrames:rows.length,refreshFrames:rows.filter(x=>x?.copy).length,copiedRows:rows.reduce((n,x)=>n+(x?.copy?.rows??0),0),identityRows:rows.reduce((n,x)=>n+(x?.copy?.identityRows??0),0),transformRows:rows.reduce((n,x)=>n+(x?.copy?.transformRows??0),0),topFull:rows.filter(x=>x?.top?.kind==="full").length,topRefit:rows.filter(x=>x?.top?.kind==="refit").length,topSparse:rows.filter(x=>x?.top?.kind==="sparse").length,topDirtyLeaves:rows.reduce((n,x)=>n+(x?.top?.dirtyLeaves??0),0)};};
          const A=summarize([report.legs[4],report.legs[7]]),B=summarize([report.legs[5],report.legs[6]]);
          const sameSourceCounts=[[4,5],[7,6]].every(([a,b])=>report.legs[a].frames.every((f,i)=>f.observed.gv.productWork.sourceCount===report.legs[b].frames[i].observed.gv.productWork.sourceCount));
          report.coreGv.productWork={A,B,sameSourceCounts,pass:sameSourceCounts&&A.refreshFrames>0&&B.refreshFrames>0&&A.topFull>0&&(B.topFull+B.topRefit+B.topSparse)>0&&B.copiedRows<A.copiedRows,reason:"Actual same-command source copy and top build receipts; no additional GPU work"};
        }
        report.coreGv.raw=await coreGvRawDiagnostics(session,join(directory,"core-gv-"+start),options);
        if(JSON.stringify(sourceIdentity(REPO_ROOT))!==JSON.stringify(report.implementation))throw Error("core-gv source changed");
        report.coreGv.status=net.status==="PASS"&&report.coreGv.raw.status==="PASS"&&(options["gv-product"]!=="1"||report.coreGv.productWork.pass)?"PASS":"UNCOVERED";
      }
      if(candidateProbe){
        // Localization only. Preserve every ordinary frame and actual optical
        // qualification, including RED. No confidence or formal T-P1 claim.
        const mean=values=>values.reduce((a,b)=>a+b,0)/values.length;
        const legMeansMs=report.legs.map(l=>mean(l.frames.map(f=>f.commandMs)));
        const sharedMeansMs=report.legs.map(l=>mean(l.frames.map(f=>f.rows.filter(r=>r.id===400&&r.ms!==null).reduce((a,r)=>a+r.ms,0))));
        report.transportCandidateProbe={status:"DIAGNOSTIC_CAPTURED_NO_P",mode:candidateProbe,legMeansMs,sharedMeansMs,abMs:candidateProbe==="current"?null:legMeansMs[1]-legMeansMs[0],baMs:(candidateProbe==="current")?null:legMeansMs[2]-legMeansMs[3],sourceUnchanged:JSON.stringify(sourceIdentity(REPO_ROOT))===JSON.stringify(report.implementation)};
        if(!report.transportCandidateProbe.sourceUnchanged)throw Error("transport diagnostic source changed");
      }
      if(options.event==="core-transport"&&!candidateProbe){
        const net = coreTransportNet(report.legs);
        report.coreTransport={...report.coreTransport,net};
        if (report.coreTransport.preflight?.census?.counts) {
          const sharedLegMeans = net.breakdown?.shared?.candidate?.legMeansMs;
          const bSharedDomainMs =
            Array.isArray(sharedLegMeans) && sharedLegMeans.length >= 3
              ? 0.5 * (Number(sharedLegMeans[1]) + Number(sharedLegMeans[2]))
              : null;
          report.coreTransport.waveAttribution = attributeSecondaryTransportWaveWork(
            report.coreTransport.preflight.census,
            {
              secondaryDomains: report.coreTransport.preflight.witness?.transport?.opticalQualification?.secondaryDomains,
              sharedReceipt: report.coreTransport.preflight.witness?.transport?.shared,
              sharedDomainMs: bSharedDomainMs,
              legs: report.legs
            }
          );
        }
        report.coreTransport.raw=await coreTransportRaw(session,join(directory,"core-transport-"+start),options);
        if(JSON.stringify(sourceIdentity(REPO_ROOT))!==JSON.stringify(report.implementation))throw Error("transport source changed");
        report.coreTransport.status =
          report.coreTransport.net.comparisonKind === "AA_NOISE_BASELINE"
            ? (report.coreTransport.raw.status === "AA_DEMAND_BITWISE_OBSERVED"
                ? "AA_NOISE_BASELINE_ONLY_NO_AB_P"
                : "UNCOVERED")
            : report.coreTransport.net.status === "PASS" &&
                report.coreTransport.raw.status === "DEMAND_BITWISE_OBSERVED"
              ? "NET_AND_NATURAL_WITNESS_PASS_C_CONTROLS_REQUIRED"
              : "UNCOVERED";
      }
      if (command === "abba") report.pairs = [compareShort(report.legs[0], report.legs[1], options.variable),
        compareShort(report.legs[3], report.legs[2], options.variable)];
      if (options.mode === "sandwich") {
        if (JSON.stringify(report.legs[0].condition) !== JSON.stringify(report.legs[1].condition)) throw new Error("different split conditions");
        report.closure = compareShort(report.legs[0], report.legs[2]);
      }
    };
    await Promise.race([run(), new Promise((_, reject) => { timer = setTimeout(() => { cancelled = true; reject(new Error("short probe timeout")); }, options.timeout); })]);
    report.status = candidateProbe?"DIAGNOSTIC_CAPTURED_NO_P":["opaque", "reflection"].includes(options["transport-scope"]) ? report.coreTransport.status :
      options["transport-readiness-bytes"] ? report.readiness.status :
      options["gv-preflight"]==="1"||options["transport-census"]==="1"||(options["transport-census"]==="2"&&report.legs.length===0)?"PREFLIGHT_CAPTURED":"MEASURED";
  } catch (error) {
    report.error = String(error.message);
    report.console = session?.consoleErrors.slice(-3);
    if (options["transport-readiness-bytes"] && session) {
      report.gpuErrors = await session.page.evaluate(() => globalThis.transportErrors?.slice(0, 4)).catch(() => []);
    }
    process.exitCode = 1;
  } finally {
    clearTimeout(timer);
    for (const cleanup of cleanups) { try { cleanup(); } catch {} }
    try { await session?.close(); } finally {
      lock.release();
      report.wallMs = Date.now() - start;
      writeFileSync(file, JSON.stringify(report));
      console.log(JSON.stringify({ file, status: report.status, wallMs: report.wallMs, error: report.error,
        legs: report.legs.map(leg => ({ mode: leg.mode, samples: leg.frames?.length, command: leg.frames?.map(frame => frame.commandMs) })) }));
    }
  }
}
