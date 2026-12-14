// GI G1 step 3 oracle: gi_world_trace (gi_world_trace.ts) against an exact analytic
// reference. Bakes a known SDF directly into the fine/coarse page tables and atlases
// (bypassing GiWorldSdf's compose pipeline entirely — that requires a full scene/asset
// lease and is exercised separately by the GiWorldSdf/GiRenderer integration and tsc).
// This oracle validates ONLY the shared gi_world_trace kernel's own numerics: DDA/ring
// addressing, fine->coarse handoff, and the Hit/Escape/Unknown three-state classification
// (anchor A3), against rays with a known exact first intersection.
import assert from "node:assert/strict";
import {
  GI_WORLD_TRACE_BATCH_WGSL, GI_WORLD_TRACE_RAY_BYTES, GI_WORLD_TRACE_HIT_BYTES, GI_WORLD_TRACE_KIND, GI_WORLD_TRACE_WORKGROUP,
} from "../../.test-dist/shaders/gi/gi_world_trace.js";
import {
  GI_WORLD_SDF_TABLE_DIM,
  GI_WORLD_SDF_TABLE_SLOTS,
  GI_WORLD_SDF_COARSE_PLUS_FAR_ATLAS_DEPTH,
  GI_WORLD_SDF_COARSE_PLUS_FAR_TABLE_SLOTS,
  GI_WORLD_SDF_FAR_ATLAS_SLOT_BASE,
  GI_WORLD_SDF_FAR_TABLE_DIM_XZ,
  GI_WORLD_SDF_FAR_TABLE_DIM_Y,
  GI_WORLD_SDF_FAR_VOXEL,
  GI_WORLD_SDF_ATLAS_GRID,
  GI_WORLD_SDF_ATLAS_WIDTH,
  GI_WORLD_SDF_ATLAS_HEIGHT,
  GI_WORLD_SDF_ATLAS_DEPTH,
  GI_WORLD_SDF_TILE_BRIXELS,
  GI_WORLD_SDF_FINE_VOXEL,
  GI_WORLD_SDF_COARSE_VOXEL,
  GI_WORLD_SDF_PAGE_EMPTY,
  GI_WORLD_SDF_PAGE_UNKNOWN,
} from "../../.test-dist/shaders/gi/gi_world_sdf.js";

const FINE_VOXEL = GI_WORLD_SDF_FINE_VOXEL;
const COARSE_VOXEL = GI_WORLD_SDF_COARSE_VOXEL;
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
  const atlasBytes = new Uint8Array(atlasSlots.width * atlasSlots.height * atlasSlots.depth);
  const half0 = Math.floor(dim / 2);
  let nextSlot = 0;
  for (let pz = -half0; pz <= dim - 1 - half0; pz++) {
    for (let py = -half0; py <= dim - 1 - half0; py++) {
      for (let px = -half0; px <= dim - 1 - half0; px++) {
        const wrap = (v) => ((v % dim) + dim) % dim;
        const slotIndex = (wrap(pz) * dim + wrap(py)) * dim + wrap(px);
        const slot = nextSlot++;
        const pageOrigin = [px * span, py * span, pz * span];
        const originX = (slot % GI_WORLD_SDF_ATLAS_GRID) * GI_WORLD_SDF_TILE_BRIXELS;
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
        tableWords[slotIndex] = tileEmpty ? GI_WORLD_SDF_PAGE_EMPTY : slot;
        if (!tileEmpty) {
          for (let lz = 0; lz < GI_WORLD_SDF_TILE_BRIXELS; lz++) {
            for (let ly = 0; ly < GI_WORLD_SDF_TILE_BRIXELS; ly++) {
              for (let lx = 0; lx < GI_WORLD_SDF_TILE_BRIXELS; lx++) {
                const base = (lz * GI_WORLD_SDF_TILE_BRIXELS + ly) * GI_WORLD_SDF_TILE_BRIXELS + lx;
                const at = ((originZ + lz) * atlasSlots.height + (originY + ly)) * atlasSlots.width + (originX + lx);
                atlasBytes[at] = Math.min(tileVoxels[base], 254);
              }
            }
          }
        }
      }
    }
  }
  device.queue.writeBuffer(table, 0, tableWords);
  device.queue.writeTexture({ texture: atlas }, atlasBytes,
    { bytesPerRow: atlasSlots.width, rowsPerImage: atlasSlots.height },
    { width: atlasSlots.width, height: atlasSlots.height, depthOrArrayLayers: atlasSlots.depth });
}

function atlasDims() {
  return { width: GI_WORLD_SDF_ATLAS_WIDTH, height: GI_WORLD_SDF_ATLAS_HEIGHT, depth: GI_WORLD_SDF_ATLAS_DEPTH };
}

export async function runGiSdfTraceGpu(device) {
  const half = [1.0, 1.0, 1.0]; // 2m solid box
  const dims = atlasDims();
  const usage = GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST;
  const fineTable = device.createBuffer({ label: "fine table", size: GI_WORLD_SDF_TABLE_DIM ** 3 * 4, usage });
  const coarseTable = device.createBuffer({ label: "coarse table", size: GI_WORLD_SDF_TABLE_DIM ** 3 * 4, usage });
  const textureUsage = GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST;
  const fineAtlas = device.createTexture({ label: "fine atlas", size: [dims.width, dims.height, dims.depth], format: "r8unorm",
    dimension: "3d", usage: textureUsage });
  const coarseAtlas = device.createTexture({ label: "coarse atlas", size: [dims.width, dims.height, dims.depth], format: "r8unorm",
    dimension: "3d", usage: textureUsage });
  const linearSampler = device.createSampler({
    minFilter: "linear", magFilter: "linear",
    addressModeU: "clamp-to-edge", addressModeV: "clamp-to-edge", addressModeW: "clamp-to-edge",
  });
  fillBoxField(device, fineTable, fineAtlas, GI_WORLD_SDF_TABLE_DIM, FINE_VOXEL, half, dims);
  fillBoxField(device, coarseTable, coarseAtlas, GI_WORLD_SDF_TABLE_DIM, COARSE_VOXEL, half, dims);
  const windowBuffer = device.createBuffer({ label: "ring window", size: 32, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
  device.queue.writeBuffer(windowBuffer, 0, new Int32Array([0, 0, 0, 1, 0, 0, 0, 1]));

  const rays = [
    { origin: [-3, 0, 0], direction: [1, 0, 0], tMax: 10, kind: "hit", voxel: FINE_VOXEL, boxHalf: half },
    { origin: [0, -3, 0.3], direction: [0, 1, 0], tMax: 10, kind: "hit", voxel: FINE_VOXEL, boxHalf: half },
    { origin: [0, 0.2, -3], direction: [0, 0, 1], tMax: 10, kind: "hit", voxel: FINE_VOXEL, boxHalf: half },
    { origin: [-2.5, 0.5, 0.5], direction: [1, 0, 0], tMax: 10, kind: "hit", voxel: FINE_VOXEL, boxHalf: half },
    { origin: [0, 0, 0], direction: [1, 0, 0], tMax: 10, kind: "hit", voxel: FINE_VOXEL, boxHalf: half }, // starts inside
    { origin: [0, 5, 5], direction: [1, 0, 0], tMax: 60, kind: "escape" },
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

    const dummySdfBlob = device.createBuffer({ label: "dummy sdf blob", size: 16, usage: GPUBufferUsage.STORAGE });
    const module = device.createShaderModule({ label: "gi world trace", code: GI_WORLD_TRACE_BATCH_WGSL });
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
      { binding: 7, resource: linearSampler },
      { binding: 8, resource: { buffer: dummySdfBlob } },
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
    rayBuffer.destroy(); hitBuffer.destroy(); readback.destroy(); dummySdfBlob.destroy();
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
  const coarseQ = Math.min(254, Math.round((0.375 / (BAND_VOXELS * COARSE_VOXEL)) * 255));
  const budgetAtlas = new Uint8Array(dims.width * dims.height * dims.depth).fill(fineQ);
  const coarseBudgetAtlas = new Uint8Array(dims.width * dims.height * dims.depth).fill(coarseQ);
  void perLayer;
  device.queue.writeBuffer(fineTable, 0, budgetTable);
  device.queue.writeBuffer(coarseTable, 0, budgetTable);
  device.queue.writeTexture({ texture: fineAtlas }, budgetAtlas,
    { bytesPerRow: dims.width, rowsPerImage: dims.height }, { width: dims.width, height: dims.height, depthOrArrayLayers: dims.depth });
  device.queue.writeTexture({ texture: coarseAtlas }, coarseBudgetAtlas,
    { bytesPerRow: dims.width, rowsPerImage: dims.height }, { width: dims.width, height: dims.height, depthOrArrayLayers: dims.depth });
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

  // Card C C4: Level-2 +-161.0 m Far Sparse World SDF (2.0 m voxel, 14.0 m page span, [256, 256, 160] r8unorm pool)
  // Verify 40..150 m far mountain occlusion (`x in [106, 114]`) vs open-sky horizontal/vertical escapes.
  const farTableWords = new Uint32Array(GI_WORLD_SDF_COARSE_PLUS_FAR_TABLE_SLOTS).fill(GI_WORLD_SDF_PAGE_EMPTY);
  const fineEmptyWords = new Uint32Array(GI_WORLD_SDF_TABLE_SLOTS).fill(GI_WORLD_SDF_PAGE_EMPTY);
  const farAtlasDims = {
    width: GI_WORLD_SDF_ATLAS_WIDTH,
    height: GI_WORLD_SDF_ATLAS_HEIGHT,
    depth: GI_WORLD_SDF_COARSE_PLUS_FAR_ATLAS_DEPTH,
  };
  const farAtlasBytes = new Uint8Array(farAtlasDims.width * farAtlasDims.height * farAtlasDims.depth).fill(255);
  const farVoxel = GI_WORLD_SDF_FAR_VOXEL;
  const farSpan = farVoxel * TILE_SPAN;
  const farBand = BAND_VOXELS * farVoxel;
  const farWallCenter = [110.0, 0.0, 0.0];
  const farWallHalf = [4.0, 24.0, 24.0];
  const halfXZ = Math.floor(GI_WORLD_SDF_FAR_TABLE_DIM_XZ / 2);
  const halfY = Math.floor(GI_WORLD_SDF_FAR_TABLE_DIM_Y / 2);
  const wrapAxis = (v, d) => ((v % d) + d) % d;
  for (let pz = -halfXZ; pz <= halfXZ; pz++) {
    for (let py = -halfY; py <= halfY; py++) {
      for (let px = -halfXZ; px <= halfXZ; px++) {
        const farSlot =
          (wrapAxis(pz, GI_WORLD_SDF_FAR_TABLE_DIM_XZ) * GI_WORLD_SDF_FAR_TABLE_DIM_Y +
            wrapAxis(py, GI_WORLD_SDF_FAR_TABLE_DIM_Y)) *
            GI_WORLD_SDF_FAR_TABLE_DIM_XZ +
          wrapAxis(px, GI_WORLD_SDF_FAR_TABLE_DIM_XZ);
        const atlasSlot = GI_WORLD_SDF_FAR_ATLAS_SLOT_BASE + farSlot;
        const pageOrigin = [px * farSpan, py * farSpan, pz * farSpan];
        const tileVoxels = new Uint8Array(GI_WORLD_SDF_TILE_BRIXELS ** 3);
        let tileEmpty = true;
        for (let lz = 0; lz < GI_WORLD_SDF_TILE_BRIXELS; lz++) {
          for (let ly = 0; ly < GI_WORLD_SDF_TILE_BRIXELS; ly++) {
            for (let lx = 0; lx < GI_WORLD_SDF_TILE_BRIXELS; lx++) {
              const rel = [
                pageOrigin[0] + lx * farVoxel - farWallCenter[0],
                pageOrigin[1] + ly * farVoxel - farWallCenter[1],
                pageOrigin[2] + lz * farVoxel - farWallCenter[2],
              ];
              const d = boxDistance(rel, farWallHalf);
              const q = Math.round(Math.min(1, Math.max(0, d / farBand)) * 255);
              tileVoxels[(lz * GI_WORLD_SDF_TILE_BRIXELS + ly) * GI_WORLD_SDF_TILE_BRIXELS + lx] = q;
              if (q < 255) tileEmpty = false;
            }
          }
        }
        farTableWords[GI_WORLD_SDF_TABLE_SLOTS + farSlot] = tileEmpty ? GI_WORLD_SDF_PAGE_EMPTY : atlasSlot;
        if (!tileEmpty) {
          const ox = (atlasSlot % GI_WORLD_SDF_ATLAS_GRID) * GI_WORLD_SDF_TILE_BRIXELS;
          const oy = (Math.floor(atlasSlot / GI_WORLD_SDF_ATLAS_GRID) % GI_WORLD_SDF_ATLAS_GRID) * GI_WORLD_SDF_TILE_BRIXELS;
          const oz = Math.floor(atlasSlot / (GI_WORLD_SDF_ATLAS_GRID * GI_WORLD_SDF_ATLAS_GRID)) * GI_WORLD_SDF_TILE_BRIXELS;
          for (let lz = 0; lz < GI_WORLD_SDF_TILE_BRIXELS; lz++) {
            for (let ly = 0; ly < GI_WORLD_SDF_TILE_BRIXELS; ly++) {
              for (let lx = 0; lx < GI_WORLD_SDF_TILE_BRIXELS; lx++) {
                const base = (lz * GI_WORLD_SDF_TILE_BRIXELS + ly) * GI_WORLD_SDF_TILE_BRIXELS + lx;
                const at = ((oz + lz) * farAtlasDims.height + (oy + ly)) * farAtlasDims.width + (ox + lx);
                farAtlasBytes[at] = Math.min(tileVoxels[base], 254);
              }
            }
          }
        }
      }
    }
  }
  const farCoarseTable = device.createBuffer({ label: "L1+L2 table", size: farTableWords.byteLength, usage });
  const farCoarseAtlas = device.createTexture({
    label: "L1+L2 atlas",
    size: [farAtlasDims.width, farAtlasDims.height, farAtlasDims.depth],
    format: "r8unorm",
    dimension: "3d",
    usage: textureUsage,
  });
  device.queue.writeBuffer(fineTable, 0, fineEmptyWords);
  device.queue.writeBuffer(farCoarseTable, 0, farTableWords);
  device.queue.writeTexture(
    { texture: farCoarseAtlas },
    farAtlasBytes,
    { bytesPerRow: farAtlasDims.width, rowsPerImage: farAtlasDims.height },
    { width: farAtlasDims.width, height: farAtlasDims.height, depthOrArrayLayers: farAtlasDims.depth }
  );
  // Extended 3-level window format: window[0].w = 1 (fine) | 2 (far) | 4 (coarse) | 8 (3-level) = 15.
  device.queue.writeBuffer(windowBuffer, 0, new Int32Array([0, 0, 0, 15, 0, 0, 0, 0]));
  const farRays = [
    { origin: [0, 0, 0], direction: [1, 0, 0], tMax: 200 },
    { origin: [0, 0, 0], direction: [-1, 0, 0], tMax: 200 },
    { origin: [0, 0, 0], direction: [0, 1, 0], tMax: 200 },
  ];
  const farOut = await traceBatch(farRays, fineTable, farCoarseTable, fineAtlas, farCoarseAtlas);
  const farHitKind = farOut.words[0];
  const farHitT = farOut.floats[1];
  const farHitNx = farOut.floats[8];
  const farEscNegX = farOut.words[GI_WORLD_TRACE_HIT_BYTES / 4];
  const farEscNegXT = farOut.floats[GI_WORLD_TRACE_HIT_BYTES / 4 + 1];
  const farEscPosY = farOut.words[2 * (GI_WORLD_TRACE_HIT_BYTES / 4)];
  const farEscPosYT = farOut.floats[2 * (GI_WORLD_TRACE_HIT_BYTES / 4) + 1];
  assert.equal(farHitKind, GI_WORLD_TRACE_KIND.hit, "L2 far wall at 106 m must hit");
  assert.ok(Math.abs(farHitT - 106.0) <= 3.0, `L2 far wall hit t=${farHitT} expected ~106.0 m`);
  assert.ok(farHitNx < -0.9, `L2 far wall hit normal.x=${farHitNx} must face -X`);
  assert.equal(farEscNegX, GI_WORLD_TRACE_KIND.escape, "open -X L2 ray must Escape at page -11 (-154 m from [0,0,0], +-161 m around page 0 center)");
  assert.ok(farEscNegXT >= 154.0, `open -X L2 escape t=${farEscNegXT} expected >= 154 m`);
  assert.equal(farEscPosY, GI_WORLD_TRACE_KIND.escape, "open +Y L2 ray must Escape at +63 m vertical bound");
  assert.ok(farEscPosYT >= 62.0, `open +Y L2 escape t=${farEscPosYT} expected >= 62 m`);
  farCoarseTable.destroy();
  farCoarseAtlas.destroy();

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
