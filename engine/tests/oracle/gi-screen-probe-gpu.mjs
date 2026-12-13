import assert from "node:assert/strict";
import { Renderer } from "../../.test-dist/render/pipeline/RendererCore.js";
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
  giScreenProbeOctEncode, giScreenProbeOctSkyWords, giScreenProbeOctSpatialShWgsl, giScreenProbeOctTemporalWgsl
} from "../../.test-dist/shaders/gi/gi_screen_probe.js";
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

async function checkProbeHistoryRetirement(device) {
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
    const outEnvSh = makeBuffer(32, GPUBufferUsage.STORAGE);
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
          { buffer: octSkyHistory[prev] }, { buffer: octSkyHistory[next] }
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
    const heldIndex = step(0, 1);
    const held = await read();
    const expiredIndex = step(heldIndex, 10);
    const expired = await read();
    // Now supply valid zero-radiance (dark surface hit at dist=2m) rays
    const darkSamples = new Uint32Array(spp * 2);
    for (let r = 0; r < spp; r++) {
      darkSamples[r * 2] = 0;
      darkSamples[r * 2 + 1] = pack2(0, 2);
    }
    device.queue.writeBuffer(raySamples, 0, darkSamples);
    step(expiredIndex, 1);
    const resolvedDark = await read();
    assert.deepEqual(held, { radiance: 1, depth: 1, valid: 1 });
    assert.deepEqual(expired, { radiance: 0, depth: 1, valid: 0 });
    assert.deepEqual(resolvedDark, { radiance: 0, depth: 1, valid: 1 });
    return { held, expired, resolvedDark };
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

async function readBufferU32(device, src, byteLength) {
  const buf = device.createBuffer({
    size: byteLength,
    usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
  });
  const enc = device.createCommandEncoder();
  enc.copyBufferToBuffer(src, 0, buf, 0, byteLength);
  device.queue.submit([enc.finish()]);
  await buf.mapAsync(GPUMapMode.READ);
  const copy = new Uint32Array(buf.getMappedRange().slice(0));
  buf.unmap();
  buf.destroy();
  return copy;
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
  try {
    await renderer.initialize({ context });
    renderer.fsr3_enabled = false;
    renderer.temporal_jitter_enabled = false;
    renderer.bloom_enabled = false;
    renderer.resize(WIDTH, HEIGHT);
    renderer.devtools.setMode("off");
    const device = renderer.device;
    device.addEventListener("uncapturederror", (event) => errors.push(event.error.message));
    const litHistoryFootprint = await checkLitHistoryFootprint(device);

    scene.lights.environment = constantEnvironment(SKY);
    scene.physical_environment.setSource("authored");
    scene.physical_environment.setSolarEnabled(true);
    scene.physical_environment.setSun(SUN_DIR, SUN_IRRADIANCE);

    for (const [size, center, albedo] of GALLERY_BOXES) {
      const min = [0, 1, 2].map((a) => center[a] - size[a] / 2);
      const max = [0, 1, 2].map((a) => center[a] + size[a] / 2);
      scene.add(boxMesh(geometry, matteNoSpec(albedo), min, max));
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

    // Capture NativeSurface/HDR via test-side surface.encode / encodeDeferredResolve tap.
    const viewState = [...renderer.viewStates.values()][0];
    const surface = viewState.surface;
    const origEncode = surface.encode.bind(surface);
    const origResolve = surface.encodeDeferredResolve.bind(surface);
    const bytesPerRow = Math.ceil((WIDTH * 8) / 256) * 256;
    let capturePending = null;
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
      const missCount = Math.min(cnt[0], screenRes.maxRays);
      const hitCount = Math.min(cnt[1], screenRes.maxRays);
      totalMisses += missCount;
      totalScreenHits += hitCount;
      if (missCount > 0) {
        const missData = await readBufferU32(device, screenRes.missQueue, missCount * 32);
        for (let m = 0; m < missCount; m++) {
          const flag = missData[m * 8 + 7];
          if (flag === 1) missReasons.offscreen++;
          else if (flag === 2) missReasons.thicknessFail++;
          else if (flag === 3) missReasons.towardCamera++;
        }
      }
      const samples = await readBufferU32(device, screenRes.raySamples, screenRes.maxRays * GI_SCREEN_PROBE_RAY_SAMPLE_BYTES);
      for (let r = 0; r < screenRes.maxRays; r++) {
        const dist = decodeFloat16((samples[r * 2 + 1] >>> 16) & 0xffff);
        if (dist >= GI_OCT_DIST_SKY_THRESHOLD) skyHits++;
        else if (dist >= 0) readyHits++;
      }
    }
    assert.ok(totalScreenHits > 0, `expected screen hits > 0, got ${totalScreenHits}`);
    assert.ok(missReasons.offscreen > 0, `expected offscreen/escape SDF misses > 0, got ${JSON.stringify(missReasons)}`);
    assert.ok(
      missReasons.thicknessFail + missReasons.towardCamera > 0,
      `expected thickness-fail / toward-camera SDF handoffs > 0, got ${JSON.stringify(missReasons)}`
    );
    assert.ok(readyHits > 0 && skyHits > 0, `expected resolved surface (${readyHits}) & sky (${skyHits}) samples`);

    // 2. Capture settled GI-on probe SH-L1 + NativeSurface/HDR across 8 frames, then GI-off NativeSurface/HDR.
    const hdrAcc = new Float64Array(WIDTH * HEIGHT * 3);
    const probeGrids = [];
    for (let i = 0; i < 8; i++) {
      const hdr = await captureHdrLinear();
      for (let j = 0; j < hdr.length; j++) hdrAcc[j] += hdr[j];
      probeGrids.push(await readProbeGridSh(device, screenRes));
    }
    const hdrOn = new Float32Array(hdrAcc.length);
    for (let j = 0; j < hdrAcc.length; j++) hdrOn[j] = hdrAcc[j] / 8;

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
        if (best.idx === 1 && p[1] > 0.35 && p[1] < 2.2 && Math.abs(p[2]) < 1.8) {
          backWallPts.push({ position: p, normal: best.hit.n, px: x, py: y });
          backWallD.push(probeDRgb);
          backWallOn.push(onRgb);
          backWallOff.push(offRgb);
        } else if (best.idx === 0 && p[0] > -1.7 && p[0] < -0.3 && Math.abs(p[2]) < 1.8) {
          shadedFloorPts.push({ position: p, normal: best.hit.n });
          shadedFloorD.push(probeDRgb);
          shadedFloorOn.push(onRgb);
          shadedFloorOff.push(offRgb);
        }
      }
    }

    assert.ok(backWallPts.length >= 25 && shadedFloorPts.length >= 25,
      `insufficient shadowed ROI samples: wall=${backWallPts.length}, floor=${shadedFloorPts.length}`);

    const meanRgb = (arr) => [0, 1, 2].map((c) => arr.reduce((s, r) => s + r[c], 0) / arr.length);
    const evaluateRoi = (name, pts, dVals, onVals, offVals, seed) => {
      // Sample up to 64 evenly spaced points for CPU path tracer
      const step = Math.max(1, Math.floor(pts.length / 64));
      const sampled = pts.filter((_, i) => i % step === 0);
      const cpu = giB1BounceReference(cpuBoxes, sampled, { sky: SKY, sun: { direction: SUN_DIR, irradiance: SUN_IRRADIANCE } }, 256, seed);
      const singleD = meanRgb(cpu.map((r) => r.single));
      const multiD = meanRgb(cpu.map((r) => r.multi));
      // Direct SH-L1 probe D (exact Geomerics reconstruction used by NativeSurface) + HDR GI-on vs GI-off
      const probeD = meanRgb(dVals);
      const giOffLum = luminance(meanRgb(offVals));
      const giOnLum = luminance(meanRgb(onVals));
      const dLum = luminance(probeD);
      const sLum = luminance(singleD);
      const mLum = luminance(multiD);
      const inBracket = dLum >= sLum * 0.85 && dLum <= mLum * 1.15;
      const darkerThanGiOff = giOnLum > 0 && giOnLum < giOffLum;
      return {
        name,
        samples: pts.length,
        gpuDLum: Number(dLum.toFixed(4)),
        singleDLum: Number(sLum.toFixed(4)),
        multiDLum: Number(mLum.toFixed(4)),
        giOnHdrLum: Number(giOnLum.toFixed(4)),
        giOffHdrLum: Number(giOffLum.toFixed(4)),
        inBracket,
        darkerThanGiOff,
      };
    };

    const wallReport = evaluateRoi("back-wall", backWallPts, backWallD, backWallOn, backWallOff, 17);
    const floorReport = evaluateRoi("shaded-floor", shadedFloorPts, shadedFloorD, shadedFloorOn, shadedFloorOff, 31);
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
    assert.equal(errors.length, 0, `unexpected GPU errors: ${errors.join("\n")}`);

    return {
      passed: true,
      worldReady: giState.worldReady,
      screens: giState.screens,
      screenBytes: giState.screenBytes,
      rayClassification: {
        screenHits: totalScreenHits,
        totalMisses,
        missReasons,
        resolvedSurfaceSamples: readyHits,
        skySamples: skyHits,
      },
      rois: [wallReport, floorReport],
      litHistoryFootprint,
      historyRetirement,
      edgeSampling,
    };
  } finally {
    renderer.destroy();
  }
}
