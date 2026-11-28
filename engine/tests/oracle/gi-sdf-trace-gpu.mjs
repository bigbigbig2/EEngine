// GI G1 step 3 oracle: gi_world_trace (gi_world_trace.ts) against an exact analytic
// reference. Bakes a known SDF directly into the fine/coarse page tables and atlases
// (bypassing GiWorldSdf's compose pipeline entirely — that requires a full scene/asset
// lease and is exercised separately by the GiWorldSdf/GiRenderer integration and tsc).
// This oracle validates ONLY the shared gi_world_trace kernel's own numerics: DDA/ring
// addressing, fine->coarse handoff, and the Hit/Escape/Unknown three-state classification
// (anchor A3), against rays with a known exact first intersection.
import assert from "node:assert/strict";
import {
  GI_WORLD_TRACE_WGSL, GI_WORLD_TRACE_RAY_BYTES, GI_WORLD_TRACE_HIT_BYTES, GI_WORLD_TRACE_KIND, GI_WORLD_TRACE_WORKGROUP,
} from "../../.test-dist/shaders/gi/gi_world_trace.js";
import {
  GI_WORLD_SDF_TABLE_DIM, GI_WORLD_SDF_ATLAS_GRID, GI_WORLD_SDF_TILE_BRIXELS, GI_WORLD_SDF_PAGE_UNKNOWN,
} from "../../.test-dist/shaders/gi/gi_world_sdf.js";

const FINE_VOXEL = 0.1;
const COARSE_VOXEL = 0.4;
const TILE_SPAN = 7;
const BAND_VOXELS = 4; // MESH_SDF_BAND_BRIXELS_V1

/** Exact signed distance to an axis-aligned box centred at the origin, half-extent `half`
 * (world units); unsigned (abs) since the SDF format is unsigned, matching the asset
 * format's own convention. */
function boxDistance(point, half) {
  const dx = Math.max(Math.abs(point[0]) - half[0], 0);
  const dy = Math.max(Math.abs(point[1]) - half[1], 0);
  const dz = Math.max(Math.abs(point[2]) - half[2], 0);
  return Math.sqrt(dx * dx + dy * dy + dz * dz);
}

/** Exact ray/box intersection, outside-in, for the comparator (box of the given half-extent
 * centred at the origin). Returns null when there is no hit within [0, tMax]. */
function exactBoxHit(origin, direction, tMax, half) {
  let near = 0;
  let far = tMax;
  for (let axis = 0; axis < 3; axis++) {
    const o = origin[axis], d = direction[axis], h = half[axis];
    if (Math.abs(d) < 1e-12) {
      if (o < -h || o > h) return null;
      continue;
    }
    const t1 = (-h - o) / d;
    const t2 = (h - o) / d;
    const lo = Math.min(t1, t2), hi = Math.max(t1, t2);
    near = Math.max(near, lo);
    far = Math.min(far, hi);
    if (near > far) return null;
  }
  if (near < 0 || near > tMax) return null;
  return near;
}

/** Fills one level's page table + atlas (r32uint, 4 bytes/texel; only the low byte is
 * meaningful — matches the production GiWorldSdf atlas format after the real-hardware
 * r8uint storage-binding rejection, see gi_world_sdf.ts's file header) with a box SDF,
 * quantised exactly like the real compose kernel does (round(clamp(distance / band, 0, 1)
 * * 255)). */
function fillBoxField(device, table, atlas, dim, voxel, half, atlasSlots) {
  const span = voxel * TILE_SPAN;
  const bandWorld = BAND_VOXELS * voxel;
  const tableWords = new Uint32Array(dim * dim * dim).fill(GI_WORLD_SDF_PAGE_UNKNOWN);
  const atlasWords = new Uint32Array(atlasSlots.width * atlasSlots.height * atlasSlots.depth);
  const half0 = Math.floor(dim / 2);
  let nextSlot = 0;
  for (let pz = -half0; pz <= dim - 1 - half0; pz++) {
    for (let py = -half0; py <= dim - 1 - half0; py++) {
      for (let px = -half0; px <= dim - 1 - half0; px++) {
        const wrap = (v) => ((v % dim) + dim) % dim;
        const slotIndex = (wrap(pz) * dim + wrap(py)) * dim + wrap(px);
        const slot = nextSlot++;
        tableWords[slotIndex] = slot;
        const pageOrigin = [px * span, py * span, pz * span];
        const originX = (slot % GI_WORLD_SDF_ATLAS_GRID) * GI_WORLD_SDF_TILE_BRIXELS;
        const originY = (Math.floor(slot / GI_WORLD_SDF_ATLAS_GRID) % GI_WORLD_SDF_ATLAS_GRID) * GI_WORLD_SDF_TILE_BRIXELS;
        const originZ = Math.floor(slot / (GI_WORLD_SDF_ATLAS_GRID * GI_WORLD_SDF_ATLAS_GRID)) * GI_WORLD_SDF_TILE_BRIXELS;
        for (let lz = 0; lz < GI_WORLD_SDF_TILE_BRIXELS; lz++) {
          for (let ly = 0; ly < GI_WORLD_SDF_TILE_BRIXELS; ly++) {
            for (let lx = 0; lx < GI_WORLD_SDF_TILE_BRIXELS; lx++) {
              const point = [pageOrigin[0] + lx * voxel, pageOrigin[1] + ly * voxel, pageOrigin[2] + lz * voxel];
              const distance = boxDistance(point, half);
              const quantized = Math.round(Math.min(1, Math.max(0, distance / bandWorld)) * 255);
              const texel = [(originX + lx), (originY + ly), (originZ + lz)];
              const at = (texel[2] * atlasSlots.height + texel[1]) * atlasSlots.width + texel[0];
              atlasWords[at] = quantized;
            }
          }
        }
      }
    }
  }
  device.queue.writeBuffer(table, 0, tableWords);
  device.queue.writeTexture({ texture: atlas }, atlasWords,
    { bytesPerRow: atlasSlots.width * 4, rowsPerImage: atlasSlots.height },
    { width: atlasSlots.width, height: atlasSlots.height, depthOrArrayLayers: atlasSlots.depth });
}

function atlasDims(dim) {
  const slots = dim ** 3;
  const perLayer = GI_WORLD_SDF_ATLAS_GRID * GI_WORLD_SDF_ATLAS_GRID;
  const depth = Math.ceil(slots / perLayer) * GI_WORLD_SDF_TILE_BRIXELS;
  return { width: GI_WORLD_SDF_ATLAS_GRID * GI_WORLD_SDF_TILE_BRIXELS, height: GI_WORLD_SDF_ATLAS_GRID * GI_WORLD_SDF_TILE_BRIXELS, depth };
}

export async function runGiSdfTraceGpu(device) {
  const half = [1.0, 1.0, 1.0]; // 2m solid box
  const dims = atlasDims(GI_WORLD_SDF_TABLE_DIM);
  const usage = GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST;
  const fineTable = device.createBuffer({ label: "fine table", size: GI_WORLD_SDF_TABLE_DIM ** 3 * 4, usage });
  const coarseTable = device.createBuffer({ label: "coarse table", size: GI_WORLD_SDF_TABLE_DIM ** 3 * 4, usage });
  const textureUsage = GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST;
  const fineAtlas = device.createTexture({ label: "fine atlas", size: [dims.width, dims.height, dims.depth], format: "r32uint",
    dimension: "3d", usage: textureUsage });
  const coarseAtlas = device.createTexture({ label: "coarse atlas", size: [dims.width, dims.height, dims.depth], format: "r32uint",
    dimension: "3d", usage: textureUsage });
  fillBoxField(device, fineTable, fineAtlas, GI_WORLD_SDF_TABLE_DIM, FINE_VOXEL, half, dims);
  fillBoxField(device, coarseTable, coarseAtlas, GI_WORLD_SDF_TABLE_DIM, COARSE_VOXEL, half, dims);

  // Rays: solid hits from several directions/offsets (within the fine radius, so the
  // quantisation band matches FINE_VOXEL exactly for a tight tolerance), a ray that starts
  // inside the box (immediate hit), and a ray aimed well clear of the box (must Escape:
  // never Unknown, since every page here is resident — anchor A3's "proven absence" case).
  // The escape ray's radius check (gi_world_trace_wgsl) is t-based from the RAY's own
  // origin, matching the design's implicit precondition that a World ray starts near the
  // resident window's centre (screen probes near the camera, cell-birth rays near an
  // already-resident cell) — so it is placed inside the fully-resident test field, at
  // y=5,z=5 (always outside the 1x1x1 box regardless of x) and given enough tMax to clear
  // both the fine and coarse radii while never approaching the box.
  const bandWorld = BAND_VOXELS * FINE_VOXEL;
  const rays = [
    { origin: [-3, 0, 0], direction: [1, 0, 0], tMax: 10, kind: "hit", voxel: FINE_VOXEL },
    { origin: [0, -3, 0.3], direction: [0, 1, 0], tMax: 10, kind: "hit", voxel: FINE_VOXEL },
    { origin: [0, 0.2, -3], direction: [0, 0, 1], tMax: 10, kind: "hit", voxel: FINE_VOXEL },
    { origin: [-2.5, 0.5, 0.5], direction: [1, 0, 0], tMax: 10, kind: "hit", voxel: FINE_VOXEL },
    { origin: [0, 0, 0], direction: [1, 0, 0], tMax: 10, kind: "hit", voxel: FINE_VOXEL }, // starts inside
    { origin: [0, 5, 5], direction: [1, 0, 0], tMax: 50, kind: "escape" },
  ];
  const rayWords = new Float32Array(rays.length * GI_WORLD_TRACE_RAY_BYTES / 4);
  for (const [index, ray] of rays.entries()) {
    rayWords.set([...ray.origin, ray.tMax, ...ray.direction, 0], index * GI_WORLD_TRACE_RAY_BYTES / 4);
  }
  const rayBuffer = device.createBuffer({ label: "rays", size: rayWords.byteLength, usage });
  device.queue.writeBuffer(rayBuffer, 0, rayWords);
  const hitBytes = rays.length * GI_WORLD_TRACE_HIT_BYTES;
  const hitBuffer = device.createBuffer({ label: "hits", size: hitBytes, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC });
  const readback = device.createBuffer({ label: "hits readback", size: hitBytes, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST });

  const module = device.createShaderModule({ label: "gi world trace", code: GI_WORLD_TRACE_WGSL });
  const pipeline = await device.createComputePipelineAsync({ label: "gi world trace batch", layout: "auto",
    compute: { module, entryPoint: "gi_world_trace_batch" } });
  const group = device.createBindGroup({ layout: pipeline.getBindGroupLayout(0), entries: [
    { binding: 0, resource: { buffer: fineTable } },
    { binding: 1, resource: { buffer: coarseTable } },
    { binding: 2, resource: fineAtlas.createView() },
    { binding: 3, resource: coarseAtlas.createView() },
    { binding: 4, resource: { buffer: rayBuffer } },
    { binding: 5, resource: { buffer: hitBuffer } },
  ] });
  const encoder = device.createCommandEncoder();
  const pass = encoder.beginComputePass();
  pass.setPipeline(pipeline);
  pass.setBindGroup(0, group);
  pass.dispatchWorkgroups(Math.ceil(rays.length / GI_WORLD_TRACE_WORKGROUP));
  pass.end();
  encoder.copyBufferToBuffer(hitBuffer, 0, readback, 0, hitBytes);
  device.queue.submit([encoder.finish()]);
  await device.queue.onSubmittedWorkDone();
  await readback.mapAsync(GPUMapMode.READ);
  const mapped = readback.getMappedRange();
  const words = new Uint32Array(mapped);
  const floats = new Float32Array(mapped);

  let classified = 0;
  let tWithinVoxel = 0;
  let normalsTowardRay = 0;
  let escapesCorrect = 0;
  for (const [index, ray] of rays.entries()) {
    const at = index * GI_WORLD_TRACE_HIT_BYTES / 4;
    const kind = words[at];
    if (ray.kind === "hit") {
      const exactT = exactBoxHit(ray.origin, ray.direction, ray.tMax, half);
      assert.notEqual(exactT, null, `ray ${index} must have an exact analytic hit`);
      // Band-tolerant: the quantised SDF's own resolution is 1/255 of the band width
      // (bandWorld), so the tracer's reported t can be off from the exact analytic t by
      // up to roughly one voxel's worth of quantisation error, not the raw float32 ULP.
      const tolerance = 1.5 * ray.voxel;
      if (kind === GI_WORLD_TRACE_KIND.hit && Math.abs(floats[at + 1] - exactT) <= tolerance) {
        classified++;
        tWithinVoxel++;
      }
      const normal = [floats[at + 4], floats[at + 5], floats[at + 6]];
      const dot = normal[0] * (-ray.direction[0]) + normal[1] * (-ray.direction[1]) + normal[2] * (-ray.direction[2]);
      if (dot >= -1e-3) normalsTowardRay++;
    } else {
      if (kind === GI_WORLD_TRACE_KIND.escape) { classified++; escapesCorrect++; }
      assert.notEqual(kind, GI_WORLD_TRACE_KIND.unknown, `ray ${index} (escape case) must never misclassify as Unknown`);
    }
  }
  readback.unmap();
  fineTable.destroy(); coarseTable.destroy(); fineAtlas.destroy(); coarseAtlas.destroy();
  rayBuffer.destroy(); hitBuffer.destroy(); readback.destroy();

  const classificationRate = classified / rays.length;
  const tAccuracyRate = tWithinVoxel / rays.filter((r) => r.kind === "hit").length;
  const normalRate = normalsTowardRay / rays.filter((r) => r.kind === "hit").length;
  assert.ok(classificationRate >= 0.95, `classification rate ${classificationRate} below 0.95 threshold`);
  assert.ok(tAccuracyRate >= 0.95, `hit |dt| within 1.5 voxels rate ${tAccuracyRate} below 0.95 threshold`);
  assert.equal(normalRate, 1, "every hit normal must face the ray origin side");
  return { rays: rays.length, classificationRate, tAccuracyRate, normalRate, escapesCorrect };
}
