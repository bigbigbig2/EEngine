import { RAY_MATERIAL_INPUT } from "../native/native_ray_material_context.js";
import type { NativeMaterialProgram } from "../native/native_material.js";
import type { NativeVisibilityShader } from "../native/native_coverage.js";
import { nativeCoverageEvaluationWgsl } from "../native/native_coverage.js";
import { vsmGeometryWgsl } from "../../gpu/GpuVsmGeometryAbi.js";
import { VSM_PROJECTION_CONSTANT_BYTES } from "../../gpu/GpuVsmProjectionAbi.js";
import {
  VSM_GEOMETRY_CONSTANTS_WGSL,
  VSM_TRIANGLE_PAGE_MATH_WGSL,
  VSM_POLYGON_CLIP_WGSL,
  vsmResidentPullWgsl,
  type VsmAttributeLayout
} from "./vsm_geometry.js";
import { residentGeometryBanks } from "../resident_geometry.js";
import { ALPHA_HASH_WGSL } from "../alpha_hash.js";
import {
  foliageWindConsumerLayoutEntries,
  foliageWindConsumerWgsl
} from "../foliage/foliage_wind.js";

export function vsmCoverageAttributes(program: NativeMaterialProgram | null, hashed = false): number {
  if (program === null) {
    return 0;
  }
  let mask = hashed ? 64 : 0;
  const names = new Set(
    program.inputs
      .filter((input) => input.domain !== "dynamic" && input.domain !== "nonlocal")
      .map((input) => input.name)
  );
  if (
    ["normal", "worldNormal", "viewNormal", "tangent", "worldTangent", "viewDirection"].some((name) =>
      names.has(name)
    )
  ) {
    mask |= 3;
  }
  if (["position", "worldPosition", "viewPosition"].some((name) => names.has(name))) {
    mask |= 1;
  }
  if (names.has("tangent") || names.has("worldTangent")) {
    mask |= 4;
  }
  if (names.has("uv0") || names.has("uv1")) {
    mask |= 8;
  }
  if (names.has("uv2")) {
    mask |= 16;
  }
  if (names.has("vertexColor")) {
    mask |= 32;
  }
  return mask;
}

export function vsmAttributeLayout(mask: number): VsmAttributeLayout {
  let vectors = 1;
  const field = (bit: number) => ((mask & bit) !== 0 ? vectors++ : -1);
  return Object.freeze({
    world: field(1),
    normal: field(2),
    tangent: field(4),
    uv01: field(8),
    uv2: field(16),
    color: field(32),
    object: field(64),
    get vectors() {
      return vectors;
    }
  });
}

/** Page clipping happens before rasterization. MASK reconstructs all attributes
 * on the ORIGINAL triangle plane, so generated fan edges cannot introduce new
 * material-gradient seams. No interpolated nonlinear material result is cached. */
export function vsmPreparedRasterShader(
  program: NativeMaterialProgram | null,
  materialLayout: readonly GPUBindGroupLayoutEntry[],
  attributes: VsmAttributeLayout,
  pageWords: number,
  clipDistances: boolean,
  hashed = false,
  windEnabled = false,
  bankCount = 4
): NativeVisibilityShader {
  const needsColdInstances = windEnabled || hashed;
  const mask = vsmCoverageAttributes(program, hashed);
  const rayFront = program?.inputs.some(input => input.name === RAY_MATERIAL_INPUT.front) ?? false;
  // Private sided coverage requires only actual triangle orientation. Other
  // ray inputs are not silently replaced by a light/camera representative.
  // R3: When coverage depends only on affine vertex attributes (uv0/uv1/uv2/color/object)
  // and never on world/normal/tangent, interpolate attributes directly from the vertex stage
  // instead of re-fetching 3 resident vertices + transforms + wind WPO per fragment.
  const fastInterpolated = program !== null && (mask & 7) === 0;
  const hasUv01 = (mask & 8) !== 0;
  const hasUv2 = (mask & 16) !== 0;
  const hasColor = (mask & 32) !== 0;
  const hasObject = (mask & 64) !== 0;
  const attribute = (slot: number) => `vsm_attribute(record.meshlet, ids, weights, ${slot}u)`;
  const world = (mask & 1) !== 0 ? attribute(attributes.world) : "vec4f(0.0)";
  const expressions: Record<string, string> = fastInterpolated
    ? {
        cameraPosition: "vec4f(coverage_view.camera_position.xyz, 1.0)",
        [RAY_MATERIAL_INPUT.front]: "vec4f(f32(front_facing != (fragment.ray_mirrored!=0u)),0.0,0.0,0.0)",
        [RAY_MATERIAL_INPUT.primary]: "vec4f(0.0)",
        uv0: hasUv01 ? "vec4f(fragment.uv01.xy, 0.0, 0.0)" : "",
        uv1: hasUv01 ? "vec4f(fragment.uv01.zw, 0.0, 0.0)" : "",
        uv2: hasUv2 ? "vec4f(fragment.uv2, 0.0, 0.0)" : "",
        vertexColor: hasColor ? "fragment.color" : ""
      }
    : {
        position: "world",
        worldPosition: "world",
        viewPosition: "view_matrix * world",
        cameraPosition: "vec4f(camera_position.xyz, 1.0)",
        [RAY_MATERIAL_INPUT.front]: "vec4f(f32(front_facing != hot_instance_mirrored(frame_instances[prepared[record.meshlet].instance_slot].flags)),0.0,0.0,0.0)",
        [RAY_MATERIAL_INPUT.primary]: "vec4f(0.0)",
        normal: "vec4f(normal, authored_normal.w)",
        worldNormal: "vec4f(normal, authored_normal.w)",
        viewNormal: "view_matrix * vec4f(normal, 0.0)",
        tangent: "vec4f(tangent, tangent_w)",
        worldTangent: "vec4f(tangent, tangent_w)",
        viewDirection: "vec4f(vsm_normal(camera_position.xyz - world.xyz, normal), 0.0)",
        uv0: attributes.uv01 < 0 ? "" : `vec4f(${attribute(attributes.uv01)}.xy, 0.0, 0.0)`,
        uv1: attributes.uv01 < 0 ? "" : `vec4f(${attribute(attributes.uv01)}.zw, 0.0, 0.0)`,
        uv2: attributes.uv2 < 0 ? "" : `vec4f(${attribute(attributes.uv2)}.xy, 0.0, 0.0)`,
        vertexColor: attributes.color < 0 ? "" : attribute(attributes.color)
      };
  const inputs =
    program?.inputs
      .map((input, slot) => {
        const uniform = input.domain === "dynamic" || input.domain === "nonlocal";
        const value = uniform
          ? program.instanceInputs
            ? `vec4f(${Array.from({ length: 4 }, (_, lane) => `native_material_constant(entry.x, ${program.constants.length + 2 + slot * 4 + lane}u)`).join(", ")})`
            : `frame_inputs[${slot}u]`
          : expressions[input.name];
        if (!value) {
          throw new RangeError(`Unsupported VSM coverage input '${input.name}'`);
        }
        return `let input_${slot} = ${value};
  inputs.center[${slot}u] = input_${slot};
  inputs.x[${slot}u] = input_${slot}${uniform ? "" : ` + dpdx(input_${slot})`};
  inputs.y[${slot}u] = input_${slot}${uniform ? "" : ` + dpdy(input_${slot})`};`;
      })
      .join("\n") ?? "";
  const fastVaryingDecls = fastInterpolated
    ? [
        "@location(0) @interpolate(flat) material: u32,",
        hasUv01 ? "@location(1) uv01: vec4f," : "",
        hasUv2 ? "@location(2) uv2: vec2f," : "",
        hasColor ? "@location(3) color: vec4f," : "",
        hasObject ? "@location(4) object_pos: vec3f," : "",
        hasObject ? "@location(5) @interpolate(flat) hash_seed: u32," : "",
        rayFront ? "@location(6) @interpolate(flat) ray_mirrored: u32," : ""
      ]
        .filter(Boolean)
        .join("\n  ")
    : "";
  const fastVertexEmit = fastInterpolated
    ? (() => {
        const lines: string[] = [
          "let fast_header = prepared[record.meshlet];",
          "output.material = fast_header.material;"
        ];
        if (rayFront) lines.push("output.ray_mirrored = u32(hot_instance_mirrored(frame_instances[fast_header.instance_slot].flags));");
        if (hasUv01 || hasUv2 || hasColor || hasObject) {
          lines.push("let fast_cluster = hot_raster_cluster_read(&source_heap, fast_header.descriptor_slot);");
        }
        if (clipDistances) {
          if (hasUv01 || hasUv2 || hasColor || hasObject) {
            lines.push("let fast_vid = ids[vertex];");
          }
          if (hasUv01) {
            lines.push(
              "output.uv01 = vec4f(resident_uv(fast_cluster, fast_vid, 0u), resident_uv(fast_cluster, fast_vid, 1u));"
            );
          }
          if (hasUv2) {
            lines.push("output.uv2 = resident_uv(fast_cluster, fast_vid, 2u);");
          }
          if (hasColor) {
            lines.push("output.color = resident_color(fast_cluster, fast_vid);");
          }
          if (hasObject) {
            lines.push(
              "let fast_inst = source_instances[fast_header.instance_slot];",
              "output.object_pos = resident_position(fast_cluster, fast_vid);",
              "output.hash_seed = alpha_hash_instance_seed(fast_header.instance_slot, fast_inst.instance_lifetime_generation);"
            );
          }
        } else {
          if (hasUv01 || hasUv2 || hasColor || hasObject) {
            lines.push("let fw0 = 1.0 - bary.x - bary.y; let fw1 = bary.x; let fw2 = bary.y;");
          }
          if (hasUv01) {
            lines.push(
              "output.uv01 = vec4f(resident_uv(fast_cluster, ids.x, 0u), resident_uv(fast_cluster, ids.x, 1u)) * fw0 + vec4f(resident_uv(fast_cluster, ids.y, 0u), resident_uv(fast_cluster, ids.y, 1u)) * fw1 + vec4f(resident_uv(fast_cluster, ids.z, 0u), resident_uv(fast_cluster, ids.z, 1u)) * fw2;"
            );
          }
          if (hasUv2) {
            lines.push(
              "output.uv2 = resident_uv(fast_cluster, ids.x, 2u) * fw0 + resident_uv(fast_cluster, ids.y, 2u) * fw1 + resident_uv(fast_cluster, ids.z, 2u) * fw2;"
            );
          }
          if (hasColor) {
            lines.push(
              "output.color = resident_color(fast_cluster, ids.x) * fw0 + resident_color(fast_cluster, ids.y) * fw1 + resident_color(fast_cluster, ids.z) * fw2;"
            );
          }
          if (hasObject) {
            lines.push(
              "let fast_inst = source_instances[fast_header.instance_slot];",
              "output.object_pos = resident_position(fast_cluster, ids.x) * fw0 + resident_position(fast_cluster, ids.y) * fw1 + resident_position(fast_cluster, ids.z) * fw2;",
              "output.hash_seed = alpha_hash_instance_seed(fast_header.instance_slot, fast_inst.instance_lifetime_generation);"
            );
          }
        }
        return lines.join("\n  ");
      })()
    : "";
  const g0FragVis = program && !fastInterpolated ? 3 : 1;
  const depthVaryings = "@location(7) @interpolate(flat, first) depth_anchor: vec4f, @location(8) @interpolate(flat, first) depth_slope_origin: vec4f,";
  const source = /* wgsl */ `${clipDistances ? "enable clip_distances;" : ""}
${vsmGeometryWgsl(attributes.vectors, pageWords)}
${VSM_GEOMETRY_CONSTANTS_WGSL}
@group(0) @binding(0) var<storage, read> prepared: array<VsmPreparedMeshlet>;
@group(0) @binding(1) var<storage, read> records: array<VsmSourcePages>;
@group(0) @binding(2) var<storage, read> indices: array<VsmSourceRange>;
@group(0) @binding(3) var<storage, read> states: array<vec4u>;
@group(0) @binding(4) var<storage, read> allocation: VsmAllocation;
@group(0) @binding(5) var<uniform> constants: VsmGeometryConstants;
@group(0) @binding(6) var<uniform> route: vec4u;
@group(0) @binding(7) var<storage, read> frame_instances: array<EEngineFrameInstanceRecord>;
@group(0) @binding(8) var<storage, read> source_heap: array<u32>;
${residentGeometryBanks(0, 9, bankCount)}
${windEnabled ? foliageWindConsumerWgsl(0, 13, 14, 15) : ""}
${needsColdInstances ? "@group(0) @binding(16) var<storage, read> source_instances: array<EEngineInstanceRecord>;" : ""}
${vsmResidentPullWgsl(windEnabled)}
${hashed ? ALPHA_HASH_WGSL : ""}
${VSM_TRIANGLE_PAGE_MATH_WGSL}
${clipDistances ? "" : VSM_POLYGON_CLIP_WGSL}
fn vsm_page_at_rank(meshlet: u32, page_rank: u32) -> u32 {
  var rank = page_rank;
  var pairs = records[meshlet].nonempty_pairs;
  while pairs != 0u {
    let first_word = firstTrailingBit(pairs) * 2u;
    let last_word = min(first_word + 2u, ${pageWords}u);
    for (var word = first_word; word < last_word; word++) {
      var bits = records[meshlet].bits[word];
      let count = countOneBits(bits);
      if rank < count {
        for (var skip = 0u; skip < rank; skip++) { bits &= bits - 1u; }
        return word * 32u + firstTrailingBit(bits);
      }
      rank -= count;
    }
    pairs &= pairs - 1u;
  }
  return 0u;
}
fn vsm_hw_triangle_at_rank(meshlet: u32, rank_in: u32) -> u32 {
  var rank = rank_in;
  let mask = records[meshlet].hw_tri_mask;
  for (var w = 0u; w < 4u; w++) {
    var bits = mask[w];
    let c = countOneBits(bits);
    if (rank < c) {
      for (var skip = 0u; skip < rank; skip++) {
        bits &= bits - 1u;
      }
      return w * 32u + firstTrailingBit(bits);
    }
    rank -= c;
  }
  return 0u;
}
fn vsm_resolve_incidence(instance: u32, state: vec4u) -> VsmTrianglePage {
  var lo = 0u;
  var hi = state.z;
  while lo < hi {
    let middle = lo + (hi - lo) / 2u;
    if indices[state.y + middle].end <= instance { lo = middle + 1u; } else { hi = middle; }
  }
  let source_range = indices[state.y + lo];
  let local = instance - source_range.begin;
  let hw_tris = max(records[source_range.meshlet].hw_tri_count, 1u);
  let triangle = vsm_hw_triangle_at_rank(source_range.meshlet, local % hw_tris);
  let page = vsm_page_at_rank(source_range.meshlet, local / hw_tris);
  let ids = vsm_triangle_ids(source_range.meshlet, triangle);
  return VsmTrianglePage(source_range.meshlet, ids.x | (ids.y << 8u) | (ids.z << 16u), page);
}
// Depth uses the original triangle, independent of physical atlas placement.
fn vsm_depth_local(light: vec3f, page: VsmPageWork) -> vec3f {
  return vec3f((light.xy / page.cell - vec2f(page.world)) * f32(constants.dimensions.y),
    (constants.depth_range.y - light.z) * constants.depth_range.z);
}
fn vsm_depth_origin(page: VsmPageWork, composite: bool) -> vec2u {
  let pitch = constants.dimensions.y + constants.dimensions.z * 2u;
  let axis = max(1u, constants.dimensions.w / pitch);
  let comp_p1 = page.flags >> 16u;
  if composite && comp_p1 != 0u {
    let cs = comp_p1 - 1u;
    return vec2u(cs % axis, cs / axis) * pitch + vec2u(constants.dimensions.z);
  }
  return vec2u(page.atlas_origin & 65535u, page.atlas_origin >> 16u);
}
fn vsm_fragment_depth(position: vec4f, anchor: vec4f, slope_origin: vec4f) -> f32 {
  let local_center = vec2f(vec2i(position.xy) - vec2i(slope_origin.zw)) + vec2f(0.5);
  let z = vsm_canonical_depth_at(anchor, slope_origin.xy, local_center);
  if anchor.w == 0.0 || !(z > 0.0 && z <= 1.0) { discard; }
  return z;
}
struct Vertex {
  @builtin(position) position: vec4f,
  ${depthVaryings}
  ${clipDistances ? "@builtin(clip_distances) planes: array<f32, 4>," : ""}
  ${program === null ? "" : fastInterpolated ? fastVaryingDecls : "@location(0) @interpolate(flat) record: vec3u,"}
}
@vertex
fn native_visibility_vertex(@builtin(vertex_index) vertex: u32, @builtin(instance_index) instance: u32) -> Vertex {
  var output: Vertex;
  output.position = vec4f(2.0, 2.0, 2.0, 1.0);
  ${clipDistances ? "output.planes = array<f32, 4>(-1.0, -1.0, -1.0, -1.0);" : ""}
  let state = states[route.x];
  if instance >= state.x { return output; }
  let record = vsm_resolve_incidence(instance, state);
  let ids = vec3u(record.triangle & 255u, (record.triangle >> 8u) & 255u, (record.triangle >> 16u) & 255u);
  let page = allocation.records[record.page];
  let rect = vsm_page_rect(page);
  ${clipDistances
    ? `let light = vsm_light_vertex(record.meshlet, ids[vertex]);
  output.planes = array<f32, 4>(light.x - rect.x, rect.z - light.x, light.y - rect.y, rect.w - light.y);`
    : `
  let a = vsm_light_vertex(record.meshlet, ids.x);
  let b = vsm_light_vertex(record.meshlet, ids.y);
  let c = vsm_light_vertex(record.meshlet, ids.z);
  if !vsm_triangle_page(a.xy, b.xy, c.xy, rect) { return output; }
  let fan = vertex / 3u;
  let polygon = vsm_clip_triangle(a, b, c, rect);
  if polygon.count < 3u || fan + 2u >= polygon.count { return output; }
  let corner = vertex % 3u;
  let point = select(fan + corner, 0u, corner == 0u);
  let bary = polygon.vertices[point];
  let light = a * (1.0 - bary.x - bary.y) + b * bary.x + c * bary.y;`}
  let use_composite = constants.wpo_params.z != 0.0 && route.x >= u32(constants.wpo_params.w);
  output.position = vsm_atlas_position_slot(light, page, use_composite);
  if vertex % 3u == 0u {
    // Every generated fan uses the ORIGINAL triangle plane.
    ${clipDistances ? "let a = light; let b = vsm_light_vertex(record.meshlet, ids.y); let c = vsm_light_vertex(record.meshlet, ids.z);" : ""}
    let plane = vsm_canonical_depth_plane(vsm_depth_local(a, page), vsm_depth_local(b, page), vsm_depth_local(c, page));
    output.depth_anchor = plane.anchor;
    output.depth_slope_origin = vec4f(plane.slope, vec2f(vsm_depth_origin(page, use_composite)));
  }
  ${program === null ? "" : fastInterpolated ? fastVertexEmit : "output.record = vec3u(record.meshlet, record.triangle, record.page);"}
  return output;
}
${
  program === null
    ? `
struct Fragment { @builtin(position) position: vec4f, ${depthVaryings} }
@fragment
fn native_visibility_fragment(fragment: Fragment) -> @builtin(frag_depth) f32 {
  return vsm_fragment_depth(fragment.position, fragment.depth_anchor, fragment.depth_slope_origin);
}
`
    : fastInterpolated
      ? `
@group(1) @binding(0) var<storage, read> material_constants: array<f32>;
@group(1) @binding(1) var<storage, read> directory: array<vec4u>;
@group(1) @binding(2) var<uniform> frame_inputs: array<vec4f, ${Math.max(1, program.inputCount)}>;
struct CoverageView { view_matrix: mat4x4f, camera_position: vec4f, }
@group(1) @binding(3) var<uniform> coverage_view: CoverageView;
fn native_material_constant(base: u32, slot: u32) -> f32 { return material_constants[base + slot]; }
${program.source.replaceAll("@group(3)", "@group(2)")}
${nativeCoverageEvaluationWgsl(program, hashed)}
struct Fragment {
  @builtin(position) position: vec4f,
  ${depthVaryings}
  ${fastVaryingDecls}
}
@fragment
fn native_visibility_fragment(fragment: Fragment${rayFront?", @builtin(front_facing) front_facing: bool":""}) -> @builtin(frag_depth) f32 {
  let entry = directory[fragment.material];
  var inputs: NativeMaterialInputs;
  ${inputs}
  let alpha = native_coverage_alpha(entry.x, inputs);
  ${
    hashed
      ? `let threshold = native_coverage_hash_threshold(entry.x, fragment.object_pos,
    dpdx(fragment.object_pos), dpdy(fragment.object_pos), fragment.hash_seed);
  if alpha < threshold { discard; }`
      : "if alpha < native_coverage_cutoff(entry.x) { discard; }"
  }
  return vsm_fragment_depth(fragment.position, fragment.depth_anchor, fragment.depth_slope_origin);
}
`
      : `
@group(1) @binding(0) var<storage, read> material_constants: array<f32>;
@group(1) @binding(1) var<storage, read> directory: array<vec4u>;
@group(1) @binding(2) var<uniform> frame_inputs: array<vec4f, ${Math.max(1, program.inputCount)}>;
struct CoverageView { view_matrix: mat4x4f, camera_position: vec4f, }
@group(1) @binding(3) var<uniform> coverage_view: CoverageView;
fn native_material_constant(base: u32, slot: u32) -> f32 { return material_constants[base + slot]; }
${program.source.replaceAll("@group(3)", "@group(2)")}
${nativeCoverageEvaluationWgsl(program, hashed)}
fn vsm_normal(value: vec3f, fallback: vec3f) -> vec3f {
  let squared = dot(value, value);
  if squared > 1e-20 { return value * inverseSqrt(squared); }
  return fallback;
}
fn vsm_attribute(meshlet: u32, ids: vec3u, weights: vec3f, slot: u32) -> vec4f {
  return vsm_resident_attribute(meshlet, ids.x, slot) * weights.x +
    vsm_resident_attribute(meshlet, ids.y, slot) * weights.y + vsm_resident_attribute(meshlet, ids.z, slot) * weights.z;
}
fn vsm_resident_attribute(meshlet: u32, vertex: u32, slot: u32) -> vec4f {
  let header = prepared[meshlet];
  let instance = frame_instances[header.instance_slot];
  let cluster = hot_raster_cluster_read(&source_heap, header.descriptor_slot);
  let transform = hot_instance_object_to_world(instance);
  let determinant = hot_instance_det_sign(instance.flags);
  ${attributes.world < 0 ? "" : `if (slot == ${attributes.world}u) { return vec4f(vsm_world_vertex(meshlet, vertex), 1.0); }`}
  ${attributes.normal < 0 ? "" : `if (slot == ${attributes.normal}u) { return vec4f(hot_instance_normal_matrix(instance) * resident_normal(cluster, vertex), 0.0); }`}
  ${attributes.tangent < 0 ? "" : `if (slot == ${attributes.tangent}u) { let tangent = resident_tangent(cluster, vertex); return vec4f((transform * vec4f(tangent.xyz, 0.0)).xyz, tangent.w * determinant); }`}
  ${attributes.uv01 < 0 ? "" : `if (slot == ${attributes.uv01}u) { return vec4f(resident_uv(cluster, vertex, 0u), resident_uv(cluster, vertex, 1u)); }`}
  ${attributes.uv2 < 0 ? "" : `if (slot == ${attributes.uv2}u) { return vec4f(resident_uv(cluster, vertex, 2u), 0.0, 0.0); }`}
  ${attributes.color < 0 ? "" : `if (slot == ${attributes.color}u) { return resident_color(cluster, vertex); }`}
  ${attributes.object < 0 ? "" : `if (slot == ${attributes.object}u) { return vec4f(resident_position(cluster, vertex), f32(alpha_hash_instance_seed(header.instance_slot, source_instances[header.instance_slot].instance_lifetime_generation))); }`}
  return vec4f(0.0);
}
struct Fragment { @builtin(position) position: vec4f, @location(0) @interpolate(flat) record: vec3u, ${depthVaryings} }
@fragment
fn native_visibility_fragment(fragment: Fragment${rayFront?", @builtin(front_facing) front_facing: bool":""}) -> @builtin(frag_depth) f32 {
  let record = VsmTrianglePage(fragment.record.x, fragment.record.y, fragment.record.z);
  let ids = vec3u(record.triangle & 255u, (record.triangle >> 8u) & 255u, (record.triangle >> 16u) & 255u);
  let page = allocation.records[record.page];
  let a = vsm_depth_local(vsm_light_vertex(record.meshlet, ids.x), page);
  let b = vsm_depth_local(vsm_light_vertex(record.meshlet, ids.y), page);
  let c = vsm_depth_local(vsm_light_vertex(record.meshlet, ids.z), page);
  let p = vec2f(vec2i(fragment.position.xy) - vec2i(fragment.depth_slope_origin.zw)) + vec2f(0.5);
  let ab = b.xy - a.xy;
  let ac = c.xy - a.xy;
  let ap = p - a.xy;
  let determinant = ab.x * ac.y - ab.y * ac.x;
  let uv = vec2f(ap.x * ac.y - ap.y * ac.x, ab.x * ap.y - ab.y * ap.x) / determinant;
  let weights = vec3f(1.0 - uv.x - uv.y, uv);
  let entry = directory[prepared[record.meshlet].material];
  let world = ${world};
  let view_matrix = coverage_view.view_matrix;
  let camera_position = coverage_view.camera_position;
  ${
    (mask & 2) === 0
      ? ""
      : `let authored_normal = ${attribute(attributes.normal)};
  let geometric = vsm_normal(cross(dpdx(world.xyz), dpdy(world.xyz)), vec3f(0.0, 0.0, 1.0));
  let unflipped = vsm_normal(authored_normal.xyz, geometric);
  let flip = (prepared[record.meshlet].flags & 16u) != 0u && dot(unflipped, camera_position.xyz - world.xyz) < 0.0;
  let normal = select(unflipped, -unflipped, flip);`
  }
  ${
    (mask & 4) === 0
      ? ""
      : `let t_cluster = hot_raster_cluster_read(&source_heap, prepared[record.meshlet].descriptor_slot);
  let t_mask = hot_raster_attr_mask(t_cluster);
  let fallback = vsm_normal(cross(select(vec3f(0.0, 0.0, 1.0), vec3f(0.0, 1.0, 0.0), abs(unflipped.z) > 0.99), unflipped), vec3f(1.0, 0.0, 0.0));
  var tangent_base = fallback;
  var tangent_w = 1.0;
  if (t_mask & 4u) != 0u {
    let authored_tangent = ${attribute(attributes.tangent)};
    tangent_base = vsm_normal(authored_tangent.xyz - unflipped * dot(unflipped, authored_tangent.xyz), fallback);
    tangent_w = authored_tangent.w;
  } else {
    let t_uv_set = select(1u, 0u, (t_mask & 8u) != 0u);
    let implicit_t = frame_implicit_tangent_v5(
      vsm_world_vertex(record.meshlet, ids.x),
      vsm_world_vertex(record.meshlet, ids.y),
      vsm_world_vertex(record.meshlet, ids.z),
      resident_uv(t_cluster, ids.x, t_uv_set),
      resident_uv(t_cluster, ids.y, t_uv_set),
      resident_uv(t_cluster, ids.z, t_uv_set),
      unflipped
    );
    tangent_base = implicit_t.xyz;
    tangent_w = implicit_t.w;
  }
  let tangent = select(tangent_base, -tangent_base, flip);`
  }
  var inputs: NativeMaterialInputs;
  ${inputs}
  let alpha = native_coverage_alpha(entry.x, inputs);
  ${
    hashed
      ? `let object_position = ${attribute(attributes.object)}.xyz;
  let hash_seed = u32(vsm_resident_attribute(record.meshlet, ids.x, ${attributes.object}u).w);
  let threshold = native_coverage_hash_threshold(entry.x, object_position,
    dpdx(object_position), dpdy(object_position), hash_seed);
  if alpha < threshold { discard; }`
      : "if alpha < native_coverage_cutoff(entry.x) { discard; }"
  }
  return vsm_fragment_depth(fragment.position, fragment.depth_anchor, fragment.depth_slope_origin);
}
`
}
`;
  const read = (binding: number, visibility: number): GPUBindGroupLayoutEntry => ({
    binding,
    visibility,
    buffer: { type: "read-only-storage" }
  });
  const uniform = (binding: number, visibility: number, minBindingSize: number): GPUBindGroupLayoutEntry => ({
    binding,
    visibility,
    buffer: { type: "uniform", minBindingSize }
  });
  return {
    source,
    groups: [
      [
        read(0, g0FragVis),
        read(1, g0FragVis),
        read(2, 1),
        read(3, 1),
        read(4, g0FragVis),
        uniform(5, g0FragVis, VSM_PROJECTION_CONSTANT_BYTES),
        uniform(6, 1, 16),
        ...[7, 8, ...Array.from({ length: bankCount }, (_, i) => 9 + i)].map((binding) => read(binding, g0FragVis)),
        ...(windEnabled ? foliageWindConsumerLayoutEntries(13, 14, 15, g0FragVis) : []),
        ...(needsColdInstances ? [read(16, g0FragVis)] : [])
      ],
      program
        ? [read(0, 2), read(1, 2), uniform(2, 2, Math.max(1, program.inputCount) * 16), uniform(3, 2, 80)]
        : [],
      materialLayout.map((entry) => ({ ...entry, visibility: 2 }))
    ],
    vertexEntryPoint: "native_visibility_vertex",
    fragmentEntryPoint: "native_visibility_fragment"
  };
}
