import { GI_CWBVH8_WORKGROUP, giCwbvh8RefractTraceCore8InlineWgsl } from "./gi_cwbvh8.js";
import { GI_SCENE_MATERIAL_WGSL, GI_SCENE_MATERIAL_WORKGROUP } from "./gi_scene_material.js";
import { GI_SCENE_RAY_WGSL } from "./gi_scene_query.js";

export const GI_CORE8_ALPHA_STATE_BYTES = 32;
export const GI_CORE8_ALPHA_INDIRECT_BYTES = 32;
export const GI_CORE8_ALPHA_MATERIAL_ARGS_OFFSET = 16;

export const GI_CORE8_ALPHA_FLAGS = {
  requireRefractive: 1 << 3,
  anyHit: 1 << 4,
  requireCastsShadow: 1 << 5
} as const;

const GI_CORE8_ALPHA_STATE_WGSL = /* wgsl */ `
const CORE_ALPHA_SEARCH: u32 = 0u;
const CORE_ALPHA_WAIT: u32 = 1u;
const CORE_ALPHA_DONE: u32 = 2u;
struct Core8AlphaState {
  afterAndPhase: vec4u,
  compact: vec4u,
}
`;

// The batch is in caller order. rules.x holds the Core8 mask and flags,
// rules.y the original instance filter, and rules.z the GI cone slope bits.
export const GI_CORE8_ALPHA_QUERY_WGSL = /* wgsl */ `
${GI_SCENE_RAY_WGSL}
${GI_SCENE_MATERIAL_WGSL}
${GI_CORE8_ALPHA_STATE_WGSL}
${giCwbvh8RefractTraceCore8InlineWgsl(GI_CWBVH8_WORKGROUP, 1, undefined, true)}
@group(0) @binding(0) var<storage, read> rays: array<GiSceneRay>;
@group(0) @binding(1) var<storage, read_write> hits: array<GiSceneHit>;
@group(0) @binding(2) var<storage, read_write> state: array<Core8AlphaState>;
@group(0) @binding(3) var<storage, read_write> coverage: array<GiSceneMaterial>;
@group(0) @binding(4) var<uniform> firstDispatch: vec4u;

@compute @workgroup_size(${GI_CWBVH8_WORKGROUP})
fn core8_alpha_query(@builtin(global_invocation_id) id: vec3u, @builtin(local_invocation_index) lid: u32) {
  if (id.x >= arrayLength(&state)) { return; }
  hits[id.x].identity.x = 0u;
  if (id.x >= firstDispatch.w) { return; }
  let cursor = state[id.x].afterAndPhase;
  if (cursor.w != CORE_ALPHA_SEARCH) { return; }
  let ray = rays[id.x];
  let flags = ray.rules.x;
  let result = rfr_trace_with_alpha_candidate(
    ray.originNear.xyz, ray.directionFar.xyz, ray.originNear.w, ray.directionFar.w,
    flags & 7u, ray.rules.y, (flags & ${GI_CORE8_ALPHA_FLAGS.requireRefractive}u) != 0u,
    (flags & ${GI_CORE8_ALPHA_FLAGS.anyHit}u) != 0u,
    (flags & ${GI_CORE8_ALPHA_FLAGS.requireCastsShadow}u) != 0u, lid, cursor.xyz
  );
  state[id.x].compact = rfr_pack_compact(result, ray.directionFar.w);
  if (result.status != RFR_QUERY_ALPHA) {
    state[id.x].afterAndPhase.w = CORE_ALPHA_DONE;
    return;
  }
  hits[id.x] = rfr_alpha_candidate_hit(result);
  coverage[id.x].emission.w = 0.0;
  state[id.x].afterAndPhase = vec4u(result.key, CORE_ALPHA_WAIT);
}
`;

export const GI_CORE8_ALPHA_STEP_WGSL = /* wgsl */ `
${GI_SCENE_RAY_WGSL}
${GI_SCENE_MATERIAL_WGSL}
${GI_CORE8_ALPHA_STATE_WGSL}
@group(0) @binding(0) var<storage, read> hits: array<GiSceneHit>;
@group(0) @binding(1) var<storage, read> coverage: array<GiSceneMaterial>;
@group(0) @binding(2) var<storage, read_write> state: array<Core8AlphaState>;
@group(0) @binding(3) var<storage, read_write> nextDispatch: array<atomic<u32>>;

@compute @workgroup_size(${GI_CWBVH8_WORKGROUP})
fn core8_alpha_step(@builtin(global_invocation_id) id: vec3u) {
  if (id.x >= arrayLength(&state) || state[id.x].afterAndPhase.w != CORE_ALPHA_WAIT) { return; }
  let sampled = coverage[id.x].emission.w;
  if (sampled == 1.0) {
    // Keep the exact last tested key, including its full cache triangle identity.
    state[id.x].afterAndPhase.w = CORE_ALPHA_SEARCH;
    atomicMax(&nextDispatch[0], id.x / ${GI_CWBVH8_WORKGROUP}u + 1u);
    atomicMax(&nextDispatch[${GI_CORE8_ALPHA_MATERIAL_ARGS_OFFSET / 4}], id.x / ${GI_SCENE_MATERIAL_WORKGROUP}u + 1u);
    return;
  }
  if (sampled == 2.0) {
    state[id.x].compact = vec4u(state[id.x].afterAndPhase.xyz, pack2x16unorm(hits[id.x].surface.yz));
  }
  // Missing routes and unevaluable coverage retain the unresolved sentinel.
  state[id.x].afterAndPhase.w = CORE_ALPHA_DONE;
}
`;
