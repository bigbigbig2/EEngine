import { nativeCoverageEvaluationWgsl } from "./native_coverage.js";
import type { NativeMaterialProgram } from "./native_material.js";
import { GPU_INSTANCE_FLAGS, GPU_INSTANCE_RECORD_WGSL } from "../../gpu/GpuInstanceAbi.js";
import { GPU_FRAME_INSTANCE_WGSL } from "../../gpu/GpuFrameInstanceAbi.js";
import { VIEW_GEOMETRY_WGSL } from "../../gpu/ViewGeometryAbi.js";
import { RESIDENT_GEOMETRY_WGSL, residentGeometryBanks } from "../resident_geometry.js";
import { NATIVE_RASTER_DIRECTORY_WGSL } from "../../gpu/GpuNativeMaterialPublication.js";
import { nativePublicationConstantAccessor } from "../../gpu/NativePublicationAbi.js";
import type { FoliageSettings } from "../../render/foliage/FoliageSettings.js";
import { FOLIAGE_FAST_SAMPLING_WGSL } from "../foliage_sampling.js";
import { foliageWindConsumerLayoutEntries, foliageWindConsumerWgsl } from "../foliage/foliage_wind.js";

export interface NativePacketForwardFragment {
  readonly lit: boolean;
  readonly declarations: string;
  readonly body: string;
  readonly lightingLayout: readonly GPUBindGroupLayoutEntry[];
  readonly geometryLayout: readonly GPUBindGroupLayoutEntry[];
  readonly feedback: boolean;
  readonly voidOutput?: boolean;
  readonly needsWorldPosition?: boolean;
}
export interface NativePacketVisibilityShader {
  readonly source: string;
  readonly groups: readonly (readonly GPUBindGroupLayoutEntry[])[];
  readonly vertexEntryPoint: "native_visibility_vertex";
  readonly fragmentEntryPoint: "native_visibility_fragment";
}
export function nativePacketVisibilityShader(
  program: NativeMaterialProgram | null,
  materialLayout: readonly GPUBindGroupLayoutEntry[],
  banks: number,
  provoking: boolean,
  forward?: NativePacketForwardFragment,
  hashed = false,
  foliageSampling: FoliageSettings["sampling"] = "stratified",
  // "instance": frame instance object_to_clip (main camera). "view": the bound
  // view's clip_from_world (GI P3-S1 surface-card capture, one 256 B view slot per card).
  vertexSpace: "instance" | "view" = "instance",
  wind = false
): NativePacketVisibilityShader {
  const windEnabled = wind && vertexSpace === "instance" && forward === undefined;
  const clipPosition =
    vertexSpace === "view"
      ? "view.clip_from_world * (eengine_instance_current_object_to_world(instance.source) * vec4f(resident_position(raster_cluster, local_vertex), 1.0))"
      : "instance.object_to_clip * vec4f(resident_position(raster_cluster, local_vertex), 1.0)";
  if (program === null && materialLayout.length !== 0) {
    throw new RangeError("OPAQUE visibility cannot bind material textures");
  }
  if (
    !forward &&
    program !== null &&
    (program.outputs.alpha?.length !== 1 || Object.keys(program.outputs).length !== 1)
  ) {
    throw new RangeError("MASK visibility requires an independently lowered coverage-only program");
  }
  const dependencies = new Set(
    program?.inputs
      .filter(
        (input, slot) =>
          (forward === undefined || (program.inputPointCounts[slot] ?? 1) > 0) &&
          input.domain !== "dynamic" &&
          input.domain !== "nonlocal"
      )
      .map((input) => input.name)
  );
  const needsNormal =
    !!forward?.lit ||
    ["normal", "worldNormal", "viewNormal", "tangent", "worldTangent", "viewDirection"].some((name) =>
      dependencies.has(name)
    );
  const needsTangent = !!forward?.lit || dependencies.has("tangent") || dependencies.has("worldTangent");
  const needsPosition =
    (forward !== undefined && forward.needsWorldPosition !== false) ||
    needsNormal ||
    ["position", "worldPosition", "viewPosition"].some((name) => dependencies.has(name));
  const fields: string[] = [];
  const vertexInputs: string[] = [];
  const expressions: Record<string, string> = {
    normal: "vec4f(normal, fragment.normal.w)",
    worldNormal: "vec4f(normal, fragment.normal.w)",
    tangent: "vec4f(tangent, tangent_w)",
    worldTangent: "vec4f(tangent, tangent_w)",
    position: "fragment.world_position",
    worldPosition: "fragment.world_position",
    viewDirection:
      "vec4f(native_visibility_normal(view.camera_position.xyz - fragment.world_position.xyz, normal), 0.0)",
    cameraPosition: "vec4f(view.camera_position.xyz, 1.0)",
    viewPosition: "view.view_matrix * fragment.world_position",
    viewNormal: "view.view_matrix * vec4f(normal, 0.0)"
  };
  for (const [index, name] of ["uv0", "uv1", "uv2"].entries()) {
    const implicitUv0 = index === 0 && needsTangent;
    if (!dependencies.has(name) && !implicitUv0) {
      continue;
    }
    fields.push(`@location(${3 + index}) ${name}: vec2f,`);
    vertexInputs.push(`output.${name} = surface_source_vertex_uv(local_vertex, ${index}u);`);
    if (dependencies.has(name)) {
      expressions[name] = `vec4f(fragment.${name}, 0.0, 0.0)`;
    }
  }
  if (dependencies.has("vertexColor")) {
    fields.push("@location(6) color: vec4f,");
    vertexInputs.push("output.color = surface_source_vertex_color(local_vertex);");
    expressions.vertexColor = "fragment.color";
  }
  if (needsPosition) {
    fields.push("@location(7) world_position: vec4f,");
  }
  if (needsNormal) {
    fields.push("@location(8) normal: vec4f,", "@location(10) @interpolate(flat) flags: u32,");
    vertexInputs.push(`let authored_normal = surface_source_vertex_normal(local_vertex);
    let cofactor = mat3x3f(instance.normal_x.xyz, instance.normal_y, instance.normal_z.xyz) * sign(instance.normal_x.w);
    output.normal = vec4f(cofactor * authored_normal.xyz, authored_normal.w);
    output.flags = instance.source.flags;`);
  }
  if (needsTangent) {
    fields.push("@location(9) tangent: vec4f,");
    vertexInputs.push(`if ((resident_v5_format(raster_cluster).mask & 4u) != 0u) {
      let authored_tangent = surface_source_vertex_tangent(local_vertex);
      output.tangent = vec4f((transform * vec4f(authored_tangent.xyz, 0.0)).xyz,
        authored_tangent.w * sign(instance.normal_x.w));
    } else {
      output.tangent = vec4f(0.0, 0.0, 0.0, 0.0);
    }`);
  }
  if (hashed) {
    fields.push("@location(11) object_position: vec3f,", "@location(12) @interpolate(flat) hash_seed: u32,");
    vertexInputs.push(`output.object_position = surface_source_vertex_position(local_vertex);
    output.hash_seed = alpha_hash_instance_seed(cluster_ref.instance_slot, instance.source.instance_lifetime_generation);`);
  }
  const inputs =
    program?.inputs
      .map((input, slot) => {
        const pointCount = forward === undefined ? 3 : (program.inputPointCounts[slot] ?? 1);
        if (pointCount === 0) {
          return "";
        }
        const uniform = input.domain === "dynamic" || input.domain === "nonlocal";
        const uniformValue = program.instanceInputs
          ? `vec4f(${Array.from({ length: 4 }, (_, channel) => `native_material_constant(entry.constant_base, ${program.constants.length + 2 + slot * 4 + channel}u)`).join(", ")})`
          : `native_frame_inputs[${slot}u]`;
        const expression = uniform ? uniformValue : expressions[input.name];
        if (expression === undefined) {
          throw new RangeError(`Native coverage input '${input.name}' requires a geometry semantic`);
        }
        if (pointCount === 1) {
          return `let input_${slot} = ${expression};
    inputs.center[${slot}u] = input_${slot};`;
        }
        return `let input_${slot} = ${expression};
    inputs.center[${slot}u] = input_${slot};
    inputs.x[${slot}u] = input_${slot}${uniform ? "" : ` + dpdx(input_${slot})`};
    inputs.y[${slot}u] = input_${slot}${uniform ? "" : ` + dpdy(input_${slot})`};`;
      })
      .filter((line) => line.length > 0)
      .join("\n") ?? "";
  const source = /* wgsl */ `
${provoking ? "" : "enable primitive_index;"}
${GPU_INSTANCE_RECORD_WGSL}
${GPU_FRAME_INSTANCE_WGSL}
${VIEW_GEOMETRY_WGSL}
${NATIVE_RASTER_DIRECTORY_WGSL}
${residentGeometryBanks(0, 7, banks)}
${RESIDENT_GEOMETRY_WGSL}
struct NativeVisibilityView {
  clip_from_world: mat4x4f,
  view_matrix: mat4x4f,
  camera_position: vec4f,
  // index/original primitive offsets, committed coverage phase, temporal enabled
  payload: vec4u,
}
@group(0) @binding(0) var<storage, read> packet: array<u32>;
@group(0) @binding(1) var<storage, read> refs: ViewClusterQueueRead;
@group(0) @binding(2) var<storage, read> resident_heap: array<u32>;
@group(0) @binding(3) var<storage, read> frame_instances: array<EEngineFrameInstanceRecord>;
@group(0) @binding(4) var<uniform> view: NativeVisibilityView;
@group(0) @binding(5) var<uniform> route: vec4u;
@group(0) @binding(6) var<storage, read> packet_control: array<u32>;
${hashed && foliageSampling === "fast" ? "@group(1) @binding(0) var foliage_noise: texture_2d_array<f32>;" : ""}
${windEnabled ? foliageWindConsumerWgsl(1, 1, 2, 3) : ""}
@group(2) @binding(${forward ? 5 : 1}) var<storage, read> native_directory: array<NativeRasterDirectoryEntry>;
${
  program === null
    ? ""
    : `@group(2) @binding(0) var<storage, read> native_constants: array<${forward ? "u32" : "f32"}>;
@group(2) @binding(4) var<uniform> native_frame_inputs: array<vec4f, ${Math.max(program.inputCount, 1)}>;
${forward ? nativePublicationConstantAccessor("native_constants") : "fn native_material_constant(base: u32, slot: u32) -> f32 { return native_constants[base + slot]; }"}
${program.source}
${nativeCoverageEvaluationWgsl(program, hashed)}
${hashed && foliageSampling === "fast" ? FOLIAGE_FAST_SAMPLING_WGSL : ""}`
}
${forward?.declarations ?? ""}
var<private> raster_cluster: ResidentCluster;
fn surface_source_vertex_position(vertex: u32) -> vec3f { return resident_position(raster_cluster, vertex); }
fn surface_source_vertex_normal(vertex: u32) -> vec4f { return vec4f(resident_normal(raster_cluster, vertex), 0.0); }
fn surface_source_vertex_tangent(vertex: u32) -> vec4f { return resident_tangent(raster_cluster, vertex); }
fn surface_source_vertex_uv(vertex: u32, uv_set: u32) -> vec2f { return resident_uv(raster_cluster, vertex, uv_set); }
fn surface_source_vertex_color(vertex: u32) -> vec4f { return resident_color(raster_cluster, vertex); }
struct NativeVisibilityVertex {
  @builtin(position) position: vec4f,
  @location(0) @interpolate(flat, first) identity: vec2u,
  @location(1) @interpolate(flat, first) primitive: u32,
  ${program === null ? "" : "@location(2) @interpolate(flat, first) material: u32,"}
  ${fields.join("\n")}
}
@vertex
fn native_visibility_vertex(@builtin(vertex_index) vertex: u32) -> NativeVisibilityVertex {
  var output: NativeVisibilityVertex;
  let alias_index = vertex & 255u;
  let cluster_ref = refs.refs[vertex >> 8u];
  let instance = frame_instances[cluster_ref.instance_slot];
  raster_cluster = resident_cluster_read(&resident_heap, cluster_ref.descriptor_slot);
  let local_vertex = ${provoking ? "resident_heap[raster_cluster.topology + 2u + alias_index]" : "alias_index"};
  ${
    windEnabled
      ? `let local_position = surface_source_vertex_position(local_vertex);
  let transform = eengine_instance_current_object_to_world(instance.source);
  var displaced_world = (transform * vec4f(local_position, 1.0)).xyz;
  if ((instance.source.flags & ${GPU_INSTANCE_FLAGS.WindAnimated}u) != 0u && foliage_wind_is_active()) {
    let has_vc = resident_has_vertex_color(raster_cluster);
    let wind_bits = eengine_instance_wind_params_bits(instance.source);
    displaced_world += foliage_wind_displace(
      local_position,
      resident_normal(raster_cluster, local_vertex),
      displaced_world,
      transform[3].xyz,
      instance.source.bounds_min.xyz,
      instance.source.bounds_max.xyz,
      has_vc,
      select(vec4f(1.0), resident_color(raster_cluster, local_vertex), has_vc),
      wind_bits,
      false
    );
    output.position = view.clip_from_world * vec4f(displaced_world, 1.0);
  } else {
    output.position = instance.object_to_clip * vec4f(local_position, 1.0);
  }`
      : `output.position = ${clipPosition};`
  }
  output.identity = vec2u(cluster_ref.instance_slot, cluster_ref.descriptor_slot);
  output.primitive = alias_index;
  ${
    program === null
      ? ""
      : `output.material = instance.source.material_handle;
  ${!windEnabled && (needsPosition || needsTangent) ? "let transform = eengine_instance_current_object_to_world(instance.source);" : ""}
  ${
    needsPosition
      ? windEnabled
        ? "let world_position = vec4f(displaced_world, 1.0); output.world_position = world_position;"
        : "let world_position = transform * vec4f(surface_source_vertex_position(local_vertex), 1.0); output.world_position = world_position;"
      : ""
  }
  ${vertexInputs.join("\n")}`
  }
  return output;
}
${
  needsNormal
    ? `fn native_visibility_normal(value: vec3f, fallback: vec3f) -> vec3f {
  let squared = dot(value, value);
  if squared > 1e-20 { return value * inverseSqrt(squared); }
  return fallback;
}`
    : ""
}
@fragment
fn native_visibility_fragment(fragment: NativeVisibilityVertex${provoking ? "" : ", @builtin(primitive_index) primitive_index: u32"})${forward?.voidOutput ? "" : ` -> ${forward ? "NativeOitOutput" : "@location(0) vec2u"}`} {
  ${program === null ? "" : "let entry = native_directory[fragment.material];"}
  ${
    needsNormal
      ? `let pos_dx = dpdx(fragment.world_position.xyz);
  let pos_dy = dpdy(fragment.world_position.xyz);
  let geometric = native_visibility_normal(cross(pos_dx, pos_dy), vec3f(0.0, 0.0, 1.0));
  let unflipped = native_visibility_normal(fragment.normal.xyz, geometric);
  let flip = (fragment.flags & 16u) != 0u && dot(unflipped, view.camera_position.xyz - fragment.world_position.xyz) < 0.0;
  let normal = select(unflipped, -unflipped, flip);`
      : ""
  }
  ${
    needsTangent
      ? `let uv0_dx = dpdx(fragment.uv0);
  let uv0_dy = dpdy(fragment.uv0);
  let fallback = native_visibility_normal(cross(select(vec3f(0.0, 0.0, 1.0), vec3f(0.0, 1.0, 0.0), abs(unflipped.z) > 0.99), unflipped), vec3f(1.0, 0.0, 0.0));
  var unflipped_tangent = fallback;
  var tangent_w = 1.0;
  if (abs(fragment.tangent.w) >= 0.5) {
    unflipped_tangent = native_visibility_normal(fragment.tangent.xyz - unflipped * dot(unflipped, fragment.tangent.xyz), fallback);
    tangent_w = fragment.tangent.w;
  } else {
    let implicit_t = frame_implicit_tangent_from_edges_v5(
      pos_dx,
      pos_dy,
      uv0_dx,
      uv0_dy,
      unflipped
    );
    unflipped_tangent = implicit_t.xyz;
    tangent_w = implicit_t.w;
  }
  let tangent = select(unflipped_tangent, -unflipped_tangent, flip);`
      : ""
  }
  ${
    program === null
      ? ""
      : `var inputs: NativeMaterialInputs;
  ${inputs}
  ${
    forward
      ? ""
      : `let alpha = native_coverage_alpha(entry.constant_base, inputs);
  ${
    hashed
      ? `let hash_dx = dpdx(fragment.object_position);
  let hash_dy = dpdy(fragment.object_position);
  if alpha <= 0.0 {
    discard;
  }
  if alpha < 1.0 {
    var threshold: f32;
    ${foliageSampling === "fast" ? `if view.payload.w != 0u {
      // Separate overlapping surfaces, including leaves in the same instance.
      // This is a sampling phase, never a truncated visibility identity.
      let primitive = ${provoking ? "fragment.primitive" : "packet[view.payload.y + packet_control[16u + route.y * 12u + 3u] + primitive_index]"};
      threshold = foliage_fast_threshold(vec2u(fragment.position.xy), fragment.hash_seed,
        fragment.identity.y, primitive, view.payload.z);
    } else {
      threshold = native_coverage_hash_threshold(entry.constant_base, fragment.object_position,
        hash_dx, hash_dy, fragment.hash_seed);
    }` : `threshold = native_coverage_hash_threshold(entry.constant_base, fragment.object_position,
      hash_dx, hash_dy, fragment.hash_seed);
    ${foliageSampling === "stratified" ? "if view.payload.w != 0u { threshold = alpha_hash_temporal_threshold(threshold, view.payload.z); }" : ""}`}
    if alpha < threshold {
      discard;
    }
  }`
      : "if alpha < native_coverage_cutoff(entry.constant_base) { discard; }"
  }`
  }`
  }
  ${
    forward
      ? forward.body
      : `let primitive = ${provoking ? "fragment.primitive" : "packet[view.payload.y + packet_control[16u + route.y * 12u + 3u] + primitive_index]"};
  return view_geometry_key_encode(fragment.identity.x, fragment.identity.y, primitive);`
  }
}
`;
  const read = (binding: number, visibility: number): GPUBindGroupLayoutEntry => ({
    binding,
    visibility,
    buffer: { type: "read-only-storage" }
  });
  const uniform = (binding: number, visibility: number, size: number): GPUBindGroupLayoutEntry => ({
    binding,
    visibility,
    buffer: { type: "uniform", minBindingSize: size }
  });
  const geometry: GPUBindGroupLayoutEntry[] = [
    read(0, provoking ? 1 : 3),
    read(1, 1),
    read(2, 1),
    read(3, forward ? 3 : 1),
    uniform(4, 3, 160),
    uniform(5, 3, 16),
    read(6, provoking ? 1 : 3)
  ];
  for (let bank = 0; bank < banks; bank++) geometry.push(read(7 + bank, 1));
  geometry.push(...(forward?.geometryLayout ?? []));
  const groups = [
    geometry,
    [
      ...(forward?.lightingLayout ?? []),
      ...(hashed && foliageSampling === "fast"
        ? [{ binding: 0, visibility: 2, texture: { sampleType: "float" as const, viewDimension: "2d-array" as const } }]
        : []),
      ...(windEnabled ? foliageWindConsumerLayoutEntries(1, 2, 3, 1) : [])
    ],
    [
      read(forward ? 5 : 1, program === null ? 1 : 3),
      ...(forward?.feedback ? [{ binding: 1, visibility: 2, buffer: { type: "storage" as const } }] : []),
      ...(program === null ? [] : [read(0, 2), uniform(4, 2, Math.max(program.inputCount, 1) * 16)])
    ],
    materialLayout.map((entry) => ({ ...entry, visibility: 2 }))
  ];
  return Object.freeze({
    source,
    groups: Object.freeze(groups),
    vertexEntryPoint: "native_visibility_vertex",
    fragmentEntryPoint: "native_visibility_fragment"
  });
}
