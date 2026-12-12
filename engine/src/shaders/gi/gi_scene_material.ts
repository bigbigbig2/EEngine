import { GPU_INSTANCE_FLAGS } from "../../gpu/GpuInstanceAbi.js";
import { GI_SCENE_RAY_WGSL } from "./gi_scene_query.js";
import { giHitMaterialWgsl } from "./gi_hit_material.js";
import type { NativeMaterialProgram } from "../native/native_material.js";

export const GI_SCENE_MATERIAL_BYTES = 48;
export const GI_SCENE_MATERIAL_WORKGROUP = 32;

export const GI_SCENE_MATERIAL_WGSL = /* wgsl */ `
struct GiSceneMaterial {
  diffuse: vec4f,
  emission: vec4f,
  normal: vec4f,
}
`;

export const GI_MATERIAL_QUEUE_WGSL = /* wgsl */ `
${GI_SCENE_RAY_WGSL}
struct GiMaterialQueueSettings { range: vec4u, }
@group(0) @binding(0) var<storage, read> gi_hits: array<GiSceneHit>;
@group(0) @binding(1) var<storage, read> gi_routes: array<vec2u>;
@group(0) @binding(2) var<storage, read_write> gi_queue: array<u32>;
@group(0) @binding(3) var<storage, read_write> gi_args: array<atomic<u32>>;
@group(0) @binding(5) var<storage, read_write> gi_dispatch: array<vec4u>;
@group(0) @binding(4) var<uniform> gi_settings: GiMaterialQueueSettings;

@compute @workgroup_size(${GI_SCENE_MATERIAL_WORKGROUP})
fn gi_classify_material(@builtin(global_invocation_id) id: vec3u) {
  if id.x >= min(gi_settings.range.y, arrayLength(&gi_hits)) {
    return;
  }
  let hit = gi_hits[id.x];
  if hit.identity.x != 1u || hit.attributes.geometric.w == 0.0 || hit.identity.z >= arrayLength(&gi_routes) {
    return;
  }
  let pair = gi_routes[hit.identity.z];
  if gi_settings.range.w != 0u && (hit.identity.w & ${GPU_INSTANCE_FLAGS.AlphaTested}u) == 0u {
    return;
  }
  let route = select(pair.x, pair.y, gi_settings.range.w != 0u);
  if route == 0u || route > gi_settings.range.x {
    return;
  }
  let argsAt = (route - 1u) * 4u;
  let slot = atomicAdd(&gi_args[argsAt + 3u], 1u);
  let capacity = gi_settings.range.z;
  if slot < capacity {
    gi_queue[(route - 1u) * capacity + slot] = id.x;
  }
}

@compute @workgroup_size(${GI_SCENE_MATERIAL_WORKGROUP})
fn gi_finalize_material(@builtin(global_invocation_id) id: vec3u) {
  if id.x >= gi_settings.range.x { return; }
  let count = min(gi_settings.range.z, atomicLoad(&gi_args[id.x * 4u + 3u]));
  gi_dispatch[id.x] = vec4u((count + ${GI_SCENE_MATERIAL_WORKGROUP - 1}u) / ${GI_SCENE_MATERIAL_WORKGROUP}u, 1u, 1u, count);
}
`;

export function giSceneMaterialWgsl(program: NativeMaterialProgram, coverage: boolean): string {
  const assignments = program.inputs.flatMap((input, index) => {
    if (input.domain === "dynamic") {
      const values = Array.from({ length: 4 }, (_, component) =>
        `native_material_constant(base, ${program.constants.length + 2 + index * 4 + component}u)`).join(", ");
      return [`inputs.center[${index}u] = vec4f(${values});`,
        `inputs.x[${index}u] = inputs.center[${index}u];`, `inputs.y[${index}u] = inputs.center[${index}u];`];
    }
    if (input.name === "vertexColor") {
      return [`inputs.center[${index}u] = hit.attributes.color;`,
        `inputs.x[${index}u] = hit.attributes.color;`, `inputs.y[${index}u] = hit.attributes.color;`];
    }
    const uv = input.name === "uv0" ? "hit.uvUnknown.xy" : "hit.attributes.uv1Center.xy";
    const gradients = input.name === "uv0" ? "hit.attributes.uv0Footprint" : "hit.attributes.uv1Footprint";
    return [`inputs.center[${index}u] = vec4f(${uv}, 0.0, 0.0);`,
      `inputs.x[${index}u] = vec4f(${uv} + ${gradients}.xy, 0.0, 0.0);`,
      `inputs.y[${index}u] = vec4f(${uv} + ${gradients}.zw, 0.0, 0.0);`];
  });
  return /* wgsl */ `
${GI_SCENE_RAY_WGSL}
${GI_SCENE_MATERIAL_WGSL}
${giHitMaterialWgsl(program, coverage)}
@group(0) @binding(0) var<storage, read> gi_hits: array<GiSceneHit>;
@group(0) @binding(1) var<storage, read> gi_queue: array<u32>;
@group(0) @binding(2) var<storage, read> gi_counts: array<u32>;
@group(0) @binding(3) var<storage, read> gi_base: array<u32>;
@group(0) @binding(4) var<storage, read> gi_constants: array<f32>;
@group(0) @binding(5) var<storage, read_write> gi_materials: array<GiSceneMaterial>;
@group(0) @binding(6) var<uniform> gi_route: vec4u;

fn native_material_constant(base: u32, offset: u32) -> f32 {
  return gi_constants[base + offset];
}

@compute @workgroup_size(${GI_SCENE_MATERIAL_WORKGROUP})
fn gi_evaluate_material(@builtin(global_invocation_id) id: vec3u) {
  if id.x >= min(gi_route.y, gi_counts[gi_route.x * 4u + 3u]) {
    return;
  }
  let index = gi_queue[gi_route.x * gi_route.y + id.x];
  let hit = gi_hits[index];
  let base = gi_base[hit.identity.z];
  var inputs: NativeMaterialInputs;
  ${assignments.join("\n  ")}
  ${coverage ? `gi_materials[index].emission.w = f32(gi_hit_coverage(base, inputs) + 1u);` : /* wgsl */ `
  let material = gi_hit_material(base, inputs);
  let normal = hit.attributes.normal.xyz;
  let tangent = hit.attributes.tangent;
  let basis = mat3x3f(tangent.xyz, cross(normal, tangent.xyz) * tangent.w, normal);
  let raw = basis * material.tangentNormal;
  let lengthSquared = dot(raw, raw);
  var mapped = normal;
  if lengthSquared > 1.0e-20 && lengthSquared < 1.0e20 {
    mapped = raw * inverseSqrt(lengthSquared);
  }
  gi_materials[index].diffuse = vec4f(material.diffuse, 1.0);
  gi_materials[index].emission = vec4f(material.emission, gi_materials[index].emission.w);
  gi_materials[index].normal = vec4f(mapped, material.packedSpec);
`}
}
`;
}
