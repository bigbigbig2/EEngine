/** Current direct volumetric source alpha visibility and lifetime oracle. */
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
        const queryReady = world?.worldQuery?.activeInlineQuery?.shadowInlineReady === true;
        const fogActive = vs?.fog?.lastAlphaResolveTelemetry?.active === true;
        if (queryReady && fogActive) {
          await drawN(12);
          break;
        }
      }
      assert.ok(world?.worldQuery?.activeInlineQuery?.shadowInlineReady === true, "Fog test must run with GI OFF via unified WorldSceneQuery");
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

export async function runFogAlphaGpu() {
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
    const fog = await runPartBFog(texCenterHole, texAllSolid, kernels, images);
    return { fog, images };
  } finally {
    releaseFixtureTexture(texCenterHole);
    releaseFixtureTexture(texAllSolid);
  }
}
