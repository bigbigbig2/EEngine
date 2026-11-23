// Independent CPU encoders and a synthetic world writer for GI world (scheme S)
// isolation oracles. Mirrors GI_WORLD_STORE_ABI only through the exported ABI
// constants; the codecs are re-derived from their definitions here.
import { GI_WORLD_STORE_ABI as STORE } from "../../../.test-dist/render/gi/v3/GiV3Abi.js";

export function rgb9e5Pack([r, g, b]) {
  const clamp = (v) => Math.min(65408, Math.max(0, Number.isFinite(v) ? v : 0));
  const c = [clamp(r), clamp(g), clamp(b)];
  const maximum = Math.max(...c);
  if (!(maximum > 2 ** -24)) return 0;
  let exponent = Math.max(-16, Math.floor(Math.log2(maximum))) + 16;
  let denominator = 2 ** (exponent - 24);
  if (Math.floor(maximum / denominator + 0.5) >= 512) {
    exponent++;
    denominator *= 2;
  }
  const m = c.map((v) => Math.min(511, Math.floor(v / denominator + 0.5)));
  return (m[0] | (m[1] << 9) | (m[2] << 18) | (exponent << 27)) >>> 0;
}

export function rgb9e5Unpack(word) {
  const scale = 2 ** ((word >>> 27) - 24);
  return [(word & 511) * scale, ((word >>> 9) & 511) * scale, ((word >>> 18) & 511) * scale];
}

export function albedoPack([r, g, b], coverage) {
  const byte = (v) => Math.round(Math.min(1, Math.max(0, v)) * 255);
  return (byte(Math.sqrt(r)) | (byte(Math.sqrt(g)) << 8) | (byte(Math.sqrt(b)) << 16) | (byte(coverage) << 24)) >>> 0;
}

export function normalPack(normal, twoSided = false, masked = false) {
  const [x, y, z] = normal;
  const l1 = Math.max(Math.abs(x) + Math.abs(y) + Math.abs(z), 1e-20);
  let p = [x / l1, y / l1];
  if (z < 0) p = [(1 - Math.abs(p[1])) * (p[0] >= 0 ? 1 : -1), (1 - Math.abs(p[0])) * (p[1] >= 0 ? 1 : -1)];
  const q = p.map((v) => Math.floor(Math.min(1, Math.max(0, v * 0.5 + 0.5)) * 32767 + 0.5));
  return (q[0] | (q[1] << 15) | (twoSided ? 1 << 30 : 0) | (masked ? 2 ** 31 : 0)) >>> 0;
}

export function wrap(c, d) {
  return ((c % d) + d) % d;
}

/** Exact squared box distance from every cell to the nearest set cell (8³), voxels. */
export function boxDistanceSquared(occupied) {
  const result = new Float64Array(512).fill(Infinity);
  const cells = [];
  for (let cell = 0; cell < 512; cell++) if (occupied[cell]) cells.push([cell & 7, (cell >> 3) & 7, cell >> 6]);
  for (let cell = 0; cell < 512; cell++) {
    const a = [cell & 7, (cell >> 3) & 7, cell >> 6];
    for (const b of cells) {
      let s = 0;
      for (let axis = 0; axis < 3; axis++) {
        const gap = Math.max(Math.abs(a[axis] - b[axis]) - 1, 0);
        s += gap * gap;
      }
      result[cell] = Math.min(result[cell], s);
    }
  }
  return result;
}

/**
 * Write a synthetic built world directly into a GiVoxelWorld's buffers.
 * bricks: [{ level, coord:[x,y,z], status?: "surface"|"empty"|"pending",
 *            voxels: [{ cell, albedo, coverage, emissive, normal, twoSided, faces, samples,
 *                       plane? (signed offset of a planar voxel from the cell centre along
 *                       its normal, in voxels; absent = box voxel) }] }]
 * Returns per-brick voxel index lists (same order as `voxels`).
 */
export function writeSyntheticWorld(device, world, bricks, { serial = 0 } = {}) {
  const capacity = world.capacity;
  const settings = capacity.settings;
  const D = settings.logicalBricksPerAxis;
  const words = new Uint32Array(capacity.bricksBytes / 4);
  const voxelWords = new Uint32Array(capacity.voxelsBytes / 4);
  for (let ring = 0; ring < capacity.ringCount; ring++) {
    words.set([0x80000000, 0x80000000, 0x80000000, STORE.lookupStatus.outside], capacity.lookupWordBase + ring * 4);
  }
  words.fill(0xffffffff, capacity.chunkOwnerWordBase, capacity.chunkOwnerWordBase + capacity.chunkCapacity);
  let nextChunk = 0;
  const indices = [];
  bricks.forEach((brick, slot) => {
    const ring = brick.level * D ** 3 + wrap(brick.coord[0], D) + D * (wrap(brick.coord[1], D) + D * wrap(brick.coord[2], D));
    const key = new Uint32Array(new Int32Array(brick.coord).buffer);
    const status = brick.status ?? "surface";
    const voxels = [...(brick.voxels ?? [])].sort((a, b) => a.cell - b.cell);
    const statusWord =
      status === "pending"
        ? STORE.lookupStatus.pending
        : status === "empty" || voxels.length === 0
          ? STORE.lookupStatus.empty
          : STORE.lookupStatus.surface | (slot << 8);
    words.set([key[0], key[1], key[2], statusWord], capacity.lookupWordBase + ring * 4);
    const base = capacity.slotWordBase + slot * STORE.slotWords;
    words.set([key[0], key[1], key[2], brick.level, 1, STORE.slotState.built, voxels.length, 0], base);
    const chunks = Math.ceil(voxels.length / STORE.chunkVoxels);
    for (let c = 0; c < STORE.maximumChunksPerBrick; c++) {
      words[base + STORE.slot.chunks + c] = c < chunks ? nextChunk + c : 0xffffffff;
      if (c < chunks) words[capacity.chunkOwnerWordBase + nextChunk + c] = (slot | (c << 16)) >>> 0;
    }
    const occupied = new Uint8Array(512);
    for (const voxel of voxels) occupied[voxel.cell] = 1;
    for (let w = 0; w < 16; w++) {
      let bits = 0;
      for (let b = 0; b < 32; b++) if (occupied[w * 32 + b]) bits |= 1 << b;
      words[base + STORE.slot.occupancy + w] = bits >>> 0;
    }
    const distance = boxDistanceSquared(occupied);
    for (let w = 0; w < 128; w++) {
      let packed = 0;
      for (let i = 0; i < 4; i++) {
        const squared = distance[w * 4 + i];
        const value = voxels.length === 0 ? 255 : Math.min(254, Math.floor(Math.sqrt(squared)));
        packed |= value << (i * 8);
      }
      words[base + STORE.slot.distance + w] = packed >>> 0;
    }
    const list = [];
    voxels.forEach((voxel, rank) => {
      const index = (nextChunk + Math.floor(rank / STORE.chunkVoxels)) * STORE.chunkVoxels + (rank % STORE.chunkVoxels);
      const at = index * capacity.voxelWords;
      voxelWords[at + STORE.voxel.material] = albedoPack(voxel.albedo ?? [0.5, 0.5, 0.5], voxel.coverage ?? 1);
      voxelWords[at + STORE.voxel.emissive] = rgb9e5Pack(voxel.emissive ?? [0, 0, 0]);
      voxelWords[at + STORE.voxel.normal] = normalPack(voxel.normal ?? [0, 1, 0], voxel.twoSided, (voxel.coverage ?? 1) < 1);
      voxelWords[at + STORE.voxel.history] = voxel.samples ?? 0;
      voxelWords[at + STORE.voxel.updated] = serial;
      if (voxel.plane !== undefined) {
        voxelWords[at + STORE.voxel.shape] = STORE.shape.planar | Math.round((Math.max(-1, Math.min(1, voxel.plane)) + 1) * 127.5);
      } else if (voxel.emptySubcells !== undefined) {
        // GI world V4 unit B: a box voxel's empty 2x2x2 sub-cells (bit x + 2y + 4z).
        voxelWords[at + STORE.voxel.shape] = voxel.emptySubcells & STORE.shape.subcellEmpty;
      }
      (voxel.faces ?? []).forEach((face, i) => {
        voxelWords[at + STORE.voxel.faces + i] = rgb9e5Pack(face);
      });
      list.push(index);
    });
    nextChunk += chunks;
    indices.push(list);
  });
  device.queue.writeBuffer(world.bricks, 0, words);
  device.queue.writeBuffer(world.voxels, 0, voxelWords);
  const control = new Uint32Array(capacity.controlWords);
  control[STORE.control.freeChunks] = capacity.chunkCapacity - nextChunk;
  device.queue.writeBuffer(world.control, 0, control);
  return indices;
}

/**
 * Minimal directional VSM sampling product: two clip levels covering +-500 m,
 * every descriptor resident (FINE) at atlas slot 0, atlas cleared to `depth`.
 * depth 0 never occludes; depth 1 occludes every receiver above z = 0 for the
 * identity light view (vsm_depth_visibility: stored > reference).
 */
export async function syntheticVsm(device, depth) {
  const words = new Uint32Array(120);
  const floats = new Float32Array(words.buffer);
  floats.set([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1], 0);
  for (let level = 0; level < 16; level++) floats.set([-500, -500, 1000, 0], 16 + level * 4);
  words.set([4, 64, 4, 1], 80);
  words.set([2, 0, 0, 0], 84);
  floats.set([0, 0, 0, 0], 88);
  floats.set([0, 100, 0.01, 1], 92);
  floats.set([0, 0, 0, 1], 100);
  const constants = device.createBuffer({ size: 1024, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
  device.queue.writeBuffer(constants, 0, words);
  const descriptors = device.createBuffer({ size: 2 * 20 * 16, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST });
  device.queue.writeBuffer(descriptors, 0, new Uint32Array(2 * 20 * 4));
  const atlasTexture = device.createTexture({
    size: [72, 72],
    format: "depth32float",
    usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.RENDER_ATTACHMENT
  });
  const encoder = device.createCommandEncoder();
  encoder
    .beginRenderPass({
      colorAttachments: [],
      depthStencilAttachment: {
        view: atlasTexture.createView(),
        depthClearValue: depth,
        depthLoadOp: "clear",
        depthStoreOp: "store"
      }
    })
    .end();
  device.queue.submit([encoder.finish()]);
  await device.queue.onSubmittedWorkDone();
  return {
    source: { constants: { buffer: constants }, descriptors: { buffer: descriptors }, atlas: atlasTexture.createView() },
    atlasTexture,
    destroy: () => {
      constants.destroy();
      descriptors.destroy();
    }
  };
}

export async function readWords(device, buffer, offset = 0, size = buffer.size) {
  const staging = device.createBuffer({ size, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST });
  try {
    const encoder = device.createCommandEncoder();
    encoder.copyBufferToBuffer(buffer, offset, staging, 0, size);
    device.queue.submit([encoder.finish()]);
    await staging.mapAsync(GPUMapMode.READ);
    return new Uint32Array(staging.getMappedRange()).slice();
  } finally {
    staging.destroy();
  }
}
