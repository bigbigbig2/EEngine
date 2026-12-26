import { GPU_INSTANCE_RECORD_WGSL, GPU_INSTANCE_FLAGS } from "../gpu/GpuInstanceAbi.js";
import { GEOMETRY_QUERY_INSTANCE_WGSL } from "../gpu/GeometryQueryInstanceAbi.js";

/** Shared affine truth. Bounds are computed once, independent of AS shards. */
export function geometryQueryTransformsWgsl(sparse = false): string {
  return /* wgsl */ `
${GPU_INSTANCE_RECORD_WGSL}
${GEOMETRY_QUERY_INSTANCE_WGSL}
@group(0) @binding(0) var<storage, read> source: array<EEngineInstanceRecord>;
@group(0) @binding(1) var<storage, read> identities: array<vec4u>;
@group(0) @binding(2) var<storage, read_write> output: array<GeometryQueryInstance>;
@group(0) @binding(3) var<storage, read_write> bounds: array<vec4f>;
${sparse ? "@group(0) @binding(4) var<storage, read> dirty_ordinals: array<u32>;" : ""}
@compute @workgroup_size(128)
fn main(@builtin(global_invocation_id) id: vec3u) {
  ${sparse ? "if (id.x >= dirty_ordinals[0]) { return; } let ordinal = dirty_ordinals[id.x + 1u];" : "let ordinal = id.x;"}
  if (ordinal >= arrayLength(&source)) { return; }
  let instance = source[ordinal];
  let lineage = identities[ordinal];
  var result: GeometryQueryInstance;
  var low = vec3f(0.0);
  var high = vec3f(0.0);
  var valid = eengine_instance_active(instance) && eengine_instance_virtual_geometry(instance) &&
    lineage.x != 0u && lineage.y == instance.instance_lifetime_generation && lineage.w != 0u;
  if (valid) {
    let model = eengine_instance_current_object_to_world(instance);
    // Invert the normalized linear part. Never normalize an object-space ray
    // direction: affine inversion must preserve its original parametric t.
    let magnitude = max(max(max(abs(model[0].x), abs(model[0].y)), abs(model[0].z)),
      max(max(max(abs(model[1].x), abs(model[1].y)), abs(model[1].z)),
        max(max(abs(model[2].x), abs(model[2].y)), abs(model[2].z))));
    if (magnitude == 0.0) { valid = false; }
    else {
      let a = model[0].xyz / magnitude;
      let b = model[1].xyz / magnitude;
      let c = model[2].xyz / magnitude;
      let r0 = cross(b, c);
      let r1 = cross(c, a);
      let r2 = cross(a, b);
      let determinant = dot(a, r0);
      if (determinant == 0.0) { valid = false; }
      else {
        let inverse = transpose(mat3x3f(r0, r1, r2)) * ((1.0 / determinant) / magnitude);
        let translation = -(inverse * model[3].xyz);
        let affine = array<vec4f, 3>(instance.current_affine_0, instance.current_affine_1, instance.current_affine_2);
        let inverse_affine = array<vec4f, 3>(vec4f(inverse[0], translation.x),
          vec4f(inverse[1], translation.y), vec4f(inverse[2], translation.z));
        for (var column = 0u; column < 3u; column++) {
          for (var row = 0u; row < 4u; row++) {
            result.objectToWorld[column * 4u + row] = affine[column][row];
            result.worldToObject[column * 4u + row] = inverse_affine[column][row];
          }
        }
        low = vec3f(3.402823466e38);
        high = vec3f(-3.402823466e38);
        for (var corner = 0u; corner < 8u; corner++) {
          let position = vec3f(select(instance.bounds_min.x, instance.bounds_max.x, (corner & 1u) != 0u),
            select(instance.bounds_min.y, instance.bounds_max.y, (corner & 2u) != 0u),
            select(instance.bounds_min.z, instance.bounds_max.z, (corner & 4u) != 0u));
          let world = (model * vec4f(position, 1.0)).xyz;
          low = min(low, world);
          high = max(high, world);
        }
        // Wind displacement is evaluated in world metres and the current
        // published wind contract clamps its length to <=16 m (WindState).
        // Conservative per-animated-instance bounds remain valid even when
        // the frame's wind changes without any rigid transform journal entry.
        if ((instance.flags & ${GPU_INSTANCE_FLAGS.WindAnimated}u) != 0u) {
          let rounding=max(abs(low),abs(high))*2.384185791e-7;
          low=low-vec3f(16.0)-rounding; high=high+vec3f(16.0)+rounding;
        }
        result.slotSetLifetimeRoot = array<u32, 4>(ordinal, lineage.x, lineage.y, 0u);
        result.shardGenerationMaskFlags = array<u32, 4>(0u, 0u,
          0xffffffffu, instance.flags);
      }
    }
  }

  if (!valid && eengine_instance_active(instance) && eengine_instance_virtual_geometry(instance)) {
    result.shardGenerationMaskFlags[3] = 0x80000000u;
  }
  // An inverse or transformed corner can overflow even when every source
  // component is finite. Such geometry cannot establish trusted visibility.
  var finite = all((bitcast<vec3u>(low) & vec3u(0x7f800000u)) != vec3u(0x7f800000u)) &&
    all((bitcast<vec3u>(high) & vec3u(0x7f800000u)) != vec3u(0x7f800000u));
  for (var word = 0u; word < 12u; word++) {
    finite = finite && (bitcast<u32>(result.worldToObject[word]) & 0x7f800000u) != 0x7f800000u;
  }
  if (!finite) {
    result.shardGenerationMaskFlags[3] = 0x80000000u;
  }
  if ((result.shardGenerationMaskFlags[3] & 0x80000000u) != 0u) {
    // The traversal checks this flag at the leaf. A zero/ordinary AABB could
    // be culled before that check and turn untrusted coverage into a miss.
    low = vec3f(-3.402823466e38);
    high = vec3f(3.402823466e38);
    result.shardGenerationMaskFlags[2] = 0xffffffffu;
  }

  output[ordinal] = result;
  bounds[ordinal * 2u] = vec4f(low, 0.0);
  bounds[ordinal * 2u + 1u] = vec4f(high, 0.0);
}
`;
}

/** Deterministic GPU block compaction. A source-slot window bounds TLAS
 * allocation and traversal scheduling; affine records remain shared globally.
 * Three dispatches publish count, offsets and complete compact primitive facts. */
