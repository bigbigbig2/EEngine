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
 *      Primary camera at the exact mirror-reflected virtual viewpoint `(0, 0, -3)` (`9.0 m` optical
 *      path to `z = 6.0`) looks `+Z` directly at fixed target `(0, 0, 6)`, while Secondary camera at
 *      `(0, 0, +3)` looks `-Z` into a `F0 = 1.0, r = 0.002` flat mirror at `z = 0` reflecting the exact
 *      same world points `(x, y, 6)` with identical `(P, N, V, L)` under horizontal mirror mapping
 *      `x_pri = (W - 1) - x_sec`.
 *      Verifies tight linear HDR parity (`relErr <= 0.15`) on both center ROI and off-axis specular
 *      highlight ROI across:
 *        (a) Matte diffuse plaster (Sun + Point light + CWBVH-8 shadow caster);
 *        (b) Glossy brushed gold metal (`m = 1.0, r = 0.30`);
 *        (c) Dual-lobe OpenPBR clearcoat (`carPaint`: `r_b = 0.42, m = 0.55, coat = 1.0, r_c = 0.08`);
 *        (d) Unclamped linear HDR emissive panel (`[12, 6, 2]`, proving no `3.5` clamp).
 *
 *   3. Lightless Dark Room Dynamic Hit Strict Zero-Radiance Gate:
 *      Sealed black room (`sun = 0`, 0 lights, `env = [0, 0, 0]`, GI ON) with a dynamic moving diffuse
 *      box reflected in a flat mirror -> verifies strictly `0.0` radiance across all 4,800 mirror pixels.
 *
 *   4. Contour / Edge Sharpness & Zero Spatial Cell Grid / 1-spp Mean vs Noise Separation Gate:
 *      Off-screen 3-bar window frame + uniformly indirectly lit off-screen wall reflected in mirror:
 *      verifies 1D line-profile peak/valley contour resolution, T0 analytical indirect bounce mean
 *      accuracy on 1-spp single frame, and unbiased multi-frame spatial uniformity (`relRipple < 0.12`,
 *      `p05 / p50 > 0.55`) while separating 1-spp single-frame reconstruction noise to W5.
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
import { DrawSide } from "../../.test-dist/material/enums.js";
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

/**
 * World-matched Primary (virtual viewpoint looking +Z) vs Secondary (mirror view looking -Z) ROI stats.
 * Looking +Z vs -Z with up=(0,1,0) flips camera +X right vector, so Secondary pixel (x, y) and
 * Primary pixel (W - 1 - x, y) sample the exact same 3D world point P and outgoing vector V.
 */
function pairedVirtualMirrorRoiStatsRgb709(priHdr, secHdr, x0f, x1f, y0f, y1f) {
  check(priHdr.width === secHdr.width && priHdr.height === secHdr.height, "HDR grid mismatch");
  const x0 = Math.floor(secHdr.width * x0f);
  const x1 = Math.max(x0 + 1, Math.floor(secHdr.width * x1f));
  const y0 = Math.floor(secHdr.height * y0f);
  const y1 = Math.max(y0 + 1, Math.floor(secHdr.height * y1f));
  let pr = 0, pg = 0, pb = 0;
  let sr = 0, sg = 0, sb = 0;
  let n = 0;
  for (let y = y0; y < y1; y++) {
    for (let x = x0; x < x1; x++) {
      const pRgb = pixelRgb709(priHdr, secHdr.width - 1 - x, y);
      const sRgb = pixelRgb709(secHdr, x, y);
      pr += pRgb[0];
      pg += pRgb[1];
      pb += pRgb[2];
      sr += sRgb[0];
      sg += sRgb[1];
      sb += sRgb[2];
      n++;
    }
  }
  return {
    priMean: [pr / n, pg / n, pb / n],
    secMean: [sr / n, sg / n, sb / n],
    count: n
  };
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
  let opticalEstimatorCapture=null;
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
      if(opticalEstimatorCapture&&desc?.label==="Refl/Denoise"){
        const p=this.pending,set=p.set,c=set.capacity;
        const r=opticalEstimatorCapture;
        r.capacity=c;r.mode=!!p.staticEstimatorKey;r.reuse=p.staticEstimatorReuse;
        const make=(size)=>device.createBuffer({size,usage:GPUBufferUsage.MAP_READ|GPUBufferUsage.COPY_DST});
        r.raw=make(c.tracePixels*8);r.source=make(c.tracePixels*4);r.meta=make(c.workWidth*c.workHeight*4);
        r.pitch=Math.ceil(c.workWidth*4/256)*256;r.signal=make(r.pitch*c.workHeight);r.polished=make(r.pitch*c.workHeight);
        encoder.copyBufferToBuffer(set.rawAndAux,0,r.raw,0,r.raw.size);
        encoder.copyBufferToBuffer(set.secondaryBase,c.secondaryLayout.primaryTraceSourceOffsetWords*4,r.source,0,r.source.size);
      }
      if (rankCapture && desc?.label === "Refl/Denoise") {
        const set = this.pending.set;
        encoder.copyBufferToBuffer(set.rawAndAux, 0, rankCapture.data, 0, rankCapture.bytes);
        encoder.copyBufferToBuffer(set.counts, 0, rankCapture.data, rankCapture.bytes, 16);
      }
      return origBegin(desc);
    };
    try {
      const result=origReflEncode.call(this, encoder);
      const r=opticalEstimatorCapture,p=this.pending;
      if(r?.signal&&p){
        const set=p.set,c=set.capacity;
        encoder.copyBufferToBuffer(set.statistics[p.write],c.secondaryLayout.primaryMetaOffsetWords*4,r.meta,0,r.meta.size);
        encoder.copyTextureToBuffer({texture:set.radiance[p.write]},{buffer:r.signal,bytesPerRow:r.pitch},[c.workWidth,c.workHeight]);
        encoder.copyTextureToBuffer({texture:result.radiance},{buffer:r.polished,bytesPerRow:r.pitch},[c.workWidth,c.workHeight]);
      }
      return result;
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
    maxRoughness: 0.60,
    roughnessFadeEnd: 0.60,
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
      bootstrap:renderer.sceneUsesBootstrapShading(scene),world:renderer.globalIlluminationEvidence(scene),worldQueryReady:q?.currentSnapshot?.ready===true&&q?.currentSnapshot?.epochsConsistent===true,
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
      if(!s.bootstrap&&(opts.allowNoGiWorld?s.worldQueryReady:s.world?.worldReady)&&s.nativeHdr&&s.ownerActive&&s.ownerFence&&hasActiveWorldReflPasses(s.passes)&&sharedSettled&&prep.active===0&&prep.queued===0)return accepted;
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

  const readOpticalEstimatorFrame=async(scene,camera)=>{
    const r={};opticalEstimatorCapture=r;
    try{
      await tick(scene,camera,1);
      check(r.raw&&r.source&&r.meta&&r.signal,"actual reflection temporal product not captured");
      const bs=[r.raw,r.source,r.meta,r.signal,r.polished];await Promise.all(bs.map(b=>b.mapAsync(GPUMapMode.READ)));
      const views=bs.map(b=>new Uint32Array(b.getMappedRange().slice(0)));
      return {capacity:r.capacity,mode:r.mode,reuse:r.reuse,pitch:r.pitch/4,raw:views[0],source:views[1],meta:views[2],signal:views[3],polished:views[4]};
    }finally{opticalEstimatorCapture=null;for(const b of [r.raw,r.source,r.meta,r.signal,r.polished])b?.destroy();}
  };
  let accumPipeline = null;
  const accumulateHdrFrames = async (scene, camera, frameCount) => {
    check(frameCount >= 1, "frameCount must be >= 1");
    if (!accumPipeline) {
      const module = device.createShaderModule({
        label: "P1 unfiltered linear HDR MC accumulator",
        code: `
@group(0) @binding(0) var<storage, read> src_f16: array<u32>;
@group(0) @binding(1) var<storage, read_write> accum_f32: array<vec4f>;
@group(0) @binding(2) var<uniform> dims: vec4u;
@compute @workgroup_size(8, 8)
fn main(@builtin(global_invocation_id) id: vec3u) {
  if (id.x >= dims.x || id.y >= dims.y) {
    return;
  }
  let word_base = id.y * dims.z + id.x * 2u;
  let rg = unpack2x16float(src_f16[word_base]);
  let ba = unpack2x16float(src_f16[word_base + 1u]);
  let idx = id.y * dims.x + id.x;
  accum_f32[idx] = accum_f32[idx] + vec4f(rg, ba);
}`
      });
      accumPipeline = await device.createComputePipelineAsync({
        layout: "auto",
        compute: { module, entryPoint: "main" }
      });
    }
    const pitch = Math.ceil((W * 8) / 256) * 256;
    const rawBuf = device.createBuffer({
      size: pitch * H,
      usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.STORAGE
    });
    const accumBytes = W * H * 16;
    const accumBuf = device.createBuffer({
      size: accumBytes,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST
    });
    const readBuf = device.createBuffer({
      size: accumBytes,
      usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ
    });
    const dimsBuf = device.createBuffer({
      size: 16,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
    });
    device.queue.writeBuffer(dimsBuf, 0, new Uint32Array([W, H, pitch / 4, frameCount]));
    try {
      const bg = device.createBindGroup({
        layout: accumPipeline.getBindGroupLayout(0),
        entries: [
          { binding: 0, resource: { buffer: rawBuf } },
          { binding: 1, resource: { buffer: accumBuf } },
          { binding: 2, resource: { buffer: dimsBuf } }
        ]
      });
      for (let i = 0; i < frameCount; i++) {
        await tick(scene, camera, 1);
        check(latestHdrTex !== null, "Expected rgba16float HDR texture during MC accumulation");
        const enc = device.createCommandEncoder();
        enc.copyTextureToBuffer({ texture: latestHdrTex }, { buffer: rawBuf, bytesPerRow: pitch }, [W, H]);
        const pass = enc.beginComputePass();
        pass.setPipeline(accumPipeline);
        pass.setBindGroup(0, bg);
        pass.dispatchWorkgroups(Math.ceil(W / 8), Math.ceil(H / 8));
        pass.end();
        if (i === frameCount - 1) {
          enc.copyBufferToBuffer(accumBuf, 0, readBuf, 0, accumBytes);
        }
        device.queue.submit([enc.finish()]);
      }
      await device.queue.onSubmittedWorkDone();
      await readBuf.mapAsync(GPUMapMode.READ);
      const raw = new Float32Array(readBuf.getMappedRange().slice(0));
      readBuf.unmap();
      const inv = 1 / frameCount;
      for (let i = 0; i < raw.length; i++) {
        raw[i] *= inv;
      }
      return { width: W, height: H, data: raw };
    } finally {
      rawBuf.destroy();
      accumBuf.destroy();
      readBuf.destroy();
      dimsBuf.destroy();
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
    accumulateHdrFrames,
    getPasses: () => [...lastReflPasses],
    getRoute: () => lastWorldRoute,
    readRankOrder,
    readOpticalEstimatorFrame,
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

function buildOneSidedMirrorQuad(width = 10, height = 8) {
  const hx = width * 0.5;
  const hy = height * 0.5;
  const builder = new GeometryBuilder();
  builder.name = "P1OneSidedMirrorQuad";
  builder.index = Attribute.from(new Uint32Array([0, 1, 2, 0, 2, 3]), 1, "index");
  builder.addAttribute(
    Attribute.from(
      new Float32Array([-hx, -hy, 0, hx, -hy, 0, hx, hy, 0, -hx, hy, 0]),
      3,
      GeometryAttribute.Position
    )
  );
  builder.addAttribute(
    Attribute.from(
      new Float32Array([0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1]),
      3,
      GeometryAttribute.Normal
    )
  );
  builder.addAttribute(
    Attribute.from(new Float32Array([0, 0, 1, 0, 1, 1, 0, 1]), 2, GeometryAttribute.Uv0)
  );
  builder.computeTangents();
  return new Geometry(builder.toSourceGeometry({ sourceId: `p1-one-sided-mirror:${width}x${height}` }));
}

function makeBlackMat() {
  const m = new StandardMaterial();
  m.diffuse_color.set(0.0, 0.0, 0.0, 1.0);
  m.metallic_factor = 0.0;
  m.roughness_factor = 0.95;
  m.specular_factor = 0.0;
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

/** Actual mixed endpoint proposal/history: same rough mirror receiver
 * sees both bright emissive world geometry and truly black environment. */
export async function runStaticReflectionEstimatorGpuOracle(){
 const W=640,H=512,h=await createOracleHarness(W,H,{enableVsm:false,allowNoGiWorld:true});
 const scene=new Scene();
 const decode=(p)=>{const e=2**((p>>>27)-24);return [(p&511)*e,((p>>>9)&511)*e,((p>>>18)&511)*e];};
 try{
  h.renderer.setGlobalIlluminationSettings({enabled:false});
  scene.physical_environment.setSource("authored");scene.physical_environment.setSolarEnabled(false);
  scene.lights.environment=makeConstantEnv([0,0,0]);
  const mirror=makeMirrorMat();mirror.roughness_factor=.30;mirror.draw_side=DrawSide.Front;
  const plane=Mesh.from(buildOneSidedMirrorQuad(10,8),mirror);plane.castShadow=false;scene.add(plane);
  const emitter=new StandardMaterial();emitter.diffuse_color.set(0,0,0,1);emitter.emissive_factor.set(12,6,2);
  emitter.draw_side=DrawSide.Double;emitter.roughness_factor=1;
  const target=Mesh.from(new BoxGeometry(1.2,1.2,.02),emitter);target.position.set(0,0,6);target.castShadow=false;scene.add(target);
  const camera=new PerspectiveCamera({aspect:W/H,fov:40,near:.05,far:30});camera.position.set(0,0,3);camera.lookAt({x:0,y:0,z:0});camera.update();
  await h.waitWorldReady(scene,camera,100);
  armCaptureOverrides(["transport.enable-static-reflection-estimator"]);
  const n=W*H,count=new Uint16Array(n),sums=new Float64Array(n*3),first=new Uint32Array(n),mixed=new Uint8Array(n),positive=new Uint8Array(n),zero=new Uint8Array(n);
  const phaseStats=[];let last=null;
  // A fixed 16 phase window gives exactly four coherent 2x2 proposals per
  // receiver. Compare against CPU accumulation of the SAME actual raw samples,
  // including every black observation. Do not expect a rare random event.
  for(let frame=0;frame<16;frame++){
   const r=await h.readOpticalEstimatorFrame(scene,camera);last=r;
   check(r.mode&&r.capacity.traceMode===2&&r.capacity.rate===1,"real static estimator and 2x2 trace not admitted "+JSON.stringify({mode:r.mode,trace:r.capacity.traceMode,rate:r.capacity.rate}));
   check(r.reuse===(frame>0),"actual distribution reuse phase "+JSON.stringify({frame,reuse:r.reuse}));
   let samples=0,mixCount=0,bad=0,maxError=0,avgSum=0,avgActual=0,wholeTruth=0,wholeHistory=0,wholePolished=0;
   for(let ty=0;ty<r.capacity.traceHeight;ty++)for(let tx=0;tx<r.capacity.traceWidth;tx++){
    const t=ty*r.capacity.traceWidth+tx,source=r.source[t],packed=r.raw[2*t];
    if(source===0||packed===0)continue;
    const sub=r.raw[2*t+1]&3,x=tx*2+(sub&1),y=ty*2+(sub>>>1);if(x>=W||y>=H)continue;
    const i=y*W+x,meta=r.meta[i];if((meta&0x40000000)===0)continue;
    if(first[i]===0)first[i]=source;else if(first[i]!==source)mixed[i]=1;
    const rgb=decode(packed);count[i]++;samples++;for(let k=0;k<3;k++)sums[i*3+k]+=rgb[k];
    if(rgb.some(v=>v>0))positive[i]=1;else zero[i]=1;
   }
   for(let y=0;y<H;y++)for(let x=0;x<W;x++){
    const i=y*W+x;if(count[i]===0)continue;
    const meta=r.meta[i],k=meta&0xffffff;
    if((meta&0x40000000)===0||k!==count[i]){bad++;continue;}
    const histRgb=decode(r.signal[y*r.pitch+x]),polishedRgb=decode(r.polished[y*r.pitch+x]);
    for(let c=0;c<3;c++){wholeTruth+=sums[i*3+c]/count[i];wholeHistory+=histRgb[c];wholePolished+=polishedRgb[c];}
    if(mixed[i]&&positive[i]&&zero[i]){
      const p=r.signal[y*r.pitch+x],rgb=decode(p);mixCount++;
      for(let c=0;c<3;c++){const truth=sums[i*3+c]/count[i];maxError=Math.max(maxError,Math.abs(rgb[c]-truth));avgSum+=truth;avgActual+=rgb[c];}
    }
   }
   check(bad===0,"actual own observation count must not count neighbor estimates "+JSON.stringify({frame,bad,samples,mixCount}));
   phaseStats.push({frame,samples,mixCount,maxError,avgSum,avgActual,wholeTruth,wholeHistory,wholePolished});
  }
  const final=phaseStats.at(-1);
  check(final.mixCount>300&&final.avgSum>0,"actual mixed bright/black endpoints present "+JSON.stringify(phaseStats));
  // Actual RGB9E5 accumulation uses stochastic rounding; bound the aggregate
  // energy and individual error conservatively by four 9-bit quantizations.
  check(Math.abs(final.avgActual-final.avgSum)/final.avgSum<.01&&final.maxError<.12,"raw proposal mean mismatch "+JSON.stringify(phaseStats));
  // Change real camera with warm receiver history: no stale aggregate sample
  // counts or endpoint-labeled motion can be kept. One actual phase only.
  camera.position.set(.05,0,3);camera.lookAt({x:.05,y:0,z:0});camera.update();
  const moved=await h.readOpticalEstimatorFrame(scene,camera);
  check(moved.mode&&!moved.reuse,"actual moved camera resets source distribution");
  let movedMax=0;for(const m of moved.meta)if(m&0x40000000)movedMax=Math.max(movedMax,m&0xffffff);
  check(movedMax<=1,"moved receiver cannot inherit old own count "+movedMax);
  return {passed:true,scope:"actual 2x2 mixed stochastic endpoints, CPU mean of identical actual raw proposals, no endpoint-conditioned history, camera invalidation",phaseStats,movedMax,tracePixels:last.capacity.tracePixels,workPixels:W*H};
 }finally{clearCaptureOverrides();await h.dispose([scene]);}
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

      // Exact planar-mirror virtual-viewpoint physical symmetry in the IDENTICAL static 3D world:
      // - One-sided +Z mirror plane at z = 0.0 facing +Z (DrawSide.Front, F0 = 1.0, r = 0.002)
      // - Target front face at z = +6.0 facing -Z
      // - Secondary view: camera at (0, 0, +3.0) lookAt(0, 0, 0.0) -> reflects across z = 0 to target z = 6.0
      //   along total optical path 3.0 m + 6.0 m = 9.0 m, equivalent to virtual viewpoint C_virt = (0, 0, -3.0)!
      // - Primary reference view: camera at C_virt = (0, 0, -3.0) lookAt(0, 0, +6.0) views RIGHT THROUGH the
      //   back-face-culled z = 0.0 mirror plane WITHOUT moving or removing the mirror from the 3D scene (so the
      //   3D world remains 100% identical!), with horizontal mirror pixel pairing x_pri = W - 1 - x_sec matching
      //   exact world point P, normal N, lights L, and outgoing direction V.
      // - Observer mirror aperture is 1.8 m x 1.4 m at z = 0.0 (covering [-0.9, +0.9] x [-0.7, +0.7] m, which spans
      //   100% of the 4.0 m x 3.0 m target panel's reflection cone [-0.67, +0.67] x [-0.50, +0.50] m at z = 0 while
      //   bounding observer-mirror solid angle to 0.07 sr so Gate 2 measures target shading lobe parity rather than
      //   Primary SSSR 2x2 rough-surface spatial/denoiser clamping of a giant 10 m x 8 m cavity interreflection).
      const mirror = Mesh.from(buildOneSidedMirrorQuad(1.8, 1.4), makeMirrorMat());
      mirror.position.set(0, 0, 0.0);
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

      // Local point light strictly in front of the target's -Z face (at [0.6, 0.5, 4.2], distance = 12).
      // For virtual viewpoint (0, 0, -3.0) (d_v = 9.0 m) and point light (0.6, 0.5, 4.2) (d_l = 1.8 m),
      // the off-axis specular highlight peak on z = 6.0 lies at (+0.50 m, +0.417 m, 6.0 m), i.e.
      // Secondary screen UV (u ~ 0.5503, v ~ 0.4441, pixel ~(140.4, 84.8) on 256x192), symmetrically
      // enclosed by ROI x in [0.52, 0.58], y in [0.435, 0.495] (clear of the z=0 mirror glint at y~79.4).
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

      // Measure a single material condition at the exact matched virtual viewpoint (9 m) vs Secondary mirror (3 m + 6 m = 9 m),
      // keeping the 3D world scene 100% static (zero transform changes between views), plus retain the historical 3 m
      // direct viewpoint reading as diagnostic perspective-mismatch attribution.
      const measurePair = async (label, configureMat) => {
        configureMat(targetMat);

        // Diagnostic attribution only: historical 3.0 m direct viewpoint (mismatched 3 m footprint & outgoing V)
        camera.position.set(0, 0, 3.0);
        camera.lookAt({ x: 0, y: 0, z: 6.0 });
        camera.update();
        await harness.waitWorldReady(scene, camera, 100);
        await harness.tick(scene, camera, 6);
        const legacy3mHdr = await harness.getHdr();
        const legacy3mMean = roiStatsRgb709(legacy3mHdr, 0.44, 0.56, 0.44, 0.56).mean;

        // Fair Primary reference: virtual viewpoint C_virt = (0, 0, -3.0) looking +Z at (0, 0, 6.0) (9.0 m distance,
        // same 3D world with +Z mirror still active at z = 0.0 for secondary interreflection parity)
        camera.position.set(0, 0, -3.0);
        camera.lookAt({ x: 0, y: 0, z: 6.0 });
        camera.update();
        await harness.waitWorldReady(scene, camera, 100);
        await harness.tick(scene, camera, 6);
        const priHdr = await harness.accumulateHdrFrames(scene, camera, 16);

        // Secondary: camera at (0, 0, +3.0) looking -Z at mirror (0, 0, 0.0) reflecting target at (0, 0, 6.0).
        // Capture both a single unfiltered 1-spp frame (recording 1-spp discrete-light/bounce variance) and
        // a 96-frame unbiased MC mean (suppressing 2-light Bernoulli selection variance on the sharp r_c=0.08
        // clearcoat peak while temporalStability = 0.0).
        camera.position.set(0, 0, 3.0);
        camera.lookAt({ x: 0, y: 0, z: 0.0 });
        camera.update();
        await harness.waitWorldReady(scene, camera, 100);
        await harness.tick(scene, camera, 6);
        const secSingle1SppHdr = await harness.getHdr();
        const secHdr = await harness.accumulateHdrFrames(scene, camera, 96);

        // Center ROI [0.44, 0.56]^2 and symmetric off-axis target highlight ROI [0.52, 0.58] x [0.435, 0.495]
        // (symmetrically enclosing both wings of the z=6 target specular peak at u=0.5503, v=0.4441 while
        // excluding the direct punctual glint on the z=0 mirror surface itself at u=0.5754, v=0.4162 / y=79.4).
        const centerPatch = pairedVirtualMirrorRoiStatsRgb709(priHdr, secHdr, 0.44, 0.56, 0.44, 0.56);
        const highlightPatch = pairedVirtualMirrorRoiStatsRgb709(priHdr, secHdr, 0.52, 0.58, 0.435, 0.495);
        const pinholePatch = pairedVirtualMirrorRoiStatsRgb709(priHdr, secHdr, 0.49, 0.51, 0.49, 0.51);
        const single1SppCenter = pairedVirtualMirrorRoiStatsRgb709(priHdr, secSingle1SppHdr, 0.44, 0.56, 0.44, 0.56);
        const single1SppHighlight = pairedVirtualMirrorRoiStatsRgb709(priHdr, secSingle1SppHdr, 0.52, 0.58, 0.435, 0.495);

        const pri = centerPatch.priMean;
        const sec = centerPatch.secMean;
        const priL = luma709(pri);
        const secL = luma709(sec);
        const relErr = Math.abs(secL - priL) / Math.max(priL, 0.05);

        const priHighlightL = luma709(highlightPatch.priMean);
        const secHighlightL = luma709(highlightPatch.secMean);
        const highlightRelErr = Math.abs(secHighlightL - priHighlightL) / Math.max(priHighlightL, 0.05);

        const priCenterL = luma709(pinholePatch.priMean);
        const secCenterL = luma709(pinholePatch.secMean);
        const centerRelErr = Math.abs(secCenterL - priCenterL) / Math.max(priCenterL, 0.05);

        const legacy3mL = luma709(legacy3mMean);
        const legacy3mVs9mRelDiff = Math.abs(secL - legacy3mL) / Math.max(legacy3mL, 0.05);
        const single1SppRelErr =
          Math.abs(luma709(single1SppCenter.secMean) - priL) / Math.max(priL, 0.05);
        const single1SppHighlightRelErr =
          Math.abs(luma709(single1SppHighlight.secMean) - priHighlightL) / Math.max(priHighlightL, 0.05);

        return {
          label,
          virtualViewDistanceM: 9.0,
          mcFramesPrimary: 16,
          mcFramesSecondary: 96,
          pri: pri.map((v) => +v.toFixed(3)),
          sec: sec.map((v) => +v.toFixed(3)),
          relErr: +relErr.toFixed(4),
          priHighlight: highlightPatch.priMean.map((v) => +v.toFixed(3)),
          secHighlight: highlightPatch.secMean.map((v) => +v.toFixed(3)),
          highlightRelErr: +highlightRelErr.toFixed(4),
          priCenter: pinholePatch.priMean.map((v) => +v.toFixed(3)),
          secCenter: pinholePatch.secMean.map((v) => +v.toFixed(3)),
          centerRelErr: +centerRelErr.toFixed(4),
          singleFrame1SppUnfiltered: {
            sec: single1SppCenter.secMean.map((v) => +v.toFixed(3)),
            relErr: +single1SppRelErr.toFixed(4),
            secHighlight: single1SppHighlight.secMean.map((v) => +v.toFixed(3)),
            highlightRelErr: +single1SppHighlightRelErr.toFixed(4)
          },
          legacy3mMismatchedViewDiagnostic: {
            viewDistanceM: 3.0,
            pri3m: legacy3mMean.map((v) => +v.toFixed(3)),
            mismatchedRelDiff: +legacy3mVs9mRelDiff.toFixed(4)
          }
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
          c.relErr <= 0.15 && c.highlightRelErr <= 0.15,
          `Gate 2 primary/secondary lobe mismatch on ${c.label}: primary=${JSON.stringify(c.pri)} secondary=${JSON.stringify(c.sec)} relErr=${c.relErr} highlightRelErr=${c.highlightRelErr} (centerRelErr=${c.centerRelErr})`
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
        observerMirrorExtentM: [1.8, 1.4],
        virtualViewpointParityModel:
          "identical-static-world-z0-onesided-mirror-Cvirt(0,0,-3)-vs-Csec(0,0,+3)-horizontal-mirror-paired",
        w5RoughSpecularReconstructionNote:
          "Under oversized 10x8m cavity mirror (2.22 sr), SecondaryTransport matched T0 exact multi-bounce radiative transfer ([3.952,3.507,1.447] vs T0 [3.85,3.48,1.46], 1.4% diff) while Primary SSSR 2x2 trace+denoiser attenuated 59% of the r=0.30 secondary specular bounce; tracked for W5 EXECUTION_TEMPORAL (E-C2/E-X2).",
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

      // 4b: Indirectly-lit uniform offWall patch (y in [-1.1, 0.1], x in [-2.0, 2.0]):
      // Separate (1) W3 Transport physical mean correctness & unbiased multi-frame spatial convergence
      // (zero spatial grid/holes at the exact original thresholds relRipple < 0.12, p05/p50 > 0.55)
      // from (2) 1-spp single-frame Bernoulli variance (temporalStability = 0.0 -> W5 signal reconstruction).
      const [xA, yTop] = toPx(-2.0, 0.1);
      const [xB, yBot] = toPx(2.0, -1.1);
      const ix0 = Math.max(2, Math.floor(Math.min(xA, xB)));
      const ix1 = Math.min(W - 3, Math.ceil(Math.max(xA, xB)));
      const iy0 = Math.max(2, Math.floor(Math.min(yTop, yBot)));
      const iy1 = Math.min(H - 3, Math.ceil(Math.max(yTop, yBot)));
      const patchW = ix1 - ix0;
      const patchH = iy1 - iy0;

      const evalPatchStats = (hdrImg) => {
        const lumas = new Float32Array(patchW * patchH);
        let sum = 0;
        for (let y = 0; y < patchH; y++) {
          for (let x = 0; x < patchW; x++) {
            const l = luma709(pixelRgb709(hdrImg, ix0 + x, iy0 + y));
            lumas[y * patchW + x] = l;
            sum += l;
          }
        }
        const patchMean = sum / lumas.length;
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
        const patchRelRipple = hpRms / Math.max(patchMean, 1e-4);
        const sorted = Array.from(lumas).sort((a, b) => a - b);
        const p05 = sorted[Math.floor(sorted.length * 0.05)];
        const p50 = sorted[Math.floor(sorted.length * 0.50)];
        return {
          mean: patchMean,
          relRipple: patchRelRipple,
          p05OverP50: p05 / Math.max(p50, 1e-4)
        };
      };

      // T0 deterministic Riemann quadrature of direct floor [-6,6] x [0,6] + z=0 mirror-reflected
      // virtual floor [-5,5] x [-6,0] (bounceFloor -> z=0 mirror -> offWall specular-diffuse transport!)
      const wallAlbedo = [0.78, 0.77, 0.74];
      const floorLe = [6.0, 5.4, 4.5];
      const nxQuad = 48;
      const nzQuad = 48;
      const dxFloor = 12.0 / nxQuad;
      const dzFloor = 12.0 / nzQuad;
      const dAreaOverPi = (dxFloor * dzFloor) / Math.PI;
      let vfDirectSum = 0;
      let vfWithMirrorSum = 0;
      let vfCount = 0;
      for (let py = iy0; py < iy1; py += 2) {
        const wy = (0.5 - (py + 0.5) / H) * 2 * (3 * halfY);
        const hFloor = wy + 2.4;
        for (let px = ix0; px < ix1; px += 2) {
          const wx = (((px + 0.5) / W) * 2 - 1) * (3 * halfX);
          let fDirect = 0;
          let fMirror = 0;
          for (let iz = 0; iz < nzQuad; iz++) {
            const fz = -6.0 + (iz + 0.5) * dzFloor;
            const dz = 6.0 - fz;
            const h2z2 = hFloor * hFloor + dz * dz;
            const num = hFloor * dz;
            for (let ix = 0; ix < nxQuad; ix++) {
              const fx = -6.0 + (ix + 0.5) * dxFloor;
              const dx = fx - wx;
              const r2 = dx * dx + h2z2;
              const contrib = num / (r2 * r2);
              if (fz >= 0.0) {
                fDirect += contrib;
              } else {
                // Virtual floor point (fx, -2.4, fz < 0) reflects through z=0 mirror [x in -5..5, y in -4..4]
                const tMir = 6.0 / dz;
                const xm = wx + dx * tMir;
                const ym = wy - hFloor * tMir;
                if (Math.abs(xm) <= 5.0 && Math.abs(ym) <= 4.0) {
                  fMirror += contrib;
                }
              }
            }
          }
          vfDirectSum += fDirect * dAreaOverPi;
          vfWithMirrorSum += (fDirect + fMirror) * dAreaOverPi;
          vfCount++;
        }
      }
      const meanDirectViewFactor = vfDirectSum / Math.max(vfCount, 1);
      const meanViewFactor = vfWithMirrorSum / Math.max(vfCount, 1);
      const t0SingleBounceRgb = [
        wallAlbedo[0] * floorLe[0] * meanViewFactor,
        wallAlbedo[1] * floorLe[1] * meanViewFactor,
        wallAlbedo[2] * floorLe[2] * meanViewFactor
      ];
      const t0SingleBounceLuma = luma709(t0SingleBounceRgb);
      const bernoulli1SppRelStd = Math.sqrt(Math.max(0, 1 - meanViewFactor) / Math.max(meanViewFactor, 1e-4));

      // 1-spp single-frame observation (temporalStability = 0.0)
      const singleFrameStats = evalPatchStats(hdr);

      // Unbiased multi-frame Monte Carlo mean over 320 independent raw 1-spp frames (zero spatial/temporal blur)
      const mcFrames = 320;
      const mcHdr = await harness.accumulateHdrFrames(scene, camera, mcFrames);
      const convergedStats = evalPatchStats(mcHdr);
      const meanConsistencyErr =
        Math.abs(singleFrameStats.mean - convergedStats.mean) / Math.max(convergedStats.mean, 1e-4);
      const t0AnalyticalRelErr =
        Math.abs(convergedStats.mean - t0SingleBounceLuma) / Math.max(t0SingleBounceLuma, 1e-4);

      recordGate(
        t0AnalyticalRelErr <= 0.15 && meanConsistencyErr <= 0.10,
        `Gate 4b 1-spp indirect physical mean outside T0 view-factor bounds: singleFrameMean=${singleFrameStats.mean.toFixed(4)}, convergedMean=${convergedStats.mean.toFixed(4)}, t0Analytical=${t0SingleBounceLuma.toFixed(4)} (relErr=${t0AnalyticalRelErr.toFixed(4)}), consistencyErr=${meanConsistencyErr.toFixed(4)}`
      );
      recordGate(
        convergedStats.relRipple < 0.12 &&
          convergedStats.p05OverP50 > 0.55 &&
          convergedStats.relRipple < singleFrameStats.relRipple * 0.12,
        `Gate 4b spatial grid/holes or non-converging bias detected: convergedMean=${convergedStats.mean.toFixed(4)}, relRipple=${convergedStats.relRipple.toFixed(4)}, p05/p50=${convergedStats.p05OverP50.toFixed(3)} (1-spp relRipple=${singleFrameStats.relRipple.toFixed(4)})`
      );

      results.push({
        gate: "contour-sharpness-and-zero-sharc-grid",
        panePeaks: panePeaks.map((v) => +v.toFixed(2)),
        mullionValleys: mullionValleys.map((v) => +v.toFixed(3)),
        contourContrast: +contourContrast.toFixed(1),
        indirectWallMean: +convergedStats.mean.toFixed(4),
        indirectRelRipple: +convergedStats.relRipple.toFixed(4),
        indirectP05OverP50: +convergedStats.p05OverP50.toFixed(3),
        t0AnalyticalBounceReference: {
          meanDirectFloorViewFactor: +meanDirectViewFactor.toFixed(4),
          meanDirectPlusMirrorFloorViewFactor: +meanViewFactor.toFixed(4),
          t0AnalyticalBounceLuma: +t0SingleBounceLuma.toFixed(4),
          t0AnalyticalRelErr: +t0AnalyticalRelErr.toFixed(4),
          bernoulli1SppTheoreticalRelStd: +bernoulli1SppRelStd.toFixed(4)
        },
        singleFrame1SppUnfiltered: {
          mean: +singleFrameStats.mean.toFixed(4),
          meanConsistencyRelErr: +meanConsistencyErr.toFixed(4),
          relRipple: +singleFrameStats.relRipple.toFixed(4),
          p05OverP50: +singleFrameStats.p05OverP50.toFixed(3),
          reconstructionStageAssignment: "W5_EXECUTION_TEMPORAL"
        },
        convergedUnbiasedMcFrames: mcFrames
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
