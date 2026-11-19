export const GI_QUERY_ABI = Object.freeze({
  inputBytes: 80,
  stateBytes: 128,
  resultByteOffset: 96,
  nodeWords: 28,
  brickWords: 8,
  cellMaskWords: 36,
  cellsPerBrick: 512,
  queueHeaderWords: 10,
  queueWalkOffset: 16,
  queueExactOffset: 28,
  controlWords: 16,
  batchFixedBytes: 112, // parameters and control, plus the separately sized round arena
  fieldWorkgroupStorageBytes: 4608,
  invalid: 0xffffffff,
  status: Object.freeze({
    pending: 0,
    voxelHit: 1,
    exactHit: 2,
    miss: 3,
    outside: 4,
    missing: 5,
    stale: 6,
    fault: 7,
    budget: 8,
    overflow: 9,
    cell: 10,
    exactCell: 11,
  }),
  counters: Object.freeze({
    fault: 0,
    fieldBytes: 1,
    distanceReads: 2,
    ddaSteps: 3,
    skippedCells: 4,
    nodes: 5,
    exactCells: 6,
    fragmentTests: 7,
    fieldBricks: 8,
  }),
});

// Public to internal GPU producers/consumers, not the public Renderer API.
// t is in units of direction. Self metadata only suppresses the same source
// instance/primitive/side within its numerical uncertainty interval.
export const GI_QUERY_ABI_WGSL = /* wgsl */ `
const GI_INVALID = 0xffffffffu;
const GI_PENDING = 0u;
const GI_VOXEL_HIT = 1u;
const GI_EXACT_HIT = 2u;
const GI_MISS = 3u;
const GI_OUTSIDE = 4u;
const GI_MISSING = 5u;
const GI_STALE = 6u;
const GI_FAULT = 7u;
const GI_BUDGET = 8u;
const GI_OVERFLOW = 9u;
const GI_CELL = 10u;
const GI_EXACT_CELL = 11u;

struct GiQueryInput {
  origin: vec4f,             // xyz, t_min
  direction: vec4f,          // xyz, t_max
  instance_identity: vec4u,
  geometry_identity: vec4u,
  self_hit: vec4u,           // side, bitcast(max self t), enabled, start-only resolved/unused sentinel
}
struct GiQueryState {
  ray: GiQueryInput,
  cursor: vec4u,             // t, window, local cell, interval end (t lanes are f32 bits)
  result: vec4u,             // status, fragment, attachment, side
  hit: vec4u,                // t, bary U/V, closest uncertain t (f32 bits)
}
struct GiQueueRound {
  read_head: u32,
  write_head: u32,
  payload: u32,
  capacity: u32,
}
fn gi_query_finite(value: vec3f) -> bool {
  return all((bitcast<vec3u>(value) & vec3u(0x7f800000u)) != vec3u(0x7f800000u));
}
fn gi_query_self(ray: GiQueryInput, instance: vec4u, geometry_id: vec4u, side: u32, t: f32) -> bool {
  return ray.self_hit.z != 0u && ray.self_hit.x == side && t <= bitcast<f32>(ray.self_hit.y) &&
    all(ray.instance_identity == instance) && all(ray.geometry_identity == geometry_id);
}
// Scale the local reconstruction error by the dot product with the geometric
// normal. Never offset by a voxel-sized constant or exclude a whole instance.
fn gi_query_offset(position: vec3f, normal: vec3f, direction: vec3f, error: vec3f) -> vec3f {
  let magnitude = dot(abs(normal), abs(error) + abs(position) * 0.0000002384185791);
  let offset = normal * select(-magnitude, magnitude, dot(normal, direction) >= 0.0);
  var displaced = position + offset;
  // PBRT OffsetRayOrigin: round away from the surface after the addition.
  for (var axis = 0u; axis < 3u; axis++) {
    if (offset[axis] == 0.0) {
      continue;
    }
    let value = displaced[axis];
    if (value == 0.0) {
      displaced[axis] = bitcast<f32>(select(0x80800000u, 0x00800000u, offset[axis] > 0.0));
    } else {
      let bits = bitcast<u32>(value);
      displaced[axis] = bitcast<f32>(select(bits - 1u, bits + 1u, (value > 0.0) == (offset[axis] > 0.0)));
    }
  }
  return displaced;
}
`;
