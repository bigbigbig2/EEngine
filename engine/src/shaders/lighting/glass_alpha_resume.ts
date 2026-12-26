import { GI_CWBVH8_WORKGROUP, giCwbvh8ResolveAttributesWgsl } from "../gi/gi_cwbvh8.js";
import { GI_SCENE_MATERIAL_WORKGROUP, GI_SCENE_MATERIAL_WGSL } from "../gi/gi_scene_material.js";
import { GI_SCENE_RAY_WGSL } from "../gi/gi_scene_query.js";

export const GLASS_ALPHA_JOB_BYTES = 240;
export const GLASS_ALPHA_ARGS_BYTES = 48;
export const GLASS_ALPHA_QUEUE_MATERIAL_ARGS_OFFSET = 16;
export const GLASS_ALPHA_NONEMPTY_ARGS_OFFSET = 32;
export const GLASS_ALPHA_INITIAL_RANGE_MODE = 0xffffffff;
export const GLASS_ALPHA_DEFERRED_SLICE_MODE = 0xfffffffe;
export const GLASS_ALPHA_ARGS_RESET = new Uint32Array([0, 1, 1, 0, 0, 1, 1, 0, 0, 1, 1, 0]);

export const GLASS_ALPHA_SLICE_WGSL = /* wgsl */ `
@group(0) @binding(0) var<storage, read> frameArgs: array<u32>;
@group(0) @binding(1) var<storage, read_write> sliceArgs: vec4u;
@group(0) @binding(2) var<uniform> slice: vec4u;

@compute @workgroup_size(1)
fn glass_alpha_slice() {
  // slice.z holds the admitted checkpoint count. Each input tile can
  // fill at most one continuation record per 8x8 pixel.
  let remaining = frameArgs[0] - min(frameArgs[0], slice.w);
  sliceArgs = vec4u(min(remaining, slice.z / ${GI_CWBVH8_WORKGROUP}u), 1u, 1u, 0u);
}
`;

/**
 * In-pass 1-thread deferred-slice admission + wave-bank reset.
 * Reads deferred tile count from bankA[slice.x], writes sliceArgs for the next deferred slice,
 * and resets wave argument slots in bankA/bankB while preserving bankA[slice.x..] (deferred header/list).
 */
export function glassAlphaSliceAndResetWgsl(slotsPerBank: number, strideWords: number): string {
  return /* wgsl */ `
@group(0) @binding(0) var<storage, read_write> bankA: array<u32>;
@group(0) @binding(1) var<storage, read_write> bankB: array<u32>;
@group(0) @binding(2) var<storage, read_write> sliceArgs: vec4u;
@group(0) @binding(3) var<uniform> slice: vec4u; // x=deferredWordBase, y=0, z=capacity, w=tileBase

@compute @workgroup_size(1)
fn glass_alpha_slice_and_reset() {
  let deferredCount = bankA[slice.x];
  let remaining = deferredCount - min(deferredCount, slice.w);
  sliceArgs = vec4u(min(remaining, slice.z / ${GI_CWBVH8_WORKGROUP}u), 1u, 1u, 0u);
  for (var s = 0u; s < ${slotsPerBank}u; s++) {
    let b = s * ${strideWords}u;
    bankA[b + 0u] = 0u; bankA[b + 1u] = 1u; bankA[b + 2u] = 1u; bankA[b + 3u] = 0u;
    bankA[b + 4u] = 0u; bankA[b + 5u] = 1u; bankA[b + 6u] = 1u; bankA[b + 7u] = 0u;
    bankA[b + 8u] = 0u; bankA[b + 9u] = 1u; bankA[b + 10u] = 1u; bankA[b + 11u] = 0u;
    bankB[b + 0u] = 0u; bankB[b + 1u] = 1u; bankB[b + 2u] = 1u; bankB[b + 3u] = 0u;
    bankB[b + 4u] = 0u; bankB[b + 5u] = 1u; bankB[b + 6u] = 1u; bankB[b + 7u] = 0u;
    bankB[b + 8u] = 0u; bankB[b + 9u] = 1u; bankB[b + 10u] = 1u; bankB[b + 11u] = 0u;
  }
}
`;
}

const GLASS_ALPHA_JOB_WGSL = /* wgsl */ `
struct GlassAlphaJob {
  originAndInternal: vec4f,
  directionAndReflectionX: vec4f,
  reflectionAndRadiance: vec4u,
  codesAndPath: vec4u,
  mediumAndFlags: vec4u,
  phaseAndLane: vec4u,
  reflectionHit: vec4u,
  transmissionHit: vec4u,
  ray: GiSceneRay,
  hitIdentity: vec4u,
  hitGeometry: vec4u,
  hitSurface: vec4f,
  hitLocation: vec4u,
}
`;

export const GLASS_ALPHA_ABI_WGSL = `${GI_SCENE_RAY_WGSL}${GI_SCENE_MATERIAL_WGSL}${GLASS_ALPHA_JOB_WGSL}`;

export const GLASS_ALPHA_TRACE_BINDINGS_WGSL = /* wgsl */ `
struct GlassAlphaBatch {
  previousBase: u32,
  nextBase: u32,
  capacity: u32,
  tileBase: u32,
}

@group(0) @binding(7) var<storage, read_write> glass_alpha_jobs: array<GlassAlphaJob>;
@group(0) @binding(8) var<storage, read_write> glass_alpha_next: array<atomic<u32>>;
@group(0) @binding(9) var<storage, read> glass_alpha_coverage: array<GiSceneMaterial>;
@group(0) @binding(10) var<uniform> glass_alpha_batch: GlassAlphaBatch;
@group(0) @binding(11) var<uniform> glass_alpha_previous: vec4u;

fn glass_alpha_reserve() -> u32 {
  let index = atomicAdd(&glass_alpha_next[3], 1u);
  if (index >= glass_alpha_batch.capacity) {
    atomicAdd(&glass_alpha_next[7], 1u);
    return 0xffffffffu;
  }
  atomicMax(&glass_alpha_next[0], index / ${GI_CWBVH8_WORKGROUP}u + 1u);
  atomicMax(&glass_alpha_next[${GLASS_ALPHA_QUEUE_MATERIAL_ARGS_OFFSET / 4}], index / ${GI_SCENE_MATERIAL_WORKGROUP}u + 1u);
  atomicStore(&glass_alpha_next[${GLASS_ALPHA_NONEMPTY_ARGS_OFFSET / 4}], 1u);
  return glass_alpha_batch.nextBase + index;
}

fn glass_alpha_record_deferred(tile_index: u32) -> bool {
  let deferred_base = glass_alpha_previous.x;
  let bitmap_words = glass_alpha_previous.y;
  let max_tiles = glass_alpha_previous.z;
  if (deferred_base == 0u || tile_index >= max_tiles) {
    return false;
  }
  let word = tile_index >> 5u;
  if (word >= bitmap_words) {
    return false;
  }
  atomicAdd(&glass_alpha_next[deferred_base + 1u], 1u);
  let bit = 1u << (tile_index & 31u);
  let prev = atomicOr(&glass_alpha_next[deferred_base + 4u + word], bit);
  if ((prev & bit) == 0u) {
    let dslot = atomicAdd(&glass_alpha_next[deferred_base], 1u);
    if (dslot < max_tiles) {
      atomicStore(&glass_alpha_next[deferred_base + 4u + bitmap_words + dslot], tile_index);
    }
  }
  return true;
}

fn glass_alpha_deferred_tile(deferred_index: u32) -> u32 {
  let deferred_base = glass_alpha_previous.x;
  let bitmap_words = glass_alpha_previous.y;
  let max_tiles = glass_alpha_previous.z;
  if (deferred_base == 0u) {
    return 0xffffffffu;
  }
  let count = min(max_tiles, atomicLoad(&glass_alpha_next[deferred_base]));
  if (deferred_index >= count) {
    return 0xffffffffu;
  }
  return atomicLoad(&glass_alpha_next[deferred_base + 4u + bitmap_words + deferred_index]);
}
`;

/** Reuse the V5 attribute and footprint decoder, starting at the paused record. */
export function glassAlphaResolveAttributesWgsl(bankCount: number, withWpo = false): string {
  return giCwbvh8ResolveAttributesWgsl(bankCount, {
    bindings: /* wgsl */ `
      ${GLASS_ALPHA_JOB_WGSL}
      @group(0) @binding(6) var<storage, read> jobs: array<GlassAlphaJob>;
      @group(0) @binding(8) var<uniform> settings: vec4u; // x = job base, y = admitted capacity
      @group(0) @binding(9) var<uniform> dispatch: vec4u; // w = attempted job count
    `,
    load: /* wgsl */ `
  if (id.x >= settings.y || id.x >= arrayLength(&gi_hits)) { return; }
  if (id.x >= dispatch.w) {
    gi_hits[id.x].identity.x = 0u;
    return;
  }
  let index = settings.x + id.x;
  var hit: GiSceneHit;
  hit.identity = jobs[index].hitIdentity;
  hit.geometry = jobs[index].hitGeometry;
  hit.surface = jobs[index].hitSurface;
  hit.work.z = jobs[index].hitLocation.x;
  hit.uvUnknown.w = bitcast<f32>(jobs[index].hitLocation.y);
  gi_hits[id.x] = hit;
  let ray = jobs[index].ray;
    `,
  }, withWpo);
}
