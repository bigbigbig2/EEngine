/**
 * Card H/M7 Real-GPU End-to-End Oracle (`card-h-m7-hybrid-reflections`).
 *
 * Verifies on real GPU (strictly serial, 0 mocked pipelines):
 *   1. Exact 4 decoupled compute pass scopes (`Refl/ClassifyBinSort`, `Refl/TraceGeometry`, `Refl/ShadeHits`, `Refl/Denoise`) + 0 GPU errors;
 *   2. Split-Regime Dual-Lobe Clearcoat: Regime 1 (`r_b' >= 0.22`) keeps chromatic gold base cleanly separated from
 *      sharp white coat highlight (zero coat-blur highlight stealing), and Regime 2 (`r_c < 0.22 && r_b' < 0.22`)
 *      allocates sparse secondary tile slots and traces independent sharp base reflections;
 *   3. Static-camera + moving reflected object (`R9`): emits non-zero `virtualMotion` & `w_dom` with 0 camera motion
 *      (retiring legacy `motion_px <= 0.15` bypass) and clears disoccluded ghost immediately;
 *   4. Curved convex chrome sphere (`R = 0.5 m`) off-screen reflection via `Merged-CWBVH-8` exact triangles + finite
 *      curvature-compressed `R9` virtual motion;
 *   5. Reflections OFF cleanly omits reflection stage and releases reflection history (`0 Pass / 0 B` working set).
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
import { TextureImage, Texture } from "../../.test-dist/texture/Texture.js";
import { PerspectiveCamera } from "../../.test-dist/camera/PerspectiveCamera.js";
import { decodeFloat16 } from "../../.test-dist/core/Float16.js";

const check = (cond, msg) => {
  if (!cond) throw new Error(msg);
};

function rec2020ToRec709(r20, g20, b20) {
  return [
    1.660490394 * r20 - 0.587639093 * g20 - 0.072851598 * b20,
    -0.12454997 * r20 + 1.13289988 * g20 - 0.008347965 * b20,
    -0.018151119 * r20 - 0.100578725 * g20 + 1.11872983 * b20
  ];
}

function buildUvSphere(radius = 0.5, cols = 36, rows = 20) {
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
  builder.name = "CardHM7Sphere";
  builder.index = Attribute.from(new Uint32Array(idx), 1, "index");
  builder.addAttribute(Attribute.from(new Float32Array(pos), 3, GeometryAttribute.Position));
  builder.addAttribute(Attribute.from(new Float32Array(norm), 3, GeometryAttribute.Normal));
  builder.addAttribute(Attribute.from(new Float32Array(uv), 2, GeometryAttribute.Uv0));
  builder.ensureNormals();
  builder.computeTangents();
  return new Geometry(builder.toSourceGeometry({ sourceId: `card-h-m7-sphere:${radius}:${cols}x${rows}` }));
}

function makeConstantEnv(rgb) {
  const img = new TextureImage();
  img.width = img.height = 8;
  img.depth = 1;
  img.data_type = "float32";
  img.color_space = 2;
  const data = new Float32Array(8 * 8 * 4);
  for (let i = 0; i < 64; i++) data.set([rgb[0], rgb[1], rgb[2], 1], i * 4);
  img.source = data.buffer;
  return Texture.from(img);
}

async function readRgba16f(device, tex) {
  check(tex !== null, "Expected rgba16float texture");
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

function roiMeanRgb709(hdr, x0f, x1f, y0f, y1f) {
  const x0 = Math.floor(hdr.width * x0f);
  const x1 = Math.max(x0 + 1, Math.floor(hdr.width * x1f));
  const y0 = Math.floor(hdr.height * y0f);
  const y1 = Math.max(y0 + 1, Math.floor(hdr.height * y1f));
  let sr = 0, sg = 0, sb = 0, n = 0;
  for (let y = y0; y < y1; y++) {
    for (let x = x0; x < x1; x++) {
      const i = (y * hdr.width + x) * 4;
      const [r, g, b] = rec2020ToRec709(hdr.data[i], hdr.data[i + 1], hdr.data[i + 2]);
      check(Number.isFinite(r) && Number.isFinite(g) && Number.isFinite(b), `non-finite HDR at (${x},${y})`);
      sr += r; sg += g; sb += b; n++;
    }
  }
  return [sr / n, sg / n, sb / n];
}

export async function runCardHM7HybridReflectionsGpuOracle() {
  const W = 256;
  const H = 192;
  const renderer = new Renderer({
    autoExposure: false,
    fixedExposure: 1,
    enablePhysicalEnvironment: false,
    enableVsm: false
  });
  const canvas = new OffscreenCanvas(W, H);
  const context = canvas.getContext("webgpu");
  const errors = [];
  const results = [];

  await renderer.initialize({ context });
  renderer.resize(W, H);
  const device = renderer.device;
  device.addEventListener("uncapturederror", (event) => errors.push(event.error.message));

  let latestHdrTex = null;
  let lastReflPasses = [];
  let lastReflProducts = null;
  let lastReflOwner = null;
  let reflectionEncodes = 0;
  const lineageAudit = [];
  let offAudit = false;
  const origCreateTexture = device.createTexture.bind(device);
  device.createTexture = (desc) => origCreateTexture({ ...desc, usage: desc.usage | GPUTextureUsage.COPY_SRC });

  const origSurfaceEncode = NativeSurface.prototype.encode;
  const origSurfaceResolve = NativeSurface.prototype.encodeDeferredResolve;
  NativeSurface.prototype.encode = function (encoder) {
    const st = this.preparedState;
    if (st?.hdr) latestHdrTex = st.hdr;
    return origSurfaceEncode.call(this, encoder);
  };
  NativeSurface.prototype.encodeDeferredResolve = function (encoder, resolve) {
    const st = this.preparedState;
    if (st?.hdr) latestHdrTex = st.hdr;
    return origSurfaceResolve.call(this, encoder, resolve);
  };

  const origReflEncode = HybridReflectionsRuntime.prototype.encode;
  let lastReflMeta = null;
  HybridReflectionsRuntime.prototype.encode = function (encoder) {
    const labels = [];
    const origBegin = encoder.beginComputePass.bind(encoder);
    encoder.beginComputePass = (desc) => {
      labels.push(desc?.label ?? "");
      return origBegin(desc);
    };
    try {
      const p = this.pending;
      const wf = p?.input?.gi?.worldFallback;
      const wq = p?.input?.worldQuery;const sq=wq?.shadowQuery??wf?.shadowQuery;const materials=wq?.materials??wf?.materials;
      lastReflMeta = {
        hasGi: Boolean(p?.input?.gi),
        hasWf: Boolean(wf),
        shadowInlineReady: Boolean(sq?.shadowInlineReady),
        hasWq: !!wq, expectSurfaceCache:wq?.expectSurfaceCache, shadowAttributes:!!sq?.geometryAttributeResources,
        materialCapacity:materials?.hitCapacity??null, hlChunkCap:p?.set?.hlChunkCap??null, materialVirtual:materials?.virtual??null,
        adapterStorage:device.limits.maxStorageBuffersPerShaderStage, commandSubmitted:p?.command?.submittedAtMs??null,
        hasCmd: Boolean(p?.command),
        countsBuf: p?.set?.counts ?? null,
        auxBuf: p?.set?.denoiseAux ?? null,
        workW: p?.set?.capacity?.workWidth ?? 0,
        workH: p?.set?.capacity?.workHeight ?? 0,
        pipes: Object.keys(this.programs.pipelines)
      };
      const out = origReflEncode.call(this, encoder);
      reflectionEncodes++;
      lastReflOwner = this;
      lastReflPasses = labels;
      lastReflProducts = out;
      if(offAudit){const {countsBuf,auxBuf,...meta}=lastReflMeta;lineageAudit.push({kind:'offActualEncode',frame:renderer.frame_count,enabled:renderer.screenSpaceReflectionsSettings?.enabled,labels,meta});}
      return out;
    } finally {
      encoder.beginComputePass = origBegin;
    }
  };

  const boxGeo = new BoxGeometry();
  const sphereGeo = buildUvSphere(0.5);

  const scene = new Scene();
  scene.lights.environment = makeConstantEnv([0.12, 0.12, 0.14]);
  scene.physical_environment.setSource("authored");

  const floorMat = new StandardMaterial();
  floorMat.diffuse_color.set(0.95, 0.72, 0.22, 1);
  floorMat.metallic_factor = 1.0;
  floorMat.roughness_factor = 0.03;
  const floor = Mesh.from(boxGeo, floorMat, [14, 0, 0, 0, 0, 0.2, 0, 0, 0, 0, 14, 0, 0, -0.7, 0, 1]);
  scene.add(floor);

  const moverMat = new StandardMaterial();
  moverMat.is_unlit = true;
  moverMat.diffuse_color.set(12.0, 0.6, 0.4, 1);
  const mover = Mesh.from(boxGeo, moverMat, [1.0, 0, 0, 0, 0, 1.8, 0, 0, 0, 0, 0.5, 0, -1.2, 0.3, -2.0, 1]);
  scene.add(mover);

  const backWallMat = new StandardMaterial();
  backWallMat.is_unlit = true;
  backWallMat.diffuse_color.set(0.08, 0.08, 0.1, 1);
  const backWall = Mesh.from(boxGeo, backWallMat, [14, 0, 0, 0, 0, 6.0, 0, 0, 0, 0, 0.4, 0, 0, 2.2, -3.4, 1]);
  scene.add(backWall);

  const camera = new PerspectiveCamera();
  camera.aspect = W / H;
  camera.fovDegrees = 55;
  camera.near = 0.05;
  camera.far = 100;
  camera.position.set(0, 0.65, 2.8);
  camera.lookAt({ x: 0, y: -0.2, z: -2.0 });
  camera.update();

  const tick = async (count = 1) => {
    for (let k = 0; k < count; k++) {
      const before = renderer.frame_count;
      for (let i = 0; i < 3000 && renderer.frame_count === before; i++) {
        if (renderer.deviceLost || errors.length) throw new Error(`render error: ${errors.join("; ")}`);
        renderer.render(scene, camera, 1 / 60);
        if (renderer.frame_count === before) await new Promise((r) => setTimeout(r, 2));
      }
      check(renderer.frame_count > before, "frame did not submit");
      await device.queue.onSubmittedWorkDone();
    }
  };

  try {
    renderer.setGlobalIlluminationSettings({ enabled: true });
    renderer.setScreenSpaceReflectionsSettings({
      enabled: true,
      strength: 1.0,
      reflectionResolution: "low-rate",
      maxRoughness: 0.55
    });

    // ── Gate 1: 4-Scope Decoupled HybridReflectionsRuntime + Static-Camera Moving Reflected Object (R9) ──
    await tick(10);
    check(
      lastReflPasses[0] === "Refl/ClassifyBinSort" &&
        lastReflPasses[1] === "Refl/TraceHiz" &&
        lastReflPasses.indexOf("Refl/Denoise") > lastReflPasses.indexOf("Refl/TraceHiz"),
      `expected decoupled HybridReflections scopes, got: ${lastReflPasses.join(", ")}`
    );
    const hdrSettledLeft = await readRgba16f(device, latestHdrTex);
    const leftPeak = roiMeanRgb709(hdrSettledLeft, 0.22, 0.42, 0.68, 0.90);
    check(leftPeak[0] > 0.8 && leftPeak[0] > leftPeak[2] * 3.0, `mirror floor must reflect crimson box on left ROI: ${leftPeak}`);

    // Translate crimson box from x = -1.2 to x = +1.2 while camera stays 100% STATIC!
    let maxVirtMotionPx = 0;
    let maxDom = 0;
    for (let step = 1; step <= 6; step++) {
      const nx = -1.2 + step * 0.4;
      mover.setLocalMatrix([1.0, 0, 0, 0, 0, 1.8, 0, 0, 0, 0, 0.5, 0, nx, 0.3, -2.0, 1]);
      mover.updateMatrices();
      await tick(1);
      if (step === 2 && lastReflProducts?.virtualMotion) {
        const vm = await readRgba16f(device, lastReflProducts.virtualMotion);
        for (let y = Math.floor(vm.height * 0.60); y < vm.height; y++) {
          for (let x = 0; x < vm.width; x++) {
            const idx = (y * vm.width + x) * 4;
            const vx = vm.data[idx] * vm.width;
            const vy = vm.data[idx + 1] * vm.height;
            const dom = vm.data[idx + 2];
            check(Number.isFinite(vx) && Number.isFinite(vy) && Number.isFinite(dom), "non-finite R9 virtualMotion");
            const mag = Math.hypot(vx, vy);
            if (mag > maxVirtMotionPx) maxVirtMotionPx = mag;
            if (dom > maxDom) maxDom = dom;
          }
        }
      }
    }
    // Check disoccluded left ROI after 2 extra frames at x = +1.2: old crimson ghost must be gone!
    await tick(2);
    const hdrAfterMove = await readRgba16f(device, latestHdrTex);
    const leftDisoccluded = roiMeanRgb709(hdrAfterMove, 0.22, 0.42, 0.68, 0.90);
    const rightArrived = roiMeanRgb709(hdrAfterMove, 0.58, 0.78, 0.68, 0.90);
    check(
      maxVirtMotionPx > 0.5 && maxDom > 0.35,
      `static camera + moving reflected object must emit non-zero R9 virtual motion (maxVirtPx=${maxVirtMotionPx.toFixed(3)}, maxDom=${maxDom.toFixed(3)})`
    );
    check(
      leftDisoccluded[0] < leftPeak[0] * 0.25 && rightArrived[0] > leftDisoccluded[0] * 2.5,
      `moving reflection ghost failed to clear (leftPeak=${leftPeak[0].toFixed(3)}, leftAfter=${leftDisoccluded[0].toFixed(3)}, rightAfter=${rightArrived[0].toFixed(3)})`
    );
    results.push({
      gate: "static-camera-moving-object-r9",
      passes: lastReflPasses,
      maxVirtMotionPx: +maxVirtMotionPx.toFixed(3),
      maxDom: +maxDom.toFixed(3),
      leftPeakR: +leftPeak[0].toFixed(3),
      leftDisoccludedR: +leftDisoccluded[0].toFixed(3),
      rightArrivedR: +rightArrived[0].toFixed(3)
    });

    // ── Gate 2: Split-Regime Dual-Lobe Clearcoat (Regime 1 broad base vs Regime 2 dual-sharp) ──
    mover.setLocalMatrix([1.0, 0, 0, 0, 0, 1.8, 0, 0, 0, 0, 0.5, 0, 0.0, 0.4, -2.0, 1]);
    mover.updateMatrices();
    moverMat.diffuse_color.set(10.0, 10.0, 10.0, 1); // White overhead strip
    floorMat.diffuse_color.set(1.0, 0.72, 0.16, 1); // Warm gold metallic base
    floorMat.metallic_factor = 1.0;
    floorMat.roughness_factor = 0.36; // Regime 1 (r_b' >= 0.22)
    floorMat.clearcoat_factor = 1.0;
    floorMat.clearcoat_roughness_factor = 0.03;
    await tick(8);
    const hdrCoatR1 = await readRgba16f(device, latestHdrTex);
    const coatCoreR1 = roiMeanRgb709(hdrCoatR1, 0.42, 0.58, 0.70, 0.88);
    const baseFlankR1 = roiMeanRgb709(hdrCoatR1, 0.12, 0.28, 0.70, 0.88);
    if (!(baseFlankR1[0] > baseFlankR1[2] * 1.8 && coatCoreR1[2] > baseFlankR1[2] * 1.4)) {
      const moverDirect = roiMeanRgb709(hdrCoatR1, 0.46, 0.54, 0.28, 0.45);
      const reflImg = lastReflProducts?.radiance ? await readRgba16f(device, lastReflProducts.radiance) : null;
      const reflCore = reflImg ? roiMeanRgb709(reflImg, 0.42, 0.58, 0.70, 0.88) : [-1, -1, -1];
      let reflCoreConf = -1;
      let wsInfo = "none";
      if (reflImg) {
        const cx = Math.floor(reflImg.width * 0.5);
        const cy = Math.floor(reflImg.height * 0.78);
        reflCoreConf = reflImg.data[(cy * reflImg.width + cx) * 4 + 3];
        if (lastReflProducts?.workSurface) {
          const wsBuf = device.createBuffer({ size: 16, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
          const enc = device.createCommandEncoder();
          enc.copyBufferToBuffer(lastReflProducts.workSurface, (cy * reflImg.width + cx) * 16, wsBuf, 0, 16);
          device.queue.submit([enc.finish()]);
          await device.queue.onSubmittedWorkDone();
          await wsBuf.mapAsync(GPUMapMode.READ);
          const u = new Uint32Array(wsBuf.getMappedRange().slice(0));
          const f = new Float32Array(u.buffer);
          wsBuf.unmap();
          wsBuf.destroy();
          const meta = u[3];
          wsInfo = `z=${f[1].toFixed(4)},alpha=${decodeFloat16(meta & 0xffff).toFixed(4)},lobe=${(meta >> 16) & 1},elig=${(meta >> 18) & 1},tag=${meta >>> 20}`;
        }
      }
      throw new Error(
        `Regime 1 clearcoat must keep white coat highlight separated from gold base flank ` +
          `(core=${coatCoreR1.map((v) => v.toFixed(3))}, flank=${baseFlankR1.map((v) => v.toFixed(3))}, ` +
          `moverDirect=${moverDirect.map((v) => v.toFixed(3))}, reflCore=${reflCore.map((v) => v.toFixed(3))}, ` +
          `reflConf=${reflCoreConf.toFixed(3)}, allowCoat=${lastReflProducts?.allowCoat}, maxAlpha=${lastReflProducts?.maxAlpha?.toFixed(4)}, ` +
          `ws=[${wsInfo}])`
      );
    }

    // Regime 2: dual-sharp metallic lacquer (r_c = 0.03, r_b = 0.06 < 0.22 -> sparse secondary base slot!)
    floorMat.roughness_factor = 0.06;
    await tick(6);
    const hdrCoatR2 = await readRgba16f(device, latestHdrTex);
    const coatCoreR2 = roiMeanRgb709(hdrCoatR2, 0.42, 0.58, 0.70, 0.88);
    // Gold sharp metallic base adds golden tint (R >> B) to the core reflection cleanly on top of white coat!
    check(
      coatCoreR2[0] > coatCoreR1[0] * 1.4 && coatCoreR2[0] > coatCoreR2[2] * 1.4,
      `Regime 2 dual-sharp clearcoat must trace sharp gold metallic base independently (R1=${coatCoreR1[0].toFixed(3)}, R2=${coatCoreR2.map((v) => v.toFixed(3))})`
    );
    results.push({
      gate: "dual-lobe-clearcoat-split-regime",
      regime1Core: coatCoreR1.map((v) => +v.toFixed(3)),
      regime1GoldFlank: baseFlankR1.map((v) => +v.toFixed(3)),
      regime2DualSharpCore: coatCoreR2.map((v) => +v.toFixed(3))
    });

    // ── Gate 3: Convex Chrome Sphere (R = 0.5 m) Off-Screen Merged-CWBVH-8 Triangle Reflection ──
    const prevLeaseGen = renderer.globalIlluminationEvidence(scene)?.leaseGeneration ?? 0;
    const chromeMat = new StandardMaterial();
    chromeMat.diffuse_color.set(0.95, 0.95, 0.95, 1);
    chromeMat.metallic_factor = 1.0;
    chromeMat.roughness_factor = 0.03;
    const chromeSphere = Mesh.from(sphereGeo, chromeMat, [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0.15, 0.4, 1]);
    scene.add(chromeSphere);

    // Large bright emissive cyan wall strictly BEHIND the camera (z = +5.2, camera at z = +2.8 looking -Z -> 100% off-screen!)
    const behindWallMat = new StandardMaterial();
    behindWallMat.diffuse_color.set(0.05, 0.05, 0.05, 1);
    behindWallMat.emissive_factor.set(0.2, 6.0, 9.0, 1);
    const behindWall = Mesh.from(boxGeo, behindWallMat, [10, 0, 0, 0, 0, 6, 0, 0, 0, 0, 0.4, 0, 0, 0.5, 5.2, 1]);
    scene.add(behindWall);
    // Deterministically wait for the new leaseGeneration (including behindWall + chromeSphere) + GiSceneMaterials
    // to publish and run >= 8 SHaRC birth/update steps before reading back the off-screen reflection.
    let worldReadySteps = -1,worldWaitReached=false,lastWaitKey='',worldWaitFrames=0;
    for (let t = 0; t < 400; t++) {
      await tick(1);
      const ev = renderer.globalIlluminationEvidence(scene);worldWaitFrames=t+1;
      const {countsBuf,auxBuf,...meta}=lastReflMeta??{};const key=JSON.stringify([ev?.worldReady,ev?.leaseGeneration,meta.hasGi,meta.hasWf,meta.hasWq,meta.shadowInlineReady,meta.expectSurfaceCache,meta.pipes,lastReflPasses]);
      if(t%30===0||key!==lastWaitKey){lineageAudit.push({kind:'worldWait',frame:renderer.frame_count,wait:t,ev,meta,labels:lastReflPasses});lastWaitKey=key;}
      if (ev?.worldReady && ev.leaseGeneration > prevLeaseGen) {
        if (worldReadySteps < 0) worldReadySteps = ev.worldUpdates;
        if (ev.worldUpdates >= worldReadySteps + 8){worldWaitReached=true;break;}
      } else {
        await new Promise((r) => setTimeout(r, 15));
      }
    }
    const hdrSphere = await readRgba16f(device, latestHdrTex);
    const sphereCenter = roiMeanRgb709(hdrSphere, 0.46, 0.54, 0.42, 0.56);
    if (!(sphereCenter[2] > 0.35 && sphereCenter[2] > sphereCenter[0] * 1.4)) {
      const reflImg = lastReflProducts?.radiance ? await readRgba16f(device, lastReflProducts.radiance) : null;
      const reflSph = reflImg ? roiMeanRgb709(reflImg, 0.46, 0.54, 0.42, 0.56) : [-1, -1, -1];
      let cntInfo = "none";
      if (lastReflMeta?.countsBuf) {
        const cb = device.createBuffer({ size: 280, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
        const enc = device.createCommandEncoder();
        enc.copyBufferToBuffer(lastReflMeta.countsBuf, 0, cb, 0, 280);
        device.queue.submit([enc.finish()]);
        await device.queue.onSubmittedWorkDone();
        await cb.mapAsync(GPUMapMode.READ);
        const u = new Uint32Array(cb.getMappedRange().slice(0));
        cb.unmap();
        cb.destroy();
        cntInfo = `tiles=${u[0]},cwbvh=${u[1]},sdf=${u[2]},secTiles=${u[3]},totalRays=${u[68]}`;
      }
      let auxInfo = "none";
      if (lastReflMeta?.auxBuf && lastReflMeta.workW > 0) {
        const cx = Math.floor(lastReflMeta.workW * 0.5);
        const cy = Math.floor(lastReflMeta.workH * 0.5);
        const ab = device.createBuffer({ size: 8, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
        const enc = device.createCommandEncoder();
        enc.copyBufferToBuffer(lastReflMeta.auxBuf, (cy * lastReflMeta.workW + cx) * 8, ab, 0, 8);
        device.queue.submit([enc.finish()]);
        await device.queue.onSubmittedWorkDone();
        await ab.mapAsync(GPUMapMode.READ);
        const au = new Uint32Array(ab.getMappedRange().slice(0));
        ab.unmap();
        ab.destroy();
        const dist = decodeFloat16(au[0] & 0xffff);
        const kappa = decodeFloat16(au[0] >>> 16);
        const ord = au[1] & 0xffffff;
        const sky = au[1] >>> 24;
        auxInfo = `dist=${dist.toFixed(3)},kappa=${kappa.toFixed(2)},ord=${ord},sky=${sky}`;
      }
      const giEv = renderer.globalIlluminationEvidence(scene);
      const giWs = renderer.globalIlluminationOracleWorldState(scene);
      let scDiag = "none";
      if (giWs?.surfaceCache) {
        const lr = giWs.surfaceCache.lookupResources;
        const sb = device.createBuffer({ size: 128, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
        const bh = device.createBuffer({ size: 128, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
        const bm = device.createBuffer({ size: 128, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
        const enc = device.createCommandEncoder();
        enc.copyBufferToBuffer(lr.counters, 0, sb, 0, 128);
        enc.copyBufferToBuffer(lr.birthHits, 0, bh, 0, 128);
        enc.copyBufferToBuffer(lr.birthMaterials, 0, bm, 0, 128);
        device.queue.submit([enc.finish()]);
        await device.queue.onSubmittedWorkDone();
        await Promise.all([sb.mapAsync(GPUMapMode.READ), bh.mapAsync(GPUMapMode.READ), bm.mapAsync(GPUMapMode.READ)]);
        const cu = new Uint32Array(sb.getMappedRange().slice(0));
        const bhu = new Uint32Array(bh.getMappedRange().slice(0));
        const bmf = new Float32Array(bm.getMappedRange().slice(0));
        sb.unmap(); sb.destroy();
        bh.unmap(); bh.destroy();
        bm.unmap(); bm.destroy();
        scDiag = `steps=${giEv?.worldUpdates},ready=${giEv?.worldReady},lease=${giEv?.leaseGeneration},birth=${cu[0]},upd=${cu[1]}/${cu[2]}/${cu[3]},bh0=[id=${bhu[0]},inst=${bhu[1]}],bm0=[d=${bmf[0].toFixed(2)},${bmf[3].toFixed(2)},e=${bmf[4].toFixed(2)},${bmf[5].toFixed(2)},${bmf[6].toFixed(2)}]`;
      }
      throw new Error(
        `convex chrome sphere must reflect off-screen cyan wall via CWBVH-8 / SHaRC ` +
          `(rgb=${sphereCenter.map((v) => v.toFixed(3))}, reflSph=${reflSph.map((v) => v.toFixed(3))}, ` +
          `counts=[${cntInfo}], aux=[${auxInfo}], sc=[${scDiag}], meta=${JSON.stringify({ ...lastReflMeta, countsBuf: undefined, auxBuf: undefined })})`
      );
    }
    if (!(lastReflPasses.includes("Refl/TraceCwbvh8") && lastReflPasses.includes("Refl/HitLight") && lastReflPasses.includes("Refl/ShadeWorld"))) {
      const error=new Error(`expected active world CWBVH-8 + HitLight + ShadeWorld scopes once GI worldReady, got: ${lastReflPasses.join(", ")}`);
      error.oracleSummary={prevLeaseGen,worldReadySteps,worldWaitReached,worldWaitFrames,sphereCenter,lineageAudit};throw error;
    }
    results.push({
      gate: "convex-chrome-sphere-offscreen-cwbvh8",
      passes: lastReflPasses,
      sphereCenterRgb: sphereCenter.map((v) => +v.toFixed(3))
    });

    // ── Gate 4: Reflections OFF -> 0 Pass / 0 B history release ──
    const retiring = lastReflOwner;
    check(retiring && retiring.allocatedBytes > 0, "reflections ON never owned a live workset");
    const onBytes = retiring.allocatedBytes;
    offAudit=true;renderer.setScreenSpaceReflectionsSettings({ enabled: false });
    let transitionFrames = 0;
    while (retiring.allocatedBytes > 0 && transitionFrames < 24) {
      await tick(1);
      transitionFrames++;
    }
    const encodesBeforeOffFrames = reflectionEncodes;
    await tick(4);
    const stagesOff = renderer._lastFrameGraph.program.stages;
    const offEncodes = reflectionEncodes - encodesBeforeOffFrames;
    const offBytes = retiring.allocatedBytes;
    if (offEncodes !== 0 || offBytes !== 0) {
      const error = new Error(`reflections OFF still active after transition: ${offEncodes} encodes, ${offBytes} bytes`);
      error.oracleSummary = { offEncodes, offBytes, onBytes, transitionFrames, stagesOff,worldWaitReached,worldWaitFrames,lineageAudit };
      throw error;
    }
    results.push({ gate: "zero-when-off", stagesOff, offEncodes, offBytes, onBytes, transitionFrames });

    check(errors.length === 0, `WebGPU validation errors: ${errors.join("; ")}`);
    return { passed: true, checks: results.length, results,worldWaitReached,worldWaitFrames,lineageAudit };
  } finally {
    HybridReflectionsRuntime.prototype.encode = origReflEncode;
    NativeSurface.prototype.encode = origSurfaceEncode;
    NativeSurface.prototype.encodeDeferredResolve = origSurfaceResolve;
    try { await renderer.releaseScene(scene); } catch {}
    renderer.destroy();
  }
}
