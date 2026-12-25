import { RAY_MATERIAL_INPUT, RAY_MATERIAL_INPUT_NAMES } from "../native/native_ray_material_context.js";
import { GPU_INSTANCE_FLAGS } from "../../gpu/GpuInstanceAbi.js";
import { GI_SCENE_RAY_WGSL } from "./gi_scene_query.js";
import { giHitMaterialWgsl } from "./gi_hit_material.js";
import type { NativeMaterialProgram } from "../native/native_material.js";

export const GI_SCENE_MATERIAL_BYTES = 48;
// diffuse.w is a shading-product qualification, not opacity. Both are exact
// at this ray; only the former may enter a direction-independent cell.
export const GI_SCENE_MATERIAL_STATUS = Object.freeze({ cacheable: 1, rayDependent: 2 });
export const GI_SCENE_MATERIAL_WORKGROUP = 32;
export const GI_SCENE_MATERIAL_SCAN_WORKGROUP = 256;

/** Explicit negative reason codes written to `diffuse.w` (shading) or `emission.w` (coverage)
 * as `-f32(reason)` when a hit cannot be evaluated through any Native material route (Card C C6). */
export const GI_MATERIAL_UNRESOLVED_REASON = Object.freeze({
  unsupportedInput: 1,
  missingSlot: 2,
  degenerateFootprint: 3,
  transparent: 4,
  missingBindingSet: 5,
  missingCoverage: 6,
});
export const GI_MATERIAL_UNRESOLVED_TAG = 0x80000000;

export const GI_SCENE_MATERIAL_WGSL = /* wgsl */ `
const GI_MATERIAL_CACHEABLE: f32 = ${GI_SCENE_MATERIAL_STATUS.cacheable}.0;
const GI_MATERIAL_RAY_DEPENDENT: f32 = ${GI_SCENE_MATERIAL_STATUS.rayDependent}.0;
struct GiSceneMaterial {
  diffuse: vec4f,
  emission: vec4f,
  normal: vec4f,
}
`;

export const GI_MATERIAL_QUEUE_WGSL = /* wgsl */ `
${GI_SCENE_RAY_WGSL}
${GI_SCENE_MATERIAL_WGSL}
struct GiMaterialQueueSettings { range: vec4u, }
@group(0) @binding(0) var<storage, read> gi_hits: array<GiSceneHit>;
@group(0) @binding(1) var<storage, read> gi_routes: array<vec2u>;
@group(0) @binding(2) var<storage, read_write> gi_tickets: array<vec2u>;
// Two u32 words per route: [2*r] = route hit count, [2*r + 1] = exclusive prefix offset in gi_queue.
@group(0) @binding(3) var<storage, read_write> gi_counts: array<atomic<u32>>;
@group(0) @binding(4) var<uniform> gi_settings: GiMaterialQueueSettings;
@group(0) @binding(5) var<storage, read_write> gi_dispatch: array<vec4u>;
@group(0) @binding(6) var<storage, read_write> gi_queue: array<u32>;
@group(0) @binding(7) var<storage, read_write> gi_materials: array<GiSceneMaterial>;

fn gi_stamp_unresolved(index: u32, isCoverage: bool, reason: u32) {
  let code = -f32(max(reason, 1u));
  if isCoverage {
    gi_materials[index].emission.w = code;
  } else {
    gi_materials[index].diffuse.w = code;
  }
}

@compute @workgroup_size(64)
fn gi_clear_material_counters(
  @builtin(workgroup_id) wg: vec3u,
  @builtin(local_invocation_index) lid: u32
) {
  if (wg.x != 0u || wg.y != 0u || wg.z != 0u) {
    return;
  }
  let n = arrayLength(&gi_counts);
  for (var i = lid; i < n; i += 64u) {
    atomicStore(&gi_counts[i], 0u);
  }
}

@compute @workgroup_size(64)
fn gi_clear_material_indirect(
  @builtin(workgroup_id) wg: vec3u,
  @builtin(local_invocation_index) lid: u32
) {
  if (wg.x != 0u || wg.y != 0u || wg.z != 0u) {
    return;
  }
  let nc = arrayLength(&gi_counts);
  for (var i = lid; i < nc; i += 64u) {
    atomicStore(&gi_counts[i], 0u);
  }
  let n = arrayLength(&gi_dispatch);
  for (var i = lid; i < n; i += 64u) {
    gi_dispatch[i] = vec4u(0u);
  }
}

@compute @workgroup_size(${GI_SCENE_MATERIAL_WORKGROUP})
fn gi_classify_material(@builtin(global_invocation_id) id: vec3u) {
  let limit = min(gi_settings.range.y, arrayLength(&gi_hits));
  if id.x < arrayLength(&gi_tickets) {
    gi_tickets[id.x] = vec2u(0u, 0u);
  }
  if id.x >= limit {
    return;
  }
  let hit = gi_hits[id.x];
  if hit.identity.x != 1u {
    return;
  }
  let isCoverage = gi_settings.range.w != 0u;
  if isCoverage && (hit.identity.w & ${GPU_INSTANCE_FLAGS.AlphaTested}u) == 0u {
    return;
  }
  if hit.attributes.geometric.w == 0.0 {
    gi_stamp_unresolved(id.x, isCoverage, ${GI_MATERIAL_UNRESOLVED_REASON.degenerateFootprint}u);
    return;
  }
  if hit.identity.z >= arrayLength(&gi_routes) {
    gi_stamp_unresolved(id.x, isCoverage, ${GI_MATERIAL_UNRESOLVED_REASON.missingSlot}u);
    return;
  }
  let pair = gi_routes[hit.identity.z];
  let route = select(pair.x, pair.y, isCoverage);
  if (route & 0x80000000u) != 0u {
    gi_stamp_unresolved(id.x, isCoverage, route & 0x7fffffffu);
    return;
  }
  if route == 0u || route > gi_settings.range.x {
    gi_stamp_unresolved(id.x, isCoverage, ${GI_MATERIAL_UNRESOLVED_REASON.missingSlot}u);
    return;
  }
  let slot = atomicAdd(&gi_counts[(route - 1u) * 2u], 1u);
  let capacity = gi_settings.range.z;
  if slot < capacity && id.x < arrayLength(&gi_tickets) {
    gi_tickets[id.x] = vec2u(route, slot);
  }
}

var<workgroup> wg_route_scan: array<u32, ${GI_SCENE_MATERIAL_SCAN_WORKGROUP}>;

@compute @workgroup_size(${GI_SCENE_MATERIAL_SCAN_WORKGROUP})
fn gi_finalize_material(
  @builtin(workgroup_id) wg: vec3u,
  @builtin(local_invocation_index) lid: u32
) {
  if (wg.x != 0u || wg.y != 0u || wg.z != 0u) {
    return;
  }
  let numRoutes = gi_settings.range.x;
  let cap = gi_settings.range.z;
  var base = 0u;
  var runningTotal = 0u;
  while base < numRoutes {
    let r = base + lid;
    var c = 0u;
    if r < numRoutes {
      c = min(cap, atomicLoad(&gi_counts[r * 2u]));
    }
    wg_route_scan[lid] = c;
    workgroupBarrier();
    for (var step = 0u; step < 8u; step++) {
      let stride = 1u << step;
      let srcIdx = select(0u, lid - stride, lid >= stride);
      let addend = select(0u, wg_route_scan[srcIdx], lid >= stride);
      workgroupBarrier();
      wg_route_scan[lid] += addend;
      workgroupBarrier();
    }
    let prefix = runningTotal + wg_route_scan[lid] - c;
    if r < numRoutes {
      atomicStore(&gi_counts[r * 2u], c);
      atomicStore(&gi_counts[r * 2u + 1u], prefix);
      gi_dispatch[r] = vec4u((c + ${GI_SCENE_MATERIAL_WORKGROUP - 1}u) / ${GI_SCENE_MATERIAL_WORKGROUP}u, 1u, 1u, prefix);
    }
    runningTotal += wg_route_scan[${GI_SCENE_MATERIAL_SCAN_WORKGROUP - 1}u];
    workgroupBarrier();
    base += ${GI_SCENE_MATERIAL_SCAN_WORKGROUP}u;
  }
}

@compute @workgroup_size(${GI_SCENE_MATERIAL_WORKGROUP})
fn gi_scatter_material(@builtin(global_invocation_id) id: vec3u) {
  let limit = min(gi_settings.range.y, arrayLength(&gi_tickets));
  if id.x >= limit {
    return;
  }
  let ticket = gi_tickets[id.x];
  if ticket.x == 0u || ticket.x > gi_settings.range.x {
    return;
  }
  let routeIdx = ticket.x - 1u;
  let prefix = atomicLoad(&gi_counts[routeIdx * 2u + 1u]);
  let dst = prefix + ticket.y;
  if dst < arrayLength(&gi_queue) {
    gi_queue[dst] = id.x;
  }
}
`;

export function giSceneMaterialWgsl(program: NativeMaterialProgram, coverage: boolean): string {
  const reportUnresolved = (reason: string) => coverage
    ? `gi_materials[index].emission.w = -f32(${reason});`
    : `gi_materials[index].diffuse = vec4f(0.0, 0.0, 0.0, -f32(${reason}));`;
  const needsRayContext = program.inputs.some(input => RAY_MATERIAL_INPUT_NAMES.includes(input.name));
  const rayExpressions = {
    [RAY_MATERIAL_INPUT.outgoing]: "vec4f(gi_hit_ray_outgoing(hit), 0.0)",
    [RAY_MATERIAL_INPUT.geometricNormal]: "vec4f(gi_hit_authored_geometric_normal(hit), 0.0)",
    [RAY_MATERIAL_INPUT.front]: "vec4f(f32(gi_hit_authored_front(hit)), 0.0, 0.0, 0.0)",
    // This owner evaluates actual world/secondary/coverage rays, even when a
    // ray happens to originate at the view camera. Never primary camera raster.
    [RAY_MATERIAL_INPUT.primary]: "vec4f(0.0)",
  } as Readonly<Record<string, string>>;
  const assignments = program.inputs.flatMap((input, index) => {
    const rayExpression = rayExpressions[input.name];
    if (input.domain === "geometry" && rayExpression !== undefined) {
      // Directional radiance is evaluated at this actual ray; no artificial
      // camera-oriented derivatives or different ray direction for a UV neighbor.
      return [`inputs.center[${index}u] = ${rayExpression};`,
        `inputs.x[${index}u] = inputs.center[${index}u];`, `inputs.y[${index}u] = inputs.center[${index}u];`];
    }
    if (input.domain === "dynamic") {
      const values = Array.from({ length: 4 }, (_, component) =>
        `native_material_constant(base, ${program.constants.length + 2 + index * 4 + component}u)`).join(", ");
      return [`inputs.center[${index}u] = vec4f(${values});`,
        `inputs.x[${index}u] = inputs.center[${index}u];`, `inputs.y[${index}u] = inputs.center[${index}u];`];
    }
    if(input.name==="_eeSourceObjectPosition"){
      // Only center is part of the R3 static world closure; the R6 height
      // differential sits outside this projection. Never invent a UV1 value.
      if((program.inputPointCounts[index]??1)!==1)throw new RangeError("Source object position world derivatives require an explicit profile");
      return [`if((hit.identity.w & ${GPU_INSTANCE_FLAGS.AuthoredSourceObjectPosition}u)==0u||hit.attributes.uv1Footprint.w!=1.0){${reportUnresolved(`${GI_MATERIAL_UNRESOLVED_REASON.unsupportedInput}u`)}return;}`,
        `inputs.center[${index}u]=vec4f(hit.attributes.uv1Center.xy,hit.attributes.uv1Footprint.x,1.0);`];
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
  var index = id.x;
  var hit: GiSceneHit;
  var base = 0u;
  if gi_route.z != 0u {
    let limit = min(gi_route.y, arrayLength(&gi_hits));
    if index >= limit {
      return;
    }
    hit = gi_hits[index];
    if hit.identity.x != 1u ${coverage ? `|| (hit.identity.w & ${GPU_INSTANCE_FLAGS.AlphaTested}u) == 0u` : ""} {
      ${coverage ? "" : `if index < arrayLength(&gi_materials) {
        gi_materials[index].diffuse = vec4f(0.0);
      }`}
      return;
    }
    if hit.attributes.geometric.w == 0.0 {
      if index < arrayLength(&gi_materials) {
        ${reportUnresolved(`${GI_MATERIAL_UNRESOLVED_REASON.degenerateFootprint}u`)}
      }
      return;
    }
    if hit.identity.z >= arrayLength(&gi_base) {
      if index < arrayLength(&gi_materials) {
        ${reportUnresolved(`${GI_MATERIAL_UNRESOLVED_REASON.missingSlot}u`)}
      }
      return;
    }
    base = gi_base[hit.identity.z];
    if (base & 0x80000000u) != 0u {
      if index < arrayLength(&gi_materials) {
        ${reportUnresolved("max(base & 0x7fffffffu, 1u)")}
      }
      return;
    }
  } else {
    let routeCount = min(gi_route.y, gi_counts[gi_route.x * 2u]);
    if id.x >= routeCount {
      return;
    }
    let queueOffset = gi_counts[gi_route.x * 2u + 1u];
    index = gi_queue[queueOffset + id.x];
    hit = gi_hits[index];
    base = gi_base[hit.identity.z];
  }
  ${needsRayContext ? `if (!gi_hit_ray_context_valid(hit)) {
    if index < arrayLength(&gi_materials) { ${reportUnresolved("1u")} }
    return;
  }` : ""}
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
  gi_materials[index].diffuse = vec4f(material.diffuse, ${needsRayContext ? "GI_MATERIAL_RAY_DEPENDENT" : "GI_MATERIAL_CACHEABLE"});
  gi_materials[index].emission = vec4f(material.emission, material.packedCoat);
  gi_materials[index].normal = vec4f(mapped, material.packedSpec);
`}
}
`;
}
