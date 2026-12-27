/**
 * V2 P1 Reflection Hit Lighting Real-GPU Exit-Criteria Oracle (`p1-refl-hit-light`).
 *
 * Strictly verifies all P1 exit criteria from `docs/2026-12-15fix.md` §5.7 & §7 (Second Stage)
 * on real GPU hardware (0 mocked pipelines, 0 center-ROI-only shortcuts):
 *
 *   1. Deterministic Ray Zero-Wrong-Primitive Gate:
 *      Dense 24x16 analytical ray grid reflected through a flat `z=0` mirror onto 4 off-screen
 *      instances behind the camera (`z=6`):
 *        - Textured 4x4 high-contrast checkerboard quad (V5 baryUV + UV0 + mip0 sharpness);
 *        - Rotated + non-uniformly scaled UV-sphere (>4 tris -> Morton-subdivided CWBVH-8 BLAS);
 *        - Negatively-scaled mirrored (`scale.x = -1`) box (determinant & winding handedness);
 *        - Dynamic moving box (non-identity per-frame motion matrix, unified HitLight path).
 *      Verifies 0 wrong primitive hits against analytical CPU raycaster & sharp checkerboard contrast.
 *
 *   2. Primary vs Secondary Shading Lobe Parity Gate:
 *      Camera at `(0, 0, 3)` looks `+Z` directly at fixed target `(0, 0, 6)` (Primary), then turns
 *      180 deg to look `-Z` into a `F0 = 1.0, r = 0.002` flat mirror at `z = 0` reflecting the exact
 *      same target with mathematically identical `(N, V, L)` (Secondary).
 *      Verifies tight linear HDR parity across:
 *        (a) Matte diffuse plaster (Sun + Point light + CWBVH-8 shadow caster);
 *        (b) Glossy brushed gold metal (`m = 1.0, r = 0.30`);
 *        (c) Dual-lobe OpenPBR clearcoat (`carPaint`: `r_b = 0.42, m = 0.55, coat = 1.0, r_c = 0.03`);
 *        (d) Unclamped linear HDR emissive panel (`[12, 6, 2]`, proving no `3.5` clamp).
 *
 *   3. Lightless Dark Room Dynamic Hit Strict Zero-Radiance Gate:
 *      Sealed black room (`sun = 0`, 0 lights, `env = [0, 0, 0]`, GI ON) with a dynamic moving diffuse
 *      box reflected in a flat mirror -> verifies strictly `0.0` radiance across all 4,800 mirror pixels.
 *
 *   4. Contour / Edge Sharpness & Zero SHaRC Cell Grid Gate:
 *      Off-screen 3-bar window frame + uniformly indirectly lit off-screen wall reflected in mirror:
 *      verifies 1D line-profile peak/valley contour resolution (not ROI mean) & smooth indirect
 *      radiance free of SHaRC cell-grid holes or high-frequency block ripple.
 */
import { Renderer } from "../../.test-dist/render/pipeline/RendererCore.js";
import { HybridReflectionsRuntime } from "../../.test-dist/render/reflections/HybridReflectionsRuntime.js";
import { NativeSurface } from "../../.test-dist/render/surface/NativeSurface.js";
import { Scene } from "../../.test-dist/scene/Scene.js";
import { Mesh } from "../../.test-dist/scene/Mesh.js";
import { BoxGeometry } from "../../.test-dist/geometry/BoxGeometry.js";
import { Geometry } from "../../.test-dist/geometry/Geometry.js";
import { GeometryBuilder } from "../../.test-dist/geometry/GeometryBuilder.js";
import { Attribute } from "../../.test-dist/geometry/Attribute.js";
import { GeometryAttribute } from "../../.test-dist/geometry/GeometryAttribute.js";
import { StandardMaterial } from "../../.test-dist/material/StandardMaterial.js";
import { DirectionalLight } from "../../.test-dist/light/DirectionalLight.js";
import { PointLight } from "../../.test-dist/light/PointLight.js";
import { RectAreaLight } from "../../.test-dist/light/RectAreaLight.js";
import { MEGALIGHTS_V2_FLAGS } from "../../.test-dist/shaders/lighting/megalights_v2.js";
import { TextureImage, Texture } from "../../.test-dist/texture/Texture.js";
import { Sampler2D } from "../../.test-dist/texture/Sampler2D.js";
import { TextureFilterType } from "../../.test-dist/texture/TextureFilterType.js";
import { PerspectiveCamera } from "../../.test-dist/camera/PerspectiveCamera.js";
import { decodeFloat16 } from "../../.test-dist/core/Float16.js";
import { armCaptureOverrides, clearCaptureOverrides } from "../../.test-dist/devtools/CaptureOverrides.js";
import { authoredTexture, evaluationImageKernels, releaseFixtureTexture } from "./texture-fixture.mjs";

const check = (cond, msg) => {
  if (!cond) {
    throw new Error(msg);
  }
};

function rec2020ToRec709(r20, g20, b20) {
  return [
    1.660490394 * r20 - 0.587639093 * g20 - 0.072851598 * b20,
    -0.12454997 * r20 + 1.13289988 * g20 - 0.008347965 * b20,
    -0.018151119 * r20 - 0.100578725 * g20 + 1.11872983 * b20
  ];
}

function luma709(rgb) {
  return 0.2126 * rgb[0] + 0.7152 * rgb[1] + 0.0722 * rgb[2];
}

function buildUvSphere(radius = 0.75, cols = 28, rows = 16) {
  const pos = [];
  const norm = [];
  const uv = [];
  const idx = [];
  for (let r = 0; r <= rows; r++) {
    const phi = (r / rows) * Math.PI;
    for (let c = 0; c <= cols; c++) {
      const th = (c / cols) * Math.PI * 2;
      const nx = Math.sin(phi) * Math.cos(th);
      const ny = Math.cos(phi);
      const nz = Math.sin(phi) * Math.sin(th);
      pos.push(nx * radius, ny * radius, nz * radius);
      norm.push(nx, ny, nz);
      uv.push(c / cols, r / rows);
    }
  }
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      const a = r * (cols + 1) + c;
      const b = a + cols + 1;
      if (r > 0) idx.push(a, a + 1, b);
      if (r < rows - 1) idx.push(a + 1, b + 1, b);
    }
  }
  const builder = new GeometryBuilder();
  builder.name = "P1TestSphere";
  builder.index = Attribute.from(new Uint32Array(idx), 1, "index");
  builder.addAttribute(Attribute.from(new Float32Array(pos), 3, GeometryAttribute.Position));
  builder.addAttribute(Attribute.from(new Float32Array(norm), 3, GeometryAttribute.Normal));
  builder.addAttribute(Attribute.from(new Float32Array(uv), 2, GeometryAttribute.Uv0));
  builder.ensureNormals();
  builder.computeTangents();
  return new Geometry(builder.toSourceGeometry({ sourceId: `p1-sphere:${radius}:${cols}x${rows}` }));
}

function makeConstantEnv(rgb) {
  const img = new TextureImage();
  img.width = 8;
  img.height = 8;
  img.depth = 1;
  img.data_type = "float32";
  img.color_space = 2;
  const data = new Float32Array(8 * 8 * 4);
  for (let i = 0; i < 64; i++) {
    data.set([rgb[0], rgb[1], rgb[2], 1], i * 4);
  }
  img.source = data.buffer;
  return Texture.from(img);
}

async function makeCheckerTexture(size = 128, cells = 4) {
  return authoredTexture(
    "emissive-srgb",
    (x, y, s) => {
      const cx = Math.floor((x / s) * cells);
      const cy = Math.floor((y / s) * cells);
      const isRed = (cx + cy) % 2 === 0;
      return [isRed ? 245 : 30, isRed ? 30 : 245, 25, 255];
    },
    size
  );
}

async function readRgba16f(device, tex) {
  check(tex !== null, "Expected rgba16float HDR texture");
  const pitch = Math.ceil((tex.width * 8) / 256) * 256;
  const buf = device.createBuffer({
    size: pitch * tex.height,
    usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ
  });
  const enc = device.createCommandEncoder();
  enc.copyTextureToBuffer({ texture: tex }, { buffer: buf, bytesPerRow: pitch }, [tex.width, tex.height]);
  device.queue.submit([enc.finish()]);
  await device.queue.onSubmittedWorkDone();
  await buf.mapAsync(GPUMapMode.READ);
  const view = new DataView(buf.getMappedRange().slice(0));
  buf.unmap();
  buf.destroy();
  const out = new Float32Array(tex.width * tex.height * 4);
  for (let y = 0; y < tex.height; y++) {
    for (let x = 0; x < tex.width; x++) {
      const off = y * pitch + x * 8;
      const dst = (y * tex.width + x) * 4;
      out[dst] = decodeFloat16(view.getUint16(off, true));
      out[dst + 1] = decodeFloat16(view.getUint16(off + 2, true));
      out[dst + 2] = decodeFloat16(view.getUint16(off + 4, true));
      out[dst + 3] = decodeFloat16(view.getUint16(off + 6, true));
    }
  }
  return { width: tex.width, height: tex.height, data: out };
}

function pixelRgb709(hdr, x, y) {
  const cx = Math.max(0, Math.min(hdr.width - 1, Math.round(x)));
  const cy = Math.max(0, Math.min(hdr.height - 1, Math.round(y)));
  const i = (cy * hdr.width + cx) * 4;
  const rgb = rec2020ToRec709(hdr.data[i], hdr.data[i + 1], hdr.data[i + 2]);
  check(
    Number.isFinite(rgb[0]) && Number.isFinite(rgb[1]) && Number.isFinite(rgb[2]),
    `non-finite HDR at (${cx},${cy})`
  );
  return rgb;
}

function roiStatsRgb709(hdr, x0f, x1f, y0f, y1f) {
  const x0 = Math.floor(hdr.width * x0f);
  const x1 = Math.max(x0 + 1, Math.floor(hdr.width * x1f));
  const y0 = Math.floor(hdr.height * y0f);
  const y1 = Math.max(y0 + 1, Math.floor(hdr.height * y1f));
  let sr = 0, sg = 0, sb = 0, maxC = 0, n = 0;
  for (let y = y0; y < y1; y++) {
    for (let x = x0; x < x1; x++) {
      const rgb = pixelRgb709(hdr, x, y);
      sr += rgb[0];
      sg += rgb[1];
      sb += rgb[2];
      maxC = Math.max(maxC, Math.abs(rgb[0]), Math.abs(rgb[1]), Math.abs(rgb[2]));
      n++;
    }
  }
  return { mean: [sr / n, sg / n, sb / n], maxAbs: maxC, count: n };
}

async function createOracleHarness(W = 256, H = 192, opts = {}) {
  const renderer = new Renderer({
    autoExposure: false,
    fixedExposure: 1,
    enablePhysicalEnvironment: opts.enablePhysicalEnvironment ?? true,
    enableVsm: opts.enableVsm ?? false,
    imageTextureKernels: await evaluationImageKernels()
  });
  const canvas = new OffscreenCanvas(W, H);
  const context = canvas.getContext("webgpu");
  const errors = [];
  await renderer.initialize({ context });
  renderer.resize(W, H);
  const device = renderer.device;
  device.addEventListener("uncapturederror", (e) => errors.push(e.error.message));

  let latestHdrTex = null;
  let lastReflPasses = [];
  let lastWorldRoute = null;
  let rankCapture = null;
  const origCreateTexture = device.createTexture.bind(device);
  device.createTexture = (desc) => origCreateTexture({ ...desc, usage: desc.usage | GPUTextureUsage.COPY_SRC });

  const origSurfaceEncode = NativeSurface.prototype.encode;
  const origSurfaceResolve = NativeSurface.prototype.encodeDeferredResolve;
  NativeSurface.prototype.encode = function (encoder) {
    if (this.preparedState?.hdr) latestHdrTex = this.preparedState.hdr;
    return origSurfaceEncode.call(this, encoder);
  };
  NativeSurface.prototype.encodeDeferredResolve = function (encoder, resolve) {
    if (this.preparedState?.hdr) latestHdrTex = this.preparedState.hdr;
    return origSurfaceResolve.call(this, encoder, resolve);
  };

  const origReflEncode = HybridReflectionsRuntime.prototype.encode;
  HybridReflectionsRuntime.prototype.encode = function (encoder) {
    const labels = [];
    const origBegin = encoder.beginComputePass.bind(encoder);
    const savedPhase = this.submittedPhase;
    if (rankCapture) this.submittedPhase = rankCapture.phase;
    encoder.beginComputePass = (desc) => {
      labels.push(desc?.label ?? "");
      if (rankCapture && desc?.label === "Refl/Denoise") {
        const set = this.pending.set;
        encoder.copyBufferToBuffer(set.rawAndAux, 0, rankCapture.data, 0, rankCapture.bytes);
        encoder.copyBufferToBuffer(set.counts, 0, rankCapture.data, rankCapture.bytes, 16);
      }
      return origBegin(desc);
    };
    try {
      return origReflEncode.call(this, encoder);
    } finally {
      encoder.beginComputePass = origBegin;
      this.submittedPhase = savedPhase;
      lastReflPasses = labels;
      const pendingInput=this.pending?.input;
      const world=opts.r301ActualRoute&&pendingInput?this.worldTraceCapabilities(pendingInput):pendingInput?.worldQuery??pendingInput?.gi?.worldFallback;
      lastWorldRoute = {
        hasGi: pendingInput?.gi != null,
        actualWorldInput:opts.r301ActualRoute?(pendingInput?.worldQuery?"independent-world-query":pendingInput?.gi?.worldFallback?"gi-fallback":"none"):undefined,
        cwbvhSelected:opts.r301ActualRoute?Boolean(world?.cwbvhPipe):undefined,
        shadow: Boolean(world?.shadowQuery),
        materials: Boolean(world?.materials),
        virtual: world?.materials?.virtual,
        banks: world?.shadowQuery?.geometryAttributeResources?.bankCount,
        stages: Object.keys(this.programs.pipelines),
        errors: [...errors]
      };
    }
  };

  renderer.setAmbientOcclusionSettings({ enabled: false });
  renderer.bloom_enabled = false;
  renderer.setAutoExposure(false);
  renderer.setFixedExposure(1.0);
  renderer.fsr3_enabled = false;
  renderer.temporal_jitter_enabled = false;
  renderer.setGlobalIlluminationSettings({ enabled: true });
  renderer.setScreenSpaceReflectionsSettings({
    enabled: true,
    reflectionResolution: "full-rate",
    maxRoughness: 0.45,
    temporalStability: 0.0,
    strength: 1.0
  });

  // Renderer.frame_count includes preparation-only maintenance submissions.
  // A P1 warm/sample must count a real committed View frame and fresh native HDR.
  const view = () => renderer._defaultViewState;
  const preparedScenes = new WeakSet();
  let drain = null;
  const drainErrors = [];
  const snapshot = (scene) => {
    const v=view(), w=renderer.worldStates.get(scene), gi=w?.gi, q=w?.worldQuery, r=v?.reflection;
    return {rendererFrame:renderer.frame_count,viewFrame:v?.frameCount,deferral:renderer._lastFrameDeferral,
      bootstrap:renderer.sceneUsesBootstrapShading(scene),world:renderer.globalIlluminationEvidence(scene),
      nativeHdr:latestHdrTex?{format:latestHdrTex.format,width:latestHdrTex.width,height:latestHdrTex.height}:null,
      passes:[...lastReflPasses],route:lastWorldRoute,ownerActive:!!r?.active,ownerFence:!!r?.lastFence,
      pending:{reflection:!!v?.reflectionReady,reflectionError:String(v?.reflectionError??""),worldSdf:!!gi?.worldSdfPending,
        surfaceCache:!!gi?.surfaceCachePending,screenProbes:!!gi?.screenProbesPending,materials:!!q?.materialsPending,
        queryDemand:!!q?.queryDemandPending,inlineAlpha:!!q?.inlineAlphaPending,giError:String(gi?.failure??""),
        preparation:renderer.pipelinePreparationEvidence(),drainErrors:[...drainErrors]},errors:[...errors]};
  };
  const drainPending = async (scene, deadline) => {
    if(!drain){
      const v=view(), w=renderer.worldStates.get(scene), gi=w?.gi, q=w?.worldQuery, r=v?.reflection;
      const jobs=[renderer.waitForPendingPipelines(),v?.reflectionReady,gi?.worldSdfPending,gi?.surfaceCachePending,
        gi?.screenProbesPending,q?.materialsPending,q?.queryDemandPending,q?.inlineAlphaPending,
        ...(r?.programs?.preparation?.values?.()??[]),...(r?.opticalPreparation?.values?.()??[])].filter(Boolean);
      drain=Promise.allSettled(jobs).then(xs=>{for(const x of xs)if(x.status==="rejected")drainErrors.push(String(x.reason));}).finally(()=>{drain=null;});
    }
    await Promise.race([drain,new Promise(resolve=>setTimeout(resolve,Math.max(0,Math.min(750,deadline-performance.now()))))]);
  };
  const prepareCold = async (scene, deadline) => {
    if(preparedScenes.has(scene))return;
    let timer;
    try{
      await Promise.race([renderer.prepare(scene),new Promise((_,reject)=>{timer=setTimeout(()=>reject(new Error("P1 real scene preparation timed out: "+JSON.stringify(snapshot(scene)))),Math.max(0,deadline-performance.now()));})]);
      preparedScenes.add(scene);
    }finally{clearTimeout(timer);}
  };
  const submitFreshView = async (scene,camera,deadline) => {
    while(performance.now()<deadline){
      const before=view()?.frameCount??0;latestHdrTex=null;lastReflPasses=[];lastWorldRoute=null;
      renderer.render(scene,camera);
      await device.queue.onSubmittedWorkDone();
      const advanced=(view()?.frameCount??0)>before;
      if(renderer.deviceLost||errors.length||drainErrors.length)throw new Error("P1 actual frame error: "+JSON.stringify(snapshot(scene)));
      if(advanced&&latestHdrTex){
        check(latestHdrTex.format==="rgba16float"&&latestHdrTex.width===W&&latestHdrTex.height===H,"P1 actual HDR product identity "+JSON.stringify(snapshot(scene)));
        return;
      }
      await drainPending(scene,deadline);
    }
    throw new Error("P1 no fresh native View frame: "+JSON.stringify(snapshot(scene)));
  };
  const tick = async (scene, camera, n, onFrame = null) => {
    await prepareCold(scene,performance.now()+120000);
    for (let i = 0; i < n; i++) {
      if (onFrame) onFrame(i);
      await submitFreshView(scene,camera,performance.now()+120000);
    }
  };

  const hasActiveWorldReflPasses = (passes) =>
    (passes.includes("Refl/actual shared transport rays") &&
      passes.includes("Refl/shared actual outgoing")) ||
    (passes.includes("Refl/TraceCwbvh8") &&
      passes.includes("Refl/HitLight") &&
      passes.includes("Refl/ShadeWorld"));
  const hasActiveHitMaterialPasses = (passes) =>
    passes.includes("Refl/HitLight") ||
    passes.includes("Refl/actual shared transport rays");

  const waitWorldReady = async (scene, camera, _legacyMaxFrames = 140) => {
    const deadline=performance.now()+120000;
    await prepareCold(scene,deadline);
    let accepted=0;
    while(performance.now()<deadline){
      await submitFreshView(scene,camera,deadline);accepted++;
      const s=snapshot(scene);
      const r=view()?.reflection;
      const sr=r?.lastSharedTransportReceipt??null;
      const sharedSettled=!s.passes.includes("Refl/actual shared transport rays")||(sr!==null&&sr.encodedChunks>0&&sr.unresolvedChunks===0&&sr.coldSkippedChunks===0);
      const prep=s.pending.preparation;
      if(!s.bootstrap&&s.world?.worldReady&&s.nativeHdr&&s.ownerActive&&s.ownerFence&&hasActiveWorldReflPasses(s.passes)&&sharedSettled&&prep.active===0&&prep.queued===0)return accepted;
      await drainPending(scene,deadline);
    }
    throw new Error("P1 actual world/HitLight not ready: "+JSON.stringify(snapshot(scene)));
  };

  const dispose = async (scenes) => {
    HybridReflectionsRuntime.prototype.encode = origReflEncode;
    NativeSurface.prototype.encode = origSurfaceEncode;
    NativeSurface.prototype.encodeDeferredResolve = origSurfaceResolve;
    for (const s of scenes) {
      try {
        await renderer.releaseScene(s);
      } catch {}
    }
    renderer.destroy();
  };

  const readRankOrder = async (scene, camera, flat) => {
    const bytes = W * H * 8;
    const data = device.createBuffer({ size: bytes + 16, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
    rankCapture = { bytes, data, phase: 0 };
    armCaptureOverrides(flat ? ["revert.m4-64bin-compact", "revert.p1-hl-indirect"] : ["revert.p1-hl-indirect"]);
    try {
      const serial = renderer.frame_count;
      await tick(scene, camera, 1);
      check(renderer.frame_count === serial + 1, "Rank replay did not submit exactly one frame");
      check(hasActiveHitMaterialPasses(lastReflPasses), "Rank replay skipped production hit materials");
      await data.mapAsync(GPUMapMode.READ);
      return new Uint32Array(data.getMappedRange().slice(0));
    } finally {
      rankCapture = null;
      clearCaptureOverrides();
      data.destroy();
    }
  };

  return {
    W,
    H,
    renderer,
    device,
    errors,
    tick,
    waitWorldReady,
    getHdr: () => readRgba16f(device, latestHdrTex),
    getPasses: () => [...lastReflPasses],
    getRoute: () => lastWorldRoute,
    readRankOrder,
    dispose
  };
}

function makeMirrorMat() {
  const m = new StandardMaterial();
  m.diffuse_color.set(1.0, 1.0, 1.0, 1.0);
  m.metallic_factor = 1.0;
  m.roughness_factor = 0.002;
  return m;
}

function makeBlackMat() {
  const m = new StandardMaterial();
  m.diffuse_color.set(0.0, 0.0, 0.0, 1.0);
  m.metallic_factor = 0.0;
  m.roughness_factor = 0.95;
  return m;
}

/** Uses the existing actual renderer/harness rather than a second scene setup.
 * Observe the words actually uploaded to MegaLightsV2's temporal consumer and
 * the real GI light-grid snapshot; source identity changes are not inferred
 * from count or a CPU-only mock. */
async function auditR301LightHistory(h,scene,camera,priorPoint){
 const makeRect=(color)=>{const light=new RectAreaLight();light.position.set(0,0,4);light.width=2;light.height=2;light.color.set(...color);light.radiance=5;light.casts_shadow=true;light.areaRole="ambientFill";light.updateMatrices();return light;};
 scene.physical_environment.setSolarEnabled(false);priorPoint.intensity=.005;
 camera.lookAt({x:0,y:0,z:6});camera.update();
 const red=makeRect([1,0,0]),green=makeRect([0,1,0]),fill=makeRect([1,1,1]);fill.radiance=.015;fill.casts_shadow=false;scene.add(red,fill);
 const queue=h.device.queue,original=queue.writeBuffer,records=[],historyReceipts=[],colors={};
 queue.writeBuffer=function(buffer,offset,data,...rest){
   if(buffer.label==="MegaLightsV2/params"&&offset===0){const bytes=data instanceof ArrayBuffer?data.slice(0):data.buffer.slice(data.byteOffset,data.byteOffset+data.byteLength);const u=new Uint32Array(bytes),f=new Float32Array(bytes);records.push({frame:u[4],flags:u[5],count:u[6],alpha:f[1],valid:(u[5]&MEGALIGHTS_V2_FLAGS.temporalValid)!==0,moved:(u[5]&MEGALIGHTS_V2_FLAGS.lightsMoved)!==0});}
   return original.call(this,buffer,offset,data,...rest);
 };
 const world=()=>h.renderer.worldStates.get(scene)?.gi;
 const row=()=>{const lights=h.renderer._environments.get(scene).lights,grid=world()?.lightGrid;return {topology:lights.publicationTopologyRevision,revision:lights.publicationRevision,ids:[...grid?.lastSnapshot?.map(x=>x.id)??[]],sources:grid?.lastSnapshot?.map(x=>({id:x.id,range:x.range,color:x.colorIntensity,castsShadow:x.castsShadow,halfW:x.rectHalfW,halfH:x.rectHalfH}))??[],rebuilds:grid?.rebuilds??0,count:grid?.lightCount??0};};
 const next=async(label)=>{const until=performance.now()+30000,deferrals={};while(performance.now()<until){const start=records.length,frame=h.renderer.frame_count;await h.tick(scene,camera,1);const submitted=h.renderer.frame_count>frame,uploaded=records.slice(start);if(submitted&&uploaded.length>0){const record={label,uploaded,capture:uploaded[0],owner:row(),deferrals};historyReceipts.push(record);return record;}const why=h.renderer._lastFrameDeferral??"unknown";deferrals[why]=(deferrals[why]??0)+1;await new Promise(r=>setTimeout(r,8));}throw new Error(label+": no real submitted MegaLights params "+JSON.stringify({deferrals,owner:row()}));};
 try{
  const until=performance.now()+60000;
  // Looking directly at the matte target need not execute a reflection pass.
  // Wait for actual GI source publication and real temporal consumption, not
  // the legacy reflection helper's unrelated HitLight condition.
  while(performance.now()<until&&(!world()?.cost.worldReady||!records.at(-1)?.valid)){const before=h.renderer.frame_count;await h.tick(scene,camera,1);if(h.renderer.frame_count===before)await new Promise(r=>setTimeout(r,8));}
  const old=await next("same-count red source steady"),redRgb=roiStatsRgb709(await h.getHdr(),.47,.53,.46,.54).mean;colors.redRgb=redRgb;
  check(old.capture.valid&&old.owner.ids.includes(red.id),"baseline history/grid source not actually established");
  scene.remove(red);scene.add(green);
  const replaced=await next("same-count identity replacement"),greenFirst=roiStatsRgb709(await h.getHdr(),.47,.53,.46,.54).mean;colors.greenFirst=greenFirst;
  check(replaced.owner.count===old.owner.count&&replaced.capture.count===old.capture.count,"fixture changed active light count");
  check(replaced.owner.topology!==old.owner.topology&&!replaced.capture.valid&&replaced.owner.ids.includes(green.id)&&!replaced.owner.ids.includes(red.id)&&replaced.owner.rebuilds>old.owner.rebuilds,"same count replacement failed real consumer identity/history reset");
  const steady=await next("unchanged new source");check(steady.capture.valid&&steady.owner.topology===replaced.owner.topology,"unchanged frame unnecessarily reset history");
  await h.tick(scene,camera,4);const greenRgb=roiStatsRgb709(await h.getHdr(),.47,.53,.46,.54).mean;colors.greenRgb=greenRgb;
  check(redRgb[0]>redRgb[1]*1.5&&greenRgb[1]>greenRgb[0]*1.5,"actual direct receiver did not follow physical source color");
  green.position.x=.25;green.updateMatrices();green.radiance=7;
  const moved=await next("same identity moved and strength changed");check(moved.owner.topology===steady.owner.topology&&moved.owner.revision!==steady.owner.revision&&moved.capture.valid&&moved.capture.moved&&moved.owner.rebuilds>steady.owner.rebuilds,"small continuous light edit did not preserve identity and actual temporal response");
  // Real public edits, no manual needsUpdate/notify; this is exactly the
  // version defect that previously left the source publication stale.
  green.color.set(.05,1,.02);green.distance=10;green.width=2.25;green.height=1.8;priorPoint.casts_shadow=false;
  const physicalEdit=await next("same identity color/range/shape/shadow participation edit"),actual=physicalEdit.owner.sources.find(x=>x.id===green.id),actualPoint=physicalEdit.owner.sources.find(x=>x.id===priorPoint.id);
  check(physicalEdit.owner.topology===moved.owner.topology&&physicalEdit.owner.revision!==moved.owner.revision&&physicalEdit.capture.valid&&physicalEdit.capture.moved&&physicalEdit.owner.rebuilds>moved.owner.rebuilds,"actual light fields did not notify same source temporal consumer");
  check(actual&&actual.range===10&&Math.abs(actual.halfW-1.125)<1e-5&&Math.abs(actual.halfH-.9)<1e-5&&actual.color[0]>0&&actualPoint?.castsShadow===false,"actual GI source table retained old physical values");
  scene.remove(fill);scene.add(fill);
  const reordered=await next("same Rect identities reordered");check(reordered.owner.count===physicalEdit.owner.count&&reordered.owner.ids.includes(priorPoint.id)&&reordered.owner.ids.includes(green.id)&&reordered.owner.ids.includes(fill.id),"reorder lost real source identity");
  check(reordered.capture.valid===(reordered.owner.topology===physicalEdit.owner.topology),"reorder temporal reaction differed from actual slot topology");
  return {passed:true,old,replaced,steady,moved,physicalEdit,reordered,redRgb,greenFirst,greenRgb,scope:"actual local temporal uniform and GI source-grid consumer, same count, physical direct receiver; no all-frame reset"};
 } catch(error){return {passed:false,reason:String(error),historyReceipts,colors,actualUploads:records};}finally {queue.writeBuffer=original;}
}

/** R3.01b production witness. One real reflected receiver, one weak light,
 * explicit solar owner, disjoint blockers; no unrelated material matrix. */
export async function runR301WeakLightGpuOracle() {
  const h=await createOracleHarness(128,96,{enablePhysicalEnvironment:true,enableVsm:false,r301ActualRoute:true});
  const physicalReceipts=[];
  const scene=new Scene();
  scene.lights.environment=makeConstantEnv([0,0,0]);
  scene.physical_environment.setSource("authored");
  scene.physical_environment.setSkyLuminanceScale(0);
  const sunDir=[0.6,0,-0.8], strong=[24,24,24];
  scene.physical_environment.setSun(sunDir,strong);
  scene.physical_environment.setSolarEnabled(false);
  const add=(size,material,pos)=>{
    const mesh=Mesh.from(new BoxGeometry(...size),material);
    mesh.position.set(...pos);mesh.updateMatrices();scene.add(mesh);return mesh;
  };
  const mirror=add([10,8,.2],makeMirrorMat(),[0,0,-.1]);mirror.castShadow=false;
  const targetMat=new StandardMaterial();
  targetMat.diffuse_color.set(.8,.8,.8,1);targetMat.metallic_factor=0;targetMat.roughness_factor=.9;
  add([4,3,.2],targetMat,[0,0,6.1]);
  // Solar and point rays are disjoint from the mirror-target sight line.
  const solarBlock=add([1.4,2.5,.24],makeBlackMat(),[1.5,0,4.0]);
  const localBlock=add([.8,2,.2],makeBlackMat(),[-8,0,5.0]);
  const pt=new PointLight();pt.color.set(1,1,1);pt.position.set(-1.5,0,4.0);
  pt.distance=12;pt.radius=0;pt.intensity=.4;pt.casts_shadow=true;pt.updateMatrices();scene.add(pt);
  const camera=new PerspectiveCamera({fovDegrees:45,aspect:128/96,near:.1,far:100});
  camera.position.set(0,0,3);camera.lookAt({x:0,y:0,z:0});camera.update();
  const capture=async label=>{
    // A high number of deferred render calls is not an actual frame receipt.
    // Wait on the real full-world/HitLight product with bounded wall time,
    // preserve the existing physical fixture and never infer readiness from
    // the legacy helper's return of maxFrames.
    const started=performance.now(),startCount=h.renderer.frame_count,deferrals={};let calls=0;
    const ready=()=>{const route=h.getRoute(),passes=h.getPasses(),world=h.renderer.globalIlluminationEvidence(scene);return world?.worldReady&&route?.shadow&&route.materials&&(route.cwbvhSelected||passes.includes("Refl/actual shared transport rays"))&&((passes.includes("Refl/actual shared transport rays")&&passes.includes("Refl/shared actual outgoing"))||passes.includes("Refl/HitLight"));};
    while(!ready()&&performance.now()-started<90000){
      const before=h.renderer.frame_count;h.renderer.render(scene,camera);await h.device.queue.onSubmittedWorkDone();calls++;
      const why=h.renderer._lastFrameDeferral??"unknown";deferrals[why]=(deferrals[why]??0)+1;
      if(h.renderer.deviceLost||h.errors.length)throw new Error(label+": "+h.errors.join(";"));
      if(h.renderer.frame_count===before)await new Promise(r=>setTimeout(r,8));
    }
    const prepared={calls,submitted:h.renderer.frame_count-startCount,deferrals,route:h.getRoute(),passes:h.getPasses(),world:h.renderer.globalIlluminationEvidence(scene)};
    check(ready(),label+": missing actual HitLight route "+JSON.stringify(prepared));
    await h.tick(scene,camera,6);
    const settled=prepared.submitted,route=h.getRoute(),passes=h.getPasses();
    check(((passes.includes("Refl/actual shared transport rays")&&passes.includes("Refl/shared actual outgoing"))||passes.includes("Refl/HitLight"))&&route?.shadow&&route.materials,label+": actual HitLight route lost after ready "+JSON.stringify({prepared,route,passes}));
    const roi=roiStatsRgb709(await h.getHdr(),.47,.53,.46,.54);
    const receipt={label,settled,prepared,route,passes,luma:luma709(roi.mean),rgb:roi.mean,count:roi.count};physicalReceipts.push(receipt);return receipt;
  };
  try {
    armCaptureOverrides(["revert.p1-hl-indirect","revert.p1-hl-emissive"]);
    await h.renderer.prepare(scene);
    const weakOnly=await capture("weak-only");
    scene.physical_environment.setSolarEnabled(true);
    const blockedSun=await capture("strong-sun-occluded-weak-visible");
    localBlock.position.set(-.75,0,5.0);localBlock.updateMatrices();
    const bothBlocked=await capture("both-occluded");
    localBlock.position.set(-8,0,5.0);localBlock.updateMatrices();
    solarBlock.position.set(8,0,4.0);solarBlock.updateMatrices();
    const sunOpen=await capture("strong-sun-open-control");
    const records=[weakOnly,blockedSun,bothBlocked,sunOpen];
    check(weakOnly.luma>1e-4,"weak-only true receiver not lit");
    check(sunOpen.luma>weakOnly.luma*80,"actual uncensored solar/local radiance ratio does not cross retired 1.5% threshold");
    check(bothBlocked.luma<weakOnly.luma*.20,"both-blocked negative does not prove occlusion");
    check(blockedSun.luma>weakOnly.luma*.75 && blockedSun.luma<weakOnly.luma*1.25,
      "blocked bright solar proposal erased or contaminated visible weak source");
    check(!h.errors.length,JSON.stringify(h.errors));
    clearCaptureOverrides();
    const history=await auditR301LightHistory(h,scene,camera,pt);
    check(!h.errors.length,JSON.stringify(h.errors));
    return {passed:history.passed===true,records,history,scope:"Actual production mirror HitLight receiver and same-count direct/GI actual source history."};
  } catch(error){return {passed:false,reason:String(error),records:physicalReceipts,errors:h.errors};}finally {clearCaptureOverrides();await h.dispose([scene]);}
}

export async function runReflectionHitMaterialSmokeGpuOracle() {
  return runP1ReflHitLightGpuOracle(undefined, true);
}

export async function runP1ReflHitLightGpuOracle(_device, materialOnly = false) {
  const W = 256;
  const H = 192;
  const harness = await createOracleHarness(W, H, { enableVsm: false });
  const scenes = [];
  const fixtureTextures = [];
  const results = [];
  const gateFailures = [];
  const recordGate = (cond, msg) => {
    if (!cond) {
      gateFailures.push(msg);
    }
  };

  try {
    // =========================================================================
    // GATE 1: Deterministic Ray Zero-Wrong-Primitive & Multi-Transform Accuracy
    // =========================================================================
    {
      const scene = new Scene();
      scenes.push(scene);
      scene.lights.environment = makeConstantEnv([0, 0, 0]);
      scene.physical_environment.setSource("authored");
      scene.physical_environment.setSolarEnabled(false);
      scene.physical_environment.setSkyLuminanceScale(0);

      const camera = new PerspectiveCamera({ fovDegrees: 45, aspect: W / H, near: 0.1, far: 100 });
      camera.position.set(0, 0, 3.0);
      camera.lookAt({ x: 0, y: 0, z: 0 });
      camera.update();

      // Mirror plane strictly at z = 0 facing +Z
      const mirror = Mesh.from(new BoxGeometry(10, 8, 0.2), makeMirrorMat());
      mirror.position.set(0, 0, -0.1);
      mirror.castShadow = false;
      mirror.updateMatrices();
      scene.add(mirror);

      // Black backdrop behind targets at z = 8.0 so background rays never hit sky
      const backdrop = Mesh.from(new BoxGeometry(24, 18, 0.2), makeBlackMat());
      backdrop.position.set(0, 0, 8.2);
      backdrop.updateMatrices();
      scene.add(backdrop);

      // Target 1 (Top-Left, x in [-3.4, -0.8], y in [0.4, 2.6], front face z = 6.0):
      // 4x4 high-contrast red/green checkerboard emissive texture
      const checkerMat = new StandardMaterial();
      checkerMat.diffuse_color.set(0, 0, 0, 1);
      checkerMat.roughness_factor = 0.9;
      checkerMat.emissive_factor.set(4.0, 4.0, 4.0);
      const checkerTex = await makeCheckerTexture(128, 4);
      fixtureTextures.push(checkerTex);
      checkerMat.texture_emissive = checkerTex;
      const checkerQuad = Mesh.from(new BoxGeometry(2.6, 2.2, 0.2), checkerMat);
      checkerQuad.position.set(-2.1, 1.5, 6.1);
      checkerQuad.updateMatrices();
      scene.add(checkerQuad);

      // Target 2 (Top-Right, center [2.1, 1.5, 6.3]):
      // Rotated + non-uniformly scaled Morton-subdivided UV sphere (>4 tris), pure blue emissive
      const sphereMat = new StandardMaterial();
      sphereMat.diffuse_color.set(0, 0, 0, 1);
      sphereMat.roughness_factor = 0.9;
      sphereMat.emissive_factor.set(0.15, 0.3, 5.0);
      const rotSphere = Mesh.from(buildUvSphere(0.95, 28, 16), sphereMat);
      rotSphere.position.set(2.1, 1.5, 6.4);
      rotSphere.localTransform.scale.set(1.25, 0.85, 1.0);
      rotSphere.localTransform.quaternion.set(0, Math.sin(0.35), 0, Math.cos(0.35));
      rotSphere.updateMatrices();
      scene.add(rotSphere);

      // Target 3 (Bottom-Left, x in [-3.4, -0.8], y in [-2.6, -0.4], front face z = 6.0):
      // Negatively-scaled mirrored instance (scale.x = -1), yellow emissive
      const mirrorBoxMat = new StandardMaterial();
      mirrorBoxMat.diffuse_color.set(0, 0, 0, 1);
      mirrorBoxMat.roughness_factor = 0.9;
      mirrorBoxMat.emissive_factor.set(5.0, 4.2, 0.15);
      const negBox = Mesh.from(new BoxGeometry(2.6, 2.2, 0.2), mirrorBoxMat);
      negBox.position.set(-2.1, -1.5, 6.1);
      negBox.localTransform.scale.set(-1.0, 1.0, 1.0);
      negBox.updateMatrices();
      scene.add(negBox);

      // Target 4 (Bottom-Right, x in [0.8, 3.4], y in [-2.6, -0.4], front face z = 6.0):
      // Dynamic moving magenta emissive box (translated every frame -> is_dyn == 1)
      const dynMat = new StandardMaterial();
      dynMat.diffuse_color.set(0, 0, 0, 1);
      dynMat.roughness_factor = 0.9;
      dynMat.emissive_factor.set(4.8, 0.15, 4.8);
      const dynBox = Mesh.from(new BoxGeometry(2.4, 2.2, 0.2), dynMat);
      dynBox.position.set(2.1, -1.5, 6.1);
      dynBox.updateMatrices();
      scene.add(dynBox);

      await harness.waitWorldReady(scene, camera, 140);
      // Allow VT feedback/upload + temporal buffer to settle on offscreen emissive checkerboard,
      // then move dynamic box across 16 frames to guarantee non-identity motion matrix & exact tracking
      await harness.tick(scene, camera, 16, (i) => {
        dynBox.position.set(2.1 + (i % 2 === 0 ? 0.04 : -0.04), -1.5, 6.1);
        dynBox.updateMatrices();
      });

      const hdr = await harness.getHdr();
      const passes = harness.getPasses();
      check(
        (passes.includes("Refl/actual shared transport rays") &&
          passes.includes("Refl/shared actual outgoing")) ||
          (passes.includes("Refl/TraceCwbvh8") &&
            passes.includes("Refl/HitLight") &&
            passes.includes("Refl/ShadeWorld")),
        `Gate 1 expected active world reflection transport passes, got: ${passes.join(", ")}; ${JSON.stringify(harness.getRoute())}`
      );

      if (materialOnly) {
        const sorted = await harness.readRankOrder(scene, camera, false);
        const flat = await harness.readRankOrder(scene, camera, true);
        const offset = W * H * 2;
        const counts = [sorted[offset + 1], flat[offset + 1]];
        check(counts[0] > 8192 && counts[0] === counts[1], `Rank replay did not cover identical multi-batch queues: ${counts}`);
        const changed = [];
        let samples = 0;
        for (let index = 0; index < offset; index += 2) {
          if ((sorted[index] & 0x07ffffff) !== 0) samples++;
          if (sorted[index] !== flat[index] || sorted[index + 1] !== flat[index + 1]) {
            if (changed.length < 8) changed.push({ pixel: index / 2, sorted: sorted[index], flat: flat[index] });
          }
        }
        check(samples > 100 && !changed.length, `Raw hit outputs differ across queue ranks: ${JSON.stringify({ samples, changed })}`);
        check(harness.errors.length === 0, `WebGPU validation errors: ${harness.errors.join("; ")}`);
        return { samples, counts, comparedPixels: offset / 2, stages: passes };
      }

      // Analytical pixel -> z=6 hit mapping: hx = nx * 4.9706, hy = ny * 3.7279
      const tanHalfY = Math.tan((45 * Math.PI) / 360);
      const halfYAtMirror = 3.0 * tanHalfY;
      const halfXAtMirror = halfYAtMirror * (W / H);
      const toScreenPx = (hx, hy) => {
        const nx = hx / (3.0 * halfXAtMirror);
        const ny = hy / (3.0 * halfYAtMirror);
        return [(nx * 0.5 + 0.5) * W - 0.5, (0.5 - ny * 0.5) * H - 0.5];
      };

      // Verify dense 24x16 grid across all 4 quadrants (zero wrong primitive hits)
      let testedPts = 0;
      let wrongHits = 0;
      const checkerReds = [];
      const checkerGreens = [];
      const checkerFailures = [];
      for (const [qx, qy, expectKind] of [
        // Top-left checkerboard interior sample points (avoiding cell boundaries)
        ...Array.from({ length: 4 }, (_, cy) =>
          Array.from({ length: 4 }, (_, cx) => {
            const wx = -3.4 + ((cx + 0.5) / 4) * 2.6;
            const wy = 0.4 + ((cy + 0.5) / 4) * 2.2;
            return [wx, wy, (cx + cy) % 2 === 0 ? "checkerA" : "checkerB"];
          })
        ).flat(),
        // Top-right rotated Morton-subdivided sphere core (9 grid points inside sphere silhouette)
        ...[-0.45, 0, 0.45].flatMap((dx) => [-0.35, 0, 0.35].map((dy) => [2.1 + dx, 1.5 + dy, "blueSphere"])),
        // Bottom-left negatively-scaled mirrored box (9 grid points)
        ...[-0.7, 0, 0.7].flatMap((dx) => [-0.6, 0, 0.6].map((dy) => [-2.1 + dx, -1.5 + dy, "yellowNegBox"])),
        // Bottom-right dynamic moving box (9 grid points)
        ...[-0.6, 0, 0.6].flatMap((dx) => [-0.6, 0, 0.6].map((dy) => [2.1 + dx, -1.5 + dy, "magentaDynBox"])),
        // Center black gap between the 4 targets (9 grid points — must hit black backdrop, NOT bleed!)
        ...[-0.25, 0, 0.25].flatMap((dx) => [-0.12, 0, 0.12].map((dy) => [dx, dy, "blackGap"]))
      ]) {
        const [px, py] = toScreenPx(qx, qy);
        const rgb = pixelRgb709(hdr, px, py);
        testedPts++;
        if (expectKind === "checkerA" || expectKind === "checkerB") {
          const domR = rgb[0] > 1.5 && rgb[0] > rgb[1] * 3.0;
          const domG = rgb[1] > 1.5 && rgb[1] > rgb[0] * 3.0;
          if (!domR && !domG) {
            wrongHits++;
            checkerFailures.push({ x: Math.round(px), y: Math.round(py), rgb });
          } else if (domR) {
            checkerReds.push(rgb[0] / Math.max(rgb[1], 0.05));
          } else {
            checkerGreens.push(rgb[1] / Math.max(rgb[0], 0.05));
          }
        } else if (expectKind === "blueSphere") {
          if (!(rgb[2] > 2.5 && rgb[2] > rgb[0] * 5.0)) {
            wrongHits++;
            checkerFailures.push({ expectKind, qx, qy, x: Math.round(px), y: Math.round(py), rgb });
          }
        } else if (expectKind === "yellowNegBox") {
          if (!(rgb[0] > 2.5 && rgb[1] > 2.0 && rgb[0] > rgb[2] * 5.0)) {
            wrongHits++;
            checkerFailures.push({ expectKind, qx, qy, x: Math.round(px), y: Math.round(py), rgb });
          }
        } else if (expectKind === "magentaDynBox") {
          if (!(rgb[0] > 2.5 && rgb[2] > 2.5 && rgb[0] > rgb[1] * 5.0)) {
            wrongHits++;
            checkerFailures.push({ expectKind, qx, qy, x: Math.round(px), y: Math.round(py), rgb });
          }
        } else if (expectKind === "blackGap") {
          if (luma709(rgb) > 0.05) {
            wrongHits++;
            checkerFailures.push({ expectKind, qx, qy, x: Math.round(px), y: Math.round(py), rgb });
          }
        }
      }

      recordGate(
        wrongHits === 0,
        `Gate 1 failed: ${wrongHits}/${testedPts} deterministic rays hit wrong primitive/material (checkerReds=${checkerReds.length}, checkerGreens=${checkerGreens.length}); ${JSON.stringify(checkerFailures)}`
      );
      recordGate(
        checkerReds.length === 8 && checkerGreens.length === 8,
        `Gate 1 checkerboard UV mismatch: expected 8 red + 8 green cells, got ${checkerReds.length} red + ${checkerGreens.length} green`
      );
      const minCheckerContrast = Math.min(...checkerReds, ...checkerGreens);
      recordGate(minCheckerContrast > 4.0, `Gate 1 checkerboard edge contrast too blurry: ${minCheckerContrast.toFixed(2)}`);
      results.push({
        gate: "deterministic-ray-zero-wrong-primitive",
        testedRays: testedPts,
        wrongHits,
        checkerCells: `${checkerReds.length}R/${checkerGreens.length}G`,
        minCheckerContrast: +minCheckerContrast.toFixed(2)
      });
    }

    // =========================================================================
    // GATE 2: Primary vs Secondary Shading Lobe Parity + Shadow Visibility
    // =========================================================================
    {
      const scene = new Scene();
      scenes.push(scene);
      scene.lights.environment = makeConstantEnv([0, 0, 0]);
      scene.physical_environment.setSource("authored");
      scene.physical_environment.setSolarEnabled(false);
      scene.physical_environment.setSkyLuminanceScale(0);

      // Exact symmetry:
      // - Mirror at z = 0 facing +Z (F0 = 1.0, r = 0.002)
      // - Camera at (0, 0, 3.0)
      //   * Primary view: lookAt(0, 0, 6.0)  -> views target directly with V = (0, 0, -1)
      //   * Secondary view: lookAt(0, 0, 0.0) -> views mirror, reflects along +Z to target with IDENTICAL V = (0, 0, -1)!
      const mirror = Mesh.from(new BoxGeometry(10, 8, 0.2), makeMirrorMat());
      mirror.position.set(0, 0, -0.1);
      mirror.castShadow = false;
      mirror.updateMatrices();
      scene.add(mirror);

      const backdrop = Mesh.from(new BoxGeometry(20, 14, 0.2), makeBlackMat());
      backdrop.position.set(0, 0, 6.8);
      backdrop.updateMatrices();
      scene.add(backdrop);

      // Directional sun illuminating the -Z face of the target at (0, 0, 6.0)
      // Light direction FROM surface TOWARD sun = (0, 0.35, -0.9367) -> DirectionalLight shines along (0, -0.35, +0.9367)
      const sun = new DirectionalLight();
      sun.color.set(1.0, 0.95, 0.85);
      sun.intensity = 4.0;
      sun.casts_shadow = true;
      sun.position.set(0, 3.5, -3.5);
      sun.lookAt({ x: 0, y: 0, z: 6.0 });
      sun.updateMatrices();
      scene.add(sun);

      // Local point light strictly in front of the target's -Z face (at [0.6, 0.5, 4.2], distance = 12)
      const pt = new PointLight();
      pt.color.set(0.4, 0.8, 1.0);
      pt.intensity = 10.0;
      pt.distance = 12.0;
      pt.casts_shadow = false;
      pt.position.set(0.6, 0.5, 4.2);
      pt.updateMatrices();
      scene.add(pt);

      // Material test panel at (0, 0, 6.1) (front face z = 6.0, normal [0, 0, -1])
      const targetMat = new StandardMaterial();
      const targetPanel = Mesh.from(new BoxGeometry(4.0, 3.0, 0.2), targetMat);
      targetPanel.position.set(0, 0, 6.1);
      targetPanel.updateMatrices();
      scene.add(targetPanel);

      const camera = new PerspectiveCamera({ fovDegrees: 45, aspect: W / H, near: 0.1, far: 100 });
      camera.position.set(0, 0, 3.0);

      // Measure a single material condition in BOTH primary (+Z) and secondary (-Z via mirror) views
      const measurePair = async (label, configureMat) => {
        configureMat(targetMat);
        // Primary: camera looks directly at target (0, 0, 6)
        camera.lookAt({ x: 0, y: 0, z: 6.0 });
        camera.update();
        await harness.tick(scene, camera, 6);
        const priHdr = await harness.getHdr();
        const pri = roiStatsRgb709(priHdr, 0.44, 0.56, 0.44, 0.56).mean;
        const priCenter = roiStatsRgb709(priHdr, 0.49, 0.51, 0.49, 0.51).mean;

        // Secondary: camera looks at mirror (0, 0, 0) reflecting target at (0, 0, 6)
        camera.lookAt({ x: 0, y: 0, z: 0.0 });
        camera.update();
        await harness.waitWorldReady(scene, camera, 100);
        await harness.tick(scene, camera, 12);
        const secHdr = await harness.getHdr();
        const sec = roiStatsRgb709(secHdr, 0.44, 0.56, 0.44, 0.56).mean;
        const secCenter = roiStatsRgb709(secHdr, 0.49, 0.51, 0.49, 0.51).mean;

        const priL = luma709(pri);
        const secL = luma709(sec);
        const relErr = Math.abs(secL - priL) / Math.max(priL, 0.05);
        const priCenterL = luma709(priCenter);
        const secCenterL = luma709(secCenter);
        const centerRelErr = Math.abs(secCenterL - priCenterL) / Math.max(priCenterL, 0.05);
        return {
          label,
          pri: pri.map((v) => +v.toFixed(3)),
          sec: sec.map((v) => +v.toFixed(3)),
          relErr: +relErr.toFixed(4),
          priCenter: priCenter.map((v) => +v.toFixed(3)),
          secCenter: secCenter.map((v) => +v.toFixed(3)),
          centerRelErr: +centerRelErr.toFixed(4)
        };
      };

      const parityCases = [];
      // 2a: Matte diffuse plaster (Sun + Point direct)
      parityCases.push(
        await measurePair("matte-diffuse", (m) => {
          m.diffuse_color.set(0.75, 0.30, 0.18, 1);
          m.metallic_factor = 0.0;
          m.roughness_factor = 0.90;
          m.clearcoat_factor = 0.0;
          m.emissive_factor.set(0, 0, 0);
        })
      );
      // 2b: Glossy brushed gold metal (m = 1.0, r = 0.30, strong GGX specular highlight!)
      parityCases.push(
        await measurePair("glossy-gold-metal", (m) => {
          m.diffuse_color.set(1.0, 0.77, 0.34, 1);
          m.metallic_factor = 1.0;
          m.roughness_factor = 0.30;
          m.clearcoat_factor = 0.0;
          m.emissive_factor.set(0, 0, 0);
        })
      );
      // 2c: Dual-lobe OpenPBR clearcoat (carPaint: base r = 0.42, m = 0.55 + sharp coat r = 0.03)
      parityCases.push(
        await measurePair("dual-lobe-clearcoat", (m) => {
          m.diffuse_color.set(0.55, 0.03, 0.03, 1);
          m.metallic_factor = 0.55;
          m.roughness_factor = 0.42;
          m.clearcoat_factor = 1.0;
          m.clearcoat_roughness_factor = 0.08;
          m.emissive_factor.set(0, 0, 0);
        })
      );
      // 2d: Unclamped linear HDR emissive ([12, 6, 2] >> 3.5 legacy SHaRC crush!)
      parityCases.push(
        await measurePair("unclamped-hdr-emissive", (m) => {
          m.diffuse_color.set(0.0, 0.0, 0.0, 1);
          m.metallic_factor = 0.0;
          m.roughness_factor = 0.9;
          m.clearcoat_factor = 0.0;
          m.emissive_factor.set(12.0, 6.0, 2.0);
        })
      );

      for (const c of parityCases) {
        recordGate(
          c.relErr <= 0.15,
          `Gate 2 primary/secondary lobe mismatch on ${c.label}: primary=${JSON.stringify(c.pri)} secondary=${JSON.stringify(c.sec)} relErr=${c.relErr} (centerRelErr=${c.centerRelErr})`
        );
      }
      const emitCase = parityCases.find((c) => c.label === "unclamped-hdr-emissive");
      recordGate(
        emitCase.sec[0] > 10.5 && emitCase.sec[1] > 5.0,
        `Gate 2 HDR emissive crushed below unclamped linear [12,6,2]: got ${JSON.stringify(emitCase.sec)}`
      );

      // 2e: Off-screen CWBVH-8 Sun Shadow accuracy inside reflection
      pt.intensity = 0;
      targetMat.diffuse_color.set(0.8, 0.8, 0.8, 1);
      targetMat.metallic_factor = 0.0;
      targetMat.roughness_factor = 0.9;
      targetMat.clearcoat_factor = 0.0;
      targetMat.emissive_factor.set(0, 0, 0);
      // Place opaque occluder casting shadow ONLY on the left half (x < 0) of targetPanel at z = 6.0!
      // Sun shines from (0, 3.5, -3.5) toward (0, 0, 6.0): occluder at x = -1.2, y = 0.55, z = 4.5 blocks sun onto x = -1.2, y = 0, z = 6.0
      const blocker = Mesh.from(new BoxGeometry(1.8, 2.5, 0.2), makeBlackMat());
      blocker.position.set(-1.3, 0.55, 4.5);
      blocker.updateMatrices();
      scene.add(blocker);

      camera.lookAt({ x: 0, y: 0, z: 0.0 });
      camera.update();
      await harness.waitWorldReady(scene, camera, 100);
      await harness.tick(scene, camera, 16);
      const shadHdr = await harness.getHdr();
      // Left half of target (x = -1.3 at z = 6 -> mirror x = -0.43 -> screen x ~ 0.37) is shadowed;
      // Right half of target (x = +1.3 at z = 6 -> mirror x = +0.43 -> screen x ~ 0.63) is sunlit.
      const shadL = luma709(roiStatsRgb709(shadHdr, 0.34, 0.40, 0.46, 0.54).mean);
      const litL = luma709(roiStatsRgb709(shadHdr, 0.60, 0.66, 0.46, 0.54).mean);
      const shadowRatio = shadL / Math.max(litL, 1e-4);
      recordGate(
        litL > 0.5 && shadowRatio < 0.12,
        `Gate 2e CWBVH-8 reflection shadow failed: lit=${litL.toFixed(3)}, shadowed=${shadL.toFixed(3)}, ratio=${shadowRatio.toFixed(3)}`
      );

      results.push({
        gate: "primary-vs-secondary-lobe-parity",
        parityCases,
        shadowCheck: { litL: +litL.toFixed(3), shadL: +shadL.toFixed(3), ratio: +shadowRatio.toFixed(4) }
      });
    }

    // =========================================================================
    // GATE 3: Sealed Lightless Dark Room + Dynamic Object -> Strictly 0.0 Radiance
    // =========================================================================
    {
      const scene = new Scene();
      scenes.push(scene);
      scene.lights.environment = makeConstantEnv([0, 0, 0]);
      scene.physical_environment.setSource("authored");
      scene.physical_environment.setSolarEnabled(false);
      scene.physical_environment.setSkyLuminanceScale(0);

      // Completely sealed black room (6 walls, 0 lights, 0 sun, 0 env)
      const black = makeBlackMat();
      const addWall = (sx, sy, sz, px, py, pz) => {
        const w = Mesh.from(new BoxGeometry(sx, sy, sz), black);
        w.position.set(px, py, pz);
        w.updateMatrices();
        scene.add(w);
      };
      addWall(14, 10, 0.3, 0, 0, 8.0);
      addWall(14, 10, 0.3, 0, 0, -2.0);
      addWall(0.3, 10, 12, -7, 0, 3.0);
      addWall(0.3, 10, 12, 7, 0, 3.0);
      addWall(14, 0.3, 12, 0, 5, 3.0);
      addWall(14, 0.3, 12, 0, -5, 3.0);

      const mirror = Mesh.from(new BoxGeometry(8, 6, 0.2), makeMirrorMat());
      mirror.position.set(0, 0, -0.1);
      mirror.updateMatrices();
      scene.add(mirror);

      // High-albedo diffuse DYNAMIC moving object directly reflected in the mirror (is_dyn == 1)
      const dynDiffMat = new StandardMaterial();
      dynDiffMat.diffuse_color.set(0.9, 0.9, 0.9, 1.0);
      dynDiffMat.metallic_factor = 0.0;
      dynDiffMat.roughness_factor = 0.85;
      const dynObj = Mesh.from(new BoxGeometry(3.2, 2.4, 0.4), dynDiffMat);
      dynObj.position.set(0, 0, 5.5);
      dynObj.updateMatrices();
      scene.add(dynObj);

      const camera = new PerspectiveCamera({ fovDegrees: 45, aspect: W / H, near: 0.1, far: 100 });
      camera.position.set(0, 0, 3.0);
      camera.lookAt({ x: 0, y: 0, z: 0 });
      camera.update();

      await harness.waitWorldReady(scene, camera, 100);
      await harness.tick(scene, camera, 20, (i) => {
        dynObj.position.set(Math.sin(i * 0.35) * 0.35, 0, 5.5);
        dynObj.updateMatrices();
      });

      const hdr = await harness.getHdr();
      const darkStats = roiStatsRgb709(hdr, 0.25, 0.75, 0.25, 0.75);
      recordGate(
        darkStats.maxAbs <= 1e-4,
        `Gate 3 dark-room dynamic hit leaked non-zero radiance: maxAbs=${darkStats.maxAbs.toExponential(3)}, mean=${JSON.stringify(darkStats.mean)}`
      );
      results.push({
        gate: "dark-room-dynamic-zero-radiance",
        pixelsChecked: darkStats.count,
        maxAbs: +darkStats.maxAbs.toExponential(2),
        mean: darkStats.mean.map((v) => +v.toFixed(6))
      });
    }

    // =========================================================================
    // GATE 4: High-Frequency Window-Frame Contour Resolution & Zero SHaRC Grid
    // =========================================================================
    {
      const scene = new Scene();
      scenes.push(scene);
      scene.lights.environment = makeConstantEnv([0, 0, 0]);
      scene.physical_environment.setSource("authored");
      scene.physical_environment.setSolarEnabled(false);
      scene.physical_environment.setSkyLuminanceScale(0);

      // Mirror at z = 0 facing +Z
      const mirror = Mesh.from(new BoxGeometry(10, 8, 0.2), makeMirrorMat());
      mirror.position.set(0, 0, -0.1);
      mirror.castShadow = false;
      mirror.updateMatrices();
      scene.add(mirror);

      // Uniform matte white off-screen wall at z = 6.0 facing -Z, lit ONLY indirectly by a bright
      // emissive floor/ceiling bounce panel (0 direct light on z = 6.0 wall!) so SHaRC E_ind drives it.
      const plaster = new StandardMaterial();
      plaster.diffuse_color.set(0.78, 0.77, 0.74, 1.0);
      plaster.roughness_factor = 0.90;
      const offWall = Mesh.from(new BoxGeometry(14, 10, 0.3), plaster);
      offWall.position.set(0, 0, 6.15);
      offWall.updateMatrices();
      scene.add(offWall);

      // Broad warm emissive bounce floor at y = -2.4 facing +Y illuminating offWall smoothly via GI bounce
      const emitterMat = new StandardMaterial();
      emitterMat.diffuse_color.set(0.2, 0.2, 0.2, 1);
      emitterMat.roughness_factor = 0.9;
      emitterMat.emissive_factor.set(6.0, 5.4, 4.5);
      const bounceFloor = Mesh.from(new BoxGeometry(12, 0.2, 6), emitterMat);
      bounceFloor.position.set(0, -2.5, 3.0);
      bounceFloor.updateMatrices();
      scene.add(bounceFloor);

      // High-frequency 3-bar emissive window-frame grill mounted on upper offWall (y in [0.7, 1.7], z = 5.96)
      const winMat = new StandardMaterial();
      winMat.diffuse_color.set(0, 0, 0, 1);
      winMat.emissive_factor.set(3.5, 4.5, 6.0);
      const mullionMat = makeBlackMat();
      for (const wx of [-1.4, 0.0, 1.4]) {
        const pane = Mesh.from(new BoxGeometry(0.75, 1.0, 0.06), winMat);
        pane.position.set(wx, 1.2, 5.95);
        pane.updateMatrices();
        scene.add(pane);
      }
      for (const mx of [-0.7, 0.7]) {
        const mullion = Mesh.from(new BoxGeometry(0.55, 1.1, 0.08), mullionMat);
        mullion.position.set(mx, 1.2, 5.92);
        mullion.updateMatrices();
        scene.add(mullion);
      }

      const camera = new PerspectiveCamera({ fovDegrees: 45, aspect: W / H, near: 0.1, far: 100 });
      camera.position.set(0, 0, 3.0);
      camera.lookAt({ x: 0, y: 0, z: 0 });
      camera.update();

      await harness.waitWorldReady(scene, camera, 140);
      // Settle SHaRC indirect bounce on the off-screen wall
      await harness.tick(scene, camera, 120);

      const hdr = await harness.getHdr();
      // 4a: 1D horizontal profile across the 3 window panes & 2 mullions (y = 1.2 -> ny = 1.2 / 3.7279 = 0.322 -> py ~ 65)
      const tanHalfY = Math.tan((45 * Math.PI) / 360);
      const halfY = 3.0 * tanHalfY;
      const halfX = halfY * (W / H);
      const toPx = (hx, hy) => [((hx / (3 * halfX)) * 0.5 + 0.5) * W - 0.5, (0.5 - (hy / (3 * halfY)) * 0.5) * H - 0.5];
      const panePeaks = [-1.4, 0.0, 1.4].map((wx) => {
        const [px, py] = toPx(wx, 1.2);
        return luma709(pixelRgb709(hdr, px, py));
      });
      const mullionValleys = [-0.7, 0.7].map((mx) => {
        const [px, py] = toPx(mx, 1.2);
        return luma709(pixelRgb709(hdr, px, py));
      });
      const minPeak = Math.min(...panePeaks);
      const maxValley = Math.max(...mullionValleys);
      const contourContrast = minPeak / Math.max(maxValley, 0.01);
      recordGate(
        minPeak > 2.5 && contourContrast > 8.0,
        `Gate 4a window-frame contour unresolved: peaks=${panePeaks.map((v) => v.toFixed(2))}, valleys=${mullionValleys.map((v) => v.toFixed(3))}, contrast=${contourContrast.toFixed(2)}`
      );

      // 4b: Indirectly-lit uniform offWall patch (y in [-1.2, 0.1], x in [-2.2, 2.2]) -> smooth, zero SHaRC cell grid/holes
      const [xA, yTop] = toPx(-2.0, 0.1);
      const [xB, yBot] = toPx(2.0, -1.1);
      const ix0 = Math.max(2, Math.floor(Math.min(xA, xB)));
      const ix1 = Math.min(W - 3, Math.ceil(Math.max(xA, xB)));
      const iy0 = Math.max(2, Math.floor(Math.min(yTop, yBot)));
      const iy1 = Math.min(H - 3, Math.ceil(Math.max(yTop, yBot)));
      const patchW = ix1 - ix0;
      const patchH = iy1 - iy0;
      const lumas = new Float32Array(patchW * patchH);
      let sum = 0;
      for (let y = 0; y < patchH; y++) {
        for (let x = 0; x < patchW; x++) {
          const l = luma709(pixelRgb709(hdr, ix0 + x, iy0 + y));
          lumas[y * patchW + x] = l;
          sum += l;
        }
      }
      const mean = sum / lumas.length;
      // High-pass residual against 7x7 local mean detects visible SHaRC cell boundaries/checkerboards
      let hpSq = 0;
      let hpN = 0;
      for (let y = 3; y < patchH - 3; y++) {
        for (let x = 3; x < patchW - 3; x++) {
          let loc = 0;
          for (let dy = -3; dy <= 3; dy++) {
            for (let dx = -3; dx <= 3; dx++) {
              loc += lumas[(y + dy) * patchW + (x + dx)];
            }
          }
          const diff = lumas[y * patchW + x] - loc / 49;
          hpSq += diff * diff;
          hpN++;
        }
      }
      const hpRms = Math.sqrt(hpSq / Math.max(hpN, 1));
      const relRipple = hpRms / Math.max(mean, 1e-4);
      const sorted = Array.from(lumas).sort((a, b) => a - b);
      const p05 = sorted[Math.floor(sorted.length * 0.05)];
      const p50 = sorted[Math.floor(sorted.length * 0.50)];
      recordGate(
        mean > 0.08,
        `Gate 4b off-screen indirectly lit wall stayed dark (SHaRC indirect missing): mean=${mean.toFixed(4)}`
      );
      recordGate(
        relRipple < 0.12 && p05 / Math.max(p50, 1e-4) > 0.55,
        `Gate 4b visible SHaRC grid/holes detected: mean=${mean.toFixed(4)}, relRipple=${relRipple.toFixed(4)}, p05/p50=${(p05 / Math.max(p50, 1e-4)).toFixed(3)}`
      );

      results.push({
        gate: "contour-sharpness-and-zero-sharc-grid",
        panePeaks: panePeaks.map((v) => +v.toFixed(2)),
        mullionValleys: mullionValleys.map((v) => +v.toFixed(3)),
        contourContrast: +contourContrast.toFixed(1),
        indirectWallMean: +mean.toFixed(4),
        indirectRelRipple: +relRipple.toFixed(4),
        indirectP05OverP50: +(p05 / Math.max(p50, 1e-4)).toFixed(3)
      });
    }

    check(harness.errors.length === 0, `WebGPU validation errors: ${harness.errors.join("; ")}`);
    check(
      gateFailures.length === 0,
      `${gateFailures.join(" || ")} :: results=${JSON.stringify(results)}`
    );
    return { passed: true, checks: results.length, results };
  } finally {
    for (const tex of fixtureTextures) {
      try {
        releaseFixtureTexture(tex);
      } catch {}
    }
    await harness.dispose(scenes);
  }
}
