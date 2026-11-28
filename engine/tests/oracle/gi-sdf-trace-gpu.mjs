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
        const packedTileX = GI_WORLD_SDF_TILE_BRIXELS / 4;
        const originX = (slot % GI_WORLD_SDF_ATLAS_GRID) * packedTileX;
        const originY = (Math.floor(slot / GI_WORLD_SDF_ATLAS_GRID) % GI_WORLD_SDF_ATLAS_GRID) * GI_WORLD_SDF_TILE_BRIXELS;
        const originZ = Math.floor(slot / (GI_WORLD_SDF_ATLAS_GRID * GI_WORLD_SDF_ATLAS_GRID)) * GI_WORLD_SDF_TILE_BRIXELS;
        const tileVoxels = new Uint8Array(GI_WORLD_SDF_TILE_BRIXELS ** 3);
        let tileEmpty = true;
        for (let lz = 0; lz < GI_WORLD_SDF_TILE_BRIXELS; lz++) {
          for (let ly = 0; ly < GI_WORLD_SDF_TILE_BRIXELS; ly++) {
            for (let lx = 0; lx < GI_WORLD_SDF_TILE_BRIXELS; lx++) {
              const point = [pageOrigin[0] + lx * voxel, pageOrigin[1] + ly * voxel, pageOrigin[2] + lz * voxel];
              const distance = boxDistance(point, half);
              const quantized = Math.round(Math.min(1, Math.max(0, distance / bandWorld)) * 255);
              tileVoxels[(lz * GI_WORLD_SDF_TILE_BRIXELS + ly) * GI_WORLD_SDF_TILE_BRIXELS + lx] = quantized;
              if (quantized < 255) tileEmpty = false;
            }
          }
        }
        for (let lz = 0; lz < GI_WORLD_SDF_TILE_BRIXELS; lz++) {
          for (let ly = 0; ly < GI_WORLD_SDF_TILE_BRIXELS; ly++) {
            for (let px4 = 0; px4 < packedTileX; px4++) {
              let packed = 0xffffffff;
              if (!tileEmpty) {
                const base = (lz * GI_WORLD_SDF_TILE_BRIXELS + ly) * GI_WORLD_SDF_TILE_BRIXELS + px4 * 4;
                const v0 = Math.min(tileVoxels[base], 254);
                const v1 = Math.min(tileVoxels[base + 1], 254);
                const v2 = Math.min(tileVoxels[base + 2], 254);
                const v3 = Math.min(tileVoxels[base + 3], 254);
                packed = (v0 | (v1 << 8) | (v2 << 16) | (v3 << 24)) >>> 0;
              }
              const at = ((originZ + lz) * atlasSlots.height + (originY + ly)) * atlasSlots.width + (originX + px4);
              atlasWords[at] = packed;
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
  return { width: GI_WORLD_SDF_ATLAS_GRID * (GI_WORLD_SDF_TILE_BRIXELS / 4), height: GI_WORLD_SDF_ATLAS_GRID * GI_WORLD_SDF_TILE_BRIXELS, depth };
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
  const windowBuffer = device.createBuffer({ label: "ring window", size: 32, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
  device.queue.writeBuffer(windowBuffer, 0, new Int32Array([0, 0, 0, 1, 0, 0, 0, 1]));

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
  const rays = [
    { origin: [-3, 0, 0], direction: [1, 0, 0], tMax: 10, kind: "hit", voxel: FINE_VOXEL, boxHalf: half },
    { origin: [0, -3, 0.3], direction: [0, 1, 0], tMax: 10, kind: "hit", voxel: FINE_VOXEL, boxHalf: half },
    { origin: [0, 0.2, -3], direction: [0, 0, 1], tMax: 10, kind: "hit", voxel: FINE_VOXEL, boxHalf: half },
    { origin: [-2.5, 0.5, 0.5], direction: [1, 0, 0], tMax: 10, kind: "hit", voxel: FINE_VOXEL, boxHalf: half },
    { origin: [0, 0, 0], direction: [1, 0, 0], tMax: 10, kind: "hit", voxel: FINE_VOXEL, boxHalf: half }, // starts inside
    { origin: [0, 5, 5], direction: [1, 0, 0], tMax: 50, kind: "escape" },
  ];
  const traceBatch = async (batchRays, fineTbl = fineTable, coarseTbl = coarseTable,
    fineAtl = fineAtlas, coarseAtl = coarseAtlas) => {
    const rayWords = new Float32Array(batchRays.length * GI_WORLD_TRACE_RAY_BYTES / 4);
    for (const [index, ray] of batchRays.entries()) {
      rayWords.set([...ray.origin, ray.tMax, ...ray.direction, 0], index * GI_WORLD_TRACE_RAY_BYTES / 4);
    }
    const rayBuffer = device.createBuffer({ label: "rays", size: rayWords.byteLength, usage });
    device.queue.writeBuffer(rayBuffer, 0, rayWords);
    const hitBytes = batchRays.length * GI_WORLD_TRACE_HIT_BYTES;
    const hitBuffer = device.createBuffer({ label: "hits", size: hitBytes, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC });
    const readback = device.createBuffer({ label: "hits readback", size: hitBytes, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST });

    const module = device.createShaderModule({ label: "gi world trace", code: GI_WORLD_TRACE_WGSL });
    const pipeline = await device.createComputePipelineAsync({ label: "gi world trace batch", layout: "auto",
      compute: { module, entryPoint: "gi_world_trace_batch" } });
    const group = device.createBindGroup({ layout: pipeline.getBindGroupLayout(0), entries: [
      { binding: 0, resource: { buffer: fineTbl } },
      { binding: 1, resource: { buffer: coarseTbl } },
      { binding: 2, resource: fineAtl.createView() },
      { binding: 3, resource: coarseAtl.createView() },
      { binding: 4, resource: { buffer: windowBuffer } },
      { binding: 5, resource: { buffer: rayBuffer } },
      { binding: 6, resource: { buffer: hitBuffer } },
    ] });
    const encoder = device.createCommandEncoder();
    const pass = encoder.beginComputePass();
    pass.setPipeline(pipeline);
    pass.setBindGroup(0, group);
    pass.dispatchWorkgroups(Math.ceil(batchRays.length / GI_WORLD_TRACE_WORKGROUP));
    pass.end();
    encoder.copyBufferToBuffer(hitBuffer, 0, readback, 0, hitBytes);
    device.queue.submit([encoder.finish()]);
    await device.queue.onSubmittedWorkDone();
    await readback.mapAsync(GPUMapMode.READ);
    const mapped = readback.getMappedRange();
    const words = new Uint32Array(mapped).slice();
    const floats = new Float32Array(words.buffer);
    readback.unmap();
    rayBuffer.destroy(); hitBuffer.destroy(); readback.destroy();
    return { words, floats };
  };

  const mainOut = await traceBatch(rays);
  let classified = 0;
  let tWithinVoxel = 0;
  let normalsTowardRay = 0;
  let escapesCorrect = 0;
  for (const [index, ray] of rays.entries()) {
    const at = index * GI_WORLD_TRACE_HIT_BYTES / 4;
    const kind = mainOut.words[at];
    if (ray.kind === "hit") {
      const exactT = exactBoxHit(ray.origin, ray.direction, ray.tMax, ray.boxHalf);
      assert.notEqual(exactT, null, `ray ${index} must have an exact analytic hit`);
      const tolerance = 1.5 * ray.voxel;
      if (kind === GI_WORLD_TRACE_KIND.hit && Math.abs(mainOut.floats[at + 1] - exactT) <= tolerance) {
        classified++;
        tWithinVoxel++;
      }
      const normal = [mainOut.floats[at + 8], mainOut.floats[at + 9], mainOut.floats[at + 10]];
      const dot = normal[0] * (-ray.direction[0]) + normal[1] * (-ray.direction[1]) + normal[2] * (-ray.direction[2]);
      if (dot >= -1e-3) normalsTowardRay++;
    } else {
      if (kind === GI_WORLD_TRACE_KIND.escape) { classified++; escapesCorrect++; }
      assert.notEqual(kind, GI_WORLD_TRACE_KIND.unknown, `ray ${index} (escape case) must never misclassify as Unknown`);
    }
  }

  // Thin walls (0.1m and 0.2m thick slabs, G1 gate #2)
  const thinResults = [];
  for (const thickness of [0.1, 0.2]) {
    const thinHalf = [thickness / 2, 1.5, 1.5];
    fillBoxField(device, fineTable, fineAtlas, GI_WORLD_SDF_TABLE_DIM, FINE_VOXEL, thinHalf, dims);
    fillBoxField(device, coarseTable, coarseAtlas, GI_WORLD_SDF_TABLE_DIM, COARSE_VOXEL, thinHalf, dims);
    const thinRays = [
      { origin: [-2.0, 0, 0], direction: [1, 0, 0], tMax: 10 },
      { origin: [2.0, 0.25, -0.25], direction: [-1, 0, 0], tMax: 10 },
      { origin: [-1.5, 0.5, 0.5], direction: [1, 0, 0], tMax: 10 },
      { origin: [1.5, -0.4, 0.4], direction: [-1, 0, 0], tMax: 10 },
    ];
    const out = await traceBatch(thinRays);
    let thinHits = 0;
    for (const [i, ray] of thinRays.entries()) {
      const at = i * GI_WORLD_TRACE_HIT_BYTES / 4;
      const kind = out.words[at];
      const exactT = exactBoxHit(ray.origin, ray.direction, ray.tMax, thinHalf);
      const dtOk = kind === GI_WORLD_TRACE_KIND.hit && Math.abs(out.floats[at + 1] - exactT) <= 1.5 * FINE_VOXEL;
      const normal = [out.floats[at + 8], out.floats[at + 9], out.floats[at + 10]];
      const dot = normal[0] * (-ray.direction[0]) + normal[1] * (-ray.direction[1]) + normal[2] * (-ray.direction[2]);
      if (dtOk && dot >= -1e-3) {
        classified++;
        tWithinVoxel++;
        normalsTowardRay++;
        thinHits++;
      }
    }
    thinResults.push({ thickness, hits: thinHits, total: thinRays.length });
  }

  // Artificial missing-brick (PAGE_UNKNOWN) and step-budget exhaustion (S_max):
  // both MUST report Unknown and 0 Escape (anchor A3).
  const unknownTable = device.createBuffer({ label: "unknown coarse table", size: GI_WORLD_SDF_TABLE_DIM ** 3 * 4, usage });
  unknownTable.size;
  device.queue.writeBuffer(unknownTable, 0, new Uint32Array(GI_WORLD_SDF_TABLE_DIM ** 3).fill(GI_WORLD_SDF_PAGE_UNKNOWN));
  const missingRays = [
    { origin: [0, 5, 5], direction: [1, 0, 0], tMax: 50 },
    { origin: [0, -5, -5], direction: [0, 1, 0], tMax: 50 },
  ];
  const missingOut = await traceBatch(missingRays, unknownTable, unknownTable);
  let unknownMisses = 0;
  let unknownMisclassifiedEscape = 0;
  for (let i = 0; i < missingRays.length; i++) {
    const kind = missingOut.words[i * GI_WORLD_TRACE_HIT_BYTES / 4];
    if (kind === GI_WORLD_TRACE_KIND.unknown) unknownMisses++;
    if (kind === GI_WORLD_TRACE_KIND.escape) unknownMisclassifiedEscape++;
  }
  assert.equal(unknownMisclassifiedEscape, 0, "missing bricks must never misclassify as Escape");
  assert.equal(unknownMisses, missingRays.length, "missing bricks must classify as Unknown");

  // Step-budget exhaustion: fill atlas with constant small non-zero distance (~0.075m = 0.75 * FINE_VOXEL,
  // just above the 0.6 * voxel hit threshold) so 48 steps advance ~3.6m < COARSE_RADIUS and stop as Unknown.
  const budgetSlots = GI_WORLD_SDF_TABLE_DIM ** 3;
  const budgetTable = new Uint32Array(budgetSlots).fill(0);
  const perLayer = GI_WORLD_SDF_ATLAS_GRID * GI_WORLD_SDF_ATLAS_GRID;
  const fineQ = Math.min(254, Math.round((0.075 / (BAND_VOXELS * FINE_VOXEL)) * 255));
  const coarseQ = Math.min(254, Math.round((0.3 / (BAND_VOXELS * COARSE_VOXEL)) * 255));
  const pack4 = (q) => ((q | (q << 8) | (q << 16) | (q << 24)) >>> 0);
  const budgetAtlas = new Uint32Array(dims.width * dims.height * dims.depth).fill(pack4(fineQ));
  const coarseBudgetAtlas = new Uint32Array(dims.width * dims.height * dims.depth).fill(pack4(coarseQ));
  void perLayer;
  device.queue.writeBuffer(fineTable, 0, budgetTable);
  device.queue.writeBuffer(coarseTable, 0, budgetTable);
  device.queue.writeTexture({ texture: fineAtlas }, budgetAtlas,
    { bytesPerRow: dims.width * 4, rowsPerImage: dims.height }, { width: dims.width, height: dims.height, depthOrArrayLayers: dims.depth });
  device.queue.writeTexture({ texture: coarseAtlas }, coarseBudgetAtlas,
    { bytesPerRow: dims.width * 4, rowsPerImage: dims.height }, { width: dims.width, height: dims.height, depthOrArrayLayers: dims.depth });
  const budgetRays = [
    { origin: [0, 0, 0], direction: [1, 0, 0], tMax: 50 },
    { origin: [0, 0, 0], direction: [0, 1, 0], tMax: 50 },
  ];
  const budgetOut = await traceBatch(budgetRays);
  let budgetUnknown = 0;
  let budgetEscape = 0;
  for (let i = 0; i < budgetRays.length; i++) {
    const kind = budgetOut.words[i * GI_WORLD_TRACE_HIT_BYTES / 4];
    if (kind === GI_WORLD_TRACE_KIND.unknown) budgetUnknown++;
    if (kind === GI_WORLD_TRACE_KIND.escape) budgetEscape++;
  }
  assert.equal(budgetEscape, 0, "step-budget exhaustion must never misclassify as Escape");
  assert.equal(budgetUnknown, budgetRays.length, "step-budget exhaustion must classify as Unknown");

  unknownTable.destroy();
  fineTable.destroy(); coarseTable.destroy(); fineAtlas.destroy(); coarseAtlas.destroy();
  windowBuffer.destroy();

  const totalMainAndThin = rays.length + thinResults.reduce((s, r) => s + r.total, 0);
  const totalHitChecks = rays.filter((r) => r.kind === "hit").length + thinResults.reduce((s, r) => s + r.total, 0);
  const classificationRate = classified / totalMainAndThin;
  const tAccuracyRate = tWithinVoxel / totalHitChecks;
  const normalRate = normalsTowardRay / totalHitChecks;
  assert.ok(classificationRate >= 0.95, `classification rate ${classificationRate} below 0.95 threshold`);
  assert.ok(tAccuracyRate >= 0.95, `hit |dt| within 1.5 voxels rate ${tAccuracyRate} below 0.95 threshold`);
  assert.equal(normalRate, 1, "every hit normal must face the ray origin side");
  return {
    rays: totalMainAndThin,
    classificationRate,
    tAccuracyRate,
    normalRate,
    escapesCorrect,
    thinResults,
    unknownChecks: { missingBricksUnknown: unknownMisses, budgetExhaustedUnknown: budgetUnknown, misclassifiedEscape: unknownMisclassifiedEscape + budgetEscape },
  };
}
