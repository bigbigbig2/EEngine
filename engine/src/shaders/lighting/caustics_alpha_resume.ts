import { GI_CWBVH8_WORKGROUP, giCwbvh8ResolveAttributesWgsl } from "../gi/gi_cwbvh8.js";
import { GI_SCENE_MATERIAL_WORKGROUP, GI_SCENE_MATERIAL_WGSL } from "../gi/gi_scene_material.js";
import { GI_SCENE_RAY_WGSL } from "../gi/gi_scene_query.js";

export const CAUSTICS_ALPHA_WORKGROUP = GI_CWBVH8_WORKGROUP;
export const CAUSTICS_OUTCOME_BYTES = 80;
export const CAUSTICS_ALPHA_JOB_BYTES = 240;
export const CAUSTICS_ALPHA_ARGS_BYTES = 48;
export const CAUSTICS_ALPHA_QUEUE_MATERIAL_ARGS_OFFSET = 16;
export const CAUSTICS_ALPHA_NONEMPTY_ARGS_OFFSET = 32;
export const CAUSTICS_ALPHA_INITIAL_MODE = 0xffffffff;
export const CAUSTICS_ALPHA_ARGS_RESET = new Uint32Array([0, 1, 1, 0, 0, 1, 1, 0, 0, 1, 1, 0]);

export const CAUSTICS_OUTCOME_WGSL = /* wgsl */ `
struct CausticPhotonOutcome {
  posAndValid: vec4f, // xyz = recv_pos, w = 1.0 if valid settled hit else 0.0
  dirAndMeta: vec4u,  // x = oct(cur_dir), y = recv_normal_oct, z = packed_th.x, w = packed_th.y
  identity:vec4u, // actual ordinal, material, product, generation
  geometry:vec4u, // primitive, bary U/V bits, actual receiver geom normal
  pathWeight:vec4f, // actual full precision spectral path throughput
}
`;

const CAUSTICS_ALPHA_JOB_WGSL = /* wgsl */ `
struct CausticAlphaJob {
  originAndRem: vec4f,    // xyz = cur_orig, w = rem_or_dslab
  dirAndIor: vec4f,       // xyz = cur_dir, w = ior_f1.x
  boundsAndF1: vec4f,     // x = phase1_tmin, y = phase1_tmax, z = ior_f1.y, w = 0.0
  stateAndMedium: vec4u,  // x = state_bits, y = medium.x, z = medium.y, w = flags | (step_iter << 8)
  normalsAndTh: vec4u,    // x = deferred_n_packed.x, y = deferred_n_packed.y, z = packed_th.x, w = packed_th.y
  photonId: vec4u,        // x = ix, y = iy, z = ez, w = photonIndex
  ray: GiSceneRay,
  hitIdentity: vec4u,
  hitGeometry: vec4u,
  hitSurface: vec4f,
  hitLocation: vec4u,
  physicalThroughput:vec4f,
  physicalOrigin:vec4f,
}
`;

export const CAUSTICS_ALPHA_ABI_WGSL = `${GI_SCENE_RAY_WGSL}${GI_SCENE_MATERIAL_WGSL}${CAUSTICS_OUTCOME_WGSL}${CAUSTICS_ALPHA_JOB_WGSL}`;

export const CAUSTICS_ALPHA_TRACE_BINDINGS_WGSL = /* wgsl */ `
struct CausticAlphaBatch {
  previousBase: u32,
  nextBase: u32,
  capacity: u32,
  photonBase: u32,
}

@group(0) @binding(1) var<storage, read_write> caustic_outcomes: array<CausticPhotonOutcome>;
@group(0) @binding(2) var<storage, read_write> caustic_alpha_jobs: array<CausticAlphaJob>;
@group(0) @binding(3) var<storage, read_write> caustic_alpha_next: array<atomic<u32>>;
@group(0) @binding(4) var<storage, read> caustic_alpha_coverage: array<GiSceneMaterial>;
@group(0) @binding(5) var<uniform> caustic_alpha_batch: CausticAlphaBatch;
@group(0) @binding(6) var<uniform> caustic_alpha_previous: vec4u;

fn caustics_alpha_reserve() -> u32 {
  let index = atomicAdd(&caustic_alpha_next[3], 1u);
  if (index >= caustic_alpha_batch.capacity) {
    atomicAdd(&caustic_alpha_next[7], 1u);
    return 0xffffffffu;
  }
  atomicMax(&caustic_alpha_next[0], index / ${CAUSTICS_ALPHA_WORKGROUP}u + 1u);
  atomicMax(&caustic_alpha_next[${CAUSTICS_ALPHA_QUEUE_MATERIAL_ARGS_OFFSET / 4}], index / ${GI_SCENE_MATERIAL_WORKGROUP}u + 1u);
  atomicStore(&caustic_alpha_next[${CAUSTICS_ALPHA_NONEMPTY_ARGS_OFFSET / 4}], 1u);
  return caustic_alpha_batch.nextBase + index;
}
`;

/** Reuse the V5 attribute and footprint decoder directly from paused caustic photon records. */
export function causticsAlphaResolveAttributesWgsl(bankCount: number, withWpo = false): string {
  return giCwbvh8ResolveAttributesWgsl(bankCount, {
    bindings: /* wgsl */ `
      ${CAUSTICS_ALPHA_JOB_WGSL}
      @group(0) @binding(6) var<storage, read> jobs: array<CausticAlphaJob>;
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
