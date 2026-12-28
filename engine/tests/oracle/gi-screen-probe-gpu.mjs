import {GI_SURFACE_CACHE_WORLD_UNIFORM_BYTES} from "../../.test-dist/shaders/gi/gi_surface_direct_abi.js";
import { GI_RECEIVER_ATLAS_ADDRESS_WGSL } from "../../.test-dist/shaders/gi/gi_receiver_atlas.js";
import assert from "node:assert/strict";
import { setLightingTermsCapture } from "../../.test-dist/devtools/LightingTermsCapture.js";
import { Renderer } from "../../.test-dist/render/pipeline/RendererCore.js";
import { GiScreenProbes } from "../../.test-dist/render/gi/GiScreenProbes.js";
import { Scene } from "../../.test-dist/scene/Scene.js";
import { BoxGeometry } from "../../.test-dist/geometry/BoxGeometry.js";
import { PerspectiveCamera } from "../../.test-dist/camera/PerspectiveCamera.js";
import { StandardMaterial } from "../../.test-dist/material/StandardMaterial.js";
import { Color } from "../../.test-dist/core/Color.js";
import { decodeFloat16, encodeFloat16 } from "../../.test-dist/core/Float16.js";
import {
  GI_OCT_DIST_SKY_THRESHOLD,
  GI_SCREEN_PROBE_GEOMETRY_BYTES, GI_SCREEN_PROBE_OCT_SIZE, GI_SCREEN_PROBE_PARAMS_BYTES,
  GI_SCREEN_PROBE_RAY_DIR_BYTES, GI_SCREEN_PROBE_RAY_SAMPLE_BYTES, GI_SCREEN_PROBE_TILE,
  giScreenProbeOctEncode, giScreenProbeOctSkyWords, giScreenProbeOctSpatialShWgsl, giScreenProbeOctTemporalWgsl,
  giScreenProbeWorldTraceCwbvh8Wgsl, decodeGiWorldTraversalAudit
} from "../../.test-dist/shaders/gi/gi_screen_probe.js";
import { decodeGiScreenMiss, GI_SCREEN_REASON } from "../../.test-dist/shaders/gi/gi_screen_trace.js";
import { GI_SURFACE_CACHE_CAPACITY, GI_SURFACE_CACHE_IDENTITY_WORDS, GI_SURFACE_CACHE_KEY_EMPTY, GI_SURFACE_CACHE_KEY_CLAIMING, GI_SURFACE_CACHE_KEY_TOMBSTONE } from "../../.test-dist/shaders/gi/gi_surface_cache.js";
import { PREV_LIT_CAPTURE_WGSL } from "../../.test-dist/render/PrevLitHistory.js";
import { evaluationImageKernels } from "./texture-fixture.mjs";
import { boxMesh, constantEnvironment } from "./reference/gi-scene-reference.mjs";
import { giB1BounceReference, giB1Box, luminance } from "./reference/gi-b1-bounce-reference.mjs";

/**
 * G2 Hard Gate #3 (`gi-screen-probe`):
 * Full-renderer validation on an analytic roofed gallery with sunlit floor, occluded back wall/floor,
 * off-screen red wall, and thin foreground pillar (`0.08 m`):
 *   1. Verifies three screen-trace classes (`screenHit`, `offscreen/escape -> SDF`,
 *      `thicknessFail / towardCameraReject -> SDF`) all fire with valid ray samples;
 *   2. Captures `NativeSurface/HDR` (linear `rgba16float`, de-exposed by `preExposure`) on settled
 *      occluded matte ROIs (`specular_factor = 0`) and compares recovered indirect diffuse `D = HDR / albedo`
 *      against independent single/multi-bounce CPU path-traced references in `[single*0.85, multi*1.15]`;
 *   3. Verifies occluded interior surfaces are strictly darker with GI ON than GI OFF (unoccluded IBL);
 *   4. Verifies runtime GI toggle off -> on and clean disposal with zero GPU validation errors.
 */

const WIDTH = 640;
const HEIGHT = 360;

const GREY = [0.45, 0.45, 0.45];
const RED = [0.8, 0.12, 0.12];
const SKY = [0.22, 0.30, 0.45];
const SUN_DIR = (() => {
  const v = [-0.6, 0.8, 0.0];
  const l = Math.hypot(...v);
  return v.map((x) => x / l);
})();
const SUN_IRRADIANCE = [3.2, 3.0, 2.7];

// Analytic gallery + thin foreground pillar [size, center, albedo]
const GALLERY_BOXES = Object.freeze([
  [[14, 0.2, 12], [0, -0.1, 0], GREY],         // floor (top y = 0)
  [[0.2, 2.8, 8], [-2.1, 1.4, 0], GREY],      // back wall (front x = -2.0)
  [[2.8, 0.2, 8], [-0.9, 2.9, 0], GREY],      // overhanging roof (bottom y = 2.8, x in [-2.3, 0.5])
  [[0.2, 2.8, 6], [3.2, 1.4, 0], RED],        // sunlit off-screen red bounce wall (front x = 3.1)
  [[0.08, 1.8, 0.28], [0.0, 0.9, 0.55], GREY], // thin foreground pillar for thickness-fail / toward-camera rays
]);

function matteNoSpec(albedo) {
  const mat = new StandardMaterial();
  mat.roughness_factor = 1;
  mat.metallic_factor = 0;
  mat.specular_factor = 0;
  mat.diffuse_color = new Color(albedo[0], albedo[1], albedo[2], 1);
  return mat;
}

function unproject(invVP, u, v, z) {
  const c = [u * 2 - 1, (1 - v) * 2 - 1, z, 1];
  const w = [0, 1, 2, 3].map(
    (r) => invVP[r] * c[0] + invVP[4 + r] * c[1] + invVP[8 + r] * c[2] + invVP[12 + r] * c[3]
  );
  return [w[0] / w[3], w[1] / w[3], w[2] / w[3]];
}

function invertMat4(m) {
  const a = Array.from(m);
  const inv = new Float64Array(16);
  inv[0] = a[5]*a[10]*a[15] - a[5]*a[11]*a[14] - a[9]*a[6]*a[15] + a[9]*a[7]*a[14] + a[13]*a[6]*a[11] - a[13]*a[7]*a[10];
  inv[4] = -a[4]*a[10]*a[15] + a[4]*a[11]*a[14] + a[8]*a[6]*a[15] - a[8]*a[7]*a[14] - a[12]*a[6]*a[11] + a[12]*a[7]*a[10];
  inv[8] = a[4]*a[9]*a[15] - a[4]*a[11]*a[13] - a[8]*a[5]*a[15] + a[8]*a[7]*a[13] + a[12]*a[5]*a[11] - a[12]*a[7]*a[9];
  inv[12] = -a[4]*a[9]*a[14] + a[4]*a[10]*a[13] + a[8]*a[5]*a[14] - a[8]*a[6]*a[13] - a[12]*a[5]*a[10] + a[12]*a[6]*a[9];
  inv[1] = -a[1]*a[10]*a[15] + a[1]*a[11]*a[14] + a[9]*a[2]*a[15] - a[9]*a[3]*a[14] - a[13]*a[2]*a[11] + a[13]*a[3]*a[10];
  inv[5] = a[0]*a[10]*a[15] - a[0]*a[11]*a[14] - a[8]*a[2]*a[15] + a[8]*a[3]*a[14] + a[12]*a[2]*a[11] - a[12]*a[3]*a[10];
  inv[9] = -a[0]*a[9]*a[15] + a[0]*a[11]*a[13] + a[8]*a[1]*a[15] - a[8]*a[3]*a[13] - a[12]*a[1]*a[11] + a[12]*a[3]*a[9];
  inv[13] = a[0]*a[9]*a[14] - a[0]*a[10]*a[13] - a[8]*a[1]*a[14] + a[8]*a[2]*a[13] + a[12]*a[1]*a[10] - a[12]*a[2]*a[9];
  inv[2] = a[1]*a[6]*a[15] - a[1]*a[7]*a[14] - a[5]*a[2]*a[15] + a[5]*a[3]*a[14] + a[13]*a[2]*a[7] - a[13]*a[3]*a[6];
  inv[6] = -a[0]*a[6]*a[15] + a[0]*a[7]*a[14] + a[4]*a[2]*a[15] - a[4]*a[3]*a[14] - a[12]*a[2]*a[7] + a[12]*a[3]*a[6];
  inv[10] = a[0]*a[5]*a[15] - a[0]*a[7]*a[13] - a[4]*a[1]*a[15] + a[4]*a[3]*a[13] + a[12]*a[1]*a[7] - a[12]*a[3]*a[5];
  inv[14] = -a[0]*a[5]*a[14] + a[0]*a[6]*a[13] + a[4]*a[1]*a[14] - a[4]*a[2]*a[13] - a[12]*a[1]*a[6] + a[12]*a[2]*a[5];
  inv[3] = -a[1]*a[6]*a[11] + a[1]*a[7]*a[10] + a[5]*a[2]*a[11] - a[5]*a[3]*a[10] - a[9]*a[2]*a[7] + a[9]*a[3]*a[6];
  inv[7] = a[0]*a[6]*a[11] - a[0]*a[7]*a[10] - a[4]*a[2]*a[11] + a[4]*a[3]*a[10] + a[8]*a[2]*a[7] - a[8]*a[3]*a[6];
  inv[11] = -a[0]*a[5]*a[11] + a[0]*a[7]*a[9] + a[4]*a[1]*a[11] - a[4]*a[3]*a[9] - a[8]*a[1]*a[7] + a[8]*a[3]*a[5];
  inv[15] = a[0]*a[5]*a[10] - a[0]*a[6]*a[9] - a[4]*a[1]*a[10] + a[4]*a[2]*a[9] + a[8]*a[1]*a[6] - a[8]*a[2]*a[5];
  const det = a[0]*inv[0] + a[1]*inv[4] + a[2]*inv[8] + a[3]*inv[12];
  for (let i = 0; i < 16; i++) inv[i] /= det;
  return inv;
}

function intersectBox(box, o, d) {
  let near = -Infinity, far = Infinity, axis = -1;
  for (let a = 0; a < 3; a++) {
    if (Math.abs(d[a]) < 1e-12) {
      if (o[a] < box.min[a] || o[a] > box.max[a]) return null;
      continue;
    }
    const t0 = (box.min[a] - o[a]) / d[a];
    const t1 = (box.max[a] - o[a]) / d[a];
    const lo = Math.min(t0, t1);
    if (lo > near) { near = lo; axis = a; }
    far = Math.min(far, Math.max(t0, t1));
  }
  if (axis < 0 || near > far || near <= 1e-5) return null;
  const n = [0, 0, 0];
  n[axis] = d[axis] > 0 ? -1 : 1;
  return { t: near, n };
}

function evalShChannel(l0, l1x, l1y, l1z, nx, ny, nz) {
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

async function readTexture2D(device, tex, format) {
  const bpp = format === "rgba32uint" ? 16 : format === "r32float" ? 4 : 8;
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

async function checkLitHistoryFootprint(device) {
  const extent = [8, 6];
  const halfExtent = [4, 3];
  const resources = [];
  const texture = (format, size, usage) => {
    const output = device.createTexture({ label: `GI lit history fixture ${format}`, format, size, usage });
    resources.push(output);
    return output;
  };
  const textureInput = GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST;
  const instanceId = texture("r32uint", extent, textureInput);
  const hdr = texture("rgba16float", extent, textureInput);
  const depth = texture("depth32float", extent, GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.RENDER_ATTACHMENT);
  const halfHdr = texture("rgba16float", halfExtent, GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.COPY_SRC);
  const halfDepth = texture("r32float", halfExtent, GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.COPY_SRC);
  const exposure = device.createBuffer({ label: "GI lit history fixture exposure", size: 4, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST });
  resources.push(exposure);
  try {
    const ids = new Uint32Array(extent[0] * extent[1]);
    const radiance = new Uint16Array(extent[0] * extent[1] * 4);
    for (let pixel = 0; pixel < extent[0] * extent[1]; pixel++) {
      // Right half (x >= 5) is foreground (higher reverse-Z) shaded at 0.25; x <= 4 is bright 8.0 background.
      // Half cell (2, 1) covers x in [4, 5], y in [2, 3] — straddling the instance boundary!
      const shaded = pixel % extent[0] >= 5;
      ids[pixel] = shaded ? 1 : 2;
      radiance.fill(encodeFloat16(shaded ? 0.25 : 8), pixel * 4, pixel * 4 + 4);
    }
    device.queue.writeTexture({ texture: instanceId }, ids, { bytesPerRow: extent[0] * 4 }, extent);
    device.queue.writeTexture({ texture: hdr }, radiance, { bytesPerRow: extent[0] * 8 }, extent);
    device.queue.writeBuffer(exposure, 0, new Float32Array([1]));
    const depthShader = device.createShaderModule({ label: "GI lit history fixture depth", code: `
      @vertex fn vertex(@builtin(vertex_index) index: u32) -> @builtin(position) vec4f {
        let points = array(vec2f(-1.0, -1.0), vec2f(3.0, -1.0), vec2f(-1.0, 3.0));
        return vec4f(points[index], 0.0, 1.0);
      }
      @fragment fn fragment(@builtin(position) pixel: vec4f) -> @builtin(frag_depth) f32 {
        return 0.21 + (pixel.x - 5.5) * 0.002 + (pixel.y - 3.5) * 0.003;
      }
    ` });
    const drawDepth = device.createRenderPipeline({
      label: "GI lit history fixture depth", layout: "auto", vertex: { module: depthShader },
      fragment: { module: depthShader, targets: [] },
      depthStencil: { format: "depth32float", depthWriteEnabled: true, depthCompare: "always" },
    });
    const module = device.createShaderModule({ label: "PrevLitHistory half capture", code: PREV_LIT_CAPTURE_WGSL });
    const pipeline = device.createComputePipeline({
      label: "capture_prev_lit_half", layout: "auto", compute: { module, entryPoint: "capture_prev_lit_half" },
    });
    const group = device.createBindGroup({
      layout: pipeline.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: instanceId.createView() },
        { binding: 1, resource: hdr.createView() },
        { binding: 2, resource: depth.createView() },
        { binding: 3, resource: { buffer: exposure } },
        { binding: 4, resource: halfHdr.createView() },
        { binding: 5, resource: halfDepth.createView() },
      ],
    });
    const commands = device.createCommandEncoder({ label: "GI lit history fixture" });
    const raster = commands.beginRenderPass({
      colorAttachments: [], depthStencilAttachment: { view: depth.createView(), depthClearValue: 0, depthLoadOp: "clear", depthStoreOp: "store" },
    });
    raster.setPipeline(drawDepth);
    raster.draw(3);
    raster.end();
    const pass = commands.beginComputePass({ label: "capture_prev_lit_half" });
    pass.setPipeline(pipeline);
    pass.setBindGroup(0, group);
    pass.dispatchWorkgroups(1, 1);
    pass.end();
    device.queue.submit([commands.finish()]);
    const capturedHdr = await readTexture2D(device, halfHdr, "rgba16float");
    const capturedDepth = await readTexture2D(device, halfDepth, "r32float");
    // Boundary half-cell (2, 1) covers x=[4,5], y=[2,3]: nearest pixel is x=5 (id=1, radiance=0.25),
    // so bright neighbor x=4 (id=2, radiance=8.0) must be rejected cleanly.
    const hdrRow = new Uint16Array(capturedHdr.raw, capturedHdr.bytesPerRow * 1, halfExtent[0] * 4);
    const depthRow = new Float32Array(capturedDepth.raw, capturedDepth.bytesPerRow * 1, halfExtent[0]);
    const capturedRed = decodeFloat16(hdrRow[2 * 4]);
    const capturedAlpha = decodeFloat16(hdrRow[2 * 4 + 3]);
    const capturedZ = depthRow[2];
    assert.ok(capturedAlpha > 0.5, `boundary half-cell must be marked valid: alpha=${capturedAlpha}`);
    assert.ok(Math.abs(capturedRed - 0.25) <= 0.002, `bright neighboring instance must not bleed: ${capturedRed}`);
    assert.ok(Math.abs(capturedZ - 0.21) < 0.01, `nearest reverse-Z anchor expected near 0.21, got ${capturedZ}`);
    return { nearestAnchorValid: true, otherInstanceRejected: true, radiance: capturedRed, depth: capturedZ };
  } finally {
    for (const resource of resources) resource.destroy();
  }
}

export async function checkProbeHistoryRetirement(device) {
  const resources = [];
  const makeTexture = (format, size = [1, 1]) => {
    const texture = device.createTexture({
      label: `GI history fixture ${format}`,
      size,
      format,
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.STORAGE_BINDING |
        GPUTextureUsage.COPY_DST | GPUTextureUsage.COPY_SRC
    });
    resources.push(texture);
    return texture;
  };
  const makeBuffer = (size, usage) => {
    const buffer = device.createBuffer({ label: "GI history fixture input", size, usage: usage | GPUBufferUsage.COPY_DST });
    resources.push(buffer);
    return buffer;
  };
  const write = (texture, data, size = [1, 1]) => device.queue.writeTexture(
    { texture },
    data,
    { bytesPerRow: size[0] * (data.byteLength / (size[0] * size[1])) },
    size
  );
  const makePipeline = (entryPoint, code) => device.createComputePipeline({
    label: entryPoint, layout: "auto", compute: { entryPoint, module: device.createShaderModule({ label: entryPoint, code }) }
  });
  const pack2 = (lo, hi) => (encodeFloat16(lo) | (encodeFloat16(hi) << 16)) >>> 0;
  try {
    const spp = 16;
    const octSize = GI_SCREEN_PROBE_OCT_SIZE;
    const params = makeBuffer(GI_SCREEN_PROBE_PARAMS_BYTES, GPUBufferUsage.UNIFORM);
    const geometry = makeBuffer(GI_SCREEN_PROBE_GEOMETRY_BYTES, GPUBufferUsage.STORAGE);
    const raySamples = makeBuffer(spp * GI_SCREEN_PROBE_RAY_SAMPLE_BYTES, GPUBufferUsage.STORAGE);
    const rayDirs = makeBuffer(spp * GI_SCREEN_PROBE_RAY_DIR_BYTES, GPUBufferUsage.STORAGE);
    const octHistory = [makeTexture("rgba16float", [octSize, octSize]), makeTexture("rgba16float", [octSize, octSize])];
    const octSkyBytes = giScreenProbeOctSkyWords(1, octSize) * 4;
    const octSkyHistory = [makeBuffer(octSkyBytes, GPUBufferUsage.STORAGE), makeBuffer(octSkyBytes, GPUBufferUsage.STORAGE)];
    const outEnvSh = makeBuffer(32, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC);
    // R5.09 real no-event case: zero count in existing params exposureScale.z,
    // bind an actual zeroed event record and original 48-byte world uniform.
    const noDirtyEvents=makeBuffer(128,GPUBufferUsage.STORAGE);
    const worldUniform=makeBuffer(GI_SURFACE_CACHE_WORLD_UNIFORM_BYTES,GPUBufferUsage.UNIFORM);
    device.queue.writeBuffer(noDirtyEvents,0,new Uint32Array(32));
    device.queue.writeBuffer(worldUniform,0,new Float32Array([0,1,0,0,0,0,0,0,0,0,0,0]));
    const ageHistory = [makeTexture("r32uint"), makeTexture("r32uint")];
    const meta = makeTexture("rgba16float");
    const output = [
      makeTexture("rgba32uint"),
      makeTexture("rgba32uint"),
      makeTexture("rgba16float"),
      makeTexture("rgba16float", [octSize, octSize]),
    ];

    const paramsData = new ArrayBuffer(GI_SCREEN_PROBE_PARAMS_BYTES);
    new Uint32Array(paramsData).set([16, 16, 1, 1, 16, spp, 0, 1, 0, 0, 0, 24, 1, 1, 0, 0]);
    new Float32Array(paramsData, 64).set([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
    new Float32Array(paramsData, 192).set([1024, 1024, 0, 0]);
    device.queue.writeBuffer(params, 0, paramsData);
    device.queue.writeBuffer(geometry, 0, new Float32Array([0.0625, -0.0625, 0, 1, 0, 0, 1, 1]));
    write(meta, new Uint16Array([0, 0, encodeFloat16(1), encodeFloat16(1)]));

    // Seed octHistory[0] with constant radiance 2.0 (internal 2048.0 -> UnifSH L0 = 1024.0) at hitDist = 2.0 m
    const initOct = new Uint16Array(octSize * octSize * 4);
    for (let i = 0; i < octSize * octSize; i++) {
      initOct[i * 4] = encodeFloat16(2048);
      initOct[i * 4 + 1] = encodeFloat16(2048);
      initOct[i * 4 + 2] = encodeFloat16(2048);
      initOct[i * 4 + 3] = encodeFloat16(2);
    }
    write(octHistory[0], initOct, [octSize, octSize]);
    write(ageHistory[0], new Uint32Array([pack2(24, 0)]));

    // Unresolved rays (valid flag set, sample = unknown -1.0)
    const dirs = new Uint32Array(spp);
    const unknownSamples = new Uint32Array(spp * 2);
    for (let r = 0; r < spp; r++) {
      dirs[r] = r | 64;
      unknownSamples[r * 2] = 0;
      unknownSamples[r * 2 + 1] = pack2(0, -1);
    }
    device.queue.writeBuffer(rayDirs, 0, dirs);
    device.queue.writeBuffer(raySamples, 0, unknownSamples);

    const octTemporal = makePipeline("gi_screen_probe_oct_temporal", giScreenProbeOctTemporalWgsl());
    const octSpatialSh = makePipeline("gi_screen_probe_oct_spatial_sh", giScreenProbeOctSpatialShWgsl());
    const runPass = (commands, pipeline, bindings) => {
      const bindGroup = device.createBindGroup({
        layout: pipeline.getBindGroupLayout(0),
        entries: bindings.map((resource, binding) => ({ binding, resource }))
      });
      const pass = commands.beginComputePass();
      pass.setPipeline(pipeline);
      pass.setBindGroup(0, bindGroup);
      pass.dispatchWorkgroups(1, 1);
      pass.end();
    };
    const step = (prev, count) => {
      const commands = device.createCommandEncoder();
      for (let frame = 0; frame < count; frame++) {
        const next = 1 - prev;
        runPass(commands, octTemporal, [
          { buffer: params }, { buffer: geometry }, { buffer: raySamples }, { buffer: rayDirs },
          octHistory[prev].createView(), meta.createView(), ageHistory[prev].createView(),
          octHistory[next].createView(), ageHistory[next].createView(),
          { buffer: octSkyHistory[prev] }, { buffer: octSkyHistory[next] },
          { buffer: noDirtyEvents }, { buffer: worldUniform }
        ]);
        prev = next;
      }
      runPass(commands, octSpatialSh, [
        { buffer: params }, { buffer: geometry },
        octHistory[prev].createView(), meta.createView(), ageHistory[prev].createView(),
        ...output.map((texture) => texture.createView()),
        { buffer: octSkyHistory[prev] }, { buffer: outEnvSh }
      ]);
      device.queue.submit([commands.finish()]);
      return prev;
    };
    const read = async () => {
      const sh = new Uint32Array((await readTexture2D(device, output[0], "rgba32uint")).raw);
      const sh1 = new Uint32Array((await readTexture2D(device, output[1], "rgba32uint")).raw);
      const guide = new Uint16Array((await readTexture2D(device, output[2], "rgba16float")).raw);
      assert.equal(decodeFloat16(guide[3]), 1, "valid surface probe keeps geometry guide meta.a=1 for disocclusion healing");
      return {
        radiance: decodeFloat16(sh[0] & 0xffff) / 1024,
        depth: decodeFloat16(guide[2]),
        valid: decodeFloat16((sh1[2] >>> 16) & 0xffff) > 0 ? 1 : 0,
      };
    };
    // Independent dense integration of physical solid angle over one bin.
    // This is not the production spherical polygon or any observed-mean fill.
    const cellOmega=(x,y)=>{
      const n=128,step=2/(octSize*n);let omega=0;
      for(let j=0;j<n;j++)for(let i=0;i<n;i++){
        const ex=2*x/octSize-1+(i+.5)*step,ey=2*y/octSize-1+(j+.5)*step;
        const tx=(ex+ey)*.5,ty=(ex-ey)*.5,z=Math.max(0,1-Math.abs(tx)-Math.abs(ty));
        omega+=.5*step*step/Math.hypot(tx,ty,z)**3;
      }
      return omega;
    };
    const heldIndex = step(0, 1);
    const held = await read();
    const heldAuthority=(await readBufferU32(device,outEnvSh,32))[7]>>>31;
    let heldOmega=0;
    for(let i=spp;i<octSize*octSize;i++)heldOmega+=cellOmega(i%octSize,Math.floor(i/octSize));
    const heldExpected=2*heldOmega/(4*Math.PI);
    assert.ok(Math.abs(held.radiance-heldExpected)<.0015,JSON.stringify({held,heldExpected}));
    assert.equal(held.depth,1);assert.equal(held.valid,1);
    assert.equal(heldAuthority,0,"attempted unresolved directions must not certify previous radiance as current support");
    const expiredIndex = step(heldIndex, 10);
    const expired = await read();
    // Now supply valid zero-radiance (dark surface hit at dist=2m) rays.
    const darkSamples = new Uint32Array(spp * 2);
    for (let r = 0; r < spp; r++) {
      darkSamples[r * 2] = 0;
      darkSamples[r * 2 + 1] = pack2(0, 2);
    }
    device.queue.writeBuffer(raySamples, 0, darkSamples);
    step(expiredIndex, 1);
    const resolvedDark = await read();
    assert.deepEqual(expired, { radiance: 0, depth: 1, valid: 0 });
    assert.deepEqual(resolvedDark, { radiance: 0, depth: 1, valid: 1 });    // Actual spatial producer, no waiting for random samples. Bright direction,
    // supported black neighbour, and all remaining bins Unknown. The old path
    // cloned both local-block and whole-hemisphere mean into absent directions.
    const sparse = new Uint16Array(octSize * octSize * 4);
    for (let i=0;i<octSize*octSize;i++) sparse[i*4+3]=encodeFloat16(-1);
    const bright=3*octSize+3, dark=bright+1;
    sparse.set([encodeFloat16(2048),encodeFloat16(2048),encodeFloat16(2048),encodeFloat16(2)],bright*4);
    sparse.set([0,0,0,encodeFloat16(2)],dark*4);
    write(octHistory[0],sparse,[octSize,octSize]);
    write(ageHistory[0],new Uint32Array([pack2(24,0)]));
    step(0,0);
    const sparseSh=await read();
    const readback=await readTexture2D(device,output[3],"rgba16float"),filtered=new Uint16Array(octSize*octSize*4);
    assert.equal(readback.width,octSize);assert.equal(readback.height,octSize);
    for(let y=0;y<octSize;y++)filtered.set(new Uint16Array(readback.raw,y*readback.bytesPerRow,octSize*4),y*octSize*4);
    const counts={valid:0,unknown:0,black:0};
    for(let i=0;i<octSize*octSize;i++) {
      const a=decodeFloat16(filtered[i*4+3]);
      if(a<0){counts.unknown++;assert.equal(filtered[i*4],0);}
      else {counts.valid++;if(filtered[i*4]===0)counts.black++;}
    }
    assert.deepEqual(counts,{valid:2,unknown:62,black:1});
    // Independent per-cell quadrature, not an observed-mean renormalization.
    const omega=cellOmega(3,3);
    const expected=2*omega/(4*Math.PI);
    assert.ok(Math.abs(sparseSh.radiance-expected)<0.0002,JSON.stringify({sparseSh,expected}));
    const support=await readBufferU32(device,outEnvSh,32);
    assert.equal(support[7]>>>31,0,"partial source must not publish complete-world-feedback authority");
    write(octHistory[0],initOct,[octSize,octSize]);step(0,0);
    const full=await readBufferU32(device,outEnvSh,32);
    assert.equal(full[7]>>>31,1,"complete support includes all known directions");
    return { held,heldExpected,heldAuthority, expired, resolvedDark, sparseDirectional:{counts,actual:sparseSh.radiance,expected,feedbackAuthority:0},completeFeedbackAuthority:1 };
  } finally {
    for (const resource of resources) resource.destroy();
  }
}

async function checkProbeEdgeSampling(device, renderer, scene, grid, point, viewMatrix, captureHdrLinear) {
  const extent = [grid.width, grid.height];
  const makeTexture = (format) => device.createTexture({
    label: `GI NativeSurface edge fixture ${format}`, size: extent, format,
    usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST
  });
  const diffuse = makeTexture("rgba32uint");
  const visibility = makeTexture("rgba32uint");
  const identity = makeTexture("rgba16float");
  const sh0 = new Uint32Array(grid.width * grid.height * 4);
  const sh1 = new Uint32Array(sh0.length);
  const meta = new Uint16Array(sh0.length);
  const write = (texture, data) => device.queue.writeTexture({ texture }, data, {
    bytesPerRow: grid.width * 4 * data.BYTES_PER_ELEMENT
  }, extent);
  const depth = -(point.position[0] * viewMatrix[2] + point.position[1] * viewMatrix[6] +
    point.position[2] * viewMatrix[10] + viewMatrix[14]);
  const guide = (normal, guideDepth, ready) => [...giScreenProbeOctEncode(normal), guideDepth, ready].map(encodeFloat16);
  const fillMeta = (sample) => {
    for (let offset = 0; offset < meta.length; offset += 4) {
      meta.set(sample, offset);
    }
  };
  const pixelOffset = (point.py * WIDTH + point.px) * 3;
  const sampleHdr = async () => {
    write(identity, meta);
    const hdr = await captureHdrLinear();
    return luminance(hdr.subarray(pixelOffset, pixelOffset + 3));
  };
  try {
    for (let offset = 0; offset < sh0.length; offset += 4) {
      sh0[offset] = sh0[offset + 2] = sh1[offset] = encodeFloat16(4);
      sh1[offset + 2] = encodeFloat16(1) << 16;
    }
    write(diffuse, sh0);
    write(visibility, sh1);
    renderer.setGlobalIlluminationOracleHooks(scene, { probeOverride: { diffuse, visibility, identity } });
    fillMeta(guide(point.normal, depth, 0));
    const unresolved = await sampleHdr();
    fillMeta(guide(point.normal, depth * 2, 1));
    const wrongDepth = await sampleHdr();
    fillMeta(guide(point.normal.map((value) => -value), depth, 1));
    const wrongNormal = await sampleHdr();
    const [diagonalX, diagonalY] = [point.px, point.py].map((pixel) => {
      const probe = pixel / GI_SCREEN_PROBE_TILE - 0.5;
      const nearest = Math.round(probe);
      return nearest === Math.floor(probe) ? nearest - 1 : nearest + 1;
    });
    assert.ok(diagonalX >= 0 && diagonalX < grid.width && diagonalY >= 0 && diagonalY < grid.height);
    meta.set(guide(point.normal, depth, 1), (diagonalY * grid.width + diagonalX) * 4);
    const sameSurfaceDiagonal = await sampleHdr();
    assert.ok(unresolved > 0, `unresolved foreground lost its bounded IBL fallback: ${unresolved}`);
    assert.ok(Math.abs(wrongDepth - unresolved) < 1e-4, `far background contaminated foreground: ${wrongDepth} vs ${unresolved}`);
    assert.ok(Math.abs(wrongNormal - unresolved) < 1e-4, `opposite face contaminated foreground: ${wrongNormal} vs ${unresolved}`);
    assert.ok(sameSurfaceDiagonal > unresolved * 2, `valid diagonal did not reach NativeSurface: ${sameSurfaceDiagonal} vs ${unresolved}`);
    return { unresolved, wrongDepth, wrongNormal, sameSurfaceDiagonal };
  } finally {
    renderer.setGlobalIlluminationOracleHooks(scene, { probeOverride: null });
    diffuse.destroy();
    visibility.destroy();
    identity.destroy();
  }
}

// Actual half-receiver and final material/lighting products. These are not
// synthetic probe values; the capture-only terms use the production 345
// arithmetic with the already-existing exact upsample.
const receiverReadPipelines = new WeakMap();
async function readReceiverTexture(device, tex) {
  let map = receiverReadPipelines.get(device); if (!map) receiverReadPipelines.set(device, map = new Map());
  const fmt=tex.format, depth=fmt==="depth32float", uint=fmt==="rg32uint", half=fmt==="rgba16float";
  assert.ok(depth||uint||half||fmt==="rgba8unorm", `unexpected real receiver texture ${fmt}`);
  const words=uint||half?2:1;
  if(!map.has(fmt)) {
    const type=depth?"texture_depth_2d":uint?"texture_2d<u32>":"texture_2d<f32>";
    const write=depth?"out[i]=bitcast<u32>(v);":uint?"out[i*2u]=v.x;out[i*2u+1u]=v.y;":half?"out[i*2u]=pack2x16float(v.xy);out[i*2u+1u]=pack2x16float(v.zw);":"out[i]=pack4x8unorm(v);";
    map.set(fmt,await device.createComputePipelineAsync({layout:"auto",compute:{module:device.createShaderModule({code:`@group(0) @binding(0) var src:${type};@group(0) @binding(1) var<storage,read_write> out:array<u32>;@compute @workgroup_size(8,8) fn main(@builtin(global_invocation_id) p:vec3u){let d=textureDimensions(src);if(any(p.xy>=d)){return;}let i=p.y*d.x+p.x;let v=textureLoad(src,vec2i(p.xy),0);${write}}`})}}));
  }
  const pipe=map.get(fmt), size=tex.width*tex.height*words*4, b=device.createBuffer({size,usage:GPUBufferUsage.STORAGE|GPUBufferUsage.COPY_SRC});
  try {const enc=device.createCommandEncoder(),pass=enc.beginComputePass({label:"G2 actual receiver readback only"});pass.setPipeline(pipe);pass.setBindGroup(0,device.createBindGroup({layout:pipe.getBindGroupLayout(0),entries:[{binding:0,resource:tex.createView()},{binding:1,resource:{buffer:b}}]}));pass.dispatchWorkgroups(Math.ceil(tex.width/8),Math.ceil(tex.height/8));pass.end();device.queue.submit([enc.finish()]);return await readBufferU32(device,b,size);}finally{b.destroy();}
}
async function readActualReceiver(device,surface,exposure,frame) {
  const p=surface.lastProducts, a=p?.deferredLightingAudit, t=a?.lightingTerms;
  assert.ok(p?.deferredGbuf&&a?.halfGiDiff&&a?.halfGiMeta&&t?.buffer&&t?.extBuffer,"actual complete GI 372 and 345 term products required");
  assert.equal(t.width,WIDTH);assert.equal(t.height,HEIGHT);assert.equal(surface.currentFrameIndex,frame,"receiver readback same accepted frame");
  const [diff,meta,depth,rt0,rt1,rt2,terms,ext]=await Promise.all([readReceiverTexture(device,a.halfGiDiff),readReceiverTexture(device,a.halfGiMeta),readReceiverTexture(device,p.depth),readReceiverTexture(device,p.deferredGbuf.rt0),readReceiverTexture(device,p.deferredGbuf.rt1),readReceiverTexture(device,p.deferredGbuf.rt2),readBufferU32(device,t.buffer,t.buffer.size),readBufferU32(device,t.extBuffer,t.extBuffer.size)]);
  return {diff,meta,depth:new Float32Array(depth.buffer),rt0,rt1,rt2,terms,ext,exposure,frame,halfWidth:a.halfGiDiff.width,halfHeight:a.halfGiDiff.height,termsFrame:t.frame};
}
const termHalf=(u,k)=>decodeFloat16((u>>>(16*k))&65535);
const termRgb=(a,startHalf)=>[0,1,2].map(k=>termHalf(a[(startHalf+k)>>1],(startHalf+k)&1));
function actualReceiverD(raw,x,y,point,normal,invVP,viewMatrix,hdr) {
  const i=y*WIDTH+x, rt2=raw.rt2[i*2+1], flags=(rt2&255), expectedOct=(Math.round(normal[0]*127)+127)|((Math.round(normal[1]*127)+127)<<8);
  const actualPoint=unproject(invVP,(x+.5)/WIDTH,(y+.5)/HEIGHT,raw.depth[i]);
  const posErr=Math.hypot(...actualPoint.map((v,k)=>v-point[k]));
  const vdepth=p=>-(viewMatrix[2]*p[0]+viewMatrix[6]*p[1]+viewMatrix[10]*p[2]+viewMatrix[14]);
  const valid=(flags&1)!==0&&!(flags&(2|4|64|128))&&(rt2>>>25)===(raw.frame&127)&&((rt2>>>8)&65535)===expectedOct&&raw.depth[i]>0&&raw.depth[i]<=1&&posErr<=Math.max(.0005,Math.abs(vdepth(point))*.0001);
  const albedo=[0,1,2].map(k=>(((raw.rt0[i]>>>(8*k))&255)/255)**2);
  // Source diffuse .45 quantizes as sqrt RGB ±1 UNORM8 code incl. dither.
  const matValid=albedo.every(a=>Math.abs(Math.sqrt(a)-Math.sqrt(.45))<=1/255+1e-6)&&(raw.rt0[i]>>>24)===255&&(raw.rt1[i]&0xffffff)===0;
  const off=i*30, eoff=i*18, attributed=termHalf(raw.terms[i*15+7],1);
  const diffuse=termRgb(raw.terms,off+9).map(v=>v/raw.exposure), directTerms=[0,3,6,12,27].map(k=>termRgb(raw.terms,off+k)), envDiffuse=termRgb(raw.ext,eoff+6),indirectDiffuse=termRgb(raw.ext,eoff+9);
  const directMax=Math.max(...directTerms.flat().map(Math.abs))/raw.exposure;
  // A quantum follows the stored binary16 exponent, not a result-fitted
  // absolute tolerance. For a sum of independent packed terms, account for
  // each term's own rounding interval conservatively.
  const quantum=v=>Math.max(2**-24,2**(Math.floor(Math.log2(Math.max(Math.abs(v),2**-14)))-10));
  const partitionError=Math.max(...diffuse.map((v,c)=>Math.abs(v-(envDiffuse[c]+indirectDiffuse[c])/raw.exposure)));
  const partitionOK=diffuse.every((v,c)=>Math.abs(v*raw.exposure-envDiffuse[c]-indirectDiffuse[c])<=quantum(v*raw.exposure)+quantum(envDiffuse[c])+quantum(indirectDiffuse[c]));
  const total=termRgb(raw.terms,off+16).map(v=>v/raw.exposure);
  const closureError=Math.max(...total.map((v,c)=>Math.abs(v-hdr[c])));
  const closureOK=total.every((v,c)=>Math.abs(v-hdr[c])*raw.exposure<=Math.max(quantum(v*raw.exposure),quantum(hdr[c]*raw.exposure)));
  const hX=x>>1,hY=y>>1,h=hY*raw.halfWidth+hX,hv=termHalf(raw.diff[h*2+1],1),hDepth=termHalf(raw.meta[h*2+1],0), hNormal=raw.meta[h*2]&65535;
  const expectedHalfNormal=Math.round((normal[0]*.5+.5)*255)|(Math.round((normal[1]*.5+.5)*255)<<8);
  let samePlane=true,depthWitness=false;
  for(let j=0;j<4;j++){const px=hX*2+(j&1),py=hY*2+(j>>1),a=py*WIDTH+px,f=raw.rt2[a*2+1];if(!(raw.depth[a]>0&&((f>>>8)&65535)===expectedOct&&(f>>>25)===(raw.frame&127)&&(f&1))){samePlane=false;continue;}const q=unproject(invVP,(px+.5)/WIDTH,(py+.5)/HEIGHT,raw.depth[a]);if(Math.abs(q.reduce((v,c,k)=>v+(c-point[k])*normal[k],0))>Math.max(.0005,Math.abs(vdepth(q))*.0001))samePlane=false;if(Math.abs(vdepth(q)-hDepth)<=Math.max(.001,hDepth/1024))depthWitness=true;}
  // Actual half normal is UNORM8 oct; an odd midpoint can round to either neighbor.
  const normalWitness=Math.abs((hNormal&255)-(expectedHalfNormal&255))<=1&&Math.abs((hNormal>>>8)-(expectedHalfNormal>>>8))<=1;
  const halfSupported=samePlane&&depthWitness&&normalWitness&&hv>0;
  const halfD=termRgb(raw.diff,h*4).map(v=>v/raw.exposure);
  return {valid,matValid,attributed:attributed===1,halfSupported,posErr,directMax,partitionError,closureError,partitionOK,closureOK,halfD,termD:diffuse.map((v,c)=>v/albedo[c]),hdrD:hdr.map((v,c)=>v/albedo[c]),albedo,exposure:raw.exposure};
}

async function readProbeGridSh(device, screenRes) {
  const [sh0R, sh1R, metaR, env0R, env1R] = await Promise.all([
    readTexture2D(device, screenRes.outSh0, "rgba32uint"),
    readTexture2D(device, screenRes.outSh1, "rgba32uint"),
    readTexture2D(device, screenRes.outMeta, "rgba16float"),
    readTexture2D(device, screenRes.outEnvSh0, "rgba32uint"),
    readTexture2D(device, screenRes.outEnvSh1, "rgba32uint"),
  ]);
  return {
    width: sh0R.width,
    height: sh0R.height,
    sh0: new Uint32Array(sh0R.raw),
    sh1: new Uint32Array(sh1R.raw),
    meta: new Uint16Array(metaR.raw),
    row0: sh0R.bytesPerRow / 4,
    row1: sh1R.bytesPerRow / 4,
    rowM: metaR.bytesPerRow / 2,
    envWidth: env0R.width,
    envHeight: env0R.height,
    env0: new Uint32Array(env0R.raw),
    env1: new Uint32Array(env1R.raw),
    rowE0: env0R.bytesPerRow / 4,
    rowE1: env1R.bytesPerRow / 4,
  };
}

function sampleProbeGridD(grid, px, py, normal) {
  const tx = Math.max(0, Math.min(grid.width - 1, Math.floor((px * grid.width) / WIDTH)));
  const ty = Math.max(0, Math.min(grid.height - 1, Math.floor((py * grid.height) / HEIGHT)));
  const mAt = ty * grid.rowM + tx * 4;
  if (!(decodeFloat16(grid.meta[mAt + 3]) > 0 && decodeFloat16(grid.meta[mAt + 2]) > 0)) return null;
  const a0 = ty * grid.row0 + tx * 4;
  const a1 = ty * grid.row1 + tx * 4;
  const u16f = (w, hi) => decodeFloat16(hi ? (w >>> 16) & 0xffff : w & 0xffff);
  const local = [
    evalShChannel(u16f(grid.sh0[a0], 0), u16f(grid.sh0[a0], 1), u16f(grid.sh0[a0 + 1], 0), u16f(grid.sh0[a0 + 1], 1), normal[0], normal[1], normal[2]),
    evalShChannel(u16f(grid.sh0[a0 + 2], 0), u16f(grid.sh0[a0 + 2], 1), u16f(grid.sh0[a0 + 3], 0), u16f(grid.sh0[a0 + 3], 1), normal[0], normal[1], normal[2]),
    evalShChannel(u16f(grid.sh1[a1], 0), u16f(grid.sh1[a1], 1), u16f(grid.sh1[a1 + 1], 0), u16f(grid.sh1[a1 + 1], 1), normal[0], normal[1], normal[2]),
  ];
  // USGRF Pillar 2: outSh0/1 stores pure finite-distance MultiBounce L_local; outEnvSh0/1 stores 0-frame directional EnvDirect L_env.
  const ex = Math.max(0, Math.min(grid.envWidth - 1, Math.floor((px * grid.envWidth) / WIDTH)));
  const ey = Math.max(0, Math.min(grid.envHeight - 1, Math.floor((py * grid.envHeight) / HEIGHT)));
  const e0 = ey * grid.rowE0 + ex * 4;
  const e1 = ey * grid.rowE1 + ex * 4;
  const env = [
    evalShChannel(u16f(grid.env0[e0], 0), u16f(grid.env0[e0], 1), u16f(grid.env0[e0 + 1], 0), u16f(grid.env0[e0 + 1], 1), normal[0], normal[1], normal[2]),
    evalShChannel(u16f(grid.env0[e0 + 2], 0), u16f(grid.env0[e0 + 2], 1), u16f(grid.env0[e0 + 3], 0), u16f(grid.env0[e0 + 3], 1), normal[0], normal[1], normal[2]),
    evalShChannel(u16f(grid.env1[e1], 0), u16f(grid.env1[e1], 1), u16f(grid.env1[e1 + 1], 0), u16f(grid.env1[e1 + 1], 1), normal[0], normal[1], normal[2]),
  ];
  return [local[0] + env[0], local[1] + env[1], local[2] + env[2]];
}

async function readBufferU32(device, src, byteLength, offset=0) {
  const buf = device.createBuffer({
    size: byteLength,
    usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
  });
  const enc = device.createCommandEncoder();
  enc.copyBufferToBuffer(src, offset, buf, 0, byteLength);
  device.queue.submit([enc.finish()]);
  await buf.mapAsync(GPUMapMode.READ);
  const copy = new Uint32Array(buf.getMappedRange().slice(0));
  buf.unmap();
  buf.destroy();
  return copy;
}

// Independent raw exact atlas fixture: admitted child, current-only spill,
// intentional coarse omission and real sky are four different states.
export async function checkReceiverAtlasAddress(device) {
  const tex=(format,size)=>device.createTexture({format,size,usage:GPUTextureUsage.TEXTURE_BINDING|GPUTextureUsage.COPY_DST});
  const a=tex("rgba32uint",[4,2]),b=tex("rgba32uint",[4,1]),m=tex("rgba16float",[4,1]);
  const out=device.createBuffer({size:8*8*4,usage:GPUBufferUsage.STORAGE|GPUBufferUsage.COPY_SRC});
  try {
    const dir=(1<<17)|(2<<19)|(3<<21)|(7<<26);
    const sh0=new Uint32Array(4*2*4);sh0[0]=dir;sh0[4]=11;sh0[8]=22;sh0[12]=33;
    const sh1=new Uint32Array(4*4);sh1[0]=101;sh1[4]=202;sh1[8]=303;
    const guide=new Uint16Array(4*4);for(let i=0;i<3;i++)guide.set([0,0,encodeFloat16(2),encodeFloat16(1)],i*4);
    device.queue.writeTexture({texture:a},sh0,{bytesPerRow:64},[4,2]);device.queue.writeTexture({texture:b},sh1,{bytesPerRow:64},[4,1]);device.queue.writeTexture({texture:m},guide,{bytesPerRow:32},[4,1]);
    const code=GI_RECEIVER_ATLAS_ADDRESS_WGSL+`
@group(0) @binding(0) var a:texture_2d<u32>; @group(0) @binding(1) var b:texture_2d<u32>; @group(0) @binding(2) var m:texture_2d<f32>; @group(0) @binding(3) var<storage,read_write> o:array<u32>;
@compute @workgroup_size(8) fn main(@builtin(global_invocation_id) id:vec3u){let at=vec2u(id.x%4u,id.x/4u);let ad=gi_receiver_address(a,m,vec2u(4,2),vec2i(at));let sp=gi_receiver_spill_info(a,m,vec2u(4,2),at);let u=gi_receiver_load_sh0(a,m,vec2u(4,2),vec2i(at));let v=gi_receiver_load_sh1(a,b,m,vec2u(4,2),vec2i(at));let g=gi_receiver_load_meta(a,m,vec2u(4,2),vec2i(at));let i=id.x*8u;o[i]=ad.x;o[i+1u]=ad.y;o[i+2u]=sp.x;o[i+3u]=sp.y;o[i+4u]=u.x;o[i+5u]=v.x;o[i+6u]=bitcast<u32>(g.z);o[i+7u]=bitcast<u32>(g.w);}`;
    const pipe=await device.createComputePipelineAsync({layout:"auto",compute:{module:device.createShaderModule({code}),entryPoint:"main"}});
    const e=device.createCommandEncoder(),pass=e.beginComputePass();pass.setPipeline(pipe);pass.setBindGroup(0,device.createBindGroup({layout:pipe.getBindGroupLayout(0),entries:[{binding:0,resource:a.createView()},{binding:1,resource:b.createView()},{binding:2,resource:m.createView()},{binding:3,resource:{buffer:out}}]}));pass.dispatchWorkgroups(1);pass.end();device.queue.submit([e.finish()]);
    const raw=await readBufferU32(device,out,8*8*4),f=new Float32Array(raw.buffer),rows=Array.from({length:8},(_,i)=>({status:raw[i*8],address:raw[i*8+1],spill:raw[i*8+2],owner:raw[i*8+3],sh0:raw[i*8+4],sh1:raw[i*8+5],depth:f[i*8+6],guide:f[i*8+7]}));
    assert.deepEqual(rows.map(x=>x.status),[1,1,1,0,2,3,0,0]);
    assert.deepEqual(rows.slice(0,3).map(x=>[x.sh0,x.sh1]),[[11,101],[33,303],[22,202]]);
    assert.deepEqual([rows[4].spill,rows[4].owner,rows[4].guide],[1,7,-2]);
    assert.equal(rows[3].guide,-1);assert.equal(rows[5].depth,0);
    return rows;
  } finally {a.destroy();b.destroy();m.destroy();out.destroy();}
}

/** One actual live-cache snapshot, after the existing qualified warm/fence.
 * Read all key/life words and Plane1 identities in one copy command; a
 * checksum collision is legal, a repeated full 128-bit live identity is not.
 * CLAIMING is intentionally unreadable by consumers and reported separately.
 */
async function auditLiveSurfaceCacheIdentity(device,renderer,scene){
  const world=renderer.globalIlluminationOracleWorldState(scene),resources=world?.surfaceCache?.lookupResources;
  assert.ok(world?.generation&&resources,"actual source cache identity owner");
  const capacity=GI_SURFACE_CACHE_CAPACITY,wordBytes=capacity*4,identityBytes=wordBytes*GI_SURFACE_CACHE_IDENTITY_WORDS,plane1Offset=identityBytes;
  const staging=device.createBuffer({size:2*wordBytes+identityBytes,usage:GPUBufferUsage.COPY_DST|GPUBufferUsage.MAP_READ});
  try{
    assert.ok(resources.keys.size>=wordBytes&&resources.life.size>=wordBytes&&resources.geometry.size>=plane1Offset+identityBytes);
    const encoder=device.createCommandEncoder({label:"R5 one actual full live hash identity snapshot"});
    encoder.copyBufferToBuffer(resources.keys,0,staging,0,wordBytes);
    encoder.copyBufferToBuffer(resources.life,0,staging,wordBytes,wordBytes);
    encoder.copyBufferToBuffer(resources.geometry,plane1Offset,staging,2*wordBytes,identityBytes);
    device.queue.submit([encoder.finish()]);await staging.mapAsync(GPUMapMode.READ);
    const words=new Uint32Array(staging.getMappedRange()),keys=words.subarray(0,capacity),life=words.subarray(capacity,2*capacity),identities=words.subarray(2*capacity);
    const byIdentity=new Map(),byChecksum=new Map(),duplicates=[],checksumCollisions=[],claimingExamples=[];
    const counts={empty:0,tombstone:0,claiming:0,live:0,liveStates:[0,0,0,0],claimingStates:[0,0,0,0]};
    for(let slot=0;slot<capacity;slot++){
      const checksum=keys[slot],state=(life[slot]>>>16)&3;
      if(checksum===GI_SURFACE_CACHE_KEY_EMPTY){counts.empty++;continue;}
      if(checksum===GI_SURFACE_CACHE_KEY_TOMBSTONE){counts.tombstone++;continue;}
      const full=Array.from(identities.subarray(slot*GI_SURFACE_CACHE_IDENTITY_WORDS,(slot+1)*GI_SURFACE_CACHE_IDENTITY_WORDS));
      const record={slot,checksum,identity:full,life:life[slot],state};
      if(checksum===GI_SURFACE_CACHE_KEY_CLAIMING){counts.claiming++;counts.claimingStates[state]++;if(claimingExamples.length<16)claimingExamples.push(record);continue;}
      counts.live++;counts.liveStates[state]++;
      const id=full.join(":"),prior=byIdentity.get(id);if(prior!==undefined)duplicates.push({first:prior,second:record});else byIdentity.set(id,record);
      let group=byChecksum.get(checksum);if(group===undefined){group=new Map();byChecksum.set(checksum,group);}
      if(!group.has(id))group.set(id,record);
    }
    for(const [checksum,group] of byChecksum)if(group.size>1)checksumCollisions.push({checksum,distinctIdentities:[...group.values()]});
    const result={frame:renderer.frame_count,leaseGeneration:world.generation.serial,capacity,plane1Offset,counts,distinctLiveIdentities:byIdentity.size,distinctLiveChecksums:byChecksum.size,duplicates,checksumCollisions,claimingExamples};
    console.log("R5_ACTUAL_LIVE_CACHE_IDENTITY="+JSON.stringify(result));
    assert.equal(counts.empty+counts.tombstone+counts.claiming+counts.live,capacity,"physical key partition");
    assert.ok(counts.live>0&&counts.liveStates[2]>0,"actual ready live-cache population required");
    assert.equal(duplicates.length,0,"duplicate actual live full identity; raw collision evidence emitted");
    return result;
  }finally{if(staging.mapState==="mapped")staging.unmap();staging.destroy();}
}

export async function runGiScreenProbeGpu() {
  const canvas = new OffscreenCanvas(WIDTH, HEIGHT);
  const context = canvas.getContext("webgpu");
  const geometry = new BoxGeometry();
  const renderer = new Renderer({
    autoExposure: false,
    fixedExposure: 1,
    ambientOcclusion: { enabled: false },
    imageTextureKernels: await evaluationImageKernels(),
    globalIllumination: { enabled: true, profile: "performance", contactOcclusion: 0 },
  });
  const errors = [];
  const scene = new Scene();
  let auditDevice,auditModule;const auditModules=[];
  const oldScreenEncode=GiScreenProbes.prototype.encode;let actualScreenParams=null;
  GiScreenProbes.prototype.encode=function(command,input){const ok=oldScreenEncode.call(this,command,input);if(ok)actualScreenParams=new Uint32Array(this.paramsData.slice(0));return ok;};
  try {
    await renderer.initialize({ context });
    renderer.fsr3_enabled = false;
    renderer.temporal_jitter_enabled = false;
    renderer.bloom_enabled = false;
    renderer.resize(WIDTH, HEIGHT);
    renderer.devtools.setMode("off");
    setLightingTermsCapture(true);
    const device = renderer.device;
    // Select the SAME production generator with its compile-time audit-only
    // receipt. Other modules and default production shaders are untouched.
    auditDevice=device;auditModule=device.createShaderModule;
    device.createShaderModule=function(desc){
      if(desc.code.includes("fn gi_screen_probe_world_trace_cwbvh8(")){
        const replay=desc.code.includes("fn replay_begin(")?desc.code.includes("var<uniform> replay_count") : null;
        assert.equal(desc.code,giScreenProbeWorldTraceCwbvh8Wgsl(replay),"verified actual production generator before audit");
        auditModules.push({label:desc.label,replay});
        return auditModule.call(this,{...desc,code:giScreenProbeWorldTraceCwbvh8Wgsl(replay,true)});
      }
      return auditModule.call(this,desc);
    };
    device.addEventListener("uncapturederror", (event) => errors.push(event.error.message));
    const litHistoryFootprint = await checkLitHistoryFootprint(device);

    scene.lights.environment = constantEnvironment(SKY);
    scene.physical_environment.setSource("authored");
    scene.physical_environment.setSolarEnabled(true);
    scene.physical_environment.setSun(SUN_DIR, SUN_IRRADIANCE);

    const galleryMeshes=[];
    for (const [size, center, albedo] of GALLERY_BOXES) {
      const min = [0, 1, 2].map((a) => center[a] - size[a] / 2);
      const max = [0, 1, 2].map((a) => center[a] + size[a] / 2);
      const mesh=boxMesh(geometry,matteNoSpec(albedo),min,max);scene.add(mesh);galleryMeshes.push(mesh);
    }
    await renderer.prepare(scene);

    const camera = new PerspectiveCamera();
    camera.aspect = WIDTH / HEIGHT;
    camera.fovDegrees = 60;
    camera.near = 0.03;
    camera.far = 200;
    camera.position.set(1.2, 1.35, 0.25);
    camera.lookAt({ x: -2.0, y: 1.15, z: 0.0 });
    camera.update();

    const frame = async () => {
      const before = renderer.frame_count;
      for (let i = 0; i < 4000 && renderer.frame_count === before; i++) {
        if (renderer.deviceLost || errors.length) {
          throw new Error(`frame failed: ${errors.join("\n")}`);
        }
        renderer.render(scene, camera, 1 / 60);
        if (renderer.frame_count === before) {
          await new Promise((resolve) => setTimeout(resolve, 2));
        }
      }
      assert.ok(renderer.frame_count > before, "frame failed to advance");
    };

    const started = performance.now();
    let giState = null;
    for (;;) {
      await frame();
      giState = renderer.globalIlluminationEvidence(scene);
      if (giState?.worldReady && giState.screens >= 1 && giState.screenBytes > 0) {
        break;
      }
      if (performance.now() - started > 120_000) {
        throw new Error(`GI screen probes never became live: ${JSON.stringify(giState)}`);
      }
    }
    // Settle surface cache + temporal probe history.
    for (let i = 0; i < 120; i++) {
      await frame();
    }
    await device.queue.onSubmittedWorkDone();

    giState = renderer.globalIlluminationEvidence(scene);
    assert.ok(giState !== null && giState.worldReady && giState.screens >= 1 && giState.screenBytes > 0);
    const liveCacheIdentity=await auditLiveSurfaceCacheIdentity(device,renderer,scene);

    // Capture NativeSurface/HDR via test-side surface.encode / encodeDeferredResolve tap.
    const viewState = [...renderer.viewStates.values()][0];
    const surface = viewState.surface;
    const origEncode = surface.encode.bind(surface);
    const origResolve = surface.encodeDeferredResolve.bind(surface);
    const bytesPerRow = Math.ceil((WIDTH * 8) / 256) * 256;
    let capturePending = null;
    let lastCaptureExposure=1,lastCaptureFrame=-1;
    const captureAfter = (encoder, state) => {
      if (capturePending !== null && state?.hdr) {
        const hdrStaging = device.createBuffer({
          size: bytesPerRow * HEIGHT,
          usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
        });
        const expStaging = device.createBuffer({
          size: 16,
          usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
        });
        encoder.copyTextureToBuffer({ texture: state.hdr }, { buffer: hdrStaging, bytesPerRow }, [WIDTH, HEIGHT]);
        encoder.copyBufferToBuffer(state.preExposure, 0, expStaging, 0, 16);
        capturePending({ hdrStaging, expStaging });
        capturePending = null;
      }
    };
    surface.encode = (encoder) => {
      const state = surface.preparedState;
      origEncode(encoder);
      captureAfter(encoder, state);
    };
    surface.encodeDeferredResolve = (encoder, resolve) => {
      const state = surface.preparedState;
      origResolve(encoder, resolve);
      captureAfter(encoder, state);
    };

    const captureHdrLinear = async () => {
      let captured = null;
      capturePending = (v) => { captured = v; };
      await frame();
      await device.queue.onSubmittedWorkDone();
      assert.ok(captured !== null, "failed to capture NativeSurface/HDR");
      await captured.hdrStaging.mapAsync(GPUMapMode.READ);
      await captured.expStaging.mapAsync(GPUMapMode.READ);
      const preExposure = Math.max(1e-6, new Float32Array(captured.expStaging.getMappedRange().slice(0))[0] || 1);
      lastCaptureExposure=preExposure;lastCaptureFrame=surface.currentFrameIndex;
      const halves = new Uint16Array(captured.hdrStaging.getMappedRange().slice(0));
      captured.hdrStaging.unmap();
      captured.expStaging.unmap();
      captured.hdrStaging.destroy();
      captured.expStaging.destroy();
      const rowHalves = bytesPerRow / 2;
      const out = new Float32Array(WIDTH * HEIGHT * 3);
      for (let y = 0; y < HEIGHT; y++) {
        for (let x = 0; x < WIDTH; x++) {
          const at = y * rowHalves + x * 4;
          const k = (y * WIDTH + x) * 3;
          out[k] = decodeFloat16(halves[at]) / preExposure;
          out[k + 1] = decodeFloat16(halves[at + 1]) / preExposure;
          out[k + 2] = decodeFloat16(halves[at + 2]) / preExposure;
        }
      }
      return out;
    };

    // 1. Check ray classification breakdown (screen hits, offscreen/escape, thicknessFail/towardCameraReject).
    const missReasons = { offscreen: 0, thicknessFail: 0, towardCamera: 0 };
    const rawReasons={},finalReasons={},partition=[];
    const worldCalls={total:0,cached:0,histogram:{},byRaw:{},byFinal:{},phaseMask:{}};
    const candidatePaid={};
    let totalScreenHits = 0;
    let totalMisses = 0;
    let readyHits = 0;
    let skyHits = 0;
    const screenRes = renderer.globalIlluminationOracleWorldState(scene).screenProbes.oracleViewResources();
    assert.ok(screenRes !== null, "screenProbes oracle resources must exist");
    for (let i = 0; i < 8; i++) {
      await frame();
      await device.queue.onSubmittedWorkDone();
      const cnt = await readBufferU32(device, screenRes.counters, 16);
      const missCount = cnt[0], hitCount = cnt[1];
      assert.ok(missCount+hitCount<=screenRes.maxRays,"actual compact queue bounds");
      const dirs=await readBufferU32(device,screenRes.rayDirs,screenRes.maxRays*4);
      assert.ok(actualScreenParams,"same-frame producer params");
      const [gw,gh,spp,probeFrame]=[actualScreenParams[2],actualScreenParams[3],actualScreenParams[5],actualScreenParams[6]];
      const checkerboard=(actualScreenParams[15]&2)!==0;
      assert.deepEqual([gw,gh,spp],[screenRes.gridW,screenRes.gridH,screenRes.spp]);
      assert.equal(dirs.length,gw*gh*spp,"allocated grid identity");
      const activeIds=new Set();for(let y=0;y<gh;y++)for(let x=0;x<gw;x++)if(!checkerboard||((x^y^probeFrame)&1)===0)for(let r=0;r<spp;r++)activeIds.add((y*gw+x)*spp+r);
      let valid=0;for(const id of activeIds)valid+=Number((dirs[id]&64)!==0);
      assert.equal(valid,missCount+hitCount,"issued = invalid + accepted + world, excluding not-issued checkerboard lanes");
      const rayIds=new Set();
      partition.push({frame:renderer.frame_count,probeFrame,grid:[gw,gh],spp,checkerboard,issued:activeIds.size,notIssued:dirs.length-activeIds.size,invalid:activeIds.size-valid,accepted:hitCount,world:missCount});
      totalMisses += missCount;
      totalScreenHits += hitCount;
      if (missCount > 0) {
        const enqueued=new Map();
        const missData = await readBufferU32(device, screenRes.missQueue, missCount * 32);
        for (let m = 0; m < missCount; m++) {
          const rayId=missData[m*8+3];assert.ok(activeIds.has(rayId)&&(dirs[rayId]&64)!==0&&!rayIds.has(rayId),"unique valid world ray");rayIds.add(rayId);
          const reason=decodeGiScreenMiss(missData[m*8+7]);
          enqueued.set(rayId,Array.from(missData.slice(m*8,m*8+8)));
          assert.ok(reason.final>0&&reason.final<=GI_SCREEN_REASON.rangeEnd&&reason.selfAdvance<=reason.steps&&reason.steps<=24);
          if(reason.raw===0)assert.ok(reason.final===GI_SCREEN_REASON.grazing||reason.final===GI_SCREEN_REASON.dynamic);else assert.equal(reason.raw,reason.final);
          rawReasons[reason.raw]=(rawReasons[reason.raw]??0)+1;finalReasons[reason.final]=(finalReasons[reason.final]??0)+1;
          if ([GI_SCREEN_REASON.offscreen,GI_SCREEN_REASON.invalidProjection,GI_SCREEN_REASON.budget,GI_SCREEN_REASON.nearClip,GI_SCREEN_REASON.rangeEnd].includes(reason.final)) missReasons.offscreen++;
          else if ([GI_SCREEN_REASON.thicknessNear,GI_SCREEN_REASON.thicknessFar,GI_SCREEN_REASON.selfExit,GI_SCREEN_REASON.noSurface].includes(reason.final)) missReasons.thicknessFail++;
          else if (reason.final===GI_SCREEN_REASON.toward) missReasons.towardCamera++;
        }
        assert.ok(auditModules.length>0,"actual production world-trace audit pipeline required");
        const sorted=await readBufferU32(device,screenRes.sortedMissQueue,missCount*32);
        const hits=await readBufferU32(device,screenRes.cwbvhHits,missCount*32);
        const consumed=new Set();
        for(let m=0;m<missCount;m++){
          const at=m*8,id=sorted[at+3];const original=enqueued.get(id);
          assert.ok(original&&!consumed.has(id),"sorted world consumption ray ID exactly once");consumed.add(id);
          assert.deepEqual(Array.from(sorted.slice(at,at+8)),original,"same-frame direction/origin/reason identity after sorting");
          const r=decodeGiScreenMiss(original[7]),a=decodeGiWorldTraversalAudit(hits[at]);
          assert.ok(a.calls>0&&a.calls<31&&a.cached<15&&(a.reasons&1)!==0,"actual inline call receipt (no saturation)");
          worldCalls.total+=a.calls;worldCalls.cached+=a.cached;
          worldCalls.histogram[a.calls]=(worldCalls.histogram[a.calls]??0)+1;
          worldCalls.byRaw[r.raw]=(worldCalls.byRaw[r.raw]??0)+a.calls;worldCalls.byFinal[r.final]=(worldCalls.byFinal[r.final]??0)+a.calls;
          worldCalls.phaseMask[a.reasons]=(worldCalls.phaseMask[a.reasons]??0)+1;
          if([GI_SCREEN_REASON.budget,GI_SCREEN_REASON.thicknessFar,GI_SCREEN_REASON.toward].includes(r.raw)){
            const c=candidatePaid[r.raw]??={rays:0,baselineScreenSteps:0,baselineInlineCalls:0,minimumAdditionalScreenSteps:0,examples:[]};
            c.rays++;c.baselineScreenSteps+=r.steps;c.baselineInlineCalls+=a.calls;c.minimumAdditionalScreenSteps++;
            if(c.examples.length<8)c.examples.push({frame:renderer.frame_count,rayBufIdx:id,originBits:original.slice(0,3),directionBits:original.slice(4,7),raw:r.raw,final:r.final,steps:r.steps});
          }
        }
        assert.equal(consumed.size,enqueued.size,"enqueue -> actual world consume bijection");
      }
      if(hitCount){
        const hitData=await readBufferU32(device,screenRes.hitQueue,hitCount*32,(screenRes.maxRays-hitCount)*32);
        for(let m=0;m<hitCount;m++){const id=hitData[m*8+3];assert.ok(activeIds.has(id)&&(dirs[id]&64)!==0&&!rayIds.has(id),"unique valid screen ray");rayIds.add(id);}
      }
      assert.equal(rayIds.size,valid,"all valid actual issued rays represented once");
      assert.equal(Object.values(finalReasons).reduce((a,b)=>a+b,0),totalMisses,"every world ray has exactly one final cause");
      const samples = await readBufferU32(device, screenRes.raySamples, screenRes.maxRays * GI_SCREEN_PROBE_RAY_SAMPLE_BYTES);
      for (let r = 0; r < screenRes.maxRays; r++) {
        const dist = decodeFloat16((samples[r * 2 + 1] >>> 16) & 0xffff);
        if (dist >= GI_OCT_DIST_SKY_THRESHOLD) skyHits++;
        else if (dist >= 0) readyHits++;
      }
    }
    assert.equal(Object.values(worldCalls.histogram).reduce((a,b)=>a+b,0),totalMisses);
    assert.equal(Object.entries(worldCalls.histogram).reduce((a,[k,v])=>a+Number(k)*v,0),worldCalls.total);
    // The fixed gallery is an unbiased denominator receipt, not a
    // guaranteed near-grazing fixture. A separate physically constructed
    // actual ray/plane control establishes positive finalReason=grazing.
    console.log("R501_GALLERY_ACTUAL="+JSON.stringify({rawReasons,finalReasons,partition,worldCalls,candidatePaid,auditModules}));
    assert.ok(totalScreenHits > 0, `expected screen hits > 0, got ${totalScreenHits}`);
    assert.ok(missReasons.offscreen > 0, `expected offscreen/escape SDF misses > 0, got ${JSON.stringify(missReasons)}`);
    assert.ok(
      missReasons.thicknessFail + missReasons.towardCamera > 0,
      `expected thickness-fail / toward-camera SDF handoffs > 0, got ${JSON.stringify(missReasons)}`
    );
    assert.ok(readyHits > 0 && skyHits > 0, `expected resolved surface (${readyHits}) & sky (${skyHits}) samples`);

    // 2. Capture settled GI-on probe SH-L1 + NativeSurface/HDR across 8 frames, then GI-off NativeSurface/HDR.
    const hdrAcc = new Float64Array(WIDTH * HEIGHT * 3);
    const probeGrids = [], actualReceiverFrames=[], hdrFrames=[];
    for (let i = 0; i < 8; i++) {
      const hdr = await captureHdrLinear();
      for (let j = 0; j < hdr.length; j++) hdrAcc[j] += hdr[j];
      probeGrids.push(await readProbeGridSh(device, screenRes));
      actualReceiverFrames.push(await readActualReceiver(device,surface,lastCaptureExposure,lastCaptureFrame));hdrFrames.push(hdr);
    }
    const hdrOn = new Float32Array(hdrAcc.length);
    for (let j = 0; j < hdrAcc.length; j++) hdrOn[j] = hdrAcc[j] / 8;

    setLightingTermsCapture(false);
    renderer.setGlobalIlluminationSettings({ enabled: false, profile: "performance", contactOcclusion: 0 });
    for (let i = 0; i < 6; i++) await frame();
    const hdrOff = await captureHdrLinear();

    // Recover analytic hit ROIs (shadowed back wall & shaded floor under roof).
    const cpuBoxes = GALLERY_BOXES.map(([size, center, albedo]) => giB1Box(size, center, albedo));
    const invVP = invertMat4(viewState.camera.viewProjectionMatrix);
    const eye = [camera.position.x, camera.position.y, camera.position.z];

    const backWallPts = [];
    const backWallD = [];
    const backWallOn = [];
    const backWallOff = [];
    const shadedFloorPts = [];
    const shadedFloorD = [];
    const shadedFloorOn = [];
    const shadedFloorOff = [];
    const backWallActual=[],shadedFloorActual=[];

    for (let y = 10; y < HEIGHT - 10; y += 4) {
      for (let x = 10; x < WIDTH - 10; x += 4) {
        const farP = unproject(invVP, (x + 0.5) / WIDTH, (y + 0.5) / HEIGHT, 0.001);
        const rawDir = [farP[0] - eye[0], farP[1] - eye[1], farP[2] - eye[2]];
        const len = Math.hypot(...rawDir);
        const dir = rawDir.map((v) => v / len);
        let best = null;
        for (let b = 0; b < cpuBoxes.length; b++) {
          const hit = intersectBox(cpuBoxes[b], eye, dir);
          if (hit && (!best || hit.t < best.hit.t)) best = { idx: b, hit };
        }
        if (!best) continue;
        const p = [0, 1, 2].map((a) => eye[a] + dir[a] * best.hit.t);
        const k = (y * WIDTH + x) * 3;
        const onRgb = [hdrOn[k], hdrOn[k + 1], hdrOn[k + 2]];
        const offRgb = [hdrOff[k], hdrOff[k + 1], hdrOff[k + 2]];
        // Check sun occlusion cleanly for shadowed interior ROIs:
        const inShadow = cpuBoxes.some((b) => intersectBox(b, p.map((v, a) => v + best.hit.n[a] * 1e-3), SUN_DIR) !== null);
        if (!inShadow) continue;
        const pAcc = [0, 0, 0];
        let pCnt = 0;
        for (const g of probeGrids) {
          const dVal = sampleProbeGridD(g, x, y, best.hit.n);
          if (dVal) {
            pAcc[0] += dVal[0]; pAcc[1] += dVal[1]; pAcc[2] += dVal[2];
            pCnt++;
          }
        }
        if (pCnt === 0) continue;
        const probeDRgb = [pAcc[0] / pCnt, pAcc[1] / pCnt, pAcc[2] / pCnt];
        const actual=()=>actualReceiverFrames.map((r,j)=>actualReceiverD(r,x,y,p,best.hit.n,invVP,camera.viewMatrix,[hdrFrames[j][k],hdrFrames[j][k+1],hdrFrames[j][k+2]]));
        if (best.idx === 1 && p[1] > 0.35 && p[1] < 2.2 && Math.abs(p[2]) < 1.8) {
          backWallPts.push({ position: p, normal: best.hit.n, px: x, py: y });
          backWallD.push(probeDRgb);backWallActual.push(...actual());
          backWallOn.push(onRgb);
          backWallOff.push(offRgb);
        } else if (best.idx === 0 && p[0] > -1.7 && p[0] < -0.3 && Math.abs(p[2]) < 1.8) {
          shadedFloorPts.push({ position: p, normal: best.hit.n });
          shadedFloorD.push(probeDRgb);shadedFloorActual.push(...actual());
          shadedFloorOn.push(onRgb);
          shadedFloorOff.push(offRgb);
        }
      }
    }

    assert.ok(backWallPts.length >= 25 && shadedFloorPts.length >= 25,
      `insufficient shadowed ROI samples: wall=${backWallPts.length}, floor=${shadedFloorPts.length}`);

    const meanRgb = (arr) => [0, 1, 2].map((c) => arr.reduce((s, r) => s + r[c], 0) / arr.length);
    const evaluateRoi = (name, pts, dVals, onVals, offVals, actual, seed) => {
      // Sample up to 64 evenly spaced points for CPU path tracer
      const step = Math.max(1, Math.floor(pts.length / 64));
      const sampled = pts.filter((_, i) => i % step === 0);
      const cpu = giB1BounceReference(cpuBoxes, sampled, { sky: SKY, sun: { direction: SUN_DIR, irradiance: SUN_IRRADIANCE } }, 256, seed);
      const singleD = meanRgb(cpu.map((r) => r.single));
      const multiD = meanRgb(cpu.map((r) => r.multi));
      // Old nearest SH diagnostic remains visible (including prior RED). The
      // physical gate uses actual 372 receiver + actual 345 upsample/material
      // terms, because modern shaders no longer use that nearest Geomerics path.
      const probeD = meanRgb(dVals), giOffLum=luminance(meanRgb(offVals)),giOnLum=luminance(meanRgb(onVals));
      const dLum=luminance(meanRgb(actual.map(a=>a.termD))),hdrD=luminance(meanRgb(actual.map(a=>a.hdrD))),halfD=luminance(meanRgb(actual.map(a=>a.halfD))),legacyNearest=luminance(probeD);
      const sLum=luminance(singleD),mLum=luminance(multiD),bracket=v=>v>=sLum*.85&&v<=mLum*1.15;
      // Independent identity and zero-light qualification: no output-based ROI
      // exclusions; uncovered or wrong receiver is RED, never omitted. Term
      // sums are two half-storage quantities, so allow their actual codec error.
      const qa={samples:actual.length,valid:actual.filter(a=>a.valid).length,material:actual.filter(a=>a.matValid).length,attributed:actual.filter(a=>a.attributed).length,halfSupported:actual.filter(a=>a.halfSupported).length,maxDirect:Math.max(...actual.map(a=>a.directMax)),maxClosureError:Math.max(...actual.map(a=>a.closureError)),maxPartitionError:Math.max(...actual.map(a=>a.partitionError)),partitionQualified:actual.filter(a=>a.partitionOK).length,closureQualified:actual.filter(a=>a.closureOK).length,minExposure:Math.min(...actual.map(a=>a.exposure)),maxExposure:Math.max(...actual.map(a=>a.exposure))};
      const inBracket=bracket(dLum)&&bracket(hdrD)&&bracket(halfD)&&qa.samples===pts.length*8&&qa.valid===qa.samples&&qa.material===qa.samples&&qa.attributed===qa.samples&&qa.halfSupported===qa.samples&&qa.maxDirect===0&&qa.closureQualified===qa.samples&&qa.partitionQualified===qa.samples;
      const darkerThanGiOff = giOnLum > 0 && giOnLum < giOffLum;
      return {
        name,
        samples: pts.length,
        gpuDLum: Number(dLum.toFixed(4)),
        hdrDerivedDLum:hdrD,halfReceiverDLum:halfD,legacyNearestDLum:legacyNearest,legacyNearestInBracket:bracket(legacyNearest),qualification:qa,
        singleDLum: Number(sLum.toFixed(4)),
        multiDLum: Number(mLum.toFixed(4)),
        giOnHdrLum: Number(giOnLum.toFixed(4)),
        giOffHdrLum: Number(giOffLum.toFixed(4)),
        inBracket,
        darkerThanGiOff,
      };
    };

    const wallReport = evaluateRoi("back-wall", backWallPts, backWallD, backWallOn, backWallOff, backWallActual, 17);
    const floorReport = evaluateRoi("shaded-floor", shadedFloorPts, shadedFloorD, shadedFloorOn, shadedFloorOff, shadedFloorActual, 31);
    console.log("R5_ACTUAL_CONSUMED_D="+JSON.stringify({wallReport,floorReport}));
    assert.ok(wallReport.inBracket, `back-wall HDR D out of bracket: ${JSON.stringify(wallReport)}`);
    assert.ok(floorReport.inBracket, `shaded-floor HDR D out of bracket: ${JSON.stringify(floorReport)}`);
    assert.ok(wallReport.darkerThanGiOff, `back-wall must be darker than GI-off IBL: ${JSON.stringify(wallReport)}`);
    assert.ok(floorReport.darkerThanGiOff, `shaded-floor must be darker than GI-off IBL: ${JSON.stringify(floorReport)}`);

    // 3. Re-enable GI cleanly to verify toggle recovery + zero leak.
    renderer.setGlobalIlluminationSettings({ enabled: true, profile: "performance", contactOcclusion: 0 });
    for (let i = 0; i < 120; i++) {
      await frame();
      const g = renderer.globalIlluminationEvidence(scene);
      if (g?.worldReady && g.screens >= 1) break;
    }
    const afterToggle = renderer.globalIlluminationEvidence(scene);
    assert.ok(afterToggle !== null && afterToggle.screens >= 1, "GI screen probes must recover after toggle");
    const historyRetirement = await checkProbeHistoryRetirement(device);
    const edgeSampling = await checkProbeEdgeSampling(device, renderer, scene,
      { width: screenRes.gridW, height: screenRes.gridH }, backWallPts[Math.floor(backWallPts.length / 2)],
      camera.viewMatrix, captureHdrLinear);
    // After the fixed reference ROI checks, move the actual large forward
    // back wall through real successive scene transforms; no injected mask.
    // Raw hit + final dynamic is distinct from the static grazing fixture.
    const dynamicControl=[];const wall=galleryMeshes[1];const originalWall=Array.from(wall.worldMatrix);
    for(let f=0;f<12;f++){
      const moving=[...originalWall];moving[12]+=.04*(f+1);wall.setWorldMatrix(moving);await frame();
      const resources=renderer.globalIlluminationOracleWorldState(scene).screenProbes.oracleViewResources();
      if(!resources)continue;
      const cnt=await readBufferU32(device,resources.counters,16);if(!cnt[0])continue;
      const miss=await readBufferU32(device,resources.missQueue,cnt[0]*32),floats=new Float32Array(miss.buffer);let dynamic=0,forwardDynamic=0,grazing=0;const examples=[];
      for(let i=0;i<cnt[0];i++){const at=i*8,r=decodeGiScreenMiss(miss[at+7]);if(r.raw===0&&r.final===GI_SCREEN_REASON.dynamic){dynamic++;const z=camera.viewMatrix[2]*floats[at+4]+camera.viewMatrix[6]*floats[at+5]+camera.viewMatrix[10]*floats[at+6];if(z<0){forwardDynamic++;if(examples.length<8)examples.push({rayBufIdx:miss[at+3],raw:r.raw,final:r.final,steps:r.steps,viewDirectionZ:z});}}else if(r.raw===0&&r.final===GI_SCREEN_REASON.grazing)grazing++;}
      dynamicControl.push({frame:renderer.frame_count,probeFrame:actualScreenParams?.[6],grid:[resources.gridW,resources.gridH],spp:resources.spp,world:cnt[0],dynamic,forwardDynamic,grazing,examples});
    }
    assert.ok(dynamicControl.some(r=>r.forwardDynamic>0),"actual forward dynamic raw-hit rejection must be positive: "+JSON.stringify(dynamicControl));
    assert.equal(errors.length, 0, `unexpected GPU errors: ${errors.join("\n")}`);

    return {
      passed: true,
      worldReady: giState.worldReady,
      screens: giState.screens,
      screenBytes: giState.screenBytes,
      rayClassification: {
        screenHits: totalScreenHits,
        totalMisses,
        missReasons, rawReasons, finalReasons, partition, worldCalls, candidatePaid, dynamicControl, auditModules,
        resolvedSurfaceSamples: readyHits,
        skySamples: skyHits,
      },
      rois: [wallReport, floorReport],
      litHistoryFootprint,
      liveCacheIdentity,
      historyRetirement,
      edgeSampling,
    };
  } finally {
    setLightingTermsCapture(false);
    GiScreenProbes.prototype.encode=oldScreenEncode;
    if(auditDevice&&auditModule)auditDevice.createShaderModule=auditModule;
    renderer.destroy();
  }
}
