import { giMissingLeafFeedbackWgsl } from "./gi_missing_leaf_feedback.js";
import { GI_CWBVH8_WORKGROUP, giCwbvh8RefractTraceCore8InlineWgsl } from "./gi_cwbvh8.js";
import { GI_SCENE_MATERIAL_WGSL, GI_SCENE_MATERIAL_WORKGROUP } from "./gi_scene_material.js";
import { GI_SCENE_RAY_WGSL } from "./gi_scene_query.js";

export const GI_CORE8_ALPHA_STATE_BYTES = 32;
export const GI_CORE8_ALPHA_INDIRECT_BYTES = 32;
export const GI_CORE8_ALPHA_INTERNAL_ARGS_BYTES = 48;
export const GI_CORE8_ALPHA_MATERIAL_ARGS_OFFSET = 16;
export const GI_CORE8_ALPHA_NONEMPTY_ARGS_OFFSET = 32;

export const GI_CORE8_ALPHA_FLAGS = {
  requireRefractive: 1 << 3,
  anyHit: 1 << 4,
  requireCastsShadow: 1 << 5,
  skipQualified: 1 << 6,
  retainGeometry: 1 << 7
} as const;

const GI_CORE8_ALPHA_STATE_WGSL = /* wgsl */ `
const CORE_ALPHA_SEARCH: u32 = 0u;
const CORE_ALPHA_WAIT: u32 = 1u;
const CORE_ALPHA_DONE: u32 = 2u;
// DONE + unresolved compact only: the cursor is dead; retain exact terminal provenance.
// x=reason (1 query,2 coverage,3 proved transparent final candidate), y=material slot
// for coverage/cap, z=raw sampled status for coverage / actual ordinal for cap.
// Structural query failure instead stores the last proved-transparent cursor ordinal/primitive.
const CORE_ALPHA_UNRES_QUERY:u32=1u;
const CORE_ALPHA_UNRES_COVERAGE:u32=2u;
const CORE_ALPHA_UNRES_REJECTION_LIMIT:u32=3u;
struct Core8AlphaState {
  afterAndPhase: vec4u,
  compact: vec4u,
}
`;

// The batch is in caller order. rules.x holds the Core8 mask and flags,
// rules.y the original instance filter, and rules.z the GI cone slope bits.
export function giCore8AlphaQueryWgsl(withWpo=false,partial=false,compacted=false,bankCount=1):string {
  if (compacted) {
    return /* wgsl */ `
${GI_SCENE_RAY_WGSL}
${GI_SCENE_MATERIAL_WGSL}
${GI_CORE8_ALPHA_STATE_WGSL}
${giMissingLeafFeedbackWgsl(giCwbvh8RefractTraceCore8InlineWgsl(GI_CWBVH8_WORKGROUP, 1, 16, true, withWpo,false,true,bankCount), partial)}
@group(0) @binding(0) var<storage, read> inRays: array<GiSceneRay>;
@group(0) @binding(1) var<storage, read_write> hits: array<GiSceneHit>;
@group(0) @binding(2) var<storage, read_write> state: array<Core8AlphaState>;
@group(0) @binding(3) var<storage, read_write> coverage: array<GiSceneMaterial>;
@group(0) @binding(4) var<uniform> waveLimit: vec4u;
@group(0) @binding(5) var<storage, read_write> candDispatch: array<atomic<u32>>;
@group(0) @binding(6) var<storage, read_write> outCandRays: array<GiSceneRay>;

fn core8_alpha_trace_compacted(lane: u32, ray: GiSceneRay, lid: u32, afterKey: vec3u) {
  let flags = ray.rules.x;
  if (flags & ${GI_CORE8_ALPHA_FLAGS.skipQualified}u) != 0u && (flags & 7u) == 0u {
    state[lane].compact = vec4u(bitcast<u32>(ray.directionFar.w), 0xffffffffu, 0u, 0u);
    state[lane].afterAndPhase = vec4u(0u, 0u, 0u, CORE_ALPHA_DONE);
    return;
  }
  let result = rfr_trace_with_alpha_candidate(
    ray.originNear.xyz, ray.directionFar.xyz, ray.originNear.w, ray.directionFar.w,
    flags & 7u, ray.rules.y, (flags & ${GI_CORE8_ALPHA_FLAGS.requireRefractive}u) != 0u,
    (flags & ${GI_CORE8_ALPHA_FLAGS.anyHit}u) != 0u,
    (flags & ${GI_CORE8_ALPHA_FLAGS.requireCastsShadow}u) != 0u, lid, afterKey
  );
  let packedCompact = rfr_pack_compact(result, ray.directionFar.w);
  if (result.status != RFR_QUERY_ALPHA) {
    state[lane].compact = packedCompact;
    state[lane].afterAndPhase = select(
      vec4u(0u, 0u, 0u, CORE_ALPHA_DONE),
      vec4u(CORE_ALPHA_UNRES_QUERY, afterKey.y, afterKey.z, CORE_ALPHA_DONE),
      result.status == RFR_QUERY_UNRESOLVED
    );
    return;
  }
  let candHit = rfr_alpha_candidate_hit(result);
  let slot = atomicAdd(&candDispatch[3], 1u);
  if (slot >= arrayLength(&outCandRays) || slot >= arrayLength(&hits)) {
    state[lane].compact = packedCompact;
    state[lane].afterAndPhase = vec4u(CORE_ALPHA_UNRES_QUERY, result.key.y, result.key.z, CORE_ALPHA_DONE);
    return;
  }
  var cRay = ray;
  cRay.rules.w = lane;
  outCandRays[slot] = cRay;
  hits[slot] = candHit;
  coverage[slot].emission.w = 0.0;
  state[lane].compact = vec4u(packedCompact.xy, candHit.identity.z, pack2x16unorm(result.barycentric));
  state[lane].afterAndPhase = vec4u(result.key, CORE_ALPHA_WAIT);
  atomicMax(&candDispatch[0], slot / ${GI_CWBVH8_WORKGROUP}u + 1u);
  atomicMax(&candDispatch[${GI_CORE8_ALPHA_MATERIAL_ARGS_OFFSET / 4}], slot / ${GI_SCENE_MATERIAL_WORKGROUP}u + 1u);
  atomicStore(&candDispatch[${GI_CORE8_ALPHA_NONEMPTY_ARGS_OFFSET / 4}], 1u);
}

@compute @workgroup_size(${GI_CWBVH8_WORKGROUP})
fn core8_alpha_query_first(@builtin(global_invocation_id) id: vec3u, @builtin(local_invocation_index) lid: u32) {
  if (id.x >= waveLimit.w || id.x >= arrayLength(&state) || id.x >= arrayLength(&inRays)) {
    return;
  }
  core8_alpha_trace_compacted(id.x, inRays[id.x], lid, vec3u(0u));
}

@compute @workgroup_size(${GI_CWBVH8_WORKGROUP})
fn core8_alpha_resume(@builtin(global_invocation_id) id: vec3u, @builtin(local_invocation_index) lid: u32) {
  if (id.x >= waveLimit.w || id.x >= arrayLength(&inRays)) {
    return;
  }
  let ray = inRays[id.x];
  let lane = ray.rules.w;
  if (lane >= arrayLength(&state)) {
    return;
  }
  let cursor = state[lane].afterAndPhase;
  if (cursor.w != CORE_ALPHA_WAIT) {
    return;
  }
  let sampled = coverage[id.x].emission.w;
  let savedMatSlot = state[lane].compact.z;
  let savedBaryPacked = state[lane].compact.w;
  if (sampled == 2.0) {
    state[lane].compact = vec4u(cursor.xyz, savedBaryPacked);
    state[lane].afterAndPhase.w = CORE_ALPHA_DONE;
    return;
  }
  state[lane].compact.z = 0u;
  state[lane].compact.w = 0u;
  if (sampled != 1.0) {
    state[lane].afterAndPhase = vec4u(CORE_ALPHA_UNRES_COVERAGE, savedMatSlot, bitcast<u32>(sampled), CORE_ALPHA_DONE);
    return;
  }
  core8_alpha_trace_compacted(lane, ray, lid, cursor.xyz);
}
`;
  }
  return /* wgsl */ `
${GI_SCENE_RAY_WGSL}
${GI_SCENE_MATERIAL_WGSL}
${GI_CORE8_ALPHA_STATE_WGSL}
${giMissingLeafFeedbackWgsl(giCwbvh8RefractTraceCore8InlineWgsl(GI_CWBVH8_WORKGROUP, 1, 16, true, withWpo,false,true,bankCount), partial)}
@group(0) @binding(0) var<storage, read> rays: array<GiSceneRay>;
@group(0) @binding(1) var<storage, read_write> hits: array<GiSceneHit>;
@group(0) @binding(2) var<storage, read_write> state: array<Core8AlphaState>;
@group(0) @binding(3) var<storage, read_write> coverage: array<GiSceneMaterial>;
@group(0) @binding(4) var<uniform> firstDispatch: vec4u;
@group(0) @binding(5) var<storage, read_write> candDispatch: array<atomic<u32>>;

fn core8_alpha_trace_lane(lane: u32, lid: u32, afterKey: vec3u) {
  let ray = rays[lane];
  let flags = ray.rules.x;
  if (flags & ${GI_CORE8_ALPHA_FLAGS.skipQualified}u) != 0u && (flags & 7u) == 0u {
    // A known sibling component of a paired shadow-volume request needs no BVH.
    state[lane].compact=vec4u(bitcast<u32>(ray.directionFar.w),0xffffffffu,0u,0u);
    state[lane].afterAndPhase=vec4u(0u,0u,0u,CORE_ALPHA_DONE);return;
  }
  let result = rfr_trace_with_alpha_candidate(
    ray.originNear.xyz, ray.directionFar.xyz, ray.originNear.w, ray.directionFar.w,
    flags & 7u, ray.rules.y, (flags & ${GI_CORE8_ALPHA_FLAGS.requireRefractive}u) != 0u,
    (flags & ${GI_CORE8_ALPHA_FLAGS.anyHit}u) != 0u,
    (flags & ${GI_CORE8_ALPHA_FLAGS.requireCastsShadow}u) != 0u, lid, afterKey
  );
  state[lane].compact = rfr_pack_compact(result, ray.directionFar.w);
  if (result.status != RFR_QUERY_ALPHA) {
    if result.status == RFR_QUERY_HIT && (flags & ${GI_CORE8_ALPHA_FLAGS.retainGeometry}u)!=0u { hits[lane] = rfr_alpha_candidate_hit(result); }
    state[lane].afterAndPhase = select(vec4u(0u,0u,0u,CORE_ALPHA_DONE),
      vec4u(CORE_ALPHA_UNRES_QUERY,afterKey.y,afterKey.z,CORE_ALPHA_DONE),result.status==RFR_QUERY_UNRESOLVED);
    return;
  }
  hits[lane] = rfr_alpha_candidate_hit(result);
  coverage[lane].emission.w = 0.0;
  state[lane].afterAndPhase = vec4u(result.key, CORE_ALPHA_WAIT);
  atomicMax(&candDispatch[0], lane / ${GI_CWBVH8_WORKGROUP}u + 1u);
  atomicMax(&candDispatch[${GI_CORE8_ALPHA_MATERIAL_ARGS_OFFSET / 4}], lane / ${GI_SCENE_MATERIAL_WORKGROUP}u + 1u);
  atomicStore(&candDispatch[${GI_CORE8_ALPHA_NONEMPTY_ARGS_OFFSET / 4}], 1u);
}

// Wave 0 starts strictly from cursor = 0 without reading state[id.x], eliminating full-buffer clearBuffer(state).
@compute @workgroup_size(${GI_CWBVH8_WORKGROUP})
fn core8_alpha_query_first(@builtin(global_invocation_id) id: vec3u, @builtin(local_invocation_index) lid: u32) {
  if (id.x >= arrayLength(&state)) { return; }
  hits[id.x].identity.x = 0u;
  if (id.x >= firstDispatch.w) { return; }
  core8_alpha_trace_lane(id.x, lid, vec3u(0u));
}

// Waves 1..N fuse prior-wave coverage resolution with next-candidate tracing in one dispatch.
@compute @workgroup_size(${GI_CWBVH8_WORKGROUP})
fn core8_alpha_resume(@builtin(global_invocation_id) id: vec3u, @builtin(local_invocation_index) lid: u32) {
  if (id.x >= arrayLength(&state)) { return; }
  let savedSurfaceYZ = hits[id.x].surface.yz;
  hits[id.x].identity.x = 0u;
  if (id.x >= firstDispatch.w) { return; }
  let cursor = state[id.x].afterAndPhase;
  if (cursor.w != CORE_ALPHA_WAIT) { return; }
  let sampled = coverage[id.x].emission.w;
  if (sampled == 2.0) {
    state[id.x].compact = vec4u(cursor.xyz, pack2x16unorm(savedSurfaceYZ));
    state[id.x].afterAndPhase.w = CORE_ALPHA_DONE;
    return;
  }
  if (sampled != 1.0) {
    // Missing routes and unevaluable coverage retain the unresolved sentinel.
    state[id.x].afterAndPhase=vec4u(CORE_ALPHA_UNRES_COVERAGE,hits[id.x].identity.z,bitcast<u32>(sampled),CORE_ALPHA_DONE);
    return;
  }
  core8_alpha_trace_lane(id.x, lid, cursor.xyz);
}
`;

}
export const GI_CORE8_ALPHA_QUERY_WGSL = giCore8AlphaQueryWgsl();

export function giCore8AlphaStepWgsl(compacted = false): string {
  if (compacted) {
    return /* wgsl */ `
${GI_SCENE_RAY_WGSL}
${GI_SCENE_MATERIAL_WGSL}
${GI_CORE8_ALPHA_STATE_WGSL}
@group(0) @binding(0) var<storage, read> inCandRays: array<GiSceneRay>;
@group(0) @binding(1) var<storage, read> coverage: array<GiSceneMaterial>;
@group(0) @binding(2) var<storage, read_write> state: array<Core8AlphaState>;
@group(0) @binding(3) var<uniform> firstDispatch: vec4u;

@compute @workgroup_size(${GI_CWBVH8_WORKGROUP})
fn core8_alpha_finalize(@builtin(global_invocation_id) id: vec3u) {
  if (id.x >= firstDispatch.w || id.x >= arrayLength(&inCandRays)) {
    return;
  }
  let lane = inCandRays[id.x].rules.w;
  if (lane >= arrayLength(&state) || state[lane].afterAndPhase.w != CORE_ALPHA_WAIT) {
    return;
  }
  let sampled = coverage[id.x].emission.w;
  let savedMatSlot = state[lane].compact.z;
  let savedBaryPacked = state[lane].compact.w;
  if (sampled == 2.0) {
    state[lane].compact = vec4u(state[lane].afterAndPhase.xyz, savedBaryPacked);
    state[lane].afterAndPhase.w = CORE_ALPHA_DONE;
  } else {
    state[lane].compact.z = 0u;
    state[lane].compact.w = 0u;
    if (sampled == 1.0) {
      state[lane].afterAndPhase = vec4u(CORE_ALPHA_UNRES_REJECTION_LIMIT, savedMatSlot, state[lane].afterAndPhase.y, CORE_ALPHA_DONE);
    } else {
      state[lane].afterAndPhase = vec4u(CORE_ALPHA_UNRES_COVERAGE, savedMatSlot, bitcast<u32>(sampled), CORE_ALPHA_DONE);
    }
  }
}
`;
  }
  return /* wgsl */ `
${GI_SCENE_RAY_WGSL}
${GI_SCENE_MATERIAL_WGSL}
${GI_CORE8_ALPHA_STATE_WGSL}
@group(0) @binding(0) var<storage, read> hits: array<GiSceneHit>;
@group(0) @binding(1) var<storage, read> coverage: array<GiSceneMaterial>;
@group(0) @binding(2) var<storage, read_write> state: array<Core8AlphaState>;
@group(0) @binding(3) var<uniform> firstDispatch: vec4u;

@compute @workgroup_size(${GI_CWBVH8_WORKGROUP})
fn core8_alpha_finalize(@builtin(global_invocation_id) id: vec3u) {
  if (id.x >= arrayLength(&state) || id.x >= firstDispatch.w || state[id.x].afterAndPhase.w != CORE_ALPHA_WAIT) { return; }
  let sampled = coverage[id.x].emission.w;
  if (sampled == 2.0) {
    state[id.x].compact = vec4u(state[id.x].afterAndPhase.xyz, pack2x16unorm(hits[id.x].surface.yz));
    state[id.x].afterAndPhase.w = CORE_ALPHA_DONE;
  } else if sampled==1.0 {
    // The last alpha candidate was truly rejected. This is service debt, not an opaque hit.
    state[id.x].afterAndPhase=vec4u(CORE_ALPHA_UNRES_REJECTION_LIMIT,hits[id.x].identity.z,hits[id.x].identity.y,CORE_ALPHA_DONE);
  } else {
    state[id.x].afterAndPhase=vec4u(CORE_ALPHA_UNRES_COVERAGE,hits[id.x].identity.z,bitcast<u32>(sampled),CORE_ALPHA_DONE);
  }
}
`;
}

export const GI_CORE8_ALPHA_STEP_WGSL = giCore8AlphaStepWgsl(false);

export function giCore8AlphaResetIndirectWgsl(slotsPerBank: number, strideWords: number,frontier=false,capacity=0xffffffff): string {
  return /* wgsl */ `
@group(0) @binding(0) var<storage, read_write> bankA: array<u32>;
@group(0) @binding(1) var<storage, read_write> bankB: array<u32>;
${frontier?"@group(0) @binding(2) var<storage,read_write> frontierArgs:array<u32>;@group(0) @binding(3) var<storage,read_write> frontierDebt:array<u32>;@group(0) @binding(4) var<storage,read_write> frontierReceipt:array<u32>;":""}

@compute @workgroup_size(1)
fn core8_alpha_reset_indirect(@builtin(global_invocation_id) gid: vec3u) {
  if (gid.x != 0u) { return; }
  if (bankA[${GI_CORE8_ALPHA_NONEMPTY_ARGS_OFFSET / 4}u] == 0u) { ${frontier?"frontierReceipt[0]=0u;frontierReceipt[1]=0u;frontierReceipt[2]=0u;frontierReceipt[3]=0u;":""}return; }
  ${frontier?`frontierReceipt[0]=frontierDebt[4];frontierReceipt[1]=min(frontierArgs[3],${capacity}u);frontierReceipt[2]=frontierArgs[11];frontierReceipt[3]=frontierDebt[3];frontierDebt[4]=0u;frontierDebt[0]=0u;frontierDebt[1]=1u;frontierDebt[2]=1u;frontierDebt[3]=0u;for(var k=0u;k<3u;k++){let base=k*4u;frontierArgs[base]=0u;frontierArgs[base+1u]=1u;frontierArgs[base+2u]=1u;frontierArgs[base+3u]=0u;}`:""}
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
