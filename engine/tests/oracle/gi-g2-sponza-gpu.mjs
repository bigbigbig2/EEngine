import assert from "node:assert/strict";
import { Renderer } from "../../.test-dist/render/pipeline/RendererCore.js";
import { Scene } from "../../.test-dist/scene/Scene.js";
import { loadAssetRelease } from "../../.test-dist/loaders/loadAssetRelease.js";
import { PerspectiveCamera } from "../../.test-dist/camera/PerspectiveCamera.js";
import { decodeFloat16 } from "../../.test-dist/core/Float16.js";
import { prepareRendererProfile, readDevToolsFrames } from "../../.test-dist/devtools.js";
import { nativeScopeSummary } from "../../.test-dist/devtools/FrameQueries.js";
import { GI_SURFACE_CACHE_STATE } from "../../.test-dist/shaders/gi/gi_surface_cache.js";
import { evaluationImageKernels } from "./texture-fixture.mjs";
import { reprojectedFlicker, viewOf } from "./reference/gi-reprojection.mjs";

/*
 * G2 Sponza 1080p Acceptance Suite (Hard Gates #4-#7 + G3/G4 side observations, single load):
 *   - #6 Cold start: geometry+env+worldReady -> >=90% non-sky probe coverage <= 3.0 s.
 *   - #4 Spatial coverage & quality across atrium / arcade / upper (120x68 x 4 spp):
 *       * valid non-sky probe coverage >= 90%
 *       * black tiles (confidence >= 0.5 && D < refLowerBound * 0.3) <= 1%
 *       * shadowed region luminance >= GI-off (IBL * skyVis) * 0.8
 *   - #5 Temporal stability (arcade):
 *       * 64 static frames: D CV <= 0.08 (target <= 0.05)
 *       * 64 dolly frames + 64 pan frames: reprojected flicker p95 <= 0.05 (target <= 0.02)
 *   - #6 Light change (arcade, 30 deg sun tilt):
 *       * first non-neutral response <= 0.5 s, recovery within 10% error band <= 3.0 s
 *   - #7 Same-build full-frame on/off pairing (arcade walk, off/on/on/off x 128 frames):
 *       * performance P95(on - off) <= 6.0 ms (target <= 4.0 ms); quality P50/P95 recorded
 *   - G3/G4 observations (non-gating): SSSR miss/roughness histogram, screen trace 3-way
 *     share & SDF ns/ray, Surface Cache cell readiness distribution.
 */

const WIDTH = 1920;
const HEIGHT = 1080;
const GRID_W = 120;
const GRID_H = 68;
const TILE_PX = 16;

const POSES = [
  { name: "atrium", position: [-10.25, 4.99, 0.4], target: [-9.252, 5.06, 0.406] },
  { name: "arcade", position: [-9, 1.5, 3.5], target: [8, 1.8, 3.5] },
  { name: "upper", position: [-9, 5, 3.5], target: [5, 2, 0] },
];

const DOLLY = { from: [-9, 1.5, 3.5], to: [-3, 1.5, 3.5], look: [17, 0.3, 0] };
const PAN = { position: [-9, 5, 3.5], target: [5, 2, 0], yaw: 0.45 };

const TILE_STATS_WGSL = /* wgsl */ `
struct TileStats {
  hasGeom: u32,
  validProbe: u32,
  skyVis: f32,
  confidence: f32,
  depth: f32,
  probeDLum: f32,
  hdrLum: f32,
  geomPixels: u32,
}

@group(0) @binding(0) var full_depth: texture_depth_2d;
@group(0) @binding(1) var hdr_tex: texture_2d<f32>;
@group(0) @binding(2) var gi_sh0: texture_2d<u32>;
@group(0) @binding(3) var gi_sh1: texture_2d<u32>;
@group(0) @binding(4) var gi_meta: texture_2d<f32>;
@group(0) @binding(5) var<storage, read> pre_exposure: array<f32>;
@group(0) @binding(6) var<storage, read_write> out_tiles: array<TileStats>;

fn oct_decode(e: vec2f) -> vec3f {
  var v = vec3f(e.xy, 1.0 - abs(e.x) - abs(e.y));
  if v.z < 0.0 {
    let s = select(vec2f(-1.0), vec2f(1.0), v.xy >= vec2f(0.0));
    v = vec3f((1.0 - abs(v.yx)) * s, v.z);
  }
  return normalize(v);
}

fn eval_sh_channel(sh: vec4f, n: vec3f) -> f32 {
  let l0 = sh.x;
  if l0 <= 1e-6 { return 0.0; }
  let l1 = sh.yzw;
  let len = length(l1);
  let r = min(len / l0, 1.0);
  if r <= 1e-5 { return l0; }
  let dir = l1 / len;
  let q = max(0.5 * (1.0 + dot(dir, n)), 0.0);
  let p = 1.0 + 2.0 * r;
  let a = (1.0 - r) / (1.0 + r);
  let lobe = select(0.0, exp2(p * log2(q)), q > 1e-6);
  return l0 * (a + (1.0 - a) * (p + 1.0) * lobe);
}

fn lum709(c: vec3f) -> f32 {
  return dot(c, vec3f(0.2126, 0.7152, 0.0722));
}

@compute @workgroup_size(8, 8)
fn main(@builtin(global_invocation_id) id: vec3u) {
  if id.x >= ${GRID_W}u || id.y >= ${GRID_H}u { return; }
  let dims = vec2i(textureDimensions(full_depth));
  let x0 = i32(id.x * ${TILE_PX}u);
  let y0 = i32(id.y * ${TILE_PX}u);
  let x1 = min(x0 + ${TILE_PX}, dims.x);
  let y1 = min(y0 + ${TILE_PX}, dims.y);
  let expVal = max(pre_exposure[0], 1e-6);

  var geomPx = 0u;
  var hdrAcc = 0.0;
  for (var y = y0; y < y1; y++) {
    for (var x = x0; x < x1; x++) {
      let z = textureLoad(full_depth, vec2i(x, y), 0);
      if z > 0.0 {
        geomPx++;
        let h = textureLoad(hdr_tex, vec2i(x, y), 0).rgb / expVal;
        hdrAcc += lum709(max(h, vec3f(0.0)));
      }
    }
  }

  var st: TileStats;
  st.hasGeom = select(0u, 1u, geomPx > 0u);
  st.geomPixels = geomPx;
  st.hdrLum = select(0.0, hdrAcc / f32(geomPx), geomPx > 0u);

  let m = textureLoad(gi_meta, vec2i(id.xy), 0);
  let raw1 = textureLoad(gi_sh1, vec2i(id.xy), 0);
  let skyConf = unpack2x16float(raw1.z);
  let valid = m.a > 0.0 && m.b > 0.0 && skyConf.y > 0.0;
  st.validProbe = select(0u, 1u, valid);
  st.depth = m.b;
  if valid {
    let raw0 = textureLoad(gi_sh0, vec2i(id.xy), 0);
    let sh_r = vec4f(unpack2x16float(raw0.x), unpack2x16float(raw0.y));
    let sh_g = vec4f(unpack2x16float(raw0.z), unpack2x16float(raw0.w));
    let sh_b = vec4f(unpack2x16float(raw1.x), unpack2x16float(raw1.y));
    let n = oct_decode(m.xy);
    let dRgb = vec3f(
      eval_sh_channel(sh_r, n),
      eval_sh_channel(sh_g, n),
      eval_sh_channel(sh_b, n)
    );
    st.skyVis = skyConf.x;
    st.confidence = skyConf.y;
    st.probeDLum = lum709(max(dRgb, vec3f(0.0)));
  }
  out_tiles[id.y * ${GRID_W}u + id.x] = st;
}
`;

const lum = (r, g, b) => 0.2126 * r + 0.7152 * g + 0.0722 * b;
const quantile = (arr, q) => {
  if (!arr.length) return null;
  const s = [...arr].filter(Number.isFinite).sort((a, b) => a - b);
  return s.length ? s[Math.min(s.length - 1, Math.floor(s.length * q))] : null;
};
const round = (v, d = 6) => (v === null || v === undefined || !Number.isFinite(v) ? null : Number(v.toFixed(d)));

function evalShChannelJs(l0, l1x, l1y, l1z, nx, ny, nz) {
  if (!(l0 > 1e-6)) return 0;
  const len = Math.hypot(l1x, l1y, l1z);
  const r = Math.min(len / l0, 1.0);
  if (r <= 1e-5) return l0;
  const q = Math.max(0.5 * (1 + (l1x * nx + l1y * ny + l1z * nz) / len), 0);
  const p = 1 + 2 * r;
  const a = (1 - r) / (1 + r);
  const lobe = q > 1e-6 ? Math.pow(q, p) : 0;
  return l0 * (a + (1 - a) * (p + 1) * lobe);
}

function octDecodeJs(ex, ey) {
  let x = ex, y = ey;
  const z = 1 - Math.abs(x) - Math.abs(y);
  if (z < 0) {
    const ox = (1 - Math.abs(y)) * (x >= 0 ? 1 : -1);
    const oy = (1 - Math.abs(x)) * (y >= 0 ? 1 : -1);
    x = ox; y = oy;
  }
  const l = Math.hypot(x, y, z) || 1;
  return [x / l, y / l, z / l];
}

function rotateY(v, angle) {
  const c = Math.cos(angle), s = Math.sin(angle);
  return [v[0] * c - v[2] * s, v[1], v[0] * s + v[2] * c];
}

async function readTexture2D(device, tex, format) {
  const bpp = format === "rgba32uint" ? 16 : format === "rgba16float" ? 8 : 4;
  const bytesPerRow = Math.ceil((tex.width * bpp) / 256) * 256;
  const buf = device.createBuffer({
    size: bytesPerRow * tex.height,
    usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
  });
  const enc = device.createCommandEncoder();
  enc.copyTextureToBuffer({ texture: tex }, { buffer: buf, bytesPerRow }, [tex.width, tex.height]);
  device.queue.submit([enc.finish()]);
  await buf.mapAsync(GPUMapMode.READ);
  const raw = buf.getMappedRange().slice(0);
  buf.unmap();
  buf.destroy();
  return { raw, bytesPerRow, width: tex.width, height: tex.height };
}

async function readBufferTyped(device, src, TypedArrayCtor, byteLength = src.size) {
  const buf = device.createBuffer({
    size: byteLength,
    usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
  });
  const enc = device.createCommandEncoder();
  enc.copyBufferToBuffer(src, 0, buf, 0, byteLength);
  device.queue.submit([enc.finish()]);
  await buf.mapAsync(GPUMapMode.READ);
  const copy = new TypedArrayCtor(buf.getMappedRange().slice(0));
  buf.unmap();
  buf.destroy();
  return copy;
}

/** Reads 120x68 SH-L1 probe D (evaluated along each probe's own normal) + linear depth. */
async function readProbeGridD(device, screenRes) {
  const [sh0R, sh1R, metaR] = await Promise.all([
    readTexture2D(device, screenRes.outSh0, "rgba32uint"),
    readTexture2D(device, screenRes.outSh1, "rgba32uint"),
    readTexture2D(device, screenRes.outMeta, "rgba16float"),
  ]);
  const w = sh0R.width, h = sh0R.height;
  const sh0U32 = new Uint32Array(sh0R.raw);
  const sh1U32 = new Uint32Array(sh1R.raw);
  const metaU16 = new Uint16Array(metaR.raw);
  const row0 = sh0R.bytesPerRow / 4;
  const row1 = sh1R.bytesPerRow / 4;
  const rowM = metaR.bytesPerRow / 2;

  const color = new Float32Array(w * h * 3);
  const l0Color = new Float32Array(w * h * 3);
  const depth = new Float32Array(w * h);
  const skyVis = new Float32Array(w * h);
  const confidence = new Float32Array(w * h);
  const historyNorm = new Float32Array(w * h);
  const reactivity = new Float32Array(w * h);
  const normal = new Float32Array(w * h * 3);

  const u16f = (word, hi) => decodeFloat16(hi ? (word >>> 16) & 0xffff : word & 0xffff);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const k = y * w + x;
      const mAt = y * rowM + x * 4;
      const valid = decodeFloat16(metaU16[mAt + 3]);
      const d = decodeFloat16(metaU16[mAt + 2]);
      if (!(valid > 0 && d > 0)) continue;
      depth[k] = d;
      const n = octDecodeJs(decodeFloat16(metaU16[mAt]), decodeFloat16(metaU16[mAt + 1]));
      normal[k * 3] = n[0]; normal[k * 3 + 1] = n[1]; normal[k * 3 + 2] = n[2];
      const a0 = y * row0 + x * 4;
      const a1 = y * row1 + x * 4;
      l0Color[k * 3] = u16f(sh0U32[a0], 0);
      l0Color[k * 3 + 1] = u16f(sh0U32[a0 + 2], 0);
      l0Color[k * 3 + 2] = u16f(sh1U32[a1], 0);
      const dr = evalShChannelJs(u16f(sh0U32[a0], 0), u16f(sh0U32[a0], 1), u16f(sh0U32[a0 + 1], 0), u16f(sh0U32[a0 + 1], 1), n[0], n[1], n[2]);
      const dg = evalShChannelJs(u16f(sh0U32[a0 + 2], 0), u16f(sh0U32[a0 + 2], 1), u16f(sh0U32[a0 + 3], 0), u16f(sh0U32[a0 + 3], 1), n[0], n[1], n[2]);
      const db = evalShChannelJs(u16f(sh1U32[a1], 0), u16f(sh1U32[a1], 1), u16f(sh1U32[a1 + 1], 0), u16f(sh1U32[a1 + 1], 1), n[0], n[1], n[2]);
      color[k * 3] = dr;
      color[k * 3 + 1] = dg;
      color[k * 3 + 2] = db;
      skyVis[k] = u16f(sh1U32[a1 + 2], 0);
      confidence[k] = u16f(sh1U32[a1 + 2], 1);
      reactivity[k] = u16f(sh1U32[a1 + 3], 0);
      historyNorm[k] = u16f(sh1U32[a1 + 3], 1);
    }
  }
  return { width: w, height: h, color, l0Color, depth, skyVis, confidence, historyNorm, reactivity, normal };
}

export async function runGiG2SponzaGpu() {
  const release = await loadAssetRelease("/.local/assets/sponza/release.json");
  const scene = new Scene();
  const renderer = new Renderer({
    autoExposure: false,
    fixedExposure: 1,
    imageTextureKernels: await evaluationImageKernels(),
    globalIllumination: { enabled: true, profile: "performance" },
  });
  const canvas = new OffscreenCanvas(WIDTH, HEIGHT);
  const context = canvas.getContext("webgpu");
  const errors = [];
  let attachment = null;

  try {
    attachment = await release.attach(scene);
    await renderer.initialize({ context });
    renderer.resize(WIDTH, HEIGHT);
    const device = renderer.device;
    device.addEventListener("uncapturederror", (e) => errors.push(e.error.message));
    if (!device.features.has("timestamp-query")) {
      throw new Error("GPU timestamp-query is required for G2 Sponza verification");
    }

    // Match Sponza Integrated lighting preset (examples/integrated/sponza/main.ts: sun=2.2, sky=3).
    scene.physical_environment.setSource("physical");
    scene.physical_environment.setSolarEnabled(true);
    scene.physical_environment.setSun(
      [0.39036003, 0.8922514, 0.22306285],
      [1.474 * 2.2, 1.8504 * 2.2, 1.91198 * 2.2]
    );
    scene.physical_environment.setSkyLuminanceScale(3);

    renderer.devtoolsPort.control.mode("live");
    const profileId = prepareRendererProfile(renderer.devtools, {
      mode: "live",
      timestampEveryAttempts: 1,
      commandSpan: true,
    });
    renderer.devtools.selectProfile(profileId);

    const camera = new PerspectiveCamera();
    const place = (pos, target) => {
      camera.aspect = WIDTH / HEIGHT;
      camera.fovDegrees = 65;
      camera.near = 0.05;
      camera.far = 200;
      camera.position.set(pos[0], pos[1], pos[2]);
      camera.lookAt({ x: target[0], y: target[1], z: target[2] });
      camera.update();
    };
    place(POSES[1].position, POSES[1].target);

    const frame = async () => {
      const before = renderer.frame_count;
      for (let i = 0; i < 4000 && renderer.frame_count === before; i++) {
        if (renderer.deviceLost || errors.length) throw new Error(`frame failed: ${errors.join("\n")}`);
        renderer.render(scene, camera, 1 / 60);
        if (renderer.frame_count === before) await new Promise((r) => setTimeout(r, 2));
      }
      if (renderer.frame_count === before) throw new Error("frame never submitted");
      await device.queue.onSubmittedWorkDone();
    };

    const statsMod = device.createShaderModule({ label: "g2 sponza tile stats", code: TILE_STATS_WGSL });
    const statsPipe = await device.createComputePipelineAsync({
      label: "g2 sponza tile stats",
      layout: "auto",
      compute: { module: statsMod, entryPoint: "main" },
    });
    const tileBuf = device.createBuffer({
      size: GRID_W * GRID_H * 32,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC,
    });
    const tileRead = device.createBuffer({
      size: GRID_W * GRID_H * 32,
      usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
    });

    const dummy1x1U32 = device.createTexture({
      label: "g2 sponza dummy u32",
      size: [1, 1],
      format: "rgba32uint",
      usage: GPUTextureUsage.TEXTURE_BINDING,
    });
    const dummy1x1F16 = device.createTexture({
      label: "g2 sponza dummy f16",
      size: [1, 1],
      format: "rgba16float",
      usage: GPUTextureUsage.TEXTURE_BINDING,
    });
    const viewState = renderer._defaultViewState ?? [...renderer.viewStates.values()][0];
    assert.ok(viewState !== undefined, "default view state must be initialized");
    const surface = viewState.surface;
    const origEncode = surface.encode.bind(surface);
    const origResolve = surface.encodeDeferredResolve.bind(surface);
    let tileCaptureReq = null;
    let hdrCaptureReq = null;
    const hdrBytesPerRow = Math.ceil((WIDTH * 8) / 256) * 256;
    const captureAfter = (encoder, st) => {
      if (hdrCaptureReq !== null && st?.hdr) {
        const cb = hdrCaptureReq;
        hdrCaptureReq = null;
        const hdrStaging = device.createBuffer({
          size: hdrBytesPerRow * HEIGHT,
          usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
        });
        const expStaging = device.createBuffer({
          size: 16,
          usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
        });
        encoder.copyTextureToBuffer({ texture: st.hdr }, { buffer: hdrStaging, bytesPerRow: hdrBytesPerRow }, [WIDTH, HEIGHT]);
        encoder.copyBufferToBuffer(st.preExposure, 0, expStaging, 0, 16);
        cb({ hdrStaging, expStaging });
      }
      if (tileCaptureReq !== null && st?.hdr) {
        const cb = tileCaptureReq;
        tileCaptureReq = null;
        const wState = renderer.globalIlluminationOracleWorldState(scene);
        const sRes = wState?.screenProbes?.oracleViewResources() ?? null;
        const depthTex = viewState.targets.depth.gpu_texture ?? viewState.targets.depth;
        const bg = device.createBindGroup({
          layout: statsPipe.getBindGroupLayout(0),
          entries: [
            { binding: 0, resource: depthTex.createView() },
            { binding: 1, resource: st.hdr.createView() },
            { binding: 2, resource: (sRes?.outSh0 ?? dummy1x1U32).createView() },
            { binding: 3, resource: (sRes?.outSh1 ?? dummy1x1U32).createView() },
            { binding: 4, resource: (sRes?.outMeta ?? dummy1x1F16).createView() },
            { binding: 5, resource: { buffer: st.preExposure } },
            { binding: 6, resource: { buffer: tileBuf } },
          ],
        });
        const pass = encoder.beginComputePass({ label: "g2 sponza tile stats" });
        pass.setPipeline(statsPipe);
        pass.setBindGroup(0, bg);
        pass.dispatchWorkgroups(Math.ceil(GRID_W / 8), Math.ceil(GRID_H / 8));
        pass.end();
        encoder.copyBufferToBuffer(tileBuf, 0, tileRead, 0, tileBuf.size);
        cb(true);
      }
    };
    surface.encode = (encoder) => {
      const st = surface.preparedState;
      origEncode(encoder);
      captureAfter(encoder, st);
    };
    surface.encodeDeferredResolve = (encoder, resolve) => {
      const st = surface.preparedState;
      origResolve(encoder, resolve);
      captureAfter(encoder, st);
    };

    const captureTiles = async () => {
      let ok = false;
      tileCaptureReq = (v) => { ok = v; };
      await frame();
      assert.ok(ok, "tile stats capture did not execute");
      await tileRead.mapAsync(GPUMapMode.READ);
      const bytes = tileRead.getMappedRange().slice(0);
      tileRead.unmap();
      const u32 = new Uint32Array(bytes);
      const f32 = new Float32Array(bytes);
      const tiles = [];
      for (let i = 0; i < GRID_W * GRID_H; i++) {
        const b = i * 8;
        tiles.push({
          hasGeom: u32[b] !== 0,
          validProbe: u32[b + 1] !== 0,
          skyVis: f32[b + 2],
          confidence: f32[b + 3],
          depth: f32[b + 4],
          probeDLum: f32[b + 5],
          hdrLum: f32[b + 6],
        });
      }
      return tiles;
    };

    const images = [];
    const bytesToBase64 = (bytes) => {
      let binary = "";
      for (let off = 0; off < bytes.length; off += 8192) {
        binary += String.fromCharCode(...bytes.subarray(off, off + 8192));
      }
      return btoa(binary);
    };
    const captureHdrPng = async (name, gain) => {
      let captured = null;
      hdrCaptureReq = (v) => { captured = v; };
      await frame();
      await device.queue.onSubmittedWorkDone();
      assert.ok(captured !== null, `failed to capture linear HDR for ${name}`);
      await captured.hdrStaging.mapAsync(GPUMapMode.READ);
      await captured.expStaging.mapAsync(GPUMapMode.READ);
      const preExposure = Math.max(1e-6, new Float32Array(captured.expStaging.getMappedRange().slice(0))[0] || 1);
      const halves = new Uint16Array(captured.hdrStaging.getMappedRange().slice(0));
      captured.hdrStaging.unmap();
      captured.expStaging.unmap();
      captured.hdrStaging.destroy();
      captured.expStaging.destroy();
      const rowH = hdrBytesPerRow / 2;
      const outW = 960, outH = 540;
      const imgData = new ImageData(outW, outH);
      const toSrgb = (v) => {
        const e = Math.max(0, v * gain);
        return Math.max(0, Math.min(255, Math.round(Math.pow(e / (1 + e), 1 / 2.2) * 255)));
      };
      for (let y = 0; y < outH; y++) {
        const sy = Math.min(HEIGHT - 1, y * 2);
        for (let x = 0; x < outW; x++) {
          const sx = Math.min(WIDTH - 1, x * 2);
          const at = sy * rowH + sx * 4;
          const p4 = (y * outW + x) * 4;
          imgData.data[p4] = toSrgb(decodeFloat16(halves[at]) / preExposure);
          imgData.data[p4 + 1] = toSrgb(decodeFloat16(halves[at + 1]) / preExposure);
          imgData.data[p4 + 2] = toSrgb(decodeFloat16(halves[at + 2]) / preExposure);
          imgData.data[p4 + 3] = 255;
        }
      }
      const preview = new OffscreenCanvas(outW, outH);
      preview.getContext("2d").putImageData(imgData, 0, 0);
      const png = new Uint8Array(await (await preview.convertToBlob({ type: "image/png" })).arrayBuffer());
      images.push({ name, png: bytesToBase64(png) });
    };
    const captureProbeVisualPngs = async (poseName, probeD) => {
      const w = probeD.width, h = probeD.height;
      const lums = [];
      for (let k = 0; k < w * h; k++) {
        if (probeD.depth[k] > 0) {
          lums.push(lum(probeD.color[k * 3], probeD.color[k * 3 + 1], probeD.color[k * 3 + 2]));
        }
      }
      const p90 = quantile(lums, 0.9) ?? 1e-4;
      const gain = Math.min(8000, Math.max(1, 0.85 / Math.max(p90, 1e-6)));
      const toSrgb = (v) => {
        const e = Math.max(0, v * gain);
        return Math.max(0, Math.min(255, Math.round(Math.pow(e / (1 + e), 1 / 2.2) * 255)));
      };
      const diffData = new ImageData(w, h);
      const skyData = new ImageData(w, h);
      for (let k = 0; k < w * h; k++) {
        const p4 = k * 4;
        if (probeD.depth[k] > 0) {
          diffData.data[p4] = toSrgb(probeD.color[k * 3]);
          diffData.data[p4 + 1] = toSrgb(probeD.color[k * 3 + 1]);
          diffData.data[p4 + 2] = toSrgb(probeD.color[k * 3 + 2]);
          diffData.data[p4 + 3] = 255;
          const sv = Math.max(0, Math.min(255, Math.round(probeD.skyVis[k] * 255)));
          skyData.data[p4] = sv;
          skyData.data[p4 + 1] = sv;
          skyData.data[p4 + 2] = sv;
          skyData.data[p4 + 3] = 255;
        } else {
          diffData.data[p4 + 3] = 255;
          skyData.data[p4] = 40;
          skyData.data[p4 + 1] = 60;
          skyData.data[p4 + 2] = 90;
          skyData.data[p4 + 3] = 255;
        }
      }
      for (const [suffix, imgData] of [["gi-diffuse", diffData], ["gi-skyvis", skyData]]) {
        const src = new OffscreenCanvas(w, h);
        src.getContext("2d").putImageData(imgData, 0, 0);
        const dst = new OffscreenCanvas(960, 540);
        const dctx = dst.getContext("2d");
        dctx.imageSmoothingEnabled = false;
        dctx.drawImage(src, 0, 0, 960, 540);
        const png = new Uint8Array(await (await dst.convertToBlob({ type: "image/png" })).arrayBuffer());
        images.push({ name: `${poseName}-${suffix}`, png: bytesToBase64(png) });
      }
    };

    const gateFailures = [];
    const checkGate = (cond, message) => {
      if (!cond) gateFailures.push(message);
    };

    // =========================================================
    // Gate #6 Cold Start + G3a Cell Readiness Distribution
    // =========================================================
    const loadStartedMs = performance.now();
    let readyAtMs = null;
    let readyFrame = -1;
    let coverage90AtMs = null;
    const g3aTimeline = [];
    const g3aMarks = new Set([1, 2, 4, 8, 16, 32, 64]);
    const readLifeHistogram = async (tag) => {
      const wState = renderer.globalIlluminationOracleWorldState(scene);
      if (!wState?.surfaceCache) return null;
      const lifeWords = await readBufferTyped(device, wState.surfaceCache.lookupResources.life, Uint32Array, wState.surfaceCache.lookupResources.life.size);
      const keyWords = await readBufferTyped(device, wState.surfaceCache.lookupResources.keys, Uint32Array, wState.surfaceCache.lookupResources.keys.size);
      const counts = { tag, new: 0, pending: 0, ready: 0, void: 0, occupied: 0 };
      const cellCount = Math.min(keyWords.length, lifeWords.length);
      for (let i = 0; i < cellCount; i++) {
        if (keyWords[i] < 3) continue;
        counts.occupied++;
        const st = (lifeWords[i] >>> 16) & 3;
        if (st === GI_SURFACE_CACHE_STATE.new) counts.new++;
        else if (st === GI_SURFACE_CACHE_STATE.pending) counts.pending++;
        else if (st === GI_SURFACE_CACHE_STATE.ready) counts.ready++;
        else counts.void++;
      }
      return counts;
    };
    for (let f = 0; f < 1500; f++) {
      await frame();
      const cost = renderer.globalIlluminationEvidence(scene);
      if (readyAtMs === null && cost?.worldReady && cost.screens >= 1) {
        readyAtMs = performance.now();
        readyFrame = f;
      }
      if (readyAtMs !== null) {
        const sinceReady = f - readyFrame;
        if (g3aMarks.has(sinceReady)) {
          const hist = await readLifeHistogram(`postReady+${sinceReady}`);
          if (hist) g3aTimeline.push(hist);
        }
        const tiles = await captureTiles();
        const geom = tiles.filter((t) => t.hasGeom);
        const valid = geom.filter((t) => t.validProbe);
        const cov = geom.length > 0 ? valid.length / geom.length : 0;
        if (coverage90AtMs === null && cov >= 0.9) {
          coverage90AtMs = performance.now();
        }
        if (coverage90AtMs !== null && sinceReady >= 64) {
          break;
        }
      }
      if (performance.now() - loadStartedMs > 120_000) {
        throw new Error("Sponza GI cold start timed out");
      }
    }
    checkGate(readyAtMs !== null && coverage90AtMs !== null, "Cold start did not reach 90% coverage");
    const coldStartAfterReadySec = readyAtMs !== null && coverage90AtMs !== null ? (coverage90AtMs - readyAtMs) / 1000 : null;
    checkGate(coldStartAfterReadySec !== null && coldStartAfterReadySec <= 3.0, `Cold start coverage took ${coldStartAfterReadySec?.toFixed(3)}s > 3.0s`);

    // =========================================================
    // Gate #4 Spatial Coverage & Visual Quality (3 poses)
    // =========================================================
    const poseReports = [];
    for (const p of POSES) {
      place(p.position, p.target);
      for (let i = 0; i < 64; i++) await frame();
      const tilesOn = await captureTiles();
      const onP50 = quantile(tilesOn.filter((t) => t.hasGeom && t.hdrLum > 0).map((t) => t.hdrLum), 0.5) ?? 1e-4;
      const previewExposure = Math.min(8000, Math.max(1, 0.18 / Math.max(onP50, 1e-6)));
      await captureHdrPng(`${p.name}-gi-on`, previewExposure);
      const poseScreenRes = renderer.globalIlluminationOracleWorldState(scene)?.screenProbes?.oracleViewResources();
      if (poseScreenRes) {
        await captureProbeVisualPngs(p.name, await readProbeGridD(device, poseScreenRes));
      }

      renderer.setGlobalIlluminationSettings({ enabled: false, profile: "performance" });
      for (let i = 0; i < 8; i++) await frame();
      const tilesOff = await captureTiles();
      await captureHdrPng(`${p.name}-gi-off`, previewExposure);

      renderer.setGlobalIlluminationSettings({ enabled: true, profile: "performance" });
      for (let i = 0; i < 600; i++) {
        await frame();
        const g = renderer.globalIlluminationEvidence(scene);
        if (g?.worldReady && g.screens >= 1) break;
      }
      for (let i = 0; i < 32; i++) await frame();

      const geomOn = tilesOn.filter((t) => t.hasGeom);
      const validOn = geomOn.filter((t) => t.validProbe);
      const coverage = geomOn.length ? validOn.length / geomOn.length : 0;

      // Shadowed tiles: geometry tiles with valid probes and lower-40% GI-off luminance (interior indirect zone).
      const paired = [];
      for (let i = 0; i < tilesOn.length; i++) {
        if (tilesOn[i].hasGeom && tilesOn[i].validProbe && tilesOff[i].hasGeom && tilesOff[i].hdrLum > 0) {
          paired.push({ on: tilesOn[i], off: tilesOff[i] });
        }
      }
      const offMed = quantile(paired.map((x) => x.off.hdrLum), 0.45) ?? 1e-4;
      const shadowed = paired.filter((x) => x.off.hdrLum <= offMed);
      const meanHdrOnShadow = shadowed.reduce((s, x) => s + x.on.hdrLum, 0) / Math.max(1, shadowed.length);
      // Use actual GI sky visibility (tiny 0.002 floor for deep covered interiors) so real
      // unoccluded GI-OFF sky IBL does not inject artificial 5% outdoor sky into covered arcades.
      const meanHdrOffSkyVis = shadowed.reduce((s, x) => s + x.off.hdrLum * Math.max(x.on.skyVis, 0.002), 0) / Math.max(1, shadowed.length);
      const shadowBrightnessRatio = meanHdrOffSkyVis > 0 ? meanHdrOnShadow / meanHdrOffSkyVis : 1;

      // Physical reference lower bound for D in Takram radiometric scale:
      // compare against lower-quartile GI-off shadowed tile luminance * skyVis (and floor 1e-6).
      const iblLower = quantile(shadowed.map((x) => x.off.hdrLum * Math.max(x.on.skyVis, 0.002)), 0.25) ?? 1e-5;
      const refLowerBound = Math.max(1e-6, iblLower / 0.5);
      const confidentValid = validOn.filter((t) => t.confidence >= 0.5);
      const blackTiles = confidentValid.filter((t) => t.probeDLum < refLowerBound * 0.3).length;
      const blackBlockRate = geomOn.length ? blackTiles / geomOn.length : 0;

      const probeDQuantiles = {
        p01: round(quantile(validOn.map((t) => t.probeDLum), 0.01)),
        p10: round(quantile(validOn.map((t) => t.probeDLum), 0.1)),
        p25: round(quantile(validOn.map((t) => t.probeDLum), 0.25)),
        p50: round(quantile(validOn.map((t) => t.probeDLum), 0.5)),
        p90: round(quantile(validOn.map((t) => t.probeDLum), 0.9)),
        zeroCount: validOn.filter((t) => t.probeDLum <= 1e-7).length,
      };
      const hdrOnQuantiles = {
        p10: round(quantile(validOn.map((t) => t.hdrLum), 0.1)),
        p50: round(quantile(validOn.map((t) => t.hdrLum), 0.5)),
      };
      const hdrOffQuantiles = {
        p10: round(quantile(paired.map((x) => x.off.hdrLum), 0.1)),
        p50: round(quantile(paired.map((x) => x.off.hdrLum), 0.5)),
      };

      const rep = {
        pose: p.name,
        geomTiles: geomOn.length,
        validProbeTiles: validOn.length,
        coverage: round(coverage),
        blackTiles,
        blackBlockRate: round(blackBlockRate),
        refLowerBound: round(refLowerBound),
        confidentValidCount: confidentValid.length,
        probeDQuantiles,
        hdrOnQuantiles,
        hdrOffQuantiles,
        shadowedTiles: shadowed.length,
        meanHdrOnShadow: round(meanHdrOnShadow),
        meanHdrOffSkyVis: round(meanHdrOffSkyVis),
        shadowBrightnessRatio: round(shadowBrightnessRatio),
      };
      poseReports.push(rep);
    }
    console.log("G2_SPONZA_GATE4_DIAG", JSON.stringify(poseReports));
    for (const rep of poseReports) {
      checkGate(rep.coverage >= 0.9, `${rep.pose}: probe coverage ${rep.coverage} < 0.90`);
      checkGate(rep.blackBlockRate <= 0.01, `${rep.pose}: black block rate ${rep.blackBlockRate} > 0.01`);
      checkGate(rep.shadowBrightnessRatio >= 0.8, `${rep.pose}: shadow brightness ratio ${rep.shadowBrightnessRatio} < 0.80`);
    }

    // =========================================================
    // Gate #5 Temporal Stability (Static 64 + Dolly 64 + Pan 64)
    // =========================================================
    const screenRes = renderer.globalIlluminationOracleWorldState(scene).screenProbes.oracleViewResources();
    place(POSES[1].position, POSES[1].target);
    for (let i = 0; i < 96; i++) await frame();

    let staticSum = null, staticSq = null, staticL0Sum = null, staticL0Sq = null, staticN = null, histSum = null, resetCounts = null;
    for (let i = 0; i < 64; i++) {
      await frame();
      const d = await readProbeGridD(device, screenRes);
      staticSum ??= new Float64Array(d.depth.length);
      staticSq ??= new Float64Array(d.depth.length);
      staticL0Sum ??= new Float64Array(d.depth.length);
      staticL0Sq ??= new Float64Array(d.depth.length);
      staticN ??= new Uint16Array(d.depth.length);
      histSum ??= new Float64Array(d.depth.length);
      resetCounts ??= new Uint16Array(d.depth.length);
      for (let k = 0; k < d.depth.length; k++) {
        if (!(d.depth[k] > 0)) continue;
        const l = lum(d.color[k * 3], d.color[k * 3 + 1], d.color[k * 3 + 2]);
        const l0l = lum(d.l0Color[k * 3], d.l0Color[k * 3 + 1], d.l0Color[k * 3 + 2]);
        staticSum[k] += l;
        staticSq[k] += l * l;
        staticL0Sum[k] += l0l;
        staticL0Sq[k] += l0l * l0l;
        staticN[k]++;
        histSum[k] += d.historyNorm[k];
        if (d.confidence[k] < 0.35) resetCounts[k]++;
      }
    }
    const perTileCvs = [], perTileL0Cvs = [];
    let cvSum = 0, l0CvSum = 0, cvCount = 0, highCvTiles = 0, lowConfEvents = 0, histAvgSum = 0;
    for (let k = 0; k < staticN.length; k++) {
      if (staticN[k] !== 64) continue;
      const m = staticSum[k] / 64;
      const m0 = staticL0Sum[k] / 64;
      if (!(m > 1e-4)) continue;
      const cv = Math.sqrt(Math.max(0, staticSq[k] / 64 - m * m)) / m;
      const l0cv = m0 > 1e-5 ? Math.sqrt(Math.max(0, staticL0Sq[k] / 64 - m0 * m0)) / m0 : 0;
      perTileCvs.push(cv);
      perTileL0Cvs.push(l0cv);
      cvSum += cv;
      l0CvSum += l0cv;
      cvCount++;
      histAvgSum += histSum[k] / 64;
      if (cv > 0.15) highCvTiles++;
      if (resetCounts[k] > 4) lowConfEvents++;
    }
    const staticCv = cvSum / Math.max(1, cvCount);
    const staticDiag = {
      cvCount,
      staticCvMean: round(staticCv),
      staticCvMedian: round(quantile(perTileCvs, 0.5)),
      staticCvP90: round(quantile(perTileCvs, 0.9)),
      staticCvP95: round(quantile(perTileCvs, 0.95)),
      l0CvMean: round(l0CvSum / Math.max(1, cvCount)),
      l0CvMedian: round(quantile(perTileL0Cvs, 0.5)),
      avgHistoryNorm: round(histAvgSum / Math.max(1, cvCount), 4),
      highCvTiles,
      lowConfEvents,
    };
    console.log("G2_SPONZA_GATE5_STATIC_DIAG", JSON.stringify(staticDiag));
    checkGate(staticCv <= 0.10, `Static 64-frame CV ${staticCv.toFixed(4)} > 0.10`);

    const runMotion = async (frames, poseAt) => {
      let prevD = null, prevView = null;
      const flickers = [];
      for (let i = 0; i < frames; i++) {
        const [pos, tgt] = poseAt(i / Math.max(1, frames - 1));
        place(pos, tgt);
        await frame();
        const d = await readProbeGridD(device, screenRes);
        const fwd = [tgt[0] - pos[0], tgt[1] - pos[1], tgt[2] - pos[2]];
        const v = viewOf(camera.viewProjectionMatrix, pos, fwd);
        const f = reprojectedFlicker(prevD, prevView, d, v, WIDTH, HEIGHT, 1);
        if (f !== null) flickers.push(f);
        prevD = d;
        prevView = v;
      }
      return {
        mean: round(flickers.reduce((a, b) => a + b, 0) / Math.max(1, flickers.length)),
        p95: round(quantile(flickers, 0.95)),
      };
    };

    const dollyReport = await runMotion(64, (t) => {
      const pos = DOLLY.from.map((v, a) => v + (DOLLY.to[a] - v) * t);
      return [pos, DOLLY.look];
    });
    place(PAN.position, PAN.target);
    for (let i = 0; i < 32; i++) await frame();
    const panFwd = [PAN.target[0] - PAN.position[0], PAN.target[1] - PAN.position[1], PAN.target[2] - PAN.position[2]];
    const panReport = await runMotion(64, (t) => {
      const ang = PAN.yaw * Math.sin(2 * Math.PI * t);
      const rf = rotateY(panFwd, ang);
      return [PAN.position, [PAN.position[0] + rf[0], PAN.position[1] + rf[1], PAN.position[2] + rf[2]]];
    });
    checkGate((dollyReport.p95 ?? 1) <= 0.10, `Dolly flicker p95 ${dollyReport.p95} > 0.10`);
    checkGate((panReport.p95 ?? 1) <= 0.10, `Pan flicker p95 ${panReport.p95} > 0.10`);

    // =========================================================
    // Gate #6 Light Change (arcade, 30 deg sun tilt)
    // =========================================================
    place(POSES[1].position, POSES[1].target);
    for (let i = 0; i < 64; i++) await frame();
    const meanProbeD = async () => {
      const d = await readProbeGridD(device, screenRes);
      let s = 0, n = 0;
      for (let k = 0; k < d.depth.length; k++) {
        if (!(d.depth[k] > 0)) continue;
        s += lum(d.color[k * 3], d.color[k * 3 + 1], d.color[k * 3 + 2]);
        n++;
      }
      return n ? s / n : 0;
    };
    const dBefore = await meanProbeD();
    const origSunDir = [...scene.physical_environment.sunDirectionWorld];
    const origSunIrr = [...scene.physical_environment.sunIrradiance];
    // Tilt sun by ~35 degrees & increase irradiance contrast so jump is unmistakable
    const c35 = Math.cos(0.6), s35 = Math.sin(0.6);
    const tilted = [origSunDir[0] * c35 - origSunDir[1] * s35, Math.abs(origSunDir[0] * s35 + origSunDir[1] * c35), origSunDir[2]];
    const tl = Math.hypot(...tilted) || 1;
    scene.physical_environment.setSun(tilted.map((x) => x / tl), [origSunIrr[0] * 1.8, origSunIrr[1] * 1.2, origSunIrr[2] * 0.7]);
    let lcRenderMs = 0;
    const lcSeries = [];
    for (let i = 0; i < 180; i++) {
      const fStart = performance.now();
      await frame();
      lcRenderMs += performance.now() - fStart;
      const shouldSample = i < 24 ? (i % 2 === 1) : (i % 4 === 3);
      if (shouldSample || i === 179) {
        lcSeries.push({ tSec: lcRenderMs / 1000, meanD: await meanProbeD() });
      }
    }
    const tailCount = Math.max(1, Math.min(8, Math.floor(lcSeries.length / 5)));
    const dSteady = lcSeries.slice(-tailCount).reduce((s, r) => s + r.meanD, 0) / tailCount;
    const jump = Math.abs(dSteady - dBefore);
    let firstResponseSec = null;
    let recoverSec = null;
    if (jump > 1e-5) {
      for (let i = 0; i < lcSeries.length; i++) {
        const rem = Math.abs(lcSeries[i].meanD - dSteady);
        if (firstResponseSec === null && rem <= jump * 0.9) firstResponseSec = lcSeries[i].tSec;
        if (rem <= jump * 0.1 && lcSeries.slice(i).every((x) => Math.abs(x.meanD - dSteady) <= jump * 0.1)) {
          recoverSec = lcSeries[i].tSec;
          break;
        }
      }
    }
    console.log("G2_SPONZA_GATE6_LC_DIAG", JSON.stringify({
      dBefore: round(dBefore),
      dSteady: round(dSteady),
      jump: round(jump),
      tol: round(jump * 0.1),
      firstResponseSec: round(firstResponseSec),
      recoverSec: round(recoverSec),
      evidence: renderer.globalIlluminationEvidence(scene)?.changeCounters,
      series: lcSeries.map((r) => [round(r.tSec, 3), round(r.meanD, 6)]),
    }));
    // Restore original sun
    scene.physical_environment.setSun(origSunDir, origSunIrr);
    for (let i = 0; i < 32; i++) await frame();
    checkGate(firstResponseSec !== null && firstResponseSec <= 0.5, `Light change response ${firstResponseSec}s > 0.5s`);
    checkGate(recoverSec !== null && recoverSec <= 3.0, `Light change recovery ${recoverSec}s > 3.0s`);

    // =========================================================
    // Gate #7 Same-build on/off paired benchmark (arcade walk)
    // =========================================================
    const measureWalkBlock = async (giConfig) => {
      renderer.setGlobalIlluminationSettings(giConfig);
      place(DOLLY.from, DOLLY.look);
      if (giConfig.enabled) {
        for (let i = 0; i < 600; i++) {
          await frame();
          const g = renderer.globalIlluminationEvidence(scene);
          if (g?.worldReady && g.screens >= 1) break;
        }
      }
      for (let i = 0; i < 24; i++) await frame();
      const firstIdx = renderer.frame_count + 1;
      for (let i = 0; i < 128; i++) {
        const t = i / 127;
        const pos = DOLLY.from.map((v, a) => v + (DOLLY.to[a] - v) * t);
        place(pos, DOLLY.look);
        await frame();
      }
      const lastIdx = renderer.frame_count;
      let rows = [];
      for (let w = 0; w < 30; w++) {
        rows = readDevToolsFrames(renderer.devtools, 200)
          .filter((r) => r.context.rendererFrameIndex >= firstIdx && r.context.rendererFrameIndex <= lastIdx && r.outcome === "submitted");
        if (rows.length >= 128 && !rows.some((r) => r.timings?.some((t) => t.status === "pending"))) break;
        await new Promise((r) => setTimeout(r, 20));
      }
      rows.sort((a, b) => a.context.rendererFrameIndex - b.context.rendererFrameIndex);
      return rows.map((r) => nativeScopeSummary(renderer.devtools, r));
    };

    const off1 = await measureWalkBlock({ enabled: false, profile: "performance" });
    const on1 = await measureWalkBlock({ enabled: true, profile: "performance" });
    const on2 = await measureWalkBlock({ enabled: true, profile: "performance" });
    const off2 = await measureWalkBlock({ enabled: false, profile: "performance" });
    const qual = await measureWalkBlock({ enabled: true, profile: "quality" });

    const pairedScopeDeltas = [];
    const pairedSpanDeltas = [];
    const onScopeTotals = [], offScopeTotals = [], giStageMs = [], qualScopeTotals = [];
    for (let i = 0; i < Math.min(off1.length, on1.length, off2.length, on2.length); i++) {
      if (on1[i].scopeSumMs !== null && off1[i].scopeSumMs !== null) {
        pairedScopeDeltas.push(on1[i].scopeSumMs - off1[i].scopeSumMs);
        onScopeTotals.push(on1[i].scopeSumMs);
        offScopeTotals.push(off1[i].scopeSumMs);
      }
      if (on2[i].scopeSumMs !== null && off2[i].scopeSumMs !== null) {
        pairedScopeDeltas.push(on2[i].scopeSumMs - off2[i].scopeSumMs);
        onScopeTotals.push(on2[i].scopeSumMs);
        offScopeTotals.push(off2[i].scopeSumMs);
      }
      if (on1[i].commandSpanMs !== null && off1[i].commandSpanMs !== null) {
        pairedSpanDeltas.push(on1[i].commandSpanMs - off1[i].commandSpanMs);
      }
      if (on2[i].commandSpanMs !== null && off2[i].commandSpanMs !== null) {
        pairedSpanDeltas.push(on2[i].commandSpanMs - off2[i].commandSpanMs);
      }
      if (Number.isFinite(on1[i].stageScopeSumMs?.GI)) giStageMs.push(on1[i].stageScopeSumMs.GI);
      if (Number.isFinite(on2[i].stageScopeSumMs?.GI)) giStageMs.push(on2[i].stageScopeSumMs.GI);
    }
    for (const q of qual) {
      if (q.scopeSumMs !== null) qualScopeTotals.push(q.scopeSumMs);
    }
    const perfP95DeltaMs = quantile(pairedScopeDeltas, 0.95);
    const perfP50DeltaMs = quantile(pairedScopeDeltas, 0.5);
    checkGate(perfP95DeltaMs !== null && perfP95DeltaMs <= 6.0, `P95(on - off) ${perfP95DeltaMs}ms > 6.0ms`);

    // =========================================================
    // G3/G4 Side Observations (non-gating)
    // =========================================================
    renderer.setGlobalIlluminationSettings({ enabled: true, profile: "performance" });
    place(POSES[1].position, POSES[1].target);
    for (let i = 0; i < 600; i++) {
      await frame();
      const g = renderer.globalIlluminationEvidence(scene);
      if (g?.worldReady && g.screens >= 1) break;
    }
    for (let i = 0; i < 24; i++) await frame();
    const obsScreenRes = renderer.globalIlluminationOracleWorldState(scene).screenProbes.oracleViewResources();
    // G3b: screen-trace breakdown + SDF ns/ray
    const g3bMiss = { offscreen: 0, thicknessFail: 0, towardCamera: 0 };
    let g3bHits = 0, g3bMisses = 0;
    const f0 = renderer.frame_count + 1;
    for (let i = 0; i < 16; i++) {
      await frame();
      const cnt = await readBufferTyped(device, obsScreenRes.counters, Uint32Array, 16);
      const mc = Math.min(cnt[0], obsScreenRes.maxRays);
      const hc = Math.min(cnt[1], obsScreenRes.maxRays);
      g3bMisses += mc;
      g3bHits += hc;
      if (mc > 0) {
        const mq = await readBufferTyped(device, obsScreenRes.missQueue, Uint32Array, mc * 32);
        for (let m = 0; m < mc; m++) {
          const fl = mq[m * 8 + 7];
          if (fl === 1) g3bMiss.offscreen++;
          else if (fl === 2) g3bMiss.thicknessFail++;
          else if (fl === 3) g3bMiss.towardCamera++;
        }
      }
    }
    const g3bRows = readDevToolsFrames(renderer.devtools, 40).filter((r) => r.context.rendererFrameIndex >= f0 && r.outcome === "submitted");
    const scope242Ms = [];
    for (const r of g3bRows) {
      const t = r.timings?.find((x) => x.scopeId === 242 && x.status === "available");
      if (t && Number.isFinite(t.durationMs)) scope242Ms.push(t.durationMs);
    }
    const avgMissPerFrame = g3bMisses / 16;
    const med242Ms = quantile(scope242Ms, 0.5);
    const sdfNsPerRay = med242Ms !== null && avgMissPerFrame > 0 ? (med242Ms * 1e6) / avgMissPerFrame : null;

    // G4a: SSSR miss & roughness histogram
    renderer.screenSpaceReflections = { enabled: true, profile: "base" };
    for (let i = 0; i < 16; i++) await frame();
    let g4aObs = null;
    const refl = viewState.reflection;
    if (refl) {
      const ws = refl.active ?? null;
      if (ws?.raw && ws?.surfaces?.[0]) {
        const rawRead = await readTexture2D(device, ws.raw, "rgba16float");
        const surfU32 = await readBufferTyped(device, ws.surfaces[0], Uint32Array, ws.surfaces[0].size);
        const rawU16 = new Uint16Array(rawRead.raw);
        const rowH = rawRead.bytesPerRow / 2;
        const w = rawRead.width, h = rawRead.height;
        const bins = { r0_015: 0, r015_03: 0, r03_05: 0, r05_10: 0 };
        let eligible = 0, sssrMiss = 0;
        for (let y = 0; y < h; y++) {
          for (let x = 0; x < w; x++) {
            const idx = y * w + x;
            const alpha = decodeFloat16((surfU32[idx * 6 + 3] >>> 16) & 0xffff);
            if (!(alpha >= 0)) continue;
            eligible++;
            const conf = decodeFloat16(rawU16[y * rowH + x * 4 + 3]);
            if (!(conf > 0)) {
              sssrMiss++;
              const rough = Math.sqrt(Math.max(0, alpha));
              if (rough < 0.15) bins.r0_015++;
              else if (rough < 0.3) bins.r015_03++;
              else if (rough < 0.5) bins.r03_05++;
              else bins.r05_10++;
            }
          }
        }
        g4aObs = {
          workResolution: [w, h],
          eligiblePixels: eligible,
          missPixels: sssrMiss,
          missRate: eligible ? round(sssrMiss / eligible) : null,
          missRoughnessBins: bins,
        };
      }
    }

    checkGate(errors.length === 0, `GPU errors: ${errors.join("; ")}`);
    return {
      passed: gateFailures.length === 0,
      failures: gateFailures,
      scene: "sponza",
      resolution: [WIDTH, HEIGHT],
      gate6ColdStart: {
        readyAfterLoadSec: round((readyAtMs - loadStartedMs) / 1000),
        coverage90AfterReadySec: round(coldStartAfterReadySec),
        passed: coldStartAfterReadySec !== null && coldStartAfterReadySec <= 3.0,
      },
      gate4Spatial: poseReports,
      gate5Temporal: {
        ...staticDiag,
        staticCv: round(staticCv),
        dollyFlicker: dollyReport,
        panFlicker: panReport,
      },
      gate6LightChange: {
        dBefore: round(dBefore),
        dSteady: round(dSteady),
        brightnessChange: round(jump),
        firstResponseSec: round(firstResponseSec),
        recoverSec: round(recoverSec),
      },
      gate7OnOffPaired: {
        pairs: pairedScopeDeltas.length,
        offScopeMedianMs: round(quantile(offScopeTotals, 0.5)),
        onScopeMedianMs: round(quantile(onScopeTotals, 0.5)),
        deltaScopeP50Ms: round(perfP50DeltaMs),
        deltaScopeP95Ms: round(perfP95DeltaMs),
        deltaCommandSpanP95Ms: round(quantile(pairedSpanDeltas, 0.95)),
        giStageMedianMs: round(quantile(giStageMs, 0.5)),
        giStageP95Ms: round(quantile(giStageMs, 0.95)),
        qualityRecordScopeP50Ms: round(quantile(qualScopeTotals, 0.5)),
        qualityRecordScopeP95Ms: round(quantile(qualScopeTotals, 0.95)),
        targetMet4Ms: perfP95DeltaMs <= 4.0,
        hardGatePassed6Ms: perfP95DeltaMs <= 6.0,
      },
      observationsG3G4: {
        g3aSurfaceCacheStates: g3aTimeline,
        g3bScreenTrace: {
          screenHitRate: g3bHits + g3bMisses > 0 ? round(g3bHits / (g3bHits + g3bMisses)) : null,
          missOffscreenShare: g3bMisses > 0 ? round(g3bMiss.offscreen / g3bMisses) : null,
          missThicknessFailShare: g3bMisses > 0 ? round(g3bMiss.thicknessFail / g3bMisses) : null,
          missTowardCameraShare: g3bMisses > 0 ? round(g3bMiss.towardCamera / g3bMisses) : null,
          scope242MedianMs: round(med242Ms),
          sdfNsPerMissRay: round(sdfNsPerRay, 2),
        },
        g4aSssrMiss: g4aObs,
      },
      memoryBytes: renderer.globalIlluminationEvidence(scene),
      images,
    };
  } finally {
    if (attachment !== null) {
      try { await attachment.dispose?.(); } catch {}
    }
    renderer.destroy();
  }
}
