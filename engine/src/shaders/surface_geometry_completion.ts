import { GPU_INSTANCE_RECORD_WGSL } from "../gpu/GpuInstanceAbi.js";
import { GPU_FRAME_INSTANCE_WGSL } from "../gpu/GpuFrameInstanceAbi.js";
import { GPU_VISIBILITY_KEY_WGSL } from "../gpu/GpuVisibilityKeyAbi.js";
import { WINNER_INTERPOLATION_WGSL } from "./winner_interpolation.js";
import { residentSurfaceReaderWgsl } from "./resident_surface_reader.js";

/** Geometry owns reconstruction. The frame cache contains clips and triangle
 * addressing only; shading attributes come from immutable resident geometry,
 * after a winner has been resolved. Named corners avoid private dynamic arrays.
 * geometry_needs is a compile-time consumer dependency mask. */
export function surfaceGeometryCompletionWgsl(needs?: number, narrow = false, bankCount = 4): string {
  const staged = false;
  const sourceLocal=needs!==undefined&&(needs&(1<<19))!==0;
  const required = (mask: number) => needs === undefined || (needs & mask) !== 0;
  const attributes = (corner: number): string => /* wgsl */ `
    ${
      required((1 << 5) | (1 << 11) | (1 << 14))
        ? `if (geometry_needs & ((1u << 5u) | (1u << 11u) | (1u << 14u))) != 0u {
      let normal = surface_source_vertex_normal(vertex_${corner});
      result.normal.p${corner} = vec4f(normals * normal.xyz, normal.w);
    }`
        : ""
    }
    ${
      required((1 << 6) | (1 << 12))
        ? `if (geometry_needs & ((1u << 6u) | (1u << 12u))) != 0u {
      let tangent = surface_source_vertex_tangent(vertex_${corner});
      result.tangent.p${corner} = vec4f((transform * vec4f(tangent.xyz, 0.0)).xyz,
        tangent.w * hot_instance_det_sign(instance.flags));
    }`
        : ""
    }
    var uv0 = vec2f(0.0);
    var uv1 = vec2f(0.0);
    ${required(1 << 1) ? `if (geometry_needs & (1u << 1u)) != 0u { uv0 = surface_source_vertex_uv(vertex_${corner}, 0u); }` : ""}
    ${required(1 << 2) ? `if (geometry_needs & (1u << 2u)) != 0u { uv1 = surface_source_vertex_uv(vertex_${corner}, 1u); }` : ""}
    ${!narrow || required((1 << 1) | (1 << 2)) ? `result.uv.p${corner} = vec4f(uv0, uv1);` : ""}
    ${
      required(1 << 3)
        ? `if (geometry_needs & (1u << 3u)) != 0u {
      result.uv2.p${corner} = vec4f(surface_source_vertex_uv(vertex_${corner}, 2u), 0.0, 0.0);
    }`
        : ""
    }
    ${required(1 << 4) ? `if (geometry_needs & (1u << 4u)) != 0u { result.color.p${corner} = surface_source_vertex_color(vertex_${corner}); }` : ""}
`;
  const corners = [0, 1, 2]
    .map(
      (corner) => /* wgsl */ `
  let vertex_${corner} = triangle[${corner}u];
  if vertex_${corner} >= count.x { return result; }
  let position_${corner} = surface_source_vertex_position(vertex_${corner});
  let world_${corner} = vec4f(hot_instance_world_position(instance, position_${corner}), 1.0);
  if world_needed { result.position.p${corner} = world_${corner}; }
  ${sourceLocal ? `result.source_local.p${corner}=vec4f(position_${corner},1.0);` : ""}
  let clip_${corner} = settings.view_projection * world_${corner};
  { ${attributes(corner)} }
`
    )
    .join("\n");
  return /* wgsl */ `
${GPU_INSTANCE_RECORD_WGSL}
${GPU_FRAME_INSTANCE_WGSL}
${GPU_VISIBILITY_KEY_WGSL}
${WINNER_INTERPOLATION_WGSL}
${residentSurfaceReaderWgsl(bankCount)}
struct GeometryCorners { p0: vec4f, p1: vec4f, p2: vec4f, }
struct GeometryCompletion {
  flags: u32,
  coefficients: WinnerCoefficients,
  normal: GeometryCorners,
  tangent: GeometryCorners,
  ${!narrow || required((1 << 1) | (1 << 2)) ? "uv: GeometryCorners," : ""}
  ${!narrow || required(1 << 4) ? "color: GeometryCorners," : ""}
  ${!narrow || required(1 << 3) ? "uv2: GeometryCorners," : ""}
  position: GeometryCorners,
  ${sourceLocal?"source_local: GeometryCorners,":""}
  world_plane: vec4f,
}
${
  staged
    ? `struct GeometryResolved {
  flags: u32,
  vertices: vec3u,
  coefficients: WinnerCoefficients,
  position: GeometryCorners,
  world_plane: vec4f,
}
// Uses invocation-private source addresses established by the one resolve.
// No key decode, source_load, triangle lookup or position recovery here.
fn geometry_complete_attributes(resolved: GeometryResolved, instance: EEngineFrameInstanceRecord) -> GeometryCompletion {
  var result: GeometryCompletion;
  result.flags = resolved.flags;
  result.position = resolved.position;
  result.world_plane = resolved.world_plane;
  result.coefficients = resolved.coefficients;
  let transform = hot_instance_object_to_world(instance);
  let normals = hot_instance_normal_matrix(instance);
  ${[0, 1, 2].map((corner) => `{\nlet vertex_${corner} = resolved.vertices[${corner}];\n${attributes(corner)}\n}`).join("\n")}
  return result;
}`
    : ""
}
fn geometry_complete_resolved(decoded: EEngineVisibilityKeyResolveResult,
  work: EEngineResolvedGeometryWork, instance: EEngineFrameInstanceRecord) -> ${staged ? "GeometryResolved" : "GeometryCompletion"} {
  var result: ${staged ? "GeometryResolved" : "GeometryCompletion"};
  let count = surface_source_load(work);
  if decoded.local_primitive >= count.y { return result; }
  let triangle = surface_source_triangle(decoded.local_primitive);
  result.flags = instance.flags;
  let transform = hot_instance_object_to_world(instance);
  let normals = hot_instance_normal_matrix(instance);
  let world_needed = (geometry_needs & ((1u << 5u) | (1u << 6u) | (1u << 7u) | (1u << 8u) |
    (1u << 10u) | (1u << 11u) | (1u << 12u) | (1u << 13u) | (1u << 14u))) != 0u;
  ${corners}
  result.coefficients = winner_build_coefficients(clip_0, clip_1, clip_2);
  if world_needed {
    let raw = cross(result.position.p1.xyz - result.position.p0.xyz, result.position.p2.xyz - result.position.p0.xyz);
    let length2 = dot(raw, raw);
    var normal = vec3f(0.0, 0.0, 1.0);
    if length2 > 1e-20 { normal = raw * inverseSqrt(length2); }
    result.world_plane = vec4f(normal, -dot(normal, result.position.p0.xyz));
  }
  return result;
}
`;
}
