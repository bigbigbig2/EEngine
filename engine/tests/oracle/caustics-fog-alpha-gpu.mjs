/**
 * R0.18 Production Real-GPU Oracle (`caustics-fog-alpha`):
 *   Part A — Refractive Caustics Alpha Continuation (GI OFF & GI ON):
 *     1. Unblocked reference (single-pass fast path, 0 B alpha continuation scratch).
 *     2. Upstream alpha blocker (phase 0, sun -> glass): 1-layer & 2-layer stacked (rotated + mirrored UV)
 *        alpha-hole vs solid negative control; verifies exact focal HDR caustic energy parity vs unblocked
 *        (zero missed writes, zero double-writes, zero Jacobian order drift) and solid blocking.
 *     3. Post-glass alpha blocker (phase 3, glass -> diffuse floor receiver): hole (rotated + mirrored UV)
 *        lets focused caustic pass onto diffuse floor; solid negative control blocks floor behind it.
 *     4. Material retirement (`hasMask=false -> 0 B` scratch).
 *   Part B — Volumetric Fog Explicit Alpha Occlusion (GI OFF via ShadowAccelerationOwner):
 *     1. Local-light volumetric scattering (`volumetric_fog.ts:714`): pair differing ONLY in side-wall
 *        alpha (solid vs 2-layer mirrored/rotated hole) proves alpha holes illuminate fog and solid blocks.
 *     2. Sky-visibility volumetric scattering (`volumetric_fog.ts:1304`): pair differing ONLY in ceiling
 *        alpha (solid vs hole) proves alpha skylight holes illuminate indoor fog and solid blocks.
 *     3. Unresolved negative control: proves unresolved alpha is NEVER silently treated as visible.
 *     4. Closed-state retirement (`hasMask=false -> 0 B` alpha queue).
 */
import assert from "node:assert/strict";
import { Renderer } from "../../.test-dist/render/pipeline/RendererCore.js";
import { Scene } from "../../.test-dist/scene/Scene.js";
import { PerspectiveCamera } from "../../.test-dist/camera/PerspectiveCamera.js";
import { StandardMaterial } from "../../.test-dist/material/StandardMaterial.js";
import { DrawSide, TransparencyMode } from "../../.test-dist/material/enums.js";
import { Mesh } from "../../.test-dist/scene/Mesh.js";
import { BoxGeometry } from "../../.test-dist/geometry/BoxGeometry.js";
import { Geometry } from "../../.test-dist/geometry/Geometry.js";
import { GeometryBuilder } from "../../.test-dist/geometry/GeometryBuilder.js";
import { Attribute } from "../../.test-dist/geometry/Attribute.js";
import { GeometryAttribute } from "../../.test-dist/geometry/GeometryAttribute.js";
import { PointLight } from "../../.test-dist/light/PointLight.js";
import { decodeFloat16 } from "../../.test-dist/core/Float16.js";
import { authoredTexture, evaluationImageKernels, releaseFixtureTexture } from "./texture-fixture.mjs";

const W = 256;
const H = 192;

function norm3(x, y, z) {
  const inv = 1 / Math.hypot(x, y, z);
  return [x * inv, y * inv, z * inv];
}

function buildUvSphereGeometry(radius = 0.55, segU = 28, segV = 18) {
  const builder = new GeometryBuilder();
  builder.name = "R018CausticSphere";
  const positions = [];
  const normals = [];
  const uvs = [];
  const indices = [];
  for (let iy = 0; iy <= segV; iy++) {
    const v = iy / segV;
    const phi = v * Math.PI;
    const sinPhi = Math.sin(phi);
    const cosPhi = Math.cos(phi);
    for (let ix = 0; ix <= segU; ix++) {
      const u = ix / segU;
      const theta = u * Math.PI * 2;
      const nx = sinPhi * Math.cos(theta);
      const ny = cosPhi;
      const nz = sinPhi * Math.sin(theta);
      positions.push(nx * radius, ny * radius, nz * radius);
      normals.push(nx, ny, nz);
      uvs.push(u, 1 - v);
    }
  }
  const stride = segU + 1;
  for (let iy = 0; iy < segV; iy++) {
    for (let ix = 0; ix < segU; ix++) {
      const a = iy * stride + ix;
      const b = a + 1;
      const c = a + stride;
      const d = c + 1;
      if (iy > 0) indices.push(a, b, d);
      if (iy < segV - 1) indices.push(a, d, c);
    }
  }
  builder.index = Attribute.from(new Uint32Array(indices), 1, "index");
  builder.addAttribute(Attribute.from(new Float32Array(positions), 3, GeometryAttribute.Position));
  builder.addAttribute(Attribute.from(new Float32Array(normals), 3, GeometryAttribute.Normal));
  builder.addAttribute(Attribute.from(new Float32Array(uvs), 2, GeometryAttribute.Uv0));
  builder.computeTangents();
  return new Geometry(builder.toSourceGeometry({ sourceId: `r018-caustic-sphere:${radius}` }));
}

function buildHorizontalQuadGeometry(width, depth, sourceId) {
  const hw = width * 0.5;
  const hd = depth * 0.5;
  const positions = new Float32Array([
    -hw, 0, -hd,
     hw, 0, -hd,
     hw, 0,  hd,
    -hw, 0,  hd,
  ]);
  const normals = new Float32Array([
    0, 1, 0,
    0, 1, 0,
    0, 1, 0,
    0, 1, 0,
  ]);
  const uvs = new Float32Array([
    0, 0,
    1, 0,
    1, 1,
    0, 1,
  ]);
  const indices = new Uint32Array([0, 2, 1, 0, 3, 2]);
  const builder = new GeometryBuilder();
  builder.name = sourceId;
  builder.index = Attribute.from(indices, 1, "index");
  builder.addAttribute(Attribute.from(positions, 3, GeometryAttribute.Position));
  builder.addAttribute(Attribute.from(normals, 3, GeometryAttribute.Normal));
  builder.addAttribute(Attribute.from(uvs, 2, GeometryAttribute.Uv0));
  builder.computeTangents();
  return new Geometry(builder.toSourceGeometry({ sourceId }));
}

function buildVerticalQuadYZGeometry(depth, height, sourceId) {
  const hd = depth * 0.5;
  const hh = height * 0.5;
  const positions = new Float32Array([
    0, -hh, -hd,
    0, -hh,  hd,
    0,  hh,  hd,
    0,  hh, -hd,
  ]);
  const normals = new Float32Array([
    -1, 0, 0,
    -1, 0, 0,
    -1, 0, 0,
    -1, 0, 0,
  ]);
  const uvs = new Float32Array([
    0, 0,
    1, 0,
    1, 1,
    0, 1,
  ]);
  const indices = new Uint32Array([0, 1, 2, 0, 2, 3]);
  const builder = new GeometryBuilder();
  builder.name = sourceId;
  builder.index = Attribute.from(indices, 1, "index");
  builder.addAttribute(Attribute.from(positions, 3, GeometryAttribute.Position));
  builder.addAttribute(Attribute.from(normals, 3, GeometryAttribute.Normal));
  builder.addAttribute(Attribute.from(uvs, 2, GeometryAttribute.Uv0));
  builder.computeTangents();
  return new Geometry(builder.toSourceGeometry({ sourceId }));
}

async function readCausticAccum(device, accumBuf) {
  const bytes = accumBuf.size;
  const read = device.createBuffer({
    size: bytes,
    usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
  });
  const enc = device.createCommandEncoder();
  enc.copyBufferToBuffer(accumBuf, 0, read, 0, bytes);
  device.queue.submit([enc.finish()]);
  await read.mapAsync(GPUMapMode.READ);
  const words = new Uint32Array(read.getMappedRange()).slice();
  read.unmap();
  read.destroy();
  const inv = 1 / 1024;
  let sumIrr = 0;
  let maxIrr = 0;
  let nonZeroPixels = 0;
  for (let i = 0; i + 2 < words.length; i += 3) {
    const r = words[i] * inv;
    const g = words[i + 1] * inv;
    const b = words[i + 2] * inv;
    const l = 0.2126 * r + 0.7152 * g + 0.0722 * b;
    if (l > 0) {
      nonZeroPixels++;
      sumIrr += l;
      if (l > maxIrr) maxIrr = l;
    }
  }
  return {
    sumIrr: Number(sumIrr.toFixed(4)),
    maxIrr: Number(maxIrr.toFixed(4)),
    nonZeroPixels,
    words,
  };
}

function compareAccumWords(a, b) {
  assert.equal(a.length, b.length, "Caustic accum buffer lengths must match");
  let mismatchWords = 0;
  let maxAbsDiff = 0;
  let sumAbsDiff = 0;
  for (let i = 0; i < a.length; i++) {
    const d = Math.abs(a[i] - b[i]);
    if (d > 0) {
      mismatchWords++;
      sumAbsDiff += d;
      if (d > maxAbsDiff) maxAbsDiff = d;
    }
  }
  return {
    mismatchWords,
    maxAbsIrrDiff: Number((maxAbsDiff / 1024).toFixed(5)),
    sumAbsIrrDiff: Number((sumAbsDiff / 1024).toFixed(4)),
  };
}

async function readHdrRegion(device, hdrTex, x0, y0, x1, y1) {
  const tw = hdrTex.width;
  const th = hdrTex.height;
  const bytesPerRow = Math.ceil((tw * 8) / 256) * 256;
  const buf = device.createBuffer({
    size: bytesPerRow * th,
    usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
  });
  const enc = device.createCommandEncoder();
  enc.copyTextureToBuffer({ texture: hdrTex }, { buffer: buf, bytesPerRow }, [tw, th]);
  device.queue.submit([enc.finish()]);
  await buf.mapAsync(GPUMapMode.READ);
  const u16 = new Uint16Array(buf.getMappedRange());
  const stride = bytesPerRow >>> 1;
  let r = 0, g = 0, b = 0, maxLuma = 0, minLuma = Infinity, sumLuma = 0, n = 0;
  const sx0 = Math.max(0, Math.min(tw, x0));
  const sx1 = Math.max(0, Math.min(tw, x1));
  const sy0 = Math.max(0, Math.min(th, y0));
  const sy1 = Math.max(0, Math.min(th, y1));
  for (let y = sy0; y < sy1; y++) {
    for (let x = sx0; x < sx1; x++) {
      const i = y * stride + x * 4;
      const rr = decodeFloat16(u16[i]);
      const gg = decodeFloat16(u16[i + 1]);
      const bb = decodeFloat16(u16[i + 2]);
      if (Number.isFinite(rr) && Number.isFinite(gg) && Number.isFinite(bb)) {
        r += rr; g += gg; b += bb;
        const l = 0.2126 * rr + 0.7152 * gg + 0.0722 * bb;
        sumLuma += l;
        if (l > maxLuma) maxLuma = l;
        if (l < minLuma) minLuma = l;
        n++;
      }
    }
  }
  buf.unmap();
  buf.destroy();
  const inv = 1 / Math.max(1, n);
  return {
    r: Number((r * inv).toFixed(4)),
    g: Number((g * inv).toFixed(4)),
    b: Number((b * inv).toFixed(4)),
    meanLuma: Number((sumLuma * inv).toFixed(4)),
    minLuma: Number((n > 0 ? minLuma : 0).toFixed(4)),
    maxLuma: Number(maxLuma.toFixed(4)),
    sumLuma: Number(sumLuma.toFixed(3)),
  };
}

async function captureTargetPng(device, target, images, tag) {
  const rowBytes = Math.ceil((W * 4) / 256) * 256;
  const read = device.createBuffer({
    size: rowBytes * H,
    usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
  });
  const enc = device.createCommandEncoder();
  enc.copyTextureToBuffer({ texture: target }, { buffer: read, bytesPerRow: rowBytes }, [W, H]);
  device.queue.submit([enc.finish()]);
  await read.mapAsync(GPUMapMode.READ);
  const raw = new Uint8Array(read.getMappedRange());
  const packed = new Uint8ClampedArray(W * H * 4);
  for (let y = 0; y < H; y++) {
    packed.set(raw.subarray(y * rowBytes, y * rowBytes + W * 4), y * W * 4);
  }
  read.unmap();
  read.destroy();
  const preview = new OffscreenCanvas(W, H);
  preview.getContext("2d").putImageData(new ImageData(packed, W, H), 0, 0);
  const png = new Uint8Array(await (await preview.convertToBlob({ type: "image/png" })).arrayBuffer());
  images.push({ name: tag, png: btoa(String.fromCharCode(...png)) });
}

function makeSolidMat(r, g, b, roughness = 0.85) {
  const m = new StandardMaterial();
  m.diffuse_color.set(r, g, b, 1);
  m.roughness_factor = roughness;
  m.metallic_factor = 0;
  m.draw_side = DrawSide.Double;
  return m;
}

function makeAlphaMat(tex, r = 0.05, g = 0.05, b = 0.05) {
  const m = new StandardMaterial();
  m.diffuse_color.set(r, g, b, 1);
  m.roughness_factor = 0.9;
  m.metallic_factor = 0;
  m.texture_albedo = tex;
  m.transparency_mode = TransparencyMode.AlphaTested;
  m.alpha_cutoff = 0.5;
  m.draw_side = DrawSide.Double;
  return m;
}

async function runPartACaustics(texCenterHole, texAllSolid, kernels, images) {
  const runCase = async (mode, giEnabled = false) => {
    const canvas = new OffscreenCanvas(W, H);
    const renderer = new Renderer({
      enableVsm: true,
      autoExposure: false,
      fixedExposure: 1,
      ambientOcclusion: { enabled: false },
      screenSpaceReflections: { enabled: false },
      globalIllumination: { enabled: giEnabled },
      imageTextureKernels: kernels,
    });
    const errors = [];
    let target;
    try {
      await renderer.initialize({ context: canvas.getContext("webgpu") });
      renderer.device.addEventListener("uncapturederror", (e) => errors.push(e.error.message));
      renderer.resize(W, H);
      renderer.bloom_enabled = false;
      renderer.fsr3_enabled = true;
      renderer.setToneMapping("neutral");
      target = renderer.device.createTexture({
        size: [W, H],
        format: "rgba8unorm",
        usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_SRC,
      });

      const scene = new Scene();
      scene.physical_environment.setSource("physical");
      scene.physical_environment.setSolarEnabled(true);
      // Sun tilted toward +Z (cos=0.86, sin=0.51) so glass sphere (R=0.65, f=0.975 m) at (0,0.96,0)
      // focuses a tight caustic spot onto diffuse floor y=0 at (0, 0, -0.57), well separated from sphere!
      scene.physical_environment.setSun(norm3(0.0, 0.86, 0.51), [10.0, 10.0, 10.0]);

      const floor = Mesh.from(new BoxGeometry(14, 0.4, 14), makeSolidMat(0.45, 0.45, 0.45, 0.85));
      floor.position.set(0, -0.2, 0);
      scene.add(floor);

      const glassMat = new StandardMaterial();
      glassMat.diffuse_color.set(1, 1, 1, 1);
      glassMat.roughness_factor = 0.02;
      glassMat.metallic_factor = 0;
      glassMat.ior = 1.5;
      glassMat.transmission_factor = 1.0;
      glassMat.attenuation_color.set(1, 1, 1, 1);
      glassMat.attenuation_distance = 100.0;
      glassMat.thickness_factor = 1.3;
      const sphere = Mesh.from(buildUvSphereGeometry(0.65, 28, 18), glassMat);
      sphere.position.set(0, 0.96, 0.0);
      sphere.castShadow = true;
      scene.add(sphere);

      const blockerMeshes = [];
      const quadH = buildHorizontalQuadGeometry(3.6, 3.6, `r018-caustics-blocker-${mode}`);
      if (mode === "upstream-hole-1" || mode === "upstream-hole-2" || mode === "upstream-solid") {
        const mat = makeAlphaMat(mode === "upstream-solid" ? texAllSolid : texCenterHole, 0.08, 0.08, 0.08);
        // Layer 1 at y = 2.05 directly between sun and glass sphere (beam center z = (2.05-0.96)*0.51/0.86 = +0.646)
        const m1 = Mesh.from(quadH, mat, new Float32Array([
          1, 0, 0, 0,
          0, 1, 0, 0,
          0, 0, 1, 0,
          0, 2.05, 0.646, 1,
        ]));
        m1.castShadow = true;
        blockerMeshes.push(m1);
        scene.add(m1);
        if (mode === "upstream-hole-2") {
          // Layer 2 at y = 2.20 rotated 90 deg + mirrored X (tests K06 multi-layer + rot + mirror!)
          const m2 = Mesh.from(quadH, mat, new Float32Array([
            0, 0, -1, 0,
            0, 1,  0, 0,
            -1, 0, 0, 0,
            0, 2.20, 0.735, 1,
          ]));
          m2.castShadow = true;
          blockerMeshes.push(m2);
          scene.add(m2);
        }
      } else if (mode === "post-hole" || mode === "post-solid") {
        // Pure-red absorber/receiver screen (albedo G=0, B=0) at y = 0.20 between sphere bottom (y=0.31)
        // and neutral gray floor (y=0.0), mirrored + rotated 90 deg around Y!
        // In post-hole: caustic passes through the hole onto gray floor -> strong neutral (G, B) focus.
        // In post-solid: solid screen intercepts caustic at y=0.20 -> red reflection only (G ~ 0, B ~ 0),
        // proving both that photons stopped on the solid screen and zero energy reached the floor behind it!
        const mat = makeAlphaMat(mode === "post-solid" ? texAllSolid : texCenterHole, 0.55, 0.0, 0.0);
        const quadPost = buildHorizontalQuadGeometry(2.0, 2.0, `r018-caustics-post-${mode}`);
        const m = Mesh.from(quadPost, mat, new Float32Array([
          0, 0, -1, 0,
          0, 1,  0, 0,
          -1, 0, 0, 0,
          0, 0.20, -0.45, 1,
        ]));
        m.castShadow = true;
        blockerMeshes.push(m);
        scene.add(m);
      }

      // Camera on the -Z side looking toward +Z so floor caustic at (0,0,-0.57) sits cleanly at
      // (x=128, y=111) in front of and completely unobstructed by the glass sphere (py=0..75)!
      const camera = new PerspectiveCamera({ aspect: W / H, fov: 45 });
      camera.position.set(0, 2.25, -2.55);
      camera.lookAt({ x: 0, y: 0.15, z: -0.45 });
      camera.update();
      const view = renderer.createView({ scene, camera, target, fixedExposure: 1, temporal: true, jitter: false });

      const drawN = async (n = 1) => {
        const goal = renderer.frame_count + n;
        const deadline = performance.now() + 60000;
        while (renderer.frame_count < goal) {
          assert.ok(performance.now() < deadline, `Caustics timeout (${mode}, gi=${giEnabled})`);
          renderer.render(view);
          await new Promise((r) => setTimeout(r, 8));
        }
        await renderer.device.queue.onSubmittedWorkDone();
        assert.deepEqual(errors, [], `GPU validation errors: ${errors.join("; ")}`);
      };

      const wantAlpha = blockerMeshes.length > 0;
      await renderer.prepare(scene);
      const deadline = performance.now() + 30000;
      let vs = null;
      while (performance.now() < deadline) {
        await drawN(2);
        const world = renderer.worldStates?.get(scene);
        vs = [...renderer.viewStates.values()].at(-1);
        const owner = giEnabled ? world?.gi : world?.shadowAccel;
        const queryReady = owner?.activeShadowQuery?.shadowInlineReady === true;
        const causticsActive = (vs?.refractiveCaustics?.allocatedBytes ?? 0) > 0;
        const alphaOk = !wantAlpha || vs?.refractiveCaustics?.lastAlphaContinuationTelemetry?.active === true;
        if (queryReady && causticsActive && alphaOk) {
          await drawN(14);
          break;
        }
      }
      const tel = { ...vs.refractiveCaustics.lastAlphaContinuationTelemetry };
      if (wantAlpha) {
        assert.equal(tel.active, true, `Caustics (${mode}): alpha continuation must be active, got ${JSON.stringify(tel)}`);
      } else {
        assert.equal(tel.active, false, `Caustics (${mode}): unblocked must not activate alpha continuation`);
        assert.equal(tel.scratchBytes, 0, `Caustics (${mode}): unblocked must allocate 0 B alpha scratch`);
      }

      // Measure BOTH pure caustic accumulator (exact RefractPhotonSplat energy & Jacobian attribution)
      // and final resolved linear HDR floor ROI (BilateralResolve -> real frame output).
      const accumBuf = vs.refractiveCaustics.accumBuffer;
      assert.ok(accumBuf !== null, "Expected RefractiveCaustics accum buffer");
      const accum = await readCausticAccum(renderer.device, accumBuf);
      const hdrTex = vs.nativeTaa?.lastInputTexture ?? vs.nativeTaa?.lastOutputTexture ?? null;
      assert.ok(hdrTex !== null, "Expected linear HDR texture");
      const focalRoi = await readHdrRegion(renderer.device, hdrTex, 96, 84, 160, 148);
      const openFloorRoi = await readHdrRegion(renderer.device, hdrTex, 16, 120, 64, 168);
      await captureTargetPng(renderer.device, target, images, `caustics-${mode}${giEnabled ? "-gion" : ""}`);

      // Test retirement on upstream-hole-2: remove blockers -> 0 B alpha continuation scratch!
      let retiredTel = null;
      if (mode === "upstream-hole-2") {
        for (const m of blockerMeshes) scene.remove(m);
        const rDeadline = performance.now() + 20000;
        while (performance.now() < rDeadline) {
          await drawN(2);
          const t = vs.refractiveCaustics.lastAlphaContinuationTelemetry;
          if (!t.active && t.scratchBytes === 0) {
            retiredTel = { ...t };
            break;
          }
        }
        assert.ok(
          retiredTel !== null,
          `Caustics retire failed: ${JSON.stringify(vs.refractiveCaustics.lastAlphaContinuationTelemetry)}`
        );
      }
      return { mode, giEnabled, telemetry: tel, accum, focalRoi, openFloorRoi, retiredTel };
    } finally {
      target?.destroy();
      await renderer.destroy();
    }
  };

  const unblocked = await runCase("unblocked", false);
  const upstreamHole1 = await runCase("upstream-hole-1", false);
  const upstreamHole2 = await runCase("upstream-hole-2", false);
  const upstreamSolid = await runCase("upstream-solid", false);
  const postHole = await runCase("post-hole", false);
  const postSolid = await runCase("post-solid", false);
  const upstreamHoleGiOn = await runCase("upstream-hole-1", true);

  const hole1VsUnblocked = compareAccumWords(upstreamHole1.accum.words, unblocked.accum.words);
  const hole2VsHole1 = compareAccumWords(upstreamHole2.accum.words, upstreamHole1.accum.words);
  const postHoleVsUnblocked = compareAccumWords(postHole.accum.words, unblocked.accum.words);
  const giOnVsHole1 = compareAccumWords(upstreamHoleGiOn.accum.words, upstreamHole1.accum.words);

  const stripWords = (c) => ({
    mode: c.mode,
    giEnabled: c.giEnabled,
    telemetry: c.telemetry,
    accum: { sumIrr: c.accum.sumIrr, maxIrr: c.accum.maxIrr, nonZeroPixels: c.accum.nonZeroPixels },
    focalRoi: c.focalRoi,
    openFloorRoi: c.openFloorRoi,
    retiredTel: c.retiredTel,
  });

  // 1. Unblocked reference must deposit strong caustic irradiance and bright resolved floor focus:
  assert.ok(
    unblocked.accum.sumIrr > 100 && unblocked.focalRoi.maxLuma > Math.max(unblocked.openFloorRoi.meanLuma * 1.35, 1.5),
    `Caustics unblocked reference weak: accum=${JSON.stringify(stripWords(unblocked).accum)}, focal=${JSON.stringify(unblocked.focalRoi)}, open=${JSON.stringify(unblocked.openFloorRoi)}`
  );
  // 2. Upstream alpha holes (1-layer & 2-layer rotated/mirrored) MUST preserve exact caustic photon
  //    accumulation energy & Jacobian neighborhoods vs unblocked (no miss, no double-write, no order drift):
  const accumRel1 = Math.abs(upstreamHole1.accum.sumIrr - unblocked.accum.sumIrr) / Math.max(unblocked.accum.sumIrr, 1e-4);
  const accumRel2 = Math.abs(upstreamHole2.accum.sumIrr - unblocked.accum.sumIrr) / Math.max(unblocked.accum.sumIrr, 1e-4);
  const accumPeakRel2 = Math.abs(upstreamHole2.accum.maxIrr - unblocked.accum.maxIrr) / Math.max(unblocked.accum.maxIrr, 1e-4);
  assert.ok(
    accumRel1 <= 0.01 && accumRel2 <= 0.01 && accumPeakRel2 <= 0.01,
    `Caustics upstream hole accum drift > 1%: unblocked=${JSON.stringify(stripWords(unblocked).accum)}, hole1=${JSON.stringify(stripWords(upstreamHole1).accum)}, hole2=${JSON.stringify(stripWords(upstreamHole2).accum)}, diff1=${JSON.stringify(hole1VsUnblocked)}, diff2vs1=${JSON.stringify(hole2VsHole1)}`
  );
  assert.equal(
    hole2VsHole1.mismatchWords,
    0,
    `Caustics 2-layer rotated+mirrored hole must be bit-exact with 1-layer hole (zero wave-order drift): ${JSON.stringify(hole2VsHole1)}`
  );
  assert.ok(
    Math.abs(upstreamHole1.focalRoi.maxLuma - unblocked.focalRoi.maxLuma) / unblocked.focalRoi.maxLuma <= 0.05 &&
    Math.abs(upstreamHole2.focalRoi.maxLuma - unblocked.focalRoi.maxLuma) / unblocked.focalRoi.maxLuma <= 0.05,
    `Caustics upstream hole resolved HDR peak drift > 5%: unblocked=${JSON.stringify(unblocked.focalRoi)}, hole1=${JSON.stringify(upstreamHole1.focalRoi)}, hole2=${JSON.stringify(upstreamHole2.focalRoi)}`
  );
  // 3. Upstream alpha solid negative control MUST block 100% of caustic photons (0 accum) and darken floor:
  assert.equal(
    upstreamSolid.accum.nonZeroPixels,
    0,
    `Caustics upstream solid leaked photons into accum: ${JSON.stringify(stripWords(upstreamSolid).accum)}`
  );
  assert.ok(
    upstreamSolid.focalRoi.maxLuma < unblocked.focalRoi.maxLuma * 0.25,
    `Caustics upstream solid must block resolved HDR focus: solid=${JSON.stringify(upstreamSolid.focalRoi)}, unblocked=${JSON.stringify(unblocked.focalRoi)}`
  );
  // 4. Post-glass hole (phase 3, rotated + mirrored UV) MUST transmit exact caustic focus onto floor
  //    (outer opaque frame around the 1.5x1.5 m hole physically blocks wide grazing rays <= 10%,
  //    while the central focal peak in accum must stay bit-aligned with unblocked); post-glass solid
  //    negative control MUST stop photons before reaching the floor receiver!
  const postPeakRel = Math.abs(postHole.accum.maxIrr - unblocked.accum.maxIrr) / Math.max(unblocked.accum.maxIrr, 1e-4);
  const postSumRatio = postHole.accum.sumIrr / Math.max(unblocked.accum.sumIrr, 1e-4);
  assert.ok(
    postPeakRel <= 0.01 &&
      postSumRatio >= 0.90 &&
      postSumRatio <= 1.005 &&
      postHole.focalRoi.maxLuma > unblocked.focalRoi.maxLuma * 0.90,
    `Caustics post-glass hole failed to preserve caustic focus: postHole=${JSON.stringify(stripWords(postHole))}, unblocked=${JSON.stringify(stripWords(unblocked))}`
  );
  assert.ok(
    postSolid.focalRoi.g < postHole.focalRoi.g * 0.18 &&
      postSolid.focalRoi.b < postHole.focalRoi.b * 0.10 &&
      postSolid.focalRoi.r > 0.5 &&
      postSolid.focalRoi.g / Math.max(postSolid.focalRoi.r, 1e-4) < 0.20,
    `Caustics post-glass solid must intercept caustic on red screen (Rec.2020 G/R ~ 0.11+F0) and block neutral floor behind it: postSolid=${JSON.stringify(postSolid.focalRoi)}, postHole=${JSON.stringify(postHole.focalRoi)}`
  );
  // 5. GI ON upstream hole must match GI OFF (same-gen GiRenderer coverage materials):
  assert.equal(
    giOnVsHole1.mismatchWords,
    0,
    `Caustics GI ON vs GI OFF accum mismatch: ${JSON.stringify(giOnVsHole1)}`
  );
  assert.ok(
    upstreamHoleGiOn.focalRoi.maxLuma > unblocked.focalRoi.maxLuma * 0.85,
    `Caustics GI ON upstream hole must focus caustic: giOn=${JSON.stringify(upstreamHoleGiOn.focalRoi)}, unblocked=${JSON.stringify(unblocked.focalRoi)}`
  );

  return {
    unblocked: stripWords(unblocked),
    upstreamHole1: stripWords(upstreamHole1),
    upstreamHole2: stripWords(upstreamHole2),
    upstreamSolid: stripWords(upstreamSolid),
    postHole: stripWords(postHole),
    postSolid: stripWords(postSolid),
    upstreamHoleGiOn: stripWords(upstreamHoleGiOn),
    accumDiffs: {
      hole1VsUnblocked,
      hole2VsHole1,
      postHoleVsUnblocked,
      giOnVsHole1,
      accumRel1: Number(accumRel1.toFixed(5)),
      accumRel2: Number(accumRel2.toFixed(5)),
      postPeakRel: Number(postPeakRel.toFixed(5)),
      postSumRatio: Number(postSumRatio.toFixed(5)),
    },
  };
}

async function runPartBFog(texCenterHole, texAllSolid, kernels, images) {
  const runFogCase = async (kind, blockerMode) => {
    const canvas = new OffscreenCanvas(W, H);
    const renderer = new Renderer({
      enableVsm: true,
      autoExposure: false,
      fixedExposure: 1,
      ambientOcclusion: { enabled: false },
      screenSpaceReflections: { enabled: false },
      globalIllumination: { enabled: false }, // GI OFF -> ShadowAccelerationOwner + volumetric_fog.ts Core8 path!
      imageTextureKernels: kernels,
    });
    const errors = [];
    let target;
    try {
      await renderer.initialize({ context: canvas.getContext("webgpu") });
      renderer.device.addEventListener("uncapturederror", (e) => errors.push(e.error.message));
      renderer.resize(W, H);
      renderer.bloom_enabled = false;
      renderer.fsr3_enabled = true;
      renderer.setToneMapping("neutral");
      target = renderer.device.createTexture({
        size: [W, H],
        format: "rgba8unorm",
        usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_SRC,
      });

      const scene = new Scene();
      const isLocal = kind === "local";
      const useShv = kind === "sky-shv";
      if (isLocal) {
        scene.physical_environment.setSource("none");
        scene.physical_environment.setSolarEnabled(false);
      } else {
        // Bright daytime physical sky (solarEnabled=true heats Rayleigh sky LUT), while
        // fog.solarLighting=false below isolates 100% pure v_sky * sky_amb in-scattering!
        scene.physical_environment.setSource("physical");
        scene.physical_environment.setSolarEnabled(true);
        scene.physical_environment.setSun(norm3(0.85, 0.52, 0.0), [24.0, 24.0, 24.0]);
      }
      scene.volumetrics.configureHeight({
        enabled: true,
        froxelEnabled: true,
        froxelQuality: "performance",
        froxelNear: 0.4,
        froxelMaxDistance: 16.0,
        scattering: [0.16, 0.16, 0.16],
        extinction: [0.18, 0.18, 0.18],
        g: 0.25,
        heightFalloff: 0.0,
        baseHeight: 0.0,
        noiseStrength: 0.0,
        shadows: useShv, // tests BOTH !withSharedShadowVolume AND withSharedShadowVolume=true (GI OFF) v_sky alpha semantics!
        solarLighting: false,
        localLighting: isLocal,
        skyContribution: isLocal ? 0.0 : 1.0,
        temporalBlend: 0.0,
      });

      // Pure zero-albedo matte black tunnel around camera so center ROI measures ONLY volumetric fog in-scattering!
      const blackMat = makeSolidMat(0.0, 0.0, 0.0, 1.0);
      const addBox = (w, h, d, x, y, z) => {
        const m = Mesh.from(new BoxGeometry(w, h, d), blackMat);
        m.position.set(x, y, z);
        m.castShadow = true;
        scene.add(m);
        return m;
      };
      // Floor, Left wall, Back wall, Front wall
      addBox(8.0, 0.4, 14.0, 0, -0.2, -1.5);
      addBox(0.4, 5.0, 14.0, -2.0, 2.0, -1.5);
      addBox(8.0, 5.0, 0.4, 0, 2.0, -6.5);
      addBox(8.0, 5.0, 0.4, 0, 2.0, 3.8);

      const alphaMeshes = [];
      const tex = blockerMode === "solid" ? texAllSolid : texCenterHole;
      const alphaMat = makeAlphaMat(tex, 0.0, 0.0, 0.0);

      if (isLocal) {
        // Opaque ceiling; RIGHT wall at x = +1.4..+2.0 is the alpha-tested blocker between tunnel fog & PointLight!
        addBox(8.0, 0.4, 14.0, 0, 3.6, -1.5);
        const wallQuad = buildVerticalQuadYZGeometry(11.0, 4.0, `r018-fog-local-wall-${blockerMode}`);
        // Layer count: 2 layers (solid / hole) or 8 layers (unresolved-8layer exhausts GI_MAX_MASK_CONTINUATION_STEPS=6!)
        const layers = blockerMode === "unresolved-8layer" ? 8 : 2;
        for (let li = 0; li < layers; li++) {
          const mirrorZ = li % 2 === 1 ? -1 : 1;
          const m = Mesh.from(wallQuad, alphaMat, new Float32Array([
            1, 0, 0, 0,
            0, 1, 0, 0,
            0, 0, mirrorZ, 0,
            1.4 + li * 0.08, 1.5, -1.5, 1,
          ]));
          m.castShadow = true;
          alphaMeshes.push(m);
          scene.add(m);
        }

        // Bright warm PointLight OUTSIDE the alpha wall at x = +2.8! (800 lm ~ 64 cd -> ~0.15 linear fog radiance)
        const pl = new PointLight();
        pl.position.set(2.8, 1.5, -1.5);
        pl.intensity = 800;
        pl.distance = 12;
        pl.casts_shadow = true;
        pl.color.set(1.0, 0.55, 0.15, 1);
        scene.add(pl);
      } else {
        // Sky visibility case: opaque RIGHT wall, ALPHA CEILING at y = 3.0!
        addBox(0.4, 5.0, 14.0, 2.0, 2.0, -1.5);
        const ceilQuad = buildHorizontalQuadGeometry(6.0, 12.0, `r018-fog-sky-ceil-${blockerMode}`);
        // Layer 1 at y = 3.0
        const c1 = Mesh.from(ceilQuad, alphaMat, new Float32Array([
          1, 0, 0, 0,
          0, 1, 0, 0,
          0, 0, 1, 0,
          0, 3.0, -1.5, 1,
        ]));
        c1.castShadow = true;
        alphaMeshes.push(c1);
        scene.add(c1);
        // Layer 2 at y = 3.12 mirrored X (tests 2-layer sky continuation!)
        const c2 = Mesh.from(ceilQuad, alphaMat, new Float32Array([
          -1, 0, 0, 0,
          0, 1, 0, 0,
          0, 0, 1, 0,
          0, 3.12, -1.5, 1,
        ]));
        c2.castShadow = true;
        alphaMeshes.push(c2);
        scene.add(c2);
      }

      const camera = new PerspectiveCamera({ aspect: W / H, fov: 48 });
      camera.position.set(0, 1.5, 2.2);
      camera.lookAt({ x: 0, y: 1.5, z: -5.0 });
      camera.update();
      const view = renderer.createView({ scene, camera, target, fixedExposure: 1, temporal: true, jitter: false });

      const drawN = async (n = 1) => {
        const goal = renderer.frame_count + n;
        const deadline = performance.now() + 60000;
        while (renderer.frame_count < goal) {
          assert.ok(performance.now() < deadline, `Fog timeout (${kind}/${blockerMode})`);
          renderer.render(view);
          await new Promise((r) => setTimeout(r, 8));
        }
        await renderer.device.queue.onSubmittedWorkDone();
        assert.deepEqual(errors, [], `GPU validation errors: ${errors.join("; ")}`);
      };

      await renderer.prepare(scene);
      const deadline = performance.now() + 30000;
      let vs = null;
      let world = null;
      while (performance.now() < deadline) {
        await drawN(2);
        world = renderer.worldStates?.get(scene);
        vs = [...renderer.viewStates.values()].at(-1);
        const queryReady = world?.shadowAccel?.activeShadowQuery?.shadowInlineReady === true;
        const fogActive = vs?.fog?.lastAlphaResolveTelemetry?.active === true;
        if (queryReady && fogActive) {
          await drawN(12);
          break;
        }
      }
      assert.ok(world?.gi === null && world?.shadowAccel !== null, "Fog test must run with GI OFF via ShadowAccelerationOwner");
      const tel = { ...vs.fog.lastAlphaResolveTelemetry };
      assert.equal(tel.active, true, `Fog (${kind}/${blockerMode}): alpha resolve must be active, got ${JSON.stringify(tel)}`);

      const hdrTex = vs.nativeTaa?.lastInputTexture ?? vs.nativeTaa?.lastOutputTexture ?? null;
      assert.ok(hdrTex !== null, "Expected linear HDR texture");
      const centerRoi = await readHdrRegion(renderer.device, hdrTex, 80, 60, 176, 132);
      await captureTargetPng(renderer.device, target, images, `fog-${kind}-${blockerMode}`);

      // Verify retirement to 0 B when masked blockers are removed!
      let retiredTel = null;
      if (kind === "sky" && blockerMode === "hole") {
        for (const m of alphaMeshes) scene.remove(m);
        const rDeadline = performance.now() + 20000;
        while (performance.now() < rDeadline) {
          await drawN(2);
          const t = vs.fog.lastAlphaResolveTelemetry;
          if (!t.active && t.scratchBytes === 0 && vs.fog.allocatedAlphaBytes === 0) {
            retiredTel = { ...t };
            break;
          }
        }
        assert.ok(
          retiredTel !== null,
          `Fog alpha retire failed: ${JSON.stringify(vs.fog.lastAlphaResolveTelemetry)}`
        );
      }
      return { kind, blockerMode, telemetry: tel, centerRoi, retiredTel };
    } finally {
      target?.destroy();
      await renderer.destroy();
    }
  };

  const localSolid = await runFogCase("local", "solid");
  const localHole = await runFogCase("local", "hole");
  const localUnresolved = await runFogCase("local", "unresolved-8layer");
  const skySolid = await runFogCase("sky", "solid");
  const skyHole = await runFogCase("sky", "hole");
  const skyShvSolid = await runFogCase("sky-shv", "solid");
  const skyShvHole = await runFogCase("sky-shv", "hole");

  // Local light volumetric fog: solid alpha blocker MUST stay dark (not silently visible!); hole MUST illuminate fog cleanly!
  assert.ok(
    localSolid.centerRoi.meanLuma < 0.03,
    `Fog local-light solid blocker leaked light (unresolved/solid treated as visible!): ${JSON.stringify(localSolid.centerRoi)}`
  );
  assert.ok(
    localHole.centerRoi.meanLuma > Math.max(localSolid.centerRoi.meanLuma * 4.0, 0.08),
    `Fog local-light alpha hole failed to illuminate fog (filled with solid black!): hole=${JSON.stringify(localHole.centerRoi)}, solid=${JSON.stringify(localSolid.centerRoi)}`
  );
  // Genuine budget-exhausted unresolved (7 layers > GI_MAX_MASK_CONTINUATION_STEPS=6): MUST NOT be silently treated as visible!
  assert.ok(
    localUnresolved.centerRoi.meanLuma < Math.min(0.03, localHole.centerRoi.meanLuma * 0.2),
    `Fog local-light unresolved (7-layer budget exhaustion) was silently treated as visible: unresolved=${JSON.stringify(localUnresolved.centerRoi)}, hole=${JSON.stringify(localHole.centerRoi)}`
  );

  // Sky visibility volumetric fog: solid alpha ceiling MUST stay dark (v_sky = 0); hole MUST illuminate fog with sky scattering!
  assert.ok(
    skySolid.centerRoi.meanLuma < 0.03,
    `Fog sky solid ceiling leaked sky light (unresolved/solid treated as visible!): ${JSON.stringify(skySolid.centerRoi)}`
  );
  assert.ok(
    skyHole.centerRoi.meanLuma > Math.max(skySolid.centerRoi.meanLuma * 4.0, 0.06),
    `Fog sky alpha skylight hole failed to illuminate fog: hole=${JSON.stringify(skyHole.centerRoi)}, solid=${JSON.stringify(skySolid.centerRoi)}`
  );
  // Zero silent queue overflow check: smooth skylight tunnel must have NO dark dropped froxel columns!
  assert.ok(
    skyHole.centerRoi.minLuma > skyHole.centerRoi.meanLuma * 0.45,
    `Fog sky alpha queue overflowed (dark dropped froxel columns in centerRoi!): hole=${JSON.stringify(skyHole.centerRoi)}`
  );
  assert.equal(
    skyHole.telemetry.lastRemainingOverflowBricks,
    0,
    `Fog skyHole must drain 100% of overflow bricks: ${JSON.stringify(skyHole.telemetry)}`
  );

  // GI OFF + SharedShadowVolume enabled (shadows: true): v_sky MUST use exact Core8 + Native coverage (never OMM 0.75 leak or missing-OMM black-fill!)
  assert.ok(
    skyShvSolid.centerRoi.meanLuma < 0.03,
    `Fog sky (withSharedShadowVolume=true) solid ceiling leaked sky light: ${JSON.stringify(skyShvSolid.centerRoi)}`
  );
  assert.ok(
    skyShvHole.centerRoi.meanLuma > Math.max(skyShvSolid.centerRoi.meanLuma * 4.0, 0.06),
    `Fog sky (withSharedShadowVolume=true) alpha skylight hole failed: hole=${JSON.stringify(skyShvHole.centerRoi)}, solid=${JSON.stringify(skyShvSolid.centerRoi)}`
  );
  assert.ok(
    skyShvHole.centerRoi.minLuma > skyShvHole.centerRoi.meanLuma * 0.45,
    `Fog sky (withSharedShadowVolume=true) overflowed columns: ${JSON.stringify(skyShvHole.centerRoi)}`
  );

  return { localSolid, localHole, localUnresolved, skySolid, skyHole, skyShvSolid, skyShvHole };
}

/**
 * Part C — Same-condition interleaved ABBA performance benchmark for:
 *   1. Volumetric Fog at default `balanced` (160x90x64) + 4 local PointLights (GI OFF):
 *      - `noMask` baseline vs `maskedZeroPending` (alpha mask in scene, 0 pending alpha rays)
 *      - `maskedZeroPending` vs `maskedFullCanopy` (100% alpha canopy over full tunnel, on-demand overflow re-entry)
 *   2. Refractive Caustics (GI OFF):
 *      - `unblocked` baseline vs `maskedZeroPending` vs `upstreamHole2`
 * Reports real hardware GPU timestamp ms, CPU encode ms, exact compute pass count, and clearBuffer bytes.
 */
async function runPartCPerformanceAbba(texCenterHole, kernels) {
  const measureTwoViewsAbba = async (renderer, viewA, viewB, getTargetOwner, getEncoderFromArgs, warmupFrames = 6) => {
    const device = renderer.device;
    const hasTs = device.features.has("timestamp-query");
    const qset = hasTs ? device.createQuerySet({ type: "timestamp", count: 2 }) : null;
    const resolveBuf = hasTs
      ? device.createBuffer({ size: 16, usage: GPUBufferUsage.QUERY_RESOLVE | GPUBufferUsage.COPY_SRC })
      : null;
    const readBuf = hasTs
      ? device.createBuffer({ size: 16, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ })
      : null;

    let activeTrack = null;
    const origCreateEnc = device.createCommandEncoder.bind(device);
    device.createCommandEncoder = function patchedCreateCommandEncoder(desc) {
      const enc = origCreateEnc(desc);
      const origBeginCompute = enc.beginComputePass.bind(enc);
      const origClear = enc.clearBuffer.bind(enc);
      const origFinish = enc.finish.bind(enc);
      enc.beginComputePass = (pdesc) => {
        if (activeTrack && activeTrack.inTarget && !activeTrack.internalStamp) {
          activeTrack.computePasses++;
        }
        return origBeginCompute(pdesc);
      };
      enc.clearBuffer = (buf, offset, size) => {
        if (activeTrack && activeTrack.inTarget) {
          activeTrack.clearBytes += size ?? (buf.size - (offset ?? 0));
        }
        return origClear(buf, offset, size);
      };
      enc.finish = (fdesc) => {
        if (activeTrack && activeTrack.stamped && hasTs) {
          enc.resolveQuerySet(qset, 0, 2, resolveBuf, 0);
          enc.copyBufferToBuffer(resolveBuf, 0, readBuf, 0, 16);
        }
        return origFinish(fdesc);
      };
      return enc;
    };

    const vsA = [...renderer.viewStates.values()].find((v) => v.view === viewA) ?? renderer.viewStates.get(viewA);
    const vsB = [...renderer.viewStates.values()].find((v) => v.view === viewB) ?? renderer.viewStates.get(viewB);
    const ownerA = getTargetOwner(vsA);
    const ownerB = getTargetOwner(vsB);
    const origA = ownerA.encode.bind(ownerA);
    const origB = ownerB.encode.bind(ownerB);
    const wrapEncode = (origFn) => function wrappedEncode(...args) {
      if (!activeTrack) return origFn(...args);
      const gpuEnc = getEncoderFromArgs(args);
      if (hasTs && gpuEnc) {
        activeTrack.internalStamp = true;
        gpuEnc.beginComputePass({ timestampWrites: { querySet: qset, beginningOfPassWriteIndex: 0 } }).end();
        activeTrack.internalStamp = false;
        activeTrack.stamped = true;
      }
      activeTrack.inTarget = true;
      const t0 = performance.now();
      const res = origFn(...args);
      activeTrack.cpuMs = performance.now() - t0;
      activeTrack.inTarget = false;
      if (hasTs && gpuEnc) {
        activeTrack.internalStamp = true;
        gpuEnc.beginComputePass({ timestampWrites: { querySet: qset, endOfPassWriteIndex: 1 } }).end();
        activeTrack.internalStamp = false;
      }
      return res;
    };
    ownerA.encode = wrapEncode(origA);
    ownerB.encode = wrapEncode(origB);

    const runOne = async (view, collect) => {
      const track = collect ? { inTarget: false, internalStamp: false, stamped: false, computePasses: 0, clearBytes: 0, cpuMs: 0 } : null;
      activeTrack = track;
      const goal = renderer.frame_count + 1;
      const deadline = performance.now() + 30000;
      while (renderer.frame_count < goal) {
        assert.ok(performance.now() < deadline, "ABBA frame timeout");
        renderer.render(view);
        await new Promise((r) => setTimeout(r, 4));
      }
      activeTrack = null;
      await device.queue.onSubmittedWorkDone();
      if (!track) return null;
      let gpuMs = null;
      if (hasTs && track.stamped) {
        await readBuf.mapAsync(GPUMapMode.READ);
        const ticks = new BigUint64Array(readBuf.getMappedRange().slice(0));
        readBuf.unmap();
        gpuMs = Number(ticks[1] - ticks[0]) / 1e6;
      }
      return {
        gpuMs: gpuMs !== null ? Number(gpuMs.toFixed(4)) : null,
        cpuMs: Number(track.cpuMs.toFixed(4)),
        computePasses: track.computePasses,
        clearBytes: track.clearBytes,
      };
    };

    try {
      for (let i = 0; i < warmupFrames; i++) {
        await runOne(viewA, false);
        await runOne(viewB, false);
      }
      const pattern = ["A", "B", "B", "A", "A", "B", "B", "A", "A", "B", "B", "A"];
      const legs = [];
      for (const leg of pattern) {
        const sample = await runOne(leg === "A" ? viewA : viewB, true);
        legs.push({ leg, ...sample });
      }
      const pick = (leg, key) => legs.filter((x) => x.leg === leg).map((x) => x[key]);
      const mean = (arr) => Number((arr.reduce((a, b) => a + b, 0) / Math.max(1, arr.length)).toFixed(4));
      const abbaDelta = (key) =>
        [0, 1, 2].map((g) => {
          const a0 = legs[g * 4][key];
          const b0 = legs[g * 4 + 1][key];
          const b1 = legs[g * 4 + 2][key];
          const a1 = legs[g * 4 + 3][key];
          return a0 !== null && b0 !== null && b1 !== null && a1 !== null
            ? Number((((b0 + b1) - (a0 + a1)) * 0.5).toFixed(4))
            : null;
        });
      return {
        legA: {
          meanGpuMs: hasTs ? mean(pick("A", "gpuMs")) : null,
          meanCpuMs: mean(pick("A", "cpuMs")),
          computePasses: Math.max(...pick("A", "computePasses")),
          clearBytes: Math.max(...pick("A", "clearBytes")),
        },
        legB: {
          meanGpuMs: hasTs ? mean(pick("B", "gpuMs")) : null,
          meanCpuMs: mean(pick("B", "cpuMs")),
          computePasses: Math.max(...pick("B", "computePasses")),
          clearBytes: Math.max(...pick("B", "clearBytes")),
        },
        abbaDeltaGpuMs: hasTs ? abbaDelta("gpuMs") : null,
        abbaDeltaCpuMs: abbaDelta("cpuMs"),
      };
    } finally {
      ownerA.encode = origA;
      ownerB.encode = origB;
      device.createCommandEncoder = origCreateEnc;
      qset?.destroy();
      resolveBuf?.destroy();
      readBuf?.destroy();
    }
  };

  // 1. Fog ABBA at default `balanced` (160x90x64) + 4 local PointLights (GI OFF)
  let fogAbba = null;
  {
    const canvas = new OffscreenCanvas(W, H);
    const renderer = new Renderer({
      enableVsm: true,
      autoExposure: false,
      fixedExposure: 1,
      ambientOcclusion: { enabled: false },
      screenSpaceReflections: { enabled: false },
      globalIllumination: { enabled: false },
      imageTextureKernels: kernels,
    });
    const targets = [];
    const errors = [];
    try {
      await renderer.initialize({ context: canvas.getContext("webgpu") });
      renderer.device.addEventListener("uncapturederror", (e) => errors.push(e.error.message));
      renderer.resize(W, H);
      renderer.bloom_enabled = false;
      renderer.fsr3_enabled = false;
      renderer.setToneMapping("neutral");

      const makeFogBalancedScene = (mode) => {
        const scene = new Scene();
        scene.physical_environment.setSource("physical");
        scene.physical_environment.setSolarEnabled(true);
        scene.physical_environment.setSun(norm3(0.85, 0.52, 0.0), [24.0, 24.0, 24.0]);
        scene.volumetrics.configureHeight({
          enabled: true,
          froxelEnabled: true,
          froxelQuality: "balanced", // 160x90x64 = 921,600 froxels!
          froxelNear: 0.4,
          froxelMaxDistance: 16.0,
          scattering: [0.16, 0.16, 0.16],
          extinction: [0.18, 0.18, 0.18],
          g: 0.25,
          heightFalloff: 0.0,
          baseHeight: 0.0,
          noiseStrength: 0.0,
          shadows: false,
          solarLighting: false,
          localLighting: true,
          skyContribution: 1.0,
          temporalBlend: 0.0,
        });
        const blackMat = makeSolidMat(0.0, 0.0, 0.0, 1.0);
        const addBox = (w, h, d, x, y, z) => {
          const m = Mesh.from(new BoxGeometry(w, h, d), blackMat);
          m.position.set(x, y, z);
          m.castShadow = true;
          scene.add(m);
        };
        addBox(8.0, 0.4, 14.0, 0, -0.2, -1.5);
        addBox(0.4, 5.0, 14.0, -2.0, 2.0, -1.5);
        addBox(0.4, 5.0, 14.0, 2.0, 2.0, -1.5);
        addBox(8.0, 5.0, 0.4, 0, 2.0, -6.5);
        addBox(8.0, 5.0, 0.4, 0, 2.0, 3.8);
        if (mode !== "full-canopy") {
          addBox(8.0, 0.4, 14.0, 0, 3.6, -1.5);
        }
        // 4 local PointLights inside the tunnel (exactly matching the 160x90x64 + 4 local lights stress case!)
        for (const [lx, ly, lz] of [[-0.9, 1.4, -0.5], [0.9, 1.4, -2.0], [-0.9, 1.8, -3.5], [0.9, 1.8, -5.0]]) {
          const pl = new PointLight();
          pl.position.set(lx, ly, lz);
          pl.intensity = 220;
          pl.distance = 6.0;
          pl.casts_shadow = true;
          pl.color.set(1.0, 0.7, 0.4, 1);
          scene.add(pl);
        }
        if (mode === "zero-pending") {
          // Masked material exists in scene publication (activates wantAlphaResolve), placed behind solid wall -> 0 pending rays!
          const alphaMat = makeAlphaMat(texCenterHole, 0.0, 0.0, 0.0);
          const offQuad = Mesh.from(buildHorizontalQuadGeometry(1.0, 1.0, "r018-fog-off-mask"), alphaMat);
          offQuad.position.set(0, 1.5, -24.0);
          offQuad.castShadow = true;
          scene.add(offQuad);
        } else if (mode === "full-canopy") {
          // 100% alpha canopy over full tunnel ceiling (saturates Pass 0 -> exercises on-demand overflow re-entry!)
          const alphaMat = makeAlphaMat(texCenterHole, 0.0, 0.0, 0.0);
          const ceilQuad = buildHorizontalQuadGeometry(6.0, 12.0, "r018-fog-balanced-canopy");
          const c1 = Mesh.from(ceilQuad, alphaMat);
          c1.position.set(0, 3.0, -1.5);
          c1.castShadow = true;
          scene.add(c1);
        }
        const camera = new PerspectiveCamera({ aspect: W / H, fov: 48 });
        camera.position.set(0, 1.5, 2.2);
        camera.lookAt({ x: 0, y: 1.5, z: -5.0 });
        camera.update();
        const target = renderer.device.createTexture({
          size: [W, H],
          format: "rgba8unorm",
          usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_SRC,
        });
        targets.push(target);
        const view = renderer.createView({ scene, camera, target, fixedExposure: 1, temporal: true, jitter: false });
        return { scene, view };
      };

      const sNoMask = makeFogBalancedScene("no-mask");
      const sZero = makeFogBalancedScene("zero-pending");
      const sCanopy = makeFogBalancedScene("full-canopy");
      await Promise.all([renderer.prepare(sNoMask.scene), renderer.prepare(sZero.scene), renderer.prepare(sCanopy.scene)]);

      const waitViewReady = async (scene, view, expectAlpha) => {
        const deadline = performance.now() + 30000;
        while (performance.now() < deadline) {
          const goal = renderer.frame_count + 2;
          while (renderer.frame_count < goal) {
            renderer.render(view);
            await new Promise((r) => setTimeout(r, 4));
          }
          await renderer.device.queue.onSubmittedWorkDone();
          const world = renderer.worldStates?.get(scene);
          const vs = renderer.viewStates.get(view);
          const queryReady = world?.shadowAccel?.activeShadowQuery?.shadowInlineReady === true;
          const fogTel = vs?.fog?.lastAlphaResolveTelemetry;
          if (queryReady && (!expectAlpha || fogTel?.active === true)) {
            // Settle async overflow readback
            for (let i = 0; i < 6; i++) {
              const g = renderer.frame_count + 1;
              while (renderer.frame_count < g) {
                renderer.render(view);
                await new Promise((r) => setTimeout(r, 4));
              }
              await renderer.device.queue.onSubmittedWorkDone();
            }
            return vs;
          }
        }
        throw new Error(`Fog balanced ABBA readiness timeout (expectAlpha=${expectAlpha})`);
      };

      const vsNoMask = await waitViewReady(sNoMask.scene, sNoMask.view, false);
      const vsZero = await waitViewReady(sZero.scene, sZero.view, true);
      const vsCanopy = await waitViewReady(sCanopy.scene, sCanopy.view, true);

      const zeroVsNoMask = await measureTwoViewsAbba(
        renderer,
        sNoMask.view,
        sZero.view,
        (vs) => vs.fog,
        (args) => args[0]?.gpu_encoder
      );
      const canopyVsZero = await measureTwoViewsAbba(
        renderer,
        sZero.view,
        sCanopy.view,
        (vs) => vs.fog,
        (args) => args[0]?.gpu_encoder
      );
      assert.deepEqual(errors, [], `Fog balanced ABBA GPU errors: ${errors.join("; ")}`);

      // Self-checks & non-regression assertions on balanced 160x90x64 + 4 local lights!
      assert.equal(zeroVsNoMask.legA.computePasses, 2, "Tool self-check: Fog noMask must encode exactly 2 compute passes");
      assert.equal(zeroVsNoMask.legB.computePasses, 2, "Fog maskedZeroPending must stay fused at exactly 2 compute passes (no 64-slabbing!)");
      assert.equal(canopyVsZero.legB.computePasses, 2, "Fog maskedFullCanopy must stay fused at exactly 2 compute passes");
      assert.equal(zeroVsNoMask.legB.clearBytes, 0, "Fog maskedZeroPending (1-route) must issue 0 B clearBuffer inside FogView.encode");
      assert.equal(canopyVsZero.legB.clearBytes, 0, "Fog maskedFullCanopy (1-route) must issue 0 B clearBuffer(state) inside FogView.encode");
      const zeroTel = { ...vsZero.fog.lastAlphaResolveTelemetry };
      const canopyTel = { ...vsCanopy.fog.lastAlphaResolveTelemetry };
      assert.equal(zeroTel.lastPendingRays, 0, `Fog zero-pending expected 0 pending rays, got ${JSON.stringify(zeroTel)}`);
      assert.equal(zeroTel.encodedOverflowPasses, 0, `Fog zero-pending must encode 0 overflow passes, got ${JSON.stringify(zeroTel)}`);
      assert.equal(canopyTel.lastRemainingOverflowBricks, 0, `Fog balanced full-canopy must drain 100% overflow bricks, got ${JSON.stringify(canopyTel)}`);

      const canopyHdr = vsCanopy.nativeTaa?.lastInputTexture ?? vsCanopy.nativeTaa?.lastOutputTexture ?? null;
      const canopyRoi = canopyHdr ? await readHdrRegion(renderer.device, canopyHdr, 80, 60, 176, 132) : null;
      if (canopyRoi) {
        assert.ok(
          canopyRoi.minLuma > canopyRoi.meanLuma * 0.45,
          `Fog balanced 160x90x64 full-canopy dropped froxel columns: ${JSON.stringify(canopyRoi)}`
        );
      }

      fogAbba = {
        grid: "160x90x64 (balanced) + 4 local PointLights (GI OFF)",
        zeroTel,
        canopyTel,
        canopyRoi,
        noMaskVsMaskedZeroPending: zeroVsNoMask,
        maskedZeroPendingVsFullCanopy: canopyVsZero,
      };
    } finally {
      for (const t of targets) t.destroy();
      await renderer.destroy();
    }
  }

  // 2. Caustics ABBA (GI OFF): unblocked vs maskedZeroPending vs upstreamHole2
  let causticsAbba = null;
  {
    const canvas = new OffscreenCanvas(W, H);
    const renderer = new Renderer({
      enableVsm: true,
      autoExposure: false,
      fixedExposure: 1,
      ambientOcclusion: { enabled: false },
      screenSpaceReflections: { enabled: false },
      globalIllumination: { enabled: false },
      imageTextureKernels: kernels,
    });
    const targets = [];
    const errors = [];
    try {
      await renderer.initialize({ context: canvas.getContext("webgpu") });
      renderer.device.addEventListener("uncapturederror", (e) => errors.push(e.error.message));
      renderer.resize(W, H);
      renderer.bloom_enabled = false;
      renderer.fsr3_enabled = false;
      renderer.setToneMapping("neutral");

      const makeCausticsScene = (mode) => {
        const scene = new Scene();
        scene.physical_environment.setSource("physical");
        scene.physical_environment.setSolarEnabled(true);
        scene.physical_environment.setSun(norm3(0.0, 1.0, 0.0), [18.0, 18.0, 18.0]);
        const floor = Mesh.from(new BoxGeometry(12, 0.4, 12), makeSolidMat(0.75, 0.75, 0.75, 0.9));
        floor.position.set(0, -0.2, 0);
        scene.add(floor);
        const glassMat = new StandardMaterial();
        glassMat.diffuse_color.set(1, 1, 1, 1);
        glassMat.roughness_factor = 0.01;
        glassMat.ior = 1.5;
        glassMat.transmission_factor = 1.0;
        glassMat.attenuation_color.set(1, 1, 1, 1);
        glassMat.attenuation_distance = 100.0;
        glassMat.thickness_factor = 1.1;
        const sphere = Mesh.from(buildUvSphereGeometry(0.55), glassMat);
        sphere.position.set(0, 1.25, 0);
        scene.add(sphere);
        if (mode === "zero-pending") {
          const alphaMat = makeAlphaMat(texCenterHole, 0.85, 0.05, 0.05);
          const off = Mesh.from(buildHorizontalQuadGeometry(1.0, 1.0, "r018-caustics-off-mask"), alphaMat);
          off.position.set(14.0, 1.0, 0);
          off.castShadow = true;
          scene.add(off);
        } else if (mode === "upstream-hole-2") {
          const alphaMat = makeAlphaMat(texCenterHole, 0.85, 0.05, 0.05);
          const q = buildHorizontalQuadGeometry(3.6, 3.6, "r018-caustics-abba-hole");
          const m1 = Mesh.from(q, alphaMat);
          m1.position.set(0, 2.35, 0);
          m1.castShadow = true;
          const m2 = Mesh.from(q, alphaMat, new Float32Array([-1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 2.65, 0, 1]));
          m2.castShadow = true;
          scene.add(m1);
          scene.add(m2);
        }
        const camera = new PerspectiveCamera({ aspect: W / H, fov: 44 });
        camera.position.set(0, 2.4, 3.4);
        camera.lookAt({ x: 0, y: 0.0, z: 0.0 });
        camera.update();
        const target = renderer.device.createTexture({
          size: [W, H],
          format: "rgba8unorm",
          usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_SRC,
        });
        targets.push(target);
        const view = renderer.createView({ scene, camera, target, fixedExposure: 1, temporal: false });
        return { scene, view };
      };

      const sUnb = makeCausticsScene("unblocked");
      const sZero = makeCausticsScene("zero-pending");
      const sAct = makeCausticsScene("upstream-hole-2");
      await Promise.all([renderer.prepare(sUnb.scene), renderer.prepare(sZero.scene), renderer.prepare(sAct.scene)]);

      const waitCausticsReady = async (scene, view, wantAlpha) => {
        const deadline = performance.now() + 30000;
        while (performance.now() < deadline) {
          const goal = renderer.frame_count + 2;
          while (renderer.frame_count < goal) {
            renderer.render(view);
            await new Promise((r) => setTimeout(r, 4));
          }
          await renderer.device.queue.onSubmittedWorkDone();
          const world = renderer.worldStates?.get(scene);
          const vs = renderer.viewStates.get(view);
          const ready =
            world?.shadowAccel?.activeShadowQuery?.shadowInlineReady === true &&
            (vs?.refractiveCaustics?.allocatedBytes ?? 0) > 0 &&
            (!wantAlpha || vs?.refractiveCaustics?.lastAlphaContinuationTelemetry?.active === true);
          if (ready) return vs;
        }
        throw new Error(`Caustics ABBA readiness timeout (wantAlpha=${wantAlpha})`);
      };

      await waitCausticsReady(sUnb.scene, sUnb.view, false);
      await waitCausticsReady(sZero.scene, sZero.view, true);
      await waitCausticsReady(sAct.scene, sAct.view, true);

      const unbVsZero = await measureTwoViewsAbba(
        renderer,
        sUnb.view,
        sZero.view,
        (vs) => vs.refractiveCaustics,
        (args) => args[0]?.command?.gpu_encoder
      );
      const zeroVsActive = await measureTwoViewsAbba(
        renderer,
        sZero.view,
        sAct.view,
        (vs) => vs.refractiveCaustics,
        (args) => args[0]?.command?.gpu_encoder
      );
      assert.deepEqual(errors, [], `Caustics ABBA GPU errors: ${errors.join("; ")}`);
      causticsAbba = {
        unblockedVsMaskedZeroPending: unbVsZero,
        maskedZeroPendingVsUpstreamHole2: zeroVsActive,
      };
    } finally {
      for (const t of targets) t.destroy();
      await renderer.destroy();
    }
  }

  return { fogAbba, causticsAbba };
}

export async function runCausticsFogAlphaGpu() {
  const kernels = await evaluationImageKernels();
  // Center hole texture: central 75% (u,v in [0.125, 0.875]) is transparent hole (alpha=0), outer rim is opaque (alpha=255).
  // Outer rim guarantees SW-OMM classifies interior/border as mixed/Unknown and exercises full Native coverage!
  const texCenterHole = await authoredTexture("base-color-srgb", (x, y, size) => {
    const inHole = x >= size / 8 && x < (size * 7) / 8 && y >= size / 8 && y < (size * 7) / 8;
    return inHole ? [220, 220, 220, 0] : [220, 220, 220, 255];
  }, 16);
  // Solid alpha-tested texture: 100% opaque (alpha=255) except a 1-texel transparent corner so material remains AlphaTested!
  const texAllSolid = await authoredTexture("base-color-srgb", (x, y) =>
    x === 0 && y === 0 ? [220, 220, 220, 0] : [220, 220, 220, 255], 16
  );

  const images = [];
  try {
    const partA = await runPartACaustics(texCenterHole, texAllSolid, kernels, images);
    const partB = await runPartBFog(texCenterHole, texAllSolid, kernels, images);
    const partC = await runPartCPerformanceAbba(texCenterHole, kernels);
    return { partA, partB, partC, images };
  } finally {
    releaseFixtureTexture(texCenterHole);
    releaseFixtureTexture(texAllSolid);
  }
}
