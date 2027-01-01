import { sourceIndependentHasHeight,sourceIndependentNeedsInstanceScale,sourceIndependentNormalWgsl,sourceIndependentMaterialWgsl } from "./authored_source_closure.js";
import { RAY_MATERIAL_INPUT, NATIVE_PRIMARY_RAY_CONTEXT_WGSL } from "./native_ray_material_context.js";
import { SSSR_LOBE_FRAGMENT_BINDING, sssrLobeStorageLayout, sssrLobeWriterWgsl } from "../reflections/refl_surface_lobes.js";
import { nativeCoverageEvaluationWgsl } from "./native_coverage.js";
import type { NativeMaterialProgram } from "./native_material.js";
import { GPU_INSTANCE_FLAGS, GPU_INSTANCE_RECORD_WGSL } from "../../gpu/GpuInstanceAbi.js";
import { GPU_FRAME_INSTANCE_WGSL } from "../../gpu/GpuFrameInstanceAbi.js";
import {
  VIEW_GEOMETRY_BIN_HEADER_WORDS,
  VIEW_GEOMETRY_BIN_WORDS,
  VIEW_GEOMETRY_WGSL
} from "../../gpu/ViewGeometryAbi.js";
import { RESIDENT_GEOMETRY_WGSL, residentGeometryBanks } from "../resident_geometry.js";
import {
  NATIVE_RASTER_DIRECTORY_WGSL,
  type NativeMrtClass
} from "../../gpu/GpuNativeMaterialPublication.js";
import {
  nativePublicationCachedConstantAccessors,
  nativePublicationConstantAccessor
} from "../../gpu/NativePublicationAbi.js";
import type { FoliageSettings } from "../../render/foliage/FoliageSettings.js";
import { FOLIAGE_FAST_SAMPLING_WGSL } from "../foliage_sampling.js";
import { foliageWindConsumerLayoutEntries, foliageWindConsumerWgsl, WIND_FIELD_FLAG_FIRST_ACTIVE } from "../foliage/foliage_wind.js";
import { nativeCanopyVolumeWgsl } from "../foliage/foliage_optics.js";
import {
  FINAL_PIXEL_DIRECTORY_WGSL,
  NATIVE_TEMPORAL_SEED_VIEW_BYTES,
  NATIVE_TEMPORAL_SEED_VIEW_WGSL,
  TEMPORAL_SEED_CODEC_WGSL
} from "../../gpu/FinalPixelAbi.js";
import { PRIMARY_SURFACE_MOTION_WGSL } from "../primary_surface_motion.js";
import { LIGHTING_BRDF_TYPES_WGSL } from "../lighting_brdf.js";
import { DEFERRED_PACK_MRT_WGSL } from "../deferred_surface_read.js";
import {
  NATIVE_MRT_CLOSURE_CTRL_BINDING,
  NATIVE_MRT_CLOSURE_POOL_BINDING,
  SPARSE_CLOSURE_POOL_FRAGMENT_WRITE_WGSL
} from "../../gpu/SparseTileClosurePoolAbi.js";
import {
  NATIVE_SURFACE_WEATHER_OCCLUSION_BINDING,
  NATIVE_SURFACE_WEATHER_UNIFORM_BINDING,
  nativeSurfaceWeatherWgsl
} from "./native_surface_weather.js";
import {
  VIRTUAL_TEXTURE_SAMPLE_WGSL,
  virtualTextureSampleWgsl
} from "../virtual_texture.js";
import { atmosphereRuntimeWgsl } from "../atmosphere/runtime.js";
import { PHYSICAL_ATMOSPHERE_UNIFORM_BYTES } from "../../render/environment/PhysicalEnvironmentState.js";

export interface NativePacketForwardFragment {
  readonly lit: boolean;
  readonly declarations: string;
  readonly body: string;
  readonly lightingLayout: readonly GPUBindGroupLayoutEntry[];
  readonly geometryLayout: readonly GPUBindGroupLayoutEntry[];
  readonly feedback: boolean;
  readonly voidOutput?: boolean;
  readonly needsWorldPosition?: boolean;
  readonly needsNormal?: boolean;
  readonly needsPrimitive?: boolean;
  readonly needsTangent?: boolean;
  readonly sourceBoundary?:boolean;
}
export interface NativePacketRasterCapabilities {
  readonly primitiveIndex?: boolean;
  readonly indirectFirstInstance?: boolean;
  readonly immediateData?: boolean;
  /** Compact HW-MRT-only culled u32 index stream (`(hw_idx << 7) | local_v`) for GPU vertex-cache reuse. */
  readonly indexedMrt?: boolean;
}
export interface NativePacketVisibilityShader {
  readonly source: string;
  readonly groups: readonly (readonly GPUBindGroupLayoutEntry[])[];
  readonly vertexEntryPoint: "native_visibility_vertex";
  readonly fragmentEntryPoint: "native_visibility_fragment";
  readonly immediateSize?: number;
  readonly fragmentConstants?: Readonly<Record<string, GPUPipelineConstantValue>>;
  /** True when the fragment shader outputs `@location(3) rt3_aux: u32` (`ConstExtFastMrt`). */
  readonly hasRt3Aux?: boolean;
}
export function nativePacketVisibilityShader(
  program: NativeMaterialProgram | null,
  materialLayout: readonly GPUBindGroupLayoutEntry[],
  banks: number,
  capabilities: NativePacketRasterCapabilities = {},
  forward?: NativePacketForwardFragment,
  hashed = false,
  foliageSampling: FoliageSettings["sampling"] = "stratified",
  // "instance": frame instance object_to_clip (main camera). "view": the bound
  // view's clip_from_world (GI P3-S1 surface-card capture, one 256 B view slot per card).
  vertexSpace: "instance" | "view" = "instance",
  wind = false,
  outputMode: "visibility" | "depth-id" = "visibility"
): NativePacketVisibilityShader {
  const windEnabled = wind && vertexSpace === "instance" && forward === undefined;
  const needsColdInstances = windEnabled || hashed;
  const indexedMrt = outputMode === "depth-id" && (capabilities.indexedMrt ?? false);
  const needsPrimitive = !forward || forward.needsPrimitive === true;
  const usePrimitiveIndex = needsPrimitive && !indexedMrt && (capabilities.primitiveIndex ?? false);
  const useFirstInstance = indexedMrt || (capabilities.indirectFirstInstance ?? true);
  const useImmediateRoute = !useFirstInstance && (capabilities.immediateData ?? false) && !forward;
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
  const rayGeom = dependencies.has(RAY_MATERIAL_INPUT.geometricNormal);
  const rayFront = dependencies.has(RAY_MATERIAL_INPUT.front) || rayGeom || forward?.sourceBoundary===true;
  const rayOutgoing = dependencies.has(RAY_MATERIAL_INPUT.outgoing) || forward?.sourceBoundary===true;
  const needsNormal =
    rayGeom ||
    !!forward?.lit ||
    !!forward?.needsNormal ||
    ["normal", "worldNormal", "viewNormal", "tangent", "worldTangent", "viewDirection"].some((name) =>
      dependencies.has(name)
    );
  const needsTangent =
    (forward?.needsTangent ?? !!forward?.lit) || dependencies.has("tangent") || dependencies.has("worldTangent");
  const needsPosition =
    (forward !== undefined && forward.needsWorldPosition !== false) ||
    needsNormal || rayOutgoing ||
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
    viewNormal: "view.view_matrix * vec4f(normal, 0.0)",
    [RAY_MATERIAL_INPUT.outgoing]: "vec4f(native_primary_ray_outgoing(view.camera_position.xyz,fragment.world_position.xyz,view.clip_from_world,view.view_matrix),0.0)",
    [RAY_MATERIAL_INPUT.front]: "vec4f(f32(authored_front),0.0,0.0,0.0)",
    // Native view/card capture supplies its own view; only instance camera
    // raster has primary-camera visibility. A capture is not a camera ray.
    [RAY_MATERIAL_INPUT.primary]: vertexSpace === "instance" ? "vec4f(1.0,0.0,0.0,0.0)" : "vec4f(0.0)",
    [RAY_MATERIAL_INPUT.geometricNormal]: "vec4f(select(-geometric,geometric,authored_front),0.0)",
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
    output.normal = vec4f(hot_instance_normal_matrix(instance) * authored_normal.xyz, authored_normal.w);
    output.flags = instance.flags;`);
  } else if (rayFront) {
    fields.push("@location(10) @interpolate(flat) flags: u32,");
    vertexInputs.push("output.flags = instance.flags;");
  }
  if (needsTangent) {
    fields.push("@location(9) tangent: vec4f,");
    vertexInputs.push(`if ((hot_raster_attr_mask(raster_cluster) & 4u) != 0u) {
      let authored_tangent = surface_source_vertex_tangent(local_vertex);
      output.tangent = vec4f((transform * vec4f(authored_tangent.xyz, 0.0)).xyz,
        authored_tangent.w * hot_instance_det_sign(instance.flags));
    } else {
      output.tangent = vec4f(0.0, 0.0, 0.0, 0.0);
    }`);
  }
  if (hashed || dependencies.has("_eeSourceObjectPosition")) {
    fields.push("@location(11) object_position: vec3f,");
    vertexInputs.push("output.object_position = local_position;");
    if(dependencies.has("_eeSourceObjectPosition"))expressions._eeSourceObjectPosition="vec4f(fragment.object_position,1.0)";
  }
  if(hashed){
    fields.push("@location(12) @interpolate(flat) hash_seed: u32,");
    vertexInputs.push("output.hash_seed = alpha_hash_instance_seed(cluster_ref.instance_slot, source_instances[cluster_ref.instance_slot].instance_lifetime_generation);");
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
${usePrimitiveIndex ? "enable primitive_index;\n" : ""}${useImmediateRoute ? "requires immediate_address_space;\n" : ""}${GPU_INSTANCE_RECORD_WGSL}
${GPU_FRAME_INSTANCE_WGSL}
${VIEW_GEOMETRY_WGSL}
${NATIVE_RASTER_DIRECTORY_WGSL}
${residentGeometryBanks(0, 7, banks)}
${RESIDENT_GEOMETRY_WGSL}
struct NativeVisibilityView {
  clip_from_world: mat4x4f,
  view_matrix: mat4x4f,
  camera_position: vec4f,
  // x=bitcast<u32>(mipBias), reserved, committed coverage phase, temporal enabled
  payload: vec4u,
}
@group(0) @binding(0) var<storage, read> hw_clusters: array<ViewClusterRef>;
@group(0) @binding(2) var<storage, read> resident_heap: array<u32>;
@group(0) @binding(3) var<storage, read> frame_instances: array<EEngineFrameInstanceRecord>;
@group(0) @binding(4) var<uniform> view: NativeVisibilityView;
${useFirstInstance ? "" : useImmediateRoute ? "var<immediate> route: vec4u;\n" : "@group(0) @binding(5) var<uniform> route: vec4u;\n"}${useFirstInstance ? "" : "@group(0) @binding(6) var<storage, read> hw_bin_control: array<u32>;\n"}${hashed && foliageSampling === "fast" ? "@group(1) @binding(0) var foliage_noise: texture_2d_array<f32>;" : ""}
${windEnabled ? foliageWindConsumerWgsl(1, 1, 2, 3) : ""}
${needsColdInstances ? "@group(1) @binding(4) var<storage, read> source_instances: array<EEngineInstanceRecord>;" : ""}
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
var<private> raster_cluster: HotRasterCluster;
fn surface_source_vertex_position(vertex: u32) -> vec3f { return resident_position(raster_cluster, vertex); }
fn surface_source_vertex_normal(vertex: u32) -> vec4f { return vec4f(resident_normal(raster_cluster, vertex), 0.0); }
fn surface_source_vertex_tangent(vertex: u32) -> vec4f { return resident_tangent(raster_cluster, vertex); }
fn surface_source_vertex_uv(vertex: u32, uv_set: u32) -> vec2f { return resident_uv(raster_cluster, vertex, uv_set); }
fn surface_source_vertex_color(vertex: u32) -> vec4f { return resident_color(raster_cluster, vertex); }
struct NativeVisibilityVertex {
  @invariant @builtin(position) position: vec4f,
  @location(0) @interpolate(flat, first) identity: vec2u,
  ${needsPrimitive && !usePrimitiveIndex ? "@location(1) @interpolate(flat, first) primitive: u32," : ""}
  ${program === null ? "" : "@location(2) @interpolate(flat, first) material: u32,"}
  ${fields.join("\n")}
}
${
  forward
    ? ""
    : `struct NativeVisibilityOutput {
  @location(0) key: vec2u,
  @location(1) instance_id: u32,
}`
}
@vertex
fn native_visibility_vertex(
  @builtin(vertex_index) vertex_index: u32${indexedMrt ? "" : ",\n  @builtin(instance_index) instance_index: u32"}
) -> NativeVisibilityVertex {
  var output: NativeVisibilityVertex;
  ${
    indexedMrt
      ? `let cluster_idx = vertex_index >> 8u;
  let slot8 = vertex_index & 255u;
  let cluster_ref = hw_clusters[cluster_idx];
  raster_cluster = hot_raster_cluster_read(&resident_heap, cluster_ref.descriptor_slot);
  let local_vertex = resident_provoking_vertex(raster_cluster, slot8);
  let tri_idx = select(0u, slot8, hot_raster_has_provoking_8bit(raster_cluster));
  let instance = frame_instances[cluster_ref.instance_slot];`
      : `let cluster_idx = ${useFirstInstance ? "instance_index" : `hw_bin_control[${VIEW_GEOMETRY_BIN_HEADER_WORDS}u + route.y * ${VIEW_GEOMETRY_BIN_WORDS}u + 1u] + instance_index`};
  let cluster_ref = hw_clusters[cluster_idx];
  let tri_idx = vertex_index / 3u;
  let counts_word = resident_heap[cluster_ref.descriptor_slot * HOT_RASTER_CLUSTER_WORDS + 3u];
  if (tri_idx >= ((counts_word >> 8u) & 255u)) {
    output.position = vec4f(bitcast<f32>(0x7fc00000u | (vertex_index & 0u)));
    return output;
  }
  raster_cluster = hot_raster_cluster_read(&resident_heap, cluster_ref.descriptor_slot);
  let instance = frame_instances[cluster_ref.instance_slot];
  var tri = resident_triangle(raster_cluster, tri_idx);
  if (hot_instance_mirrored(instance.flags)) {
    tri = tri.xzy;
  }
  let corner = vertex_index - tri_idx * 3u;
  let local_vertex = select(select(tri.z, tri.y, corner == 1u), tri.x, corner == 0u);`
  }
  let local_position = resident_position(raster_cluster, local_vertex);
  ${
    windEnabled
      ? `var displaced_world = hot_instance_world_position(instance, local_position);
  if ((instance.flags & ${GPU_INSTANCE_FLAGS.WindAnimated}u) != 0u && foliage_wind_is_active()) {
    let cold_inst = source_instances[cluster_ref.instance_slot];
    let has_vc = resident_has_vertex_color(raster_cluster);
    let wind_bits = eengine_instance_wind_params_bits(cold_inst);
    displaced_world += foliage_wind_displace(
      local_position,
      resident_normal(raster_cluster, local_vertex),
      displaced_world,
      vec3f(instance.affine_0.w, instance.affine_1.w, instance.affine_2.w),
      cold_inst.bounds_min.xyz,
      cold_inst.bounds_max.xyz,
      has_vc,
      select(vec4f(1.0), resident_color(raster_cluster, local_vertex), has_vc),
      wind_bits,
      false
    );
  }
  output.position = view.clip_from_world * vec4f(displaced_world, 1.0);`
      : `let world_pos_xyz = hot_instance_world_position(instance, local_position);
  output.position = view.clip_from_world * vec4f(world_pos_xyz, 1.0);`
  }
  output.identity = vec2u(cluster_ref.instance_slot, cluster_ref.descriptor_slot);
  ${needsPrimitive && !usePrimitiveIndex ? "output.primitive = tri_idx;" : ""}
  ${
    program === null
      ? ""
      : `output.material = hot_instance_material(instance);
  ${needsTangent ? "let transform = hot_instance_object_to_world(instance);" : ""}
  ${
    needsPosition
      ? windEnabled
        ? "let world_position = vec4f(displaced_world, 1.0); output.world_position = world_position;"
        : "let world_position = vec4f(world_pos_xyz, 1.0); output.world_position = world_position;"
      : ""
  }
  ${vertexInputs.join("\n")}`
  }
  return output;
}
${rayOutgoing ? NATIVE_PRIMARY_RAY_CONTEXT_WGSL : ""}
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
fn native_visibility_fragment(fragment: NativeVisibilityVertex${usePrimitiveIndex ? ", @builtin(primitive_index) primitive_index: u32" : ""}${rayFront?", @builtin(front_facing) front_facing: bool":""})${forward?.voidOutput ? "" : ` -> ${forward ? "NativeOitOutput" : "NativeVisibilityOutput"}`} {
  ${program !== null && program.source.includes("eengine_mip_bias_grad_scale") ? "eengine_mip_bias_grad_scale = exp2(bitcast<f32>(view.payload.x));" : ""}
  ${program === null ? "" : "let entry = native_directory[fragment.material];"}
  ${rayFront ? "let authored_front = front_facing != hot_instance_mirrored(fragment.flags);" : ""}
  ${
    needsNormal
      ? `let pos_dx = dpdx(fragment.world_position.xyz);
  let pos_dy = dpdy(fragment.world_position.xyz);
  let geometric = native_visibility_normal(cross(pos_dy, pos_dx), vec3f(0.0, 0.0, 1.0));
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
      let primitive = ${usePrimitiveIndex ? "primitive_index" : "fragment.primitive"};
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
      : indexedMrt
        ? `let vis_key = view_geometry_key_encode(fragment.identity.x, fragment.identity.y, fragment.primitive);
  return NativeVisibilityOutput(
    vec2u(vis_key.x, vis_key.y | VIEW_GEOMETRY_KEY_MRT_BIT),
    fragment.identity.x + 1u
  );`
        : `let primitive = ${usePrimitiveIndex ? "primitive_index" : "fragment.primitive"};
  let vis_key = view_geometry_key_encode(fragment.identity.x, fragment.identity.y, primitive);
  return NativeVisibilityOutput(
    ${outputMode === "depth-id" ? "vec2u(vis_key.x, vis_key.y | VIEW_GEOMETRY_KEY_MRT_BIT)" : "vis_key"},
    fragment.identity.x + 1u
  );`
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
    read(0, 1),
    read(2, 1),
    read(3, forward ? 3 : 1),
    uniform(4, 3, 160),
    ...(!useFirstInstance && !useImmediateRoute ? [uniform(5, 1, 16)] : []),
    ...(!useFirstInstance ? [read(6, 1)] : [])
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
      ...(windEnabled ? foliageWindConsumerLayoutEntries(1, 2, 3, 1) : []),
      ...(needsColdInstances ? [read(4, 1)] : [])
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
    fragmentEntryPoint: "native_visibility_fragment",
    ...(useImmediateRoute ? { immediateSize: 16 } : {})
  });
}

/**
 * Sparse Early-Z (`depthCompare: "equal"`, `depthWriteEnabled: false`) wind WPO velocity shader.
 * Runs ONLY for `route.wind === true` raster bins when GlobalWindField is active; 0 draws / 0 B
 * on scenes without wind-animated foliage. `@invariant @builtin(position)` matches visibility depth bit-for-bit.
 */
export function nativeWindVelocityShader(
  banks: number,
  capabilities: NativePacketRasterCapabilities = {}
): NativePacketVisibilityShader {
  const indexedMrt = capabilities.indexedMrt ?? false;
  const useFirstInstance = indexedMrt || (capabilities.indirectFirstInstance ?? true);
  const useImmediateRoute = !useFirstInstance && (capabilities.immediateData ?? false);
  const source = /* wgsl */ `
${useImmediateRoute ? "requires immediate_address_space;\n" : ""}${GPU_INSTANCE_RECORD_WGSL}
${GPU_FRAME_INSTANCE_WGSL}
${VIEW_GEOMETRY_WGSL}
${residentGeometryBanks(0, 7, banks)}
${RESIDENT_GEOMETRY_WGSL}
${NATIVE_TEMPORAL_SEED_VIEW_WGSL}
${PRIMARY_SURFACE_MOTION_WGSL}
${TEMPORAL_SEED_CODEC_WGSL}

struct NativeVisibilityView {
  clip_from_world: mat4x4f,
  view_matrix: mat4x4f,
  camera_position: vec4f,
  payload: vec4u,
}

@group(0) @binding(0) var<storage, read> hw_clusters: array<ViewClusterRef>;
@group(0) @binding(2) var<storage, read> resident_heap: array<u32>;
@group(0) @binding(3) var<storage, read> frame_instances: array<EEngineFrameInstanceRecord>;
@group(0) @binding(4) var<uniform> view: NativeVisibilityView;
${useFirstInstance ? "" : useImmediateRoute ? "var<immediate> route: vec4u;\n" : "@group(0) @binding(5) var<uniform> route: vec4u;\n"}${useFirstInstance ? "" : "@group(0) @binding(6) var<storage, read> hw_bin_control: array<u32>;\n"}${foliageWindConsumerWgsl(1, 1, 2, 3)}
@group(1) @binding(4) var<storage, read> source_instances: array<EEngineInstanceRecord>;
@group(1) @binding(5) var<uniform> temporal_view: NativeTemporalSeedView;

var<private> raster_cluster: HotRasterCluster;

struct NativeWindVelocityVertex {
  @invariant @builtin(position) position: vec4f,
  @location(0) delta_world: vec3f,
  @location(1) @interpolate(flat, first) motion_valid: u32,
}

@vertex
fn native_visibility_vertex(
  @builtin(vertex_index) vertex_index: u32${indexedMrt ? "" : ",\n  @builtin(instance_index) instance_index: u32"}
) -> NativeWindVelocityVertex {
  var output: NativeWindVelocityVertex;
  ${
    indexedMrt
      ? `let cluster_idx = vertex_index >> 8u;
  let slot8 = vertex_index & 255u;
  let cluster_ref = hw_clusters[cluster_idx];
  raster_cluster = hot_raster_cluster_read(&resident_heap, cluster_ref.descriptor_slot);
  let local_vertex = resident_provoking_vertex(raster_cluster, slot8);
  let instance = frame_instances[cluster_ref.instance_slot];`
      : `let cluster_idx = ${useFirstInstance ? "instance_index" : `hw_bin_control[${VIEW_GEOMETRY_BIN_HEADER_WORDS}u + route.y * ${VIEW_GEOMETRY_BIN_WORDS}u + 1u] + instance_index`};
  let cluster_ref = hw_clusters[cluster_idx];
  let tri_idx = vertex_index / 3u;
  let counts_word = resident_heap[cluster_ref.descriptor_slot * HOT_RASTER_CLUSTER_WORDS + 3u];
  if (tri_idx >= ((counts_word >> 8u) & 255u)) {
    output.position = vec4f(bitcast<f32>(0x7fc00000u | (vertex_index & 0u)));
    return output;
  }
  raster_cluster = hot_raster_cluster_read(&resident_heap, cluster_ref.descriptor_slot);
  let instance = frame_instances[cluster_ref.instance_slot];
  var tri = resident_triangle(raster_cluster, tri_idx);
  if (hot_instance_mirrored(instance.flags)) {
    tri = tri.xzy;
  }
  let corner = vertex_index - tri_idx * 3u;
  let local_vertex = select(select(tri.z, tri.y, corner == 1u), tri.x, corner == 0u);`
  }
  let local_position = resident_position(raster_cluster, local_vertex);
  let rest_world = hot_instance_world_position(instance, local_position);
  let cold_inst = source_instances[cluster_ref.instance_slot];
  let wind_animated = (instance.flags & ${GPU_INSTANCE_FLAGS.WindAnimated}u) != 0u && foliage_wind_is_active();
  var displaced_world = rest_world;
  let has_vc = resident_has_vertex_color(raster_cluster);
  let vc = select(vec4f(1.0), resident_color(raster_cluster, local_vertex), has_vc);
  let local_normal = resident_normal(raster_cluster, local_vertex);
  let wind_bits = eengine_instance_wind_params_bits(cold_inst);
  let pivot = vec3f(instance.affine_0.w, instance.affine_1.w, instance.affine_2.w);
  if (wind_animated) {
    displaced_world += foliage_wind_displace(
      local_position,
      local_normal,
      displaced_world,
      pivot,
      cold_inst.bounds_min.xyz,
      cold_inst.bounds_max.xyz,
      has_vc,
      vc,
      wind_bits,
      false
    );
  }
  let prev_from_curr = eengine_instance_previous_from_current(cold_inst);
  let wind_flags = bitcast<u32>(foliage_wind_uniform.domain_params.z);
  var prev_world = (prev_from_curr * vec4f(displaced_world, 1.0)).xyz;
  if (wind_animated && (wind_flags & ${WIND_FIELD_FLAG_FIRST_ACTIVE}u) == 0u) {
    let rest_prev = (prev_from_curr * vec4f(rest_world, 1.0)).xyz;
    let pivot_prev = (prev_from_curr * vec4f(pivot, 1.0)).xyz;
    prev_world = rest_prev + foliage_wind_displace(
      local_position,
      local_normal,
      rest_prev,
      pivot_prev,
      cold_inst.bounds_min.xyz,
      cold_inst.bounds_max.xyz,
      has_vc,
      vc,
      wind_bits,
      true
    );
  }
  output.position = view.clip_from_world * vec4f(displaced_world, 1.0);
  output.delta_world = prev_world - displaced_world;
  output.motion_valid = select(0u, 1u, hot_instance_motion_valid(instance));
  return output;
}

@fragment
fn native_visibility_fragment(fragment: NativeWindVelocityVertex) -> @location(0) vec2u {
  if (fragment.motion_valid == 0u || temporal_view.control.z == 0u) {
    return vec2u(0u, 0u);
  }
  let pixel = vec2u(fragment.position.xy);
  let dims = temporal_view.control.xy;
  let uv = (vec2f(pixel) + vec2f(0.5)) / vec2f(dims);
  let ndc = uv * vec2f(2.0, -2.0) + vec2f(-1.0, 1.0);
  let ndc4 = vec4f(ndc, fragment.position.z, 1.0);
  let w_cv = dot(temporal_view.curr_inv_proj_row3, ndc4);
  let inv_w = select(0.0, 1.0 / w_cv, abs(w_cv) > 1e-12);
  let prev_view_delta = temporal_view.previous_view * vec4f(fragment.delta_world, 0.0);
  let clip = (temporal_view.prev_clip_from_curr_ndc * ndc4) * inv_w + temporal_view.previous_projection * prev_view_delta;
  let expected_depth = max(dot(temporal_view.prev_neg_z_from_curr_ndc, ndc4) * inv_w - prev_view_delta.z, 0.0);
  var motion = vec2f(0.0);
  var out_depth = 0.0;
  if (
    all(abs(clip) < vec4f(3.402823466e38)) &&
    clip.w > 1e-6 &&
    clip.z >= 0.0 &&
    clip.z <= clip.w &&
    expected_depth > 0.0
  ) {
    let prev_uv = clip.xy / clip.w * vec2f(0.5, -0.5) + vec2f(0.5);
    let m = uv - prev_uv;
    if (all(prev_uv >= vec2f(0.0)) && all(prev_uv < vec2f(1.0)) && all(abs(m) < vec2f(2.0))) {
      motion = m;
      out_depth = expected_depth;
    }
  }
  return pack_temporal_seed(motion, out_depth);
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
  const group0: GPUBindGroupLayoutEntry[] = [
    read(0, 1),
    read(2, 1),
    read(3, 1),
    uniform(4, 3, 160),
    ...(!useFirstInstance && !useImmediateRoute ? [uniform(5, 1, 16)] : []),
    ...(!useFirstInstance ? [read(6, 1)] : [])
  ];
  for (let bank = 0; bank < banks; bank++) group0.push(read(7 + bank, 1));
  const group1: GPUBindGroupLayoutEntry[] = [
    ...foliageWindConsumerLayoutEntries(1, 2, 3, 1),
    read(4, 1),
    uniform(5, 2, NATIVE_TEMPORAL_SEED_VIEW_BYTES)
  ];
  return Object.freeze({
    source,
    groups: Object.freeze([group0, group1]),
    vertexEntryPoint: "native_visibility_vertex",
    fragmentEntryPoint: "native_visibility_fragment",
    ...(useImmediateRoute ? { immediateSize: 16 } : {})
  });
}

/**
 * Scheme 2B Fast Hardware Large-Tri MRT G-Buffer shader (`depthCompare: "equal"`, `depthWriteEnabled: false`,
 * `@invariant @builtin(position)` matching Step 1a Depth+ID Prepass bit-for-bit).
 * Strictly emits `RT0 (4 B) + RT1 (4 B) + RT2 (8 B) = 16 B/px` (`renderTargetPixelByteCost = 24 B <= 32 B` Core WebGPU).
 * Authored extended materials (emissive / coat / translucency) route via `Ext-Via-Vis -> NativeSurface` into the
 * `8x8` Dual-Bitmap POPC Sparse Closure Pool; `Scope 365 Extended HW MRT` and full-screen `RT3` are retired.
 */
export function nativePacketMrtShader(
  mrtClass: NativeMrtClass,
  banks: number,
  capabilities: NativePacketRasterCapabilities = {}
): NativePacketVisibilityShader {
  const indexedMrt = capabilities.indexedMrt ?? false;
  const useFirstInstance = indexedMrt || (capabilities.indirectFirstInstance ?? true);
  const useImmediateRoute = !useFirstInstance && (capabilities.immediateData ?? false);
  const { program, masked, wind, surfaceWeather, foliageOptics, physicalSun, tier } = mrtClass;
  const isExtendedSparse = tier === "extended-sparse";
  const isConstExt = tier === "const-ext";
  const usesVt = !!program.virtualTextures;
  const needsColdInstances = wind || foliageOptics;
  const dependencies = new Set(
    program.inputs
      .filter((input, slot) => (program.inputPointCounts[slot] ?? 1) > 0 && input.domain !== "dynamic" && input.domain !== "nonlocal")
      .map((input) => input.name)
  );
  const hasBaseNormal = program.outputs.normalTS !== undefined;
  const hasCoatNormal = isExtendedSparse && program.outputs.coatNormalTS !== undefined;
  const hasAnisotropy = (isExtendedSparse || isConstExt) && program.outputs.anisotropyStrength !== undefined;
  const needsTangent =
    hasBaseNormal || hasCoatNormal || hasAnisotropy || dependencies.has("tangent") || dependencies.has("worldTangent");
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
      "vec4f(native_safe_normal(view.camera_position.xyz - fragment.world_position.xyz, normal), 0.0)",
    cameraPosition: "vec4f(view.camera_position.xyz, 1.0)",
    viewPosition: "view.view_matrix * fragment.world_position",
    viewNormal: "view.view_matrix * vec4f(normal, 0.0)",
    [RAY_MATERIAL_INPUT.outgoing]: "vec4f(native_primary_ray_outgoing(view.camera_position.xyz,fragment.world_position.xyz,view.clip_from_world,view.view_matrix),0.0)",
    [RAY_MATERIAL_INPUT.front]: "vec4f(f32(front_facing != hot_instance_mirrored(fragment.flags)),0.0,0.0,0.0)",
    [RAY_MATERIAL_INPUT.primary]: "vec4f(1.0,0.0,0.0,0.0)",
    [RAY_MATERIAL_INPUT.geometricNormal]: "vec4f(select(unflipped_geometric,-unflipped_geometric,hot_instance_mirrored(fragment.flags)),0.0)",
  };
  for (const [index, name] of ["uv0", "uv1", "uv2"].entries()) {
    const implicitUv0 = index === 0 && needsTangent;
    if (!dependencies.has(name) && !implicitUv0) continue;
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
  if(dependencies.has("_eeSourceObjectPosition")){
    fields.push("@location(11) object_position: vec3f,");
    vertexInputs.push("output.object_position=local_position;");
    expressions._eeSourceObjectPosition="vec4f(fragment.object_position,1.0)";
  }
  fields.push(
    "@location(7) world_position: vec4f,",
    "@location(8) normal: vec4f,",
    "@location(10) @interpolate(flat) flags: u32,"
  );
  vertexInputs.push(`let authored_normal = surface_source_vertex_normal(local_vertex);
  output.normal = vec4f(hot_instance_normal_matrix(instance) * authored_normal.xyz, authored_normal.w);
  output.flags = instance.flags;`);
  if (needsTangent) {
    fields.push("@location(9) tangent: vec4f,");
    vertexInputs.push(`if ((hot_raster_attr_mask(raster_cluster) & 4u) != 0u) {
    let authored_tangent = surface_source_vertex_tangent(local_vertex);
    output.tangent = vec4f((transform * vec4f(authored_tangent.xyz, 0.0)).xyz,
      authored_tangent.w * hot_instance_det_sign(instance.flags));
  } else {
    output.tangent = vec4f(0.0, 0.0, 0.0, 0.0);
  }`);
  }
  const inputAssignments = program.inputs
    .map((input, slot) => {
      const pointCount = program.inputPointCounts[slot] ?? 1;
      if (pointCount === 0) return "";
      const uniform = input.domain === "dynamic" || input.domain === "nonlocal";
      const uniformValue = program.instanceInputs
        ? `vec4f(${Array.from({ length: 4 }, (_, channel) => `native_material_constant(entry.constant_base, ${program.constants.length + 2 + slot * 4 + channel}u)`).join(", ")})`
        : `native_frame_inputs[${slot}u]`;
      const expression = uniform ? uniformValue : expressions[input.name];
      if (expression === undefined) {
        throw new RangeError(`Native MRT input '${input.name}' requires a geometry semantic`);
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
    .join("\n");
  const scalar = (name: string, fallback: string): string =>
    program.outputs[name] ? `values[${program.outputs[name]![0]}u]` : fallback;
  const vector = (name: string, fallback: string): string => {
    const out = program.outputs[name];
    if (!out) return fallback;
    if (out.length === 1) return `vec3f(values[${out[0]}u])`;
    return `vec3f(values[${out[0]}u], values[${out[1]}u], values[${out[2]}u])`;
  };
  const evaluatorSource = usesVt
    ? program.source.replace(
        VIRTUAL_TEXTURE_SAMPLE_WGSL,
        virtualTextureSampleWgsl(false, true, false)
      )
    : program.source;
  const source = /* wgsl */ `
${useImmediateRoute ? "requires immediate_address_space;\n" : ""}override MRT_IS_MASKED: bool = false;
${GPU_INSTANCE_RECORD_WGSL}
${GPU_FRAME_INSTANCE_WGSL}
${VIEW_GEOMETRY_WGSL}
${FINAL_PIXEL_DIRECTORY_WGSL}
${LIGHTING_BRDF_TYPES_WGSL}
${DEFERRED_PACK_MRT_WGSL}
${residentGeometryBanks(0, 7, banks)}
${RESIDENT_GEOMETRY_WGSL}
struct NativeMrtView {
  clip_from_world: mat4x4f,
  view_matrix: mat4x4f,
  camera_position: vec4f,
  payload: vec4u,
  mrt_params: vec4u, // x=bitcast<u32>(mipBias), y=frameIndex, z=lightingMode, w=vtFlags(bit0=temporal,bit1=feedback)
}
${dependencies.has(RAY_MATERIAL_INPUT.outgoing)||program.outputs._eeClosureDistribution!==undefined ? NATIVE_PRIMARY_RAY_CONTEXT_WGSL : ""}
struct NativeMrtVtSettings {
  source: vec4u,
}
var<private> settings: NativeMrtVtSettings;
fn native_safe_normal(value: vec3f, fallback: vec3f) -> vec3f {
  let squared = dot(value, value);
  if (squared > 1e-20) { return value * inverseSqrt(squared); }
  return fallback;
}
@group(0) @binding(0) var<storage, read> hw_clusters: array<ViewClusterRef>;
@group(0) @binding(1) var native_visibility_tex: texture_2d<u32>;
@group(0) @binding(2) var<storage, read> resident_heap: array<u32>;
@group(0) @binding(3) var<storage, read> frame_instances: array<EEngineFrameInstanceRecord>;
@group(0) @binding(4) var<uniform> view: NativeMrtView;
${useFirstInstance ? "" : useImmediateRoute ? "var<immediate> route: vec4u;\n" : "@group(0) @binding(5) var<uniform> route: vec4u;\n"}${useFirstInstance ? "" : "@group(0) @binding(6) var<storage, read> hw_bin_control: array<u32>;\n"}
${wind ? foliageWindConsumerWgsl(1, 1, 2, 3) : ""}
${needsColdInstances ? "@group(1) @binding(4) var<storage, read> source_instances: array<EEngineInstanceRecord>;" : ""}
${
  surfaceWeather && physicalSun
    ? `${atmosphereRuntimeWgsl().split("fn atmosphere_sqrt_safe")[0]}
@group(1) @binding(12) var<uniform> native_physical_sun: PhysicalEnvironmentParameters;`
    : ""
}
${surfaceWeather ? nativeSurfaceWeatherWgsl() : ""}
${foliageOptics ? nativeCanopyVolumeWgsl() : ""}
${
  isExtendedSparse
    ? `@group(1) @binding(${NATIVE_MRT_CLOSURE_POOL_BINDING}) var<storage, read_write> deferred_closure_pool: array<atomic<u32>>;
@group(1) @binding(${NATIVE_MRT_CLOSURE_CTRL_BINDING}) var<storage, read_write> deferred_closure_ctrl: array<atomic<u32>>;
${SPARSE_CLOSURE_POOL_FRAGMENT_WRITE_WGSL}
${sssrLobeWriterWgsl(1, SSSR_LOBE_FRAGMENT_BINDING,mrtClass.reflectionF90===true)}`
    : ""
}
@group(2) @binding(0) var<storage, read> native_constants: array<u32>;
${usesVt ? `var<private> native_vt_feedback_active: bool = false;
var<private> native_vt_miss_active: bool = false;
var<private> native_vt_important: bool = false;
fn native_vt_record(page: u32, kind: u32) {}
fn native_vt_record_hit(page: u32) {}` : ""}
@group(2) @binding(4) var<uniform> native_frame_inputs: array<vec4f, ${Math.max(program.inputCount, 1)}>;
${nativePublicationCachedConstantAccessors("native_constants")}
${evaluatorSource}
${sourceIndependentNormalWgsl(program)}
var<private> raster_cluster: HotRasterCluster;
fn surface_source_vertex_position(vertex: u32) -> vec3f { return resident_position(raster_cluster, vertex); }
fn surface_source_vertex_normal(vertex: u32) -> vec4f { return vec4f(resident_normal(raster_cluster, vertex), 0.0); }
fn surface_source_vertex_tangent(vertex: u32) -> vec4f { return resident_tangent(raster_cluster, vertex); }
fn surface_source_vertex_uv(vertex: u32, uv_set: u32) -> vec2f { return resident_uv(raster_cluster, vertex, uv_set); }
fn surface_source_vertex_color(vertex: u32) -> vec4f { return resident_color(raster_cluster, vertex); }
struct NativeMrtVertex {
  @invariant @builtin(position) position: vec4f,
  @location(0) @interpolate(flat, first) identity: vec2u,
  @location(1) @interpolate(flat, first) primitive: u32,
  @location(2) @interpolate(flat, first) material: u32,
  ${fields.join("\n  ")}
}
struct NativeMrtOutput {
  @location(0) rt0: vec4f,
  @location(1) rt1: vec4f,
  @location(2) rt2: vec2u,${isConstExt ? "\n  @location(3) rt3_aux: u32," : ""}
}
@vertex
fn native_visibility_vertex(
  @builtin(vertex_index) vertex_index: u32${indexedMrt ? "" : ",\n  @builtin(instance_index) instance_index: u32"}
) -> NativeMrtVertex {
  var output: NativeMrtVertex;
  ${
    indexedMrt
      ? `let cluster_idx = vertex_index >> 8u;
  let slot8 = vertex_index & 255u;
  let cluster_ref = hw_clusters[cluster_idx];
  raster_cluster = hot_raster_cluster_read(&resident_heap, cluster_ref.descriptor_slot);
  let local_vertex = resident_provoking_vertex(raster_cluster, slot8);
  let tri_idx = select(0u, slot8, hot_raster_has_provoking_8bit(raster_cluster));
  let instance = frame_instances[cluster_ref.instance_slot];`
      : `let cluster_idx = ${useFirstInstance ? "instance_index" : `hw_bin_control[${VIEW_GEOMETRY_BIN_HEADER_WORDS}u + route.y * ${VIEW_GEOMETRY_BIN_WORDS}u + 1u] + instance_index`};
  let cluster_ref = hw_clusters[cluster_idx];
  let tri_idx = vertex_index / 3u;
  let counts_word = resident_heap[cluster_ref.descriptor_slot * HOT_RASTER_CLUSTER_WORDS + 3u];
  if (tri_idx >= ((counts_word >> 8u) & 255u)) {
    output.position = vec4f(bitcast<f32>(0x7fc00000u | (vertex_index & 0u)));
    return output;
  }
  raster_cluster = hot_raster_cluster_read(&resident_heap, cluster_ref.descriptor_slot);
  let instance = frame_instances[cluster_ref.instance_slot];
  var tri = resident_triangle(raster_cluster, tri_idx);
  if (hot_instance_mirrored(instance.flags)) {
    tri = tri.xzy;
  }
  let corner = vertex_index - tri_idx * 3u;
  let local_vertex = select(select(tri.z, tri.y, corner == 1u), tri.x, corner == 0u);`
  }
  let local_position = resident_position(raster_cluster, local_vertex);
  ${
    wind
      ? `var displaced_world = hot_instance_world_position(instance, local_position);
  if ((instance.flags & ${GPU_INSTANCE_FLAGS.WindAnimated}u) != 0u && foliage_wind_is_active()) {
    let cold_inst = source_instances[cluster_ref.instance_slot];
    let has_vc = resident_has_vertex_color(raster_cluster);
    let wind_bits = eengine_instance_wind_params_bits(cold_inst);
    displaced_world += foliage_wind_displace(
      local_position,
      resident_normal(raster_cluster, local_vertex),
      displaced_world,
      vec3f(instance.affine_0.w, instance.affine_1.w, instance.affine_2.w),
      cold_inst.bounds_min.xyz,
      cold_inst.bounds_max.xyz,
      has_vc,
      select(vec4f(1.0), resident_color(raster_cluster, local_vertex), has_vc),
      wind_bits,
      false
    );
  }
  output.position = view.clip_from_world * vec4f(displaced_world, 1.0);
  output.world_position = vec4f(displaced_world, 1.0);`
      : `let world_pos_xyz = hot_instance_world_position(instance, local_position);
  output.position = view.clip_from_world * vec4f(world_pos_xyz, 1.0);
  output.world_position = vec4f(world_pos_xyz, 1.0);`
  }
  output.identity = vec2u(cluster_ref.instance_slot, cluster_ref.descriptor_slot);
  output.primitive = tri_idx;
  output.material = hot_instance_material(instance);
  ${needsTangent ? "let transform = hot_instance_object_to_world(instance);" : ""}
  ${vertexInputs.join("\n  ")}
  return output;
}
@fragment
fn native_visibility_fragment(
  fragment: NativeMrtVertex,
  @builtin(front_facing) front_facing: bool
) -> NativeMrtOutput {
  native_init_constant_offset();
  let pixel = vec2u(fragment.position.xy);
  settings.source = vec4u(view.mrt_params.x, view.mrt_params.y, 0u, view.mrt_params.w & 1u);
  ${usesVt ? "native_vt_pixel = pixel;\n  native_vt_frame = view.mrt_params.y;" : ""}
  ${evaluatorSource.includes("eengine_mip_bias_grad_scale") ? "eengine_mip_bias_grad_scale = exp2(bitcast<f32>(view.mrt_params.x));" : ""}
  let entry = native_material_entry(fragment.material);
  var normal = vec3f(0.0, 0.0, 1.0);
  var geometric = vec3f(0.0, 0.0, 1.0);
  var unflipped_geometric = vec3f(0.0, 0.0, 1.0);
  var geom_spec_aa_var = 0.0;
  ${needsTangent ? "var basis = mat3x3f(vec3f(1.0, 0.0, 0.0), vec3f(0.0, 1.0, 0.0), vec3f(0.0, 0.0, 1.0));" : ""}
  {
    let pos_dx = dpdx(fragment.world_position.xyz);
    let pos_dy = dpdy(fragment.world_position.xyz);
    geometric = native_safe_normal(cross(pos_dy, pos_dx), vec3f(0.0, 0.0, 1.0));
    unflipped_geometric = select(-geometric, geometric, front_facing);
    let unflipped = native_safe_normal(fragment.normal.xyz, unflipped_geometric);
    let flip = (fragment.flags & 16u) != 0u && !front_facing;
    normal = select(unflipped, -unflipped, flip);
    let geom_dn_dx = dpdx(normal);
    let geom_dn_dy = dpdy(normal);
    // Exact uniform pixel-footprint curvature variance (1/12, Kaplanyan & Hill 2016) with 0.025 rad/px smooth-sphere
    // deadband: 16-phase Halton TAA already integrates smooth curvature (R >= 40 px) without double-filtering r=0.05 clearcoats.
    let geom_ex_x = max(length(geom_dn_dx) - 0.025, 0.0);
    let geom_ex_y = max(length(geom_dn_dy) - 0.025, 0.0);
    geom_spec_aa_var = min(0.18, 0.08333333 * (geom_ex_x * geom_ex_x + geom_ex_y * geom_ex_y));
    ${
      needsTangent
        ? `let uv0_dx = dpdx(fragment.uv0);
    let uv0_dy = dpdy(fragment.uv0);
    var unflipped_tangent = vec3f(1.0, 0.0, 0.0);
    var tangent_w = 1.0;
    if (abs(fragment.tangent.w) >= 0.5) {
      let t_ortho = fragment.tangent.xyz - unflipped * dot(unflipped, fragment.tangent.xyz);
      let t_len2 = dot(t_ortho, t_ortho);
      if (t_len2 > 1.0e-12) {
        unflipped_tangent = t_ortho * inverseSqrt(t_len2);
      } else {
        unflipped_tangent = native_safe_normal(cross(select(vec3f(0.0, 0.0, 1.0), vec3f(0.0, 1.0, 0.0), abs(unflipped.z) > 0.99), unflipped), vec3f(1.0, 0.0, 0.0));
      }
      tangent_w = fragment.tangent.w;
    } else {
      let implicit_t = frame_implicit_tangent_from_edges_v5(pos_dx, pos_dy, uv0_dx, uv0_dy, unflipped);
      unflipped_tangent = implicit_t.xyz;
      tangent_w = implicit_t.w;
    }
    // glTF 2.0 sec 3.7.2.1: on double-sided backfaces, reverse N while keeping world-UV T and B intact.
    let bitangent = cross(unflipped, unflipped_tangent) * tangent_w;
    basis = mat3x3f(unflipped_tangent, bitangent, normal);`
        : ""
    }
  }
  var inputs: NativeMaterialInputs;
  ${inputAssignments}
  // Evaluate pure material graph and mapped normal derivatives in uniform control flow BEFORE the coplanar
  // winner discard so normal-mapped surfaces receive true screen-space Kaplanyan/Toksvig Specular AA.
  let winner_vis = textureLoad(native_visibility_tex, vec2i(pixel), 0);
  let expected_vis = view_geometry_key_encode(fragment.identity.x, fragment.identity.y, fragment.primitive);
  let is_coplanar_winner = winner_vis.x == expected_vis.x && winner_vis.y == (expected_vis.y | VIEW_GEOMETRY_KEY_MRT_BIT);
  ${sourceIndependentHasHeight(program) ? "let source_pos_dx=dpdx(fragment.world_position.xyz); let source_pos_dy=dpdy(fragment.world_position.xyz);" : ""}
  let values = native_material_evaluate(entry.constant_base, inputs);
  ${
    hasBaseNormal
      ? `let raw_normal_ts = ${vector("normalTS", "vec3f(0.0, 0.0, 1.0)")};
  let normal_ts_valid = ${scalar("normalTSValidity", "1.0")} > 0.5;
  var mapped_normal = select(normal, native_safe_normal(basis * raw_normal_ts, normal), normal_ts_valid);
  // Orthogonal normal-map perturbation derivative d(mapped_normal - normal): zero on smooth un-normal-mapped
  // Uber spheres (preserving exact r=0.05 clearcoats & r=0.14 thin-film under 16-phase Halton TAA), while
  // applying full 1/12 Kaplanyan + Toksvig Specular AA on flat and curved normal-mapped surfaces.
  let mapped_delta = mapped_normal - normal;
  let mapped_dn_dx = dpdx(mapped_delta);
  let mapped_dn_dy = dpdy(mapped_delta);
  let raw_nt_len = clamp(length(raw_normal_ts), 0.1, 1.0);
  let toksvig_var = select(0.0, 0.25 * max(0.0, (1.0 - raw_nt_len) / raw_nt_len - 0.001), normal_ts_valid);
  let screen_spec_aa_var = geom_spec_aa_var + 0.08333333 * (dot(mapped_dn_dx, mapped_dn_dx) + dot(mapped_dn_dy, mapped_dn_dy));
  let spec_aa_var = min(0.18, screen_spec_aa_var + toksvig_var);`
      : `var mapped_normal = normal;
  let spec_aa_var = geom_spec_aa_var;`
  }
  ${
    isExtendedSparse && hasCoatNormal
      ? `let coat_normal_eval = select(normal, native_safe_normal(basis * ${vector("coatNormalTS", "vec3f(0.0, 0.0, 1.0)")}, normal), ${scalar("coatNormalTSValidity", "1.0")} > 0.5);
  let coat_delta = coat_normal_eval - normal;
  let coat_dn_dx = dpdx(coat_delta);
  let coat_dn_dy = dpdy(coat_delta);
  let coat_spec_aa_var = min(0.18, geom_spec_aa_var + 0.08333333 * (dot(coat_dn_dx, coat_dn_dx) + dot(coat_dn_dy, coat_dn_dy)));`
      : isExtendedSparse
        ? `let coat_normal_eval = normal;
  let coat_spec_aa_var = geom_spec_aa_var;`
        : ""
  }
  // Card G.4a: Coplanar winner Early-Z identity guard (depthReadOnly: true, 0 UAV, post-dpdx/dpdy, pre-closure-pool write).
  if (!is_coplanar_winner) {
    discard;
  }
  // Step 1a Depth+ID already alpha-tested masked pixels; depthCompare=="equal" preserves hardware Early-Z with zero discard.
  let base = max(${vector("baseColor", "vec3f(1.0)")}, vec3f(0.0));
  let metallic = clamp(${scalar("metallic", "0.0")}, 0.0, 1.0);
  let base_diffuse = base * (1.0 - metallic);
  let base_roughness = clamp(${scalar("roughness", "1.0")}, 0.002, 1.0);
  let revert_m1_openpbr = (view.mrt_params.w & 4u) != 0u;
  let revert_m1_spec_aa = (view.mrt_params.w & 8u) != 0u;
  let revert_m1_khr_spec = (view.mrt_params.w & 16u) != 0u;
  // M1 Kaplanyan/Toksvig Specular AA: add normal slope variance in alpha^2 = r^4 space, not linear alpha.
  let base_alpha = base_roughness * base_roughness;
  let raw_roughness_aa = select(
    clamp(sqrt(sqrt(base_alpha * base_alpha + spec_aa_var)), 0.002, 1.0),
    clamp(sqrt(base_alpha + spec_aa_var), 0.002, 1.0),
    revert_m1_spec_aa
  );
  let eff_occlusion = clamp(${scalar("occlusion", "1.0")}, 0.0, 1.0);
  let ior = max(${scalar("ior", "1.5")}, 1.0);
  let f0 = (ior - 1.0) / (ior + 1.0);
  // M1 glTF KHR_materials_specular / OpenPBR 1.1: specular weight & color modulate dielectric F0 only (never metallic conductors).
  let spec_weight = clamp(${scalar("specularWeight", "1.0")}, 0.0, 1.0);
  let spec_color = max(${vector("specularColor", "vec3f(1.0)")}, vec3f(0.0));
  let dielectric_f0 = min(vec3f(f0 * f0) * spec_color, vec3f(1.0)) * spec_weight;
  let eff_specular_f0 = select(
    mix(dielectric_f0, min(base, vec3f(1.0)), metallic),
    mix(vec3f(f0 * f0), base, metallic) * spec_color * spec_weight,
    revert_m1_khr_spec
  );
  let base_f90=select(mix(spec_weight,1.0,metallic),1.0,spec_weight==0.0 && metallic==0.0 && clamp(${scalar("thinFilmWeight", "0.0")},0.0,1.0)>0.0);
  let eff_roughness = raw_roughness_aa;
  let receives_shadow = (fragment.flags & ${GPU_INSTANCE_FLAGS.ReceivesShadow}u) != 0u;
  let deferred_motion_ok = (fragment.flags & GPU_FRAME_INSTANCE_FLAG_MOTION_INVALID) == 0u && entry.value_revision != 0u;
  let deferred_seed_meta = select(0u, 1u, deferred_motion_ok) | select(0u, 4u, MRT_IS_MASKED);
  ${
    isConstExt
      ? `let ce_coat_factor = clamp(${scalar("coatWeight", "0.0")}, 0.0, 1.0);
  let ce_has_coat = ce_coat_factor > 0.0;
  let ce_base_coat_r = clamp(${scalar("coatRoughness", "0.0")}, 0.002, 1.0);
  let ce_coat_alpha = ce_base_coat_r * ce_base_coat_r;
  let ce_coat_rough_aa = select(
    clamp(sqrt(sqrt(ce_coat_alpha * ce_coat_alpha + geom_spec_aa_var)), 0.002, 1.0),
    clamp(sqrt(ce_coat_alpha + geom_spec_aa_var), 0.002, 1.0),
    revert_m1_spec_aa
  );
  let ce_rb2 = raw_roughness_aa * raw_roughness_aa;
  let ce_rc2 = ce_coat_rough_aa * ce_coat_rough_aa;
  let ce_eff_roughness = select(
    raw_roughness_aa,
    clamp(sqrt(sqrt(ce_rb2 * ce_rb2 + 2.0 * ce_coat_factor * ce_rc2 * ce_rc2)), 0.002, 1.0),
    ce_has_coat
  );
  let ce_emissive = max(${vector("emissive", "vec3f(0.0)")}, vec3f(0.0));
  let ce_has_emissive = any(ce_emissive > vec3f(1.0e-6)) && (view.mrt_params.z == 0u || view.mrt_params.z == 8u);
  let ce_has_trans = clamp(${scalar("translucencyWeight", "0.0")}, 0.0, 1.0) > 0.0;
  let ce_has_aniso = !revert_m1_openpbr && clamp(${scalar("anisotropyStrength", "0.0")}, 0.0, 1.0) > 0.002;
  ${
    needsTangent
      ? `var ce_aniso_t = vec3f(0.0);
  if (ce_has_aniso) {
    let aniso_t0 = native_safe_normal(basis[0] - mapped_normal * dot(mapped_normal, basis[0]), basis[0]);
    let aniso_rot_rad = ${scalar("anisotropyRotation", "0.0")} * 6.28318530718;
    ce_aniso_t = native_safe_normal(
      aniso_t0 * cos(aniso_rot_rad) + cross(mapped_normal, aniso_t0) * sin(aniso_rot_rad),
      aniso_t0
    );
  }`
      : `let ce_aniso_t = vec3f(0.0);`
  }
  let packed = deferred_pack_mrt_const_ext(
    pixel,
    base_diffuse,
    eff_specular_f0,
    base_f90,
    ce_eff_roughness,
    eff_occlusion,
    mapped_normal,
    geometric,
    deferred_seed_meta,
    receives_shadow,
    ce_has_trans,
    ce_has_coat,
    ce_has_emissive,
    ce_coat_rough_aa,
    normal,
    ce_has_aniso,
    ce_aniso_t,
    view.mrt_params.y,
    select(0u, view.mrt_params.y, (view.mrt_params.w & 1u) != 0u)
  );
  return NativeMrtOutput(packed.rt0, packed.rt1, packed.rt2, packed.rt3_aux);`
      : !isExtendedSparse && !surfaceWeather && !foliageOptics
      ? `let packed = deferred_pack_mrt_fast(
    pixel,
    base_diffuse,
    eff_specular_f0,
    base_f90,
    eff_roughness,
    eff_occlusion,
    mapped_normal,
    geometric,
    deferred_seed_meta,
    receives_shadow,
    view.mrt_params.y,
    select(0u, view.mrt_params.y, (view.mrt_params.w & 1u) != 0u)
  );
  return NativeMrtOutput(packed.rt0, packed.rt1, packed.rt2);`
      : `var material: StandardMaterial;
  material.diffuse = base_diffuse;
  material.occlusion = eff_occlusion;
  material.specularF90 = base_f90;
  material.energyCompensation = vec3f(1.0);
  ${
    isExtendedSparse
      ? `material.coatFactor = clamp(${scalar("coatWeight", "0.0")}, 0.0, 1.0);
  let base_coat_roughness = clamp(${scalar("coatRoughness", "0.0")}, 0.002, 1.0);
  let coat_alpha = base_coat_roughness * base_coat_roughness;
  material.coatRoughness = select(
    clamp(sqrt(sqrt(coat_alpha * coat_alpha + coat_spec_aa_var)), 0.002, 1.0),
    clamp(sqrt(coat_alpha + coat_spec_aa_var), 0.002, 1.0),
    revert_m1_spec_aa
  );
  // glTF KHR_materials_clearcoat & Cycles Principled v2 (closure.h:134-147, 364): clearcoat attenuates the
  // base closure by (1 - F_coat) * coat_tint while preserving the base dielectric IOR (F0 = ((ior-1)/(ior+1))^2).
  let coat_ior = select(clamp(${scalar("coatIor", "1.5")}, 1.0, 2.5), 1.5, revert_m1_openpbr);
  material.specularF0 = eff_specular_f0;
  let rb2_p1 = raw_roughness_aa * raw_roughness_aa;
  let rc2_p1 = material.coatRoughness * material.coatRoughness;
  material.roughness = select(
    raw_roughness_aa,
    clamp(sqrt(sqrt(rb2_p1 * rb2_p1 + 2.0 * material.coatFactor * rc2_p1 * rc2_p1)), 0.002, 1.0),
    material.coatFactor > 0.0
  );
  material.emissive = ${vector("emissive", "vec3f(0.0)")};
  material.translucency = ${vector("translucencyColor", "vec3f(0.0)")};
  material.translucencyWeight = clamp(${scalar("translucencyWeight", "0.0")}, 0.0, 1.0);
  material.subsurfacePower = clamp(${scalar("subsurfacePower", "12.0")}, 0.5, 64.0);
  material.subsurfaceThickness = clamp(${scalar("subsurfaceThickness", "0.35")}, 0.0, 1.0);
  material.coatNormal = coat_normal_eval;
  material.diffuseRoughness = select(clamp(${scalar("diffuseRoughness", "0.0")}, 0.0, 1.0), 0.0, revert_m1_openpbr);
  material.f82Tint = select(clamp(${vector("f82Tint", "vec3f(1.0)")}, vec3f(0.0), vec3f(1.0)), vec3f(1.0), revert_m1_openpbr);
  material.coatTint = select(clamp(${vector("coatTint", "vec3f(1.0)")}, vec3f(0.0), vec3f(1.0)), vec3f(1.0), revert_m1_openpbr);
  material.coatIor = coat_ior;
  material.coatDarkening = select(clamp(${scalar("coatDarkening", "1.0")}, 0.0, 1.0), 1.0, revert_m1_openpbr);
  material.thinFilmWeight = select(clamp(${scalar("thinFilmWeight", "0.0")}, 0.0, 1.0), 0.0, revert_m1_openpbr);
  material.thinFilmThicknessNm = select(clamp(${scalar("thinFilmThicknessNm", "0.0")}, 0.0, 1200.0), 0.0, revert_m1_openpbr);
  material.thinFilmIor = select(clamp(${scalar("thinFilmIor", "1.3")}, 1.0, 2.5), 1.3, revert_m1_openpbr);
  material.fuzzWeight = select(clamp(${scalar("fuzzWeight", "0.0")}, 0.0, 1.0), 0.0, revert_m1_openpbr);
  material.fuzzRoughness = select(clamp(${scalar("fuzzRoughness", "0.5")}, 0.0, 1.0), 0.5, revert_m1_openpbr);
  material.fuzzColor = select(clamp(${vector("fuzzColor", "vec3f(1.0)")}, vec3f(0.0), vec3f(1.0)), vec3f(1.0), revert_m1_openpbr);
  material.anisotropyStrength = select(clamp(${scalar("anisotropyStrength", "0.0")}, 0.0, 1.0), 0.0, revert_m1_openpbr);
  ${
    needsTangent
      ? `// OpenPBR 1.1 / Cycles Principled v2 (closure.h:246): Rodrigues rotation around mapped_normal
  // independent of UV handedness (T' = T*cos(theta) + cross(N, T)*sin(theta)).
  let aniso_t0 = native_safe_normal(basis[0] - mapped_normal * dot(mapped_normal, basis[0]), basis[0]);
  let aniso_rot_rad = ${scalar("anisotropyRotation", "0.0")} * 6.28318530718;
  material.anisoTangent = native_safe_normal(
    aniso_t0 * cos(aniso_rot_rad) + cross(mapped_normal, aniso_t0) * sin(aniso_rot_rad),
    aniso_t0
  );`
      : `material.anisoTangent = vec3f(0.0);`
  }`
      : `material.roughness = eff_roughness;
  material.specularF0 = eff_specular_f0;
  material.emissive = vec3f(0.0);
  material.translucency = vec3f(0.0);
  material.translucencyWeight = 0.0;
  material.subsurfacePower = 12.0;
  material.subsurfaceThickness = 0.35;
  material.coatFactor = 0.0;
  material.coatRoughness = 1.0;
  material.coatNormal = normal;
  material.diffuseRoughness = 0.0;
  material.f82Tint = vec3f(1.0);
  material.coatTint = vec3f(1.0);
  material.coatIor = 1.5;
  material.coatDarkening = 1.0;
  material.thinFilmWeight = 0.0;
  material.thinFilmThicknessNm = 0.0;
  material.thinFilmIor = 1.3;
  material.fuzzWeight = 0.0;
  material.fuzzRoughness = 0.5;
  material.fuzzColor = vec3f(1.0);
  material.anisotropyStrength = 0.0;
  material.anisoTangent = vec3f(0.0);`
  }
  let position = fragment.world_position.xyz;
  ${sourceIndependentMaterialWgsl(program,"geometric","native_primary_ray_outgoing(view.camera_position.xyz,position,view.clip_from_world,view.view_matrix)","length(vec3f(dot(frame_instances[fragment.identity.x].affine_0.xyz,normal),dot(frame_instances[fragment.identity.x].affine_1.xyz,normal),dot(frame_instances[fragment.identity.x].affine_2.xyz,normal)))")}
  ${
    foliageOptics
      ? `var foliage_canopy = NativeCanopySample(1.0, 1.0, 0.0, vec3f(0.0), 1.0);
  if (
    (fragment.flags & ${GPU_INSTANCE_FLAGS.HasImpostor}u) != 0u ||
    (material.translucencyWeight > 0.01 &&
      (fragment.flags & ${GPU_INSTANCE_FLAGS.WindAnimated | GPU_INSTANCE_FLAGS.AlphaTested | GPU_INSTANCE_FLAGS.DoubleSided}u) != 0u)
  ) {
    let foliage_view_delta = view.camera_position.xyz - position;
    let foliage_cam_dist = length(foliage_view_delta);
    let foliage_view_dir = native_safe_normal(foliage_view_delta, normal);
    let foliage_slot = fragment.identity.x;
    foliage_canopy = native_apply_foliage_optics(
      &material,
      &mapped_normal,
      position,
      unflipped_geometric,
      foliage_view_dir,
      foliage_cam_dist,
      fragment.flags,
      source_instances[foliage_slot].geometry_record_index,
      frame_instances[foliage_slot].affine_0,
      frame_instances[foliage_slot].affine_1,
      frame_instances[foliage_slot].affine_2
    );
  }`
      : ""
  }
  ${
    surfaceWeather
      ? `if (surface_weather.params.x > 1.0e-4 || surface_weather.params.y > 1.0e-4 || surface_weather.params.z > 1.0e-4) {
    let weather_meters_per_world = ${physicalSun ? "max(native_physical_sun.world_to_unit * 1000.0, 1.0e-4)" : "1.0"};
    let weather_sun_dir = ${physicalSun ? "normalize(native_physical_sun.sun_direction_world)" : "normalize(vec3f(0.35, 0.78, 0.52))"};
    native_apply_surface_weather(
      &material,
      &mapped_normal,
      normal,
      position * weather_meters_per_world,
      view.camera_position.xyz * weather_meters_per_world,
      weather_sun_dir,
      fragment.flags,
      metallic
    );
  }`
      : ""
  }
  ${
    isExtendedSparse
      ? `${
          foliageOptics
            ? `var canopy_atten = 1.0;
  if (foliage_canopy.valid > 0.5 && material.translucencyWeight > 0.01) {
    canopy_atten = mix(0.26, 1.0, foliage_canopy.canopy_ao);
  }`
            : "let canopy_atten = 1.0;"
        }
  let base_radiance = select(vec3f(0.0), max(material.emissive, vec3f(0.0)), view.mrt_params.z == 0u || view.mrt_params.z == 8u);
  let packed = deferred_pack_mrt(
    pixel,
    material,
    mapped_normal,
    geometric,
    base_radiance,
    canopy_atten,
    deferred_seed_meta,
    receives_shadow,
    view.mrt_params.y,
    select(0u, view.mrt_params.y, (view.mrt_params.w & 1u) != 0u)
  );
  // Constant EON is published from the actual final Visibility winner by the tile compute pass.
  publish_reflection_lobes(pixel, packed.slab1, packed.slab2${mrtClass.reflectionF90?",material.specularF90":""});
  closure_pool_write_fragment(pixel, packed.has_slab1, packed.has_slab2, packed.tile_flags, packed.slab1, packed.slab2,packed.f90_tail);
  return NativeMrtOutput(packed.rt0, packed.rt1, packed.rt2);`
      : `let packed = deferred_pack_mrt_fast_coat(
    pixel,
    material.diffuse,
    material.specularF0,
    material.specularF90,
    material.roughness,
    material.occlusion,
    mapped_normal,
    geometric,
    deferred_seed_meta,
    receives_shadow,
    view.mrt_params.y,
    select(0u, view.mrt_params.y, (view.mrt_params.w & 1u) != 0u),
    max(-material.coatFactor, 0.0)
  );
  return NativeMrtOutput(packed.rt0, packed.rt1, packed.rt2);`
  }`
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
  const group0: GPUBindGroupLayoutEntry[] = [
    read(0, 1),
    { binding: 1, visibility: 2, texture: { sampleType: "uint", viewDimension: "2d" } },
    read(2, 1),
    // Actual source object displacement reads the same hot instance in the fragment.
    read(3, foliageOptics || sourceIndependentNeedsInstanceScale(program) ? 3 : 1),
    uniform(4, 3, 176),
    ...(!useFirstInstance && !useImmediateRoute ? [uniform(5, 1, 16)] : []),
    ...(!useFirstInstance ? [read(6, 1)] : [])
  ];
  for (let bank = 0; bank < banks; bank++) group0.push(read(7 + bank, 1));
  const group1: GPUBindGroupLayoutEntry[] = [
    ...(wind ? foliageWindConsumerLayoutEntries(1, 2, 3, 1) : []),
    ...(needsColdInstances ? [read(4, foliageOptics ? 3 : 1)] : []),
    ...(surfaceWeather && physicalSun ? [uniform(12, 2, PHYSICAL_ATMOSPHERE_UNIFORM_BYTES)] : []),
    ...(surfaceWeather
      ? [
          { binding: NATIVE_SURFACE_WEATHER_UNIFORM_BINDING, visibility: 2, buffer: { type: "uniform" as const } },
          { binding: NATIVE_SURFACE_WEATHER_OCCLUSION_BINDING, visibility: 2, buffer: { type: "read-only-storage" as const } }
        ]
      : []),
    ...(foliageOptics ? [read(25, 2)] : []),
    ...(isExtendedSparse
      ? [
          { binding: NATIVE_MRT_CLOSURE_POOL_BINDING, visibility: 2, buffer: { type: "storage" as const } },
          { binding: NATIVE_MRT_CLOSURE_CTRL_BINDING, visibility: 2, buffer: { type: "storage" as const } },
          sssrLobeStorageLayout(SSSR_LOBE_FRAGMENT_BINDING, 2,mrtClass.reflectionF90===true)
        ]
      : [])
  ];
  const group2: GPUBindGroupLayoutEntry[] = [
    read(0, 2),
    uniform(4, 2, Math.max(program.inputCount, 1) * 16)
  ];
  const group3 = mrtClass.layoutEntries.map((entry) => ({ ...entry, visibility: 2 }));
  return Object.freeze({
    source,
    groups: Object.freeze([group0, group1, group2, group3]),
    vertexEntryPoint: "native_visibility_vertex",
    fragmentEntryPoint: "native_visibility_fragment",
    ...(useImmediateRoute ? { immediateSize: 16 } : {}),
    ...(isConstExt ? { hasRt3Aux: true } : {}),
    fragmentConstants: Object.freeze({ MRT_IS_MASKED: masked ? 1 : 0 })
  });
}

/**
 * 1/8-resolution UAV-free hardware VT Feedback pass for Scheme 2B large-triangle MRT bins.
 * Renders directly to `ceil(W/8) x ceil(H/8) rgba32uint` + own `depth32float` with 64-frame
 * Halton subpixel jitter and `lambda += log2(fbW / internalW) + mipBias` (-3.0 + mipBias).
 * Binds ZERO fragment UAVs and ZERO Group 3 textures/samplers; eliminates Pass 1 `prim=0` probes.
 */
export function nativePacketVtFeedbackShader(
  mrtClass: NativeMrtClass,
  banks: number,
  capabilities: NativePacketRasterCapabilities = {}
): NativePacketVisibilityShader {
  const indexedMrt = capabilities.indexedMrt ?? false;
  const useFirstInstance = indexedMrt || (capabilities.indirectFirstInstance ?? true);
  const useImmediateRoute = !useFirstInstance && (capabilities.immediateData ?? false);
  const { program, wind } = mrtClass;
  const slots = program.vtFeedbackSlots ?? [];
  const uvSet = new Set<"uv0" | "uv1" | "uv2">();
  for (const slot of slots) {
    if (slot.uvSetSlot !== undefined && (slot.uvCount ?? 1) > 1) {
      uvSet.add("uv0");
      if ((slot.uvCount ?? 1) >= 2) uvSet.add("uv1");
      if ((slot.uvCount ?? 1) >= 3) uvSet.add("uv2");
    } else {
      uvSet.add(slot.uvInput);
    }
  }
  const uvList = (["uv0", "uv1", "uv2"] as const).filter((name) => uvSet.has(name));
  const uvFields = uvList.map((name, i) => `@location(${1 + i}) ${name}: vec2f,`).join("\n  ");
  const uvAssigns = uvList
    .map((name) => {
      const idx = name === "uv0" ? 0 : name === "uv1" ? 1 : 2;
      return `output.${name} = resident_uv(raster_cluster, local_vertex, ${idx}u);`;
    })
    .join("\n  ");
  const uvDerivs = uvList
    .map(
      (name) => `let ${name}_dx = dpdx(fragment.${name});
  let ${name}_dy = dpdy(fragment.${name});`
    )
    .join("\n  ");

  const slotEvalBlocks = slots
    .map((slot, i) => {
      const hasShare = slot.shareSlot >= 0 && slot.transformSlot >= 0;
      const hasTransform = slot.transformSlot >= 0;
      const dynamicUv = slot.uvSetSlot !== undefined && (slot.uvCount ?? 1) > 1;
      const uvSelectBlock = !dynamicUv
        ? ""
        : (slot.uvCount ?? 1) === 2
          ? `      let slot_uv_idx = (u32(native_material_constant(entry.constant_base, ${slot.uvSetSlot}u)) >> 2u) & 3u;
      let slot_uv = select(fragment.uv0, fragment.uv1, slot_uv_idx == 1u);
      let slot_dx = select(uv0_dx, uv1_dx, slot_uv_idx == 1u);
      let slot_dy = select(uv0_dy, uv1_dy, slot_uv_idx == 1u);`
          : `      let slot_uv_idx = (u32(native_material_constant(entry.constant_base, ${slot.uvSetSlot}u)) >> 2u) & 3u;
      let slot_uv = select(select(fragment.uv0, fragment.uv1, slot_uv_idx == 1u), fragment.uv2, slot_uv_idx >= 2u);
      let slot_dx = select(select(uv0_dx, uv1_dx, slot_uv_idx == 1u), uv2_dx, slot_uv_idx >= 2u);
      let slot_dy = select(select(uv0_dy, uv1_dy, slot_uv_idx == 1u), uv2_dy, slot_uv_idx >= 2u);`;
      const uvExpr = dynamicUv ? "slot_uv" : `fragment.${slot.uvInput}`;
      const dxExpr = dynamicUv ? "slot_dx" : `${slot.uvInput}_dx`;
      const dyExpr = dynamicUv ? "slot_dy" : `${slot.uvInput}_dy`;
      const coordExpr = hasShare
        ? `vt_fb_transform_coord(entry.constant_base, ${slot.transformSlot}u, ${slot.metadataSlot}u, ${slot.samplerSlot}u, ${slot.shareSlot}u, ${uvExpr}, ${dxExpr}, ${dyExpr})`
        : hasTransform
          ? `vt_fb_transform_coord_always(entry.constant_base, ${slot.transformSlot}u, ${slot.metadataSlot}u, ${slot.samplerSlot}u, ${uvExpr}, ${dxExpr}, ${dyExpr})`
          : `vt_fb_coord(vec2f(native_material_constant(entry.constant_base, ${slot.metadataSlot}u), native_material_constant(entry.constant_base, ${slot.metadataSlot + 1}u)), u32(native_material_constant(entry.constant_base, ${slot.samplerSlot}u)) & 15u, ${uvExpr}, ${dxExpr}, ${dyExpr})`;
      return `  {
    let packed_meta = u32(native_material_constant(entry.constant_base, ${slot.metadataSlot + 3}u));
    if (packed_meta != 0u${slots.length > 4 ? ` && ((${i}u + view.dims_and_frame.z) % ${slots.length}u) < 4u` : ""}) {
${uvSelectBlock}
      let vt_meta = vt_fb_meta(entry.constant_base, ${slot.metadataSlot}u, packed_meta);
      let coord = ${coordExpr};
      let aniso = ${slot.linear && slot.maxAniso > 1 ? `clamp(coord.pmax / max(coord.pmin, 1e-12), 1.0, ${slot.maxAniso.toFixed(1)})` : "1.0"};
      let lambda = clamp(log2(max(coord.pmax / aniso, 1e-12)) + view.jitter_and_bias.z, 0.0, f32(vt_meta.levels - 1u));
      let level_lo = u32(floor(lambda));
      let level_jitter = vt_fb_dual_mip_jitter(vec2u(fragment.position.xy), view.dims_and_frame.z, ${i}u);
      let level = min(vt_meta.levels - 1u, level_lo + select(0u, 1u, fract(lambda) > level_jitter));
      let page = vt_fb_page_at(vt_meta, level, coord.uv);
      let encoded = (page & 0x00ffffffu) | ((level & 15u) << 24u) | select(0u, 0x10000000u, level >= vt_meta.tail) | imp_bit;
      out_ids = vt_fb_insert(out_ids, encoded);
    }
  }`;
    })
    .join("\n");

  const source = /* wgsl */ `
${useImmediateRoute ? "requires immediate_address_space;\n" : ""}${GPU_INSTANCE_RECORD_WGSL}
${GPU_FRAME_INSTANCE_WGSL}
${VIEW_GEOMETRY_WGSL}
${FINAL_PIXEL_DIRECTORY_WGSL}
${residentGeometryBanks(0, 7, banks)}
${RESIDENT_GEOMETRY_WGSL}
struct NativeVtFeedbackView {
  clip_from_world: mat4x4f,
  // x=jitter_ndc_x, y=jitter_ndc_y, z=lambda_bias (log2(fbW/internalW) + mipBias), w=screen_priority
  jitter_and_bias: vec4f,
  // x=fb_w, y=fb_h, z=frame_index, w=flags
  dims_and_frame: vec4u,
}
@group(0) @binding(0) var<storage, read> hw_clusters: array<ViewClusterRef>;
@group(0) @binding(2) var<storage, read> resident_heap: array<u32>;
@group(0) @binding(3) var<storage, read> frame_instances: array<EEngineFrameInstanceRecord>;
@group(0) @binding(4) var<uniform> view: NativeVtFeedbackView;
${useFirstInstance ? "" : useImmediateRoute ? "var<immediate> route: vec4u;\n" : "@group(0) @binding(5) var<uniform> route: vec4u;\n"}${useFirstInstance ? "" : "@group(0) @binding(6) var<storage, read> hw_bin_control: array<u32>;\n"}
${wind ? foliageWindConsumerWgsl(1, 1, 2, 3) : ""}
${wind ? "@group(1) @binding(4) var<storage, read> source_instances: array<EEngineInstanceRecord>;" : ""}
@group(2) @binding(0) var<storage, read> native_constants: array<u32>;
${nativePublicationCachedConstantAccessors("native_constants")}

struct VtFbMeta {
  w0: u32,
  h0: u32,
  base0: u32,
  levels: u32,
  tail: u32,
  is_sq_pot: bool,
}
struct VtFbCoord {
  uv: vec2f,
  pmax: f32,
  pmin: f32,
}
// Card G.4c: Spatiotemporal R2/IGN dual-mip stochastic jitter in [0, 1) so 1/8 HW VT Feedback requests
// both floor(lambda) and floor(lambda) + 1 trilinear partners across HW/SW seams (<= 2% missing partners).
fn vt_fb_dual_mip_jitter(pixel: vec2u, frame: u32, salt: u32) -> f32 {
  let p = vec2f(pixel) + vec2f(f32((frame * 17u + salt * 31u) & 255u), f32((frame * 29u + salt * 13u) & 255u));
  return fract(52.9829189 * fract(dot(p, vec2f(0.06711056, 0.00583715))));
}
fn vt_fb_meta(material: u32, metadata: u32, packed: u32) -> VtFbMeta {
  return VtFbMeta(
    max(1u, u32(native_material_constant(material, metadata))),
    max(1u, u32(native_material_constant(material, metadata + 1u))),
    u32(native_material_constant(material, metadata + 2u)),
    max(1u, packed & 31u),
    (packed >> 5u) & 31u,
    (packed & 1024u) != 0u
  );
}
fn vt_fb_coord(extent: vec2f, address: u32, original_uv: vec2f, source_dx: vec2f, source_dy: vec2f) -> VtFbCoord {
  let tex_dx = source_dx * extent;
  let tex_dy = source_dy * extent;
  let ja = tex_dx.x * tex_dx.x + tex_dy.x * tex_dy.x;
  let jb = tex_dx.x * tex_dx.y + tex_dy.x * tex_dy.y;
  let jc = tex_dx.y * tex_dx.y + tex_dy.y * tex_dy.y;
  let jdisc = sqrt(max(0.0, (ja - jc) * (ja - jc) + 4.0 * jb * jb));
  let pmax = sqrt(max(0.0, (ja + jc + jdisc) * 0.5));
  let pmin = sqrt(max(0.0, (ja + jc - jdisc) * 0.5));
  var uv = original_uv;
  let mode_u = address & 3u;
  let mode_v = (address >> 2u) & 3u;
  if (mode_u == 0u) {
    uv.x = clamp(uv.x, 0.0, 1.0);
  } else if (mode_u == 1u) {
    uv.x = fract(uv.x);
  } else {
    let wrapped_x = uv.x - 2.0 * floor(uv.x * 0.5);
    uv.x = select(wrapped_x, 2.0 - wrapped_x, wrapped_x > 1.0);
  }
  if (mode_v == 0u) {
    uv.y = clamp(uv.y, 0.0, 1.0);
  } else if (mode_v == 1u) {
    uv.y = fract(uv.y);
  } else {
    let wrapped_y = uv.y - 2.0 * floor(uv.y * 0.5);
    uv.y = select(wrapped_y, 2.0 - wrapped_y, wrapped_y > 1.0);
  }
  return VtFbCoord(uv, pmax, pmin);
}
fn vt_fb_transform_coord_always(
  material: u32,
  transform_slot: u32,
  metadata: u32,
  sampler_slot: u32,
  c: vec2f,
  dx: vec2f,
  dy: vec2f
) -> VtFbCoord {
  let extent = vec2f(native_material_constant(material, metadata), native_material_constant(material, metadata + 1u));
  let address = u32(native_material_constant(material, sampler_slot)) & 15u;
  let offset = vec2f(native_material_constant(material, transform_slot), native_material_constant(material, transform_slot + 1u));
  let scale = vec2f(native_material_constant(material, transform_slot + 2u), native_material_constant(material, transform_slot + 3u));
  let rot = vec2f(native_material_constant(material, transform_slot + 4u), native_material_constant(material, transform_slot + 5u));
  let sc = c * scale;
  let sdx = dx * scale;
  let sdy = dy * scale;
  let tc = offset + vec2f(rot.x * sc.x - rot.y * sc.y, rot.y * sc.x + rot.x * sc.y);
  let tdx = vec2f(rot.x * sdx.x - rot.y * sdx.y, rot.y * sdx.x + rot.x * sdx.y);
  let tdy = vec2f(rot.x * sdy.x - rot.y * sdy.y, rot.y * sdy.x + rot.x * sdy.y);
  return vt_fb_coord(extent, address, tc, tdx, tdy);
}
fn vt_fb_transform_coord(
  material: u32,
  transform_slot: u32,
  metadata: u32,
  sampler_slot: u32,
  share_slot: u32,
  c: vec2f,
  dx: vec2f,
  dy: vec2f
) -> VtFbCoord {
  let share = u32(native_material_constant(material, share_slot));
  if ((share & 8u) != 0u) {
    let extent = vec2f(native_material_constant(material, metadata), native_material_constant(material, metadata + 1u));
    let address = u32(native_material_constant(material, sampler_slot)) & 15u;
    return vt_fb_coord(extent, address, c, dx, dy);
  }
  return vt_fb_transform_coord_always(material, transform_slot, metadata, sampler_slot, c, dx, dy);
}
fn vt_fb_page_at(vt_meta: VtFbMeta, level: u32, uv: vec2f) -> u32 {
  let mw = max(1u, vt_meta.w0 >> level);
  let mh = max(1u, vt_meta.h0 >> level);
  let extent = vec2f(f32(mw), f32(mh));
  let grid_dims = (vec2u(mw, mh) + vec2u(127u)) >> vec2u(7u);
  let tile = min(vec2u(floor(uv * extent * (1.0 / 128.0))), grid_dims - vec2u(1u));
  let eff = min(level, vt_meta.tail);
  var base = vt_meta.base0;
  if (vt_meta.is_sq_pot) {
    let g0 = vt_meta.w0 >> 7u;
    let g2 = g0 * g0;
    base += ((g2 - (g2 >> (2u * eff))) * 4u) / 3u;
  } else {
    for (var m = 0u; m < eff; m++) {
      let lw = max(1u, vt_meta.w0 >> m);
      let lh = max(1u, vt_meta.h0 >> m);
      base += ((lw + 127u) >> 7u) * ((lh + 127u) >> 7u);
    }
  }
  return base + select(tile.y * grid_dims.x + tile.x, 0u, level >= vt_meta.tail);
}
fn vt_fb_insert(ids: vec4u, encoded: u32) -> vec4u {
  let page = encoded & 0x00ffffffu;
  if (ids.x == 0xffffffffu) { return vec4u(encoded, ids.y, ids.z, ids.w); }
  if ((ids.x & 0x00ffffffu) == page) { return ids; }
  if (ids.y == 0xffffffffu) { return vec4u(ids.x, encoded, ids.z, ids.w); }
  if ((ids.y & 0x00ffffffu) == page) { return ids; }
  if (ids.z == 0xffffffffu) { return vec4u(ids.x, ids.y, encoded, ids.w); }
  if ((ids.z & 0x00ffffffu) == page) { return ids; }
  if (ids.w == 0xffffffffu) { return vec4u(ids.x, ids.y, ids.z, encoded); }
  return ids;
}

var<private> raster_cluster: HotRasterCluster;
struct NativeVtFeedbackVertex {
  @builtin(position) position: vec4f,
  @location(0) @interpolate(flat, first) material: u32,
  ${uvFields}
}

@vertex
fn native_visibility_vertex(
  @builtin(vertex_index) vertex_index: u32${indexedMrt ? "" : ",\n  @builtin(instance_index) instance_index: u32"}
) -> NativeVtFeedbackVertex {
  var output: NativeVtFeedbackVertex;
  ${
    indexedMrt
      ? `let cluster_idx = vertex_index >> 8u;
  let slot8 = vertex_index & 255u;
  let cluster_ref = hw_clusters[cluster_idx];
  raster_cluster = hot_raster_cluster_read(&resident_heap, cluster_ref.descriptor_slot);
  let local_vertex = resident_provoking_vertex(raster_cluster, slot8);
  let instance = frame_instances[cluster_ref.instance_slot];`
      : `let cluster_idx = ${useFirstInstance ? "instance_index" : `hw_bin_control[${VIEW_GEOMETRY_BIN_HEADER_WORDS}u + route.y * ${VIEW_GEOMETRY_BIN_WORDS}u + 1u] + instance_index`};
  let cluster_ref = hw_clusters[cluster_idx];
  let tri_idx = vertex_index / 3u;
  let counts_word = resident_heap[cluster_ref.descriptor_slot * HOT_RASTER_CLUSTER_WORDS + 3u];
  if (tri_idx >= ((counts_word >> 8u) & 255u)) {
    output.position = vec4f(bitcast<f32>(0x7fc00000u | (vertex_index & 0u)));
    return output;
  }
  raster_cluster = hot_raster_cluster_read(&resident_heap, cluster_ref.descriptor_slot);
  let instance = frame_instances[cluster_ref.instance_slot];
  var tri = resident_triangle(raster_cluster, tri_idx);
  if (hot_instance_mirrored(instance.flags)) {
    tri = tri.xzy;
  }
  let corner = vertex_index - tri_idx * 3u;
  let local_vertex = select(select(tri.z, tri.y, corner == 1u), tri.x, corner == 0u);`
  }
  let local_position = resident_position(raster_cluster, local_vertex);
  ${
    wind
      ? `var world_pos_xyz = hot_instance_world_position(instance, local_position);
  if ((instance.flags & ${GPU_INSTANCE_FLAGS.WindAnimated}u) != 0u && foliage_wind_is_active()) {
    let cold_inst = source_instances[cluster_ref.instance_slot];
    let has_vc = resident_has_vertex_color(raster_cluster);
    let wind_bits = eengine_instance_wind_params_bits(cold_inst);
    world_pos_xyz += foliage_wind_displace(
      local_position,
      resident_normal(raster_cluster, local_vertex),
      world_pos_xyz,
      vec3f(instance.affine_0.w, instance.affine_1.w, instance.affine_2.w),
      cold_inst.bounds_min.xyz,
      cold_inst.bounds_max.xyz,
      has_vc,
      select(vec4f(1.0), resident_color(raster_cluster, local_vertex), has_vc),
      wind_bits,
      false
    );
  }`
      : `let world_pos_xyz = hot_instance_world_position(instance, local_position);`
  }
  var clip = view.clip_from_world * vec4f(world_pos_xyz, 1.0);
  clip.x += view.jitter_and_bias.x * clip.w;
  clip.y += view.jitter_and_bias.y * clip.w;
  output.position = clip;
  output.material = hot_instance_material(instance);
  ${uvAssigns}
  return output;
}

@fragment
fn native_visibility_fragment(fragment: NativeVtFeedbackVertex) -> @location(0) vec4u {
  native_init_constant_offset();
  let entry = native_material_entry(fragment.material);
  ${uvDerivs}
  let fb_dims = vec2f(f32(view.dims_and_frame.x), f32(view.dims_and_frame.y));
  let is_imp = ${program.virtualTextureScreenPriority ? "all(abs(fragment.position.xy - fb_dims * 0.5) < fb_dims * 0.25)" : "false"};
  let imp_bit = select(0u, 0x20000000u, is_imp);
  var out_ids = vec4u(0xffffffffu);
${slotEvalBlocks}
  return out_ids;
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
  const group0: GPUBindGroupLayoutEntry[] = [
    read(0, 1),
    read(2, 1),
    read(3, 1),
    uniform(4, 3, 96),
    ...(!useFirstInstance && !useImmediateRoute ? [uniform(5, 1, 16)] : []),
    ...(!useFirstInstance ? [read(6, 1)] : [])
  ];
  for (let bank = 0; bank < banks; bank++) group0.push(read(7 + bank, 1));
  const group1: GPUBindGroupLayoutEntry[] = [
    ...(wind ? foliageWindConsumerLayoutEntries(1, 2, 3, 1) : []),
    ...(wind ? [read(4, 1)] : [])
  ];
  const group2: GPUBindGroupLayoutEntry[] = [read(0, 2)];
  return Object.freeze({
    source,
    groups: Object.freeze([group0, group1, group2]),
    vertexEntryPoint: "native_visibility_vertex",
    fragmentEntryPoint: "native_visibility_fragment",
    ...(useImmediateRoute ? { immediateSize: 16 } : {})
  });
}

/**
 * Card D3 Universal 2-PSO Data-Driven `1/8 HW VT Feedback` shader (`Opaque` + `Masked`).
 *
 * Replaces per-material-class unrolled VT feedback PSOs (up to 48 PSOs) with 2 permanent PSOs
 * reading a compact `vt_fb_table` storage buffer (`@group(2) @binding(1)`):
 *   - Header (4 u32): `[directoryCount, slotTableOffset, totalSlots, 0]`
 *   - Per-material header (`directoryCount * 2 u32` at word 4):
 *       `[firstSlotIndex, slotCount | (screenPriority ? 0x80000000u : 0u)]`
 *   - Per-slot descriptor (`4 u32 = 16 B` at `slotTableOffset`):
 *       `w0 = metadataSlot | (samplerSlot << 16)`
 *       `w1 = transformSlot(0xffff=none) | (shareSlot(0xffff=none) << 16)`
 *       `w2 = uvSetSlot(0xffff=static) | (uvInput << 16) | (uvCount << 18) | (maxAniso << 20)`
 *       `w3 = 0u`
 */
export function nativePacketUniversalVtFeedbackShader(
  banks: number,
  capabilities: NativePacketRasterCapabilities = {}
): NativePacketVisibilityShader {
  const indexedMrt = capabilities.indexedMrt ?? false;
  const useFirstInstance = indexedMrt || (capabilities.indirectFirstInstance ?? true);
  const useImmediateRoute = !useFirstInstance && (capabilities.immediateData ?? false);

  const source = /* wgsl */ `
${useImmediateRoute ? "requires immediate_address_space;\n" : ""}${GPU_INSTANCE_RECORD_WGSL}
${GPU_FRAME_INSTANCE_WGSL}
${VIEW_GEOMETRY_WGSL}
${FINAL_PIXEL_DIRECTORY_WGSL}
${residentGeometryBanks(0, 7, banks)}
${RESIDENT_GEOMETRY_WGSL}
struct NativeVtFeedbackView {
  clip_from_world: mat4x4f,
  jitter_and_bias: vec4f,
  dims_and_frame: vec4u,
}
@group(0) @binding(0) var<storage, read> hw_clusters: array<ViewClusterRef>;
@group(0) @binding(2) var<storage, read> resident_heap: array<u32>;
@group(0) @binding(3) var<storage, read> frame_instances: array<EEngineFrameInstanceRecord>;
@group(0) @binding(4) var<uniform> view: NativeVtFeedbackView;
${useFirstInstance ? "" : useImmediateRoute ? "var<immediate> route: vec4u;\n" : "@group(0) @binding(5) var<uniform> route: vec4u;\n"}${useFirstInstance ? "" : "@group(0) @binding(6) var<storage, read> hw_bin_control: array<u32>;\n"}
${foliageWindConsumerWgsl(1, 1, 2, 3)}
@group(1) @binding(4) var<storage, read> source_instances: array<EEngineInstanceRecord>;
@group(2) @binding(0) var<storage, read> native_constants: array<u32>;
@group(2) @binding(1) var<storage, read> vt_fb_table: array<u32>;
${nativePublicationCachedConstantAccessors("native_constants")}

struct VtFbMeta {
  w0: u32,
  h0: u32,
  base0: u32,
  levels: u32,
  tail: u32,
  is_sq_pot: bool,
}
struct VtFbCoord {
  uv: vec2f,
  pmax: f32,
  pmin: f32,
}
// Card G.4c: Spatiotemporal R2/IGN dual-mip stochastic jitter in [0, 1) so 1/8 HW VT Feedback requests
// both floor(lambda) and floor(lambda) + 1 trilinear partners across HW/SW seams (<= 2% missing partners).
fn vt_fb_dual_mip_jitter(pixel: vec2u, frame: u32, salt: u32) -> f32 {
  let p = vec2f(pixel) + vec2f(f32((frame * 17u + salt * 31u) & 255u), f32((frame * 29u + salt * 13u) & 255u));
  return fract(52.9829189 * fract(dot(p, vec2f(0.06711056, 0.00583715))));
}
fn vt_fb_meta(material: u32, metadata: u32, packed: u32) -> VtFbMeta {
  return VtFbMeta(
    max(1u, u32(native_material_constant(material, metadata))),
    max(1u, u32(native_material_constant(material, metadata + 1u))),
    u32(native_material_constant(material, metadata + 2u)),
    max(1u, packed & 31u),
    (packed >> 5u) & 31u,
    (packed & 1024u) != 0u
  );
}
fn vt_fb_coord(extent: vec2f, address: u32, original_uv: vec2f, source_dx: vec2f, source_dy: vec2f) -> VtFbCoord {
  let tex_dx = source_dx * extent;
  let tex_dy = source_dy * extent;
  let ja = tex_dx.x * tex_dx.x + tex_dy.x * tex_dy.x;
  let jb = tex_dx.x * tex_dx.y + tex_dy.x * tex_dy.y;
  let jc = tex_dx.y * tex_dx.y + tex_dy.y * tex_dy.y;
  let jdisc = sqrt(max(0.0, (ja - jc) * (ja - jc) + 4.0 * jb * jb));
  let pmax = sqrt(max(0.0, (ja + jc + jdisc) * 0.5));
  let pmin = sqrt(max(0.0, (ja + jc - jdisc) * 0.5));
  var uv = original_uv;
  let mode_u = address & 3u;
  let mode_v = (address >> 2u) & 3u;
  if (mode_u == 0u) {
    uv.x = clamp(uv.x, 0.0, 1.0);
  } else if (mode_u == 1u) {
    uv.x = fract(uv.x);
  } else {
    let wrapped_x = uv.x - 2.0 * floor(uv.x * 0.5);
    uv.x = select(wrapped_x, 2.0 - wrapped_x, wrapped_x > 1.0);
  }
  if (mode_v == 0u) {
    uv.y = clamp(uv.y, 0.0, 1.0);
  } else if (mode_v == 1u) {
    uv.y = fract(uv.y);
  } else {
    let wrapped_y = uv.y - 2.0 * floor(uv.y * 0.5);
    uv.y = select(wrapped_y, 2.0 - wrapped_y, wrapped_y > 1.0);
  }
  return VtFbCoord(uv, pmax, pmin);
}
fn vt_fb_transform_coord_always(
  material: u32,
  transform_slot: u32,
  metadata: u32,
  sampler_slot: u32,
  c: vec2f,
  dx: vec2f,
  dy: vec2f
) -> VtFbCoord {
  let extent = vec2f(native_material_constant(material, metadata), native_material_constant(material, metadata + 1u));
  let address = u32(native_material_constant(material, sampler_slot)) & 15u;
  let offset = vec2f(native_material_constant(material, transform_slot), native_material_constant(material, transform_slot + 1u));
  let scale = vec2f(native_material_constant(material, transform_slot + 2u), native_material_constant(material, transform_slot + 3u));
  let rot = vec2f(native_material_constant(material, transform_slot + 4u), native_material_constant(material, transform_slot + 5u));
  let sc = c * scale;
  let sdx = dx * scale;
  let sdy = dy * scale;
  let tc = offset + vec2f(rot.x * sc.x - rot.y * sc.y, rot.y * sc.x + rot.x * sc.y);
  let tdx = vec2f(rot.x * sdx.x - rot.y * sdx.y, rot.y * sdx.x + rot.x * sdx.y);
  let tdy = vec2f(rot.x * sdy.x - rot.y * sdy.y, rot.y * sdy.x + rot.x * sdy.y);
  return vt_fb_coord(extent, address, tc, tdx, tdy);
}
fn vt_fb_transform_coord(
  material: u32,
  transform_slot: u32,
  metadata: u32,
  sampler_slot: u32,
  share_slot: u32,
  c: vec2f,
  dx: vec2f,
  dy: vec2f
) -> VtFbCoord {
  let share = u32(native_material_constant(material, share_slot));
  if ((share & 8u) != 0u) {
    let extent = vec2f(native_material_constant(material, metadata), native_material_constant(material, metadata + 1u));
    let address = u32(native_material_constant(material, sampler_slot)) & 15u;
    return vt_fb_coord(extent, address, c, dx, dy);
  }
  return vt_fb_transform_coord_always(material, transform_slot, metadata, sampler_slot, c, dx, dy);
}
fn vt_fb_page_at(vt_meta: VtFbMeta, level: u32, uv: vec2f) -> u32 {
  let mw = max(1u, vt_meta.w0 >> level);
  let mh = max(1u, vt_meta.h0 >> level);
  let extent = vec2f(f32(mw), f32(mh));
  let grid_dims = (vec2u(mw, mh) + vec2u(127u)) >> vec2u(7u);
  let tile = min(vec2u(floor(uv * extent * (1.0 / 128.0))), grid_dims - vec2u(1u));
  let eff = min(level, vt_meta.tail);
  var base = vt_meta.base0;
  if (vt_meta.is_sq_pot) {
    let g0 = vt_meta.w0 >> 7u;
    let g2 = g0 * g0;
    base += ((g2 - (g2 >> (2u * eff))) * 4u) / 3u;
  } else {
    for (var m = 0u; m < eff; m++) {
      let lw = max(1u, vt_meta.w0 >> m);
      let lh = max(1u, vt_meta.h0 >> m);
      base += ((lw + 127u) >> 7u) * ((lh + 127u) >> 7u);
    }
  }
  return base + select(tile.y * grid_dims.x + tile.x, 0u, level >= vt_meta.tail);
}
fn vt_fb_insert(ids: vec4u, encoded: u32) -> vec4u {
  let page = encoded & 0x00ffffffu;
  if (ids.x == 0xffffffffu) { return vec4u(encoded, ids.y, ids.z, ids.w); }
  if ((ids.x & 0x00ffffffu) == page) { return ids; }
  if (ids.y == 0xffffffffu) { return vec4u(ids.x, encoded, ids.z, ids.w); }
  if ((ids.y & 0x00ffffffu) == page) { return ids; }
  if (ids.z == 0xffffffffu) { return vec4u(ids.x, ids.y, encoded, ids.w); }
  if ((ids.z & 0x00ffffffu) == page) { return ids; }
  if (ids.w == 0xffffffffu) { return vec4u(ids.x, ids.y, ids.z, encoded); }
  return ids;
}

var<private> raster_cluster: HotRasterCluster;
struct NativeVtFeedbackVertex {
  @builtin(position) position: vec4f,
  @location(0) @interpolate(flat, first) material: u32,
  @location(1) uv0: vec2f,
  @location(2) uv1: vec2f,
  @location(3) uv2: vec2f,
}

@vertex
fn native_visibility_vertex(
  @builtin(vertex_index) vertex_index: u32${indexedMrt ? "" : ",\n  @builtin(instance_index) instance_index: u32"}
) -> NativeVtFeedbackVertex {
  var output: NativeVtFeedbackVertex;
  ${
    indexedMrt
      ? `let cluster_idx = vertex_index >> 8u;
  let slot8 = vertex_index & 255u;
  let cluster_ref = hw_clusters[cluster_idx];
  raster_cluster = hot_raster_cluster_read(&resident_heap, cluster_ref.descriptor_slot);
  let local_vertex = resident_provoking_vertex(raster_cluster, slot8);
  let instance = frame_instances[cluster_ref.instance_slot];`
      : `let cluster_idx = ${useFirstInstance ? "instance_index" : `hw_bin_control[${VIEW_GEOMETRY_BIN_HEADER_WORDS}u + route.y * ${VIEW_GEOMETRY_BIN_WORDS}u + 1u] + instance_index`};
  let cluster_ref = hw_clusters[cluster_idx];
  let tri_idx = vertex_index / 3u;
  let counts_word = resident_heap[cluster_ref.descriptor_slot * HOT_RASTER_CLUSTER_WORDS + 3u];
  if (tri_idx >= ((counts_word >> 8u) & 255u)) {
    output.position = vec4f(bitcast<f32>(0x7fc00000u | (vertex_index & 0u)));
    return output;
  }
  raster_cluster = hot_raster_cluster_read(&resident_heap, cluster_ref.descriptor_slot);
  let instance = frame_instances[cluster_ref.instance_slot];
  var tri = resident_triangle(raster_cluster, tri_idx);
  if (hot_instance_mirrored(instance.flags)) {
    tri = tri.xzy;
  }
  let corner = vertex_index - tri_idx * 3u;
  let local_vertex = select(select(tri.z, tri.y, corner == 1u), tri.x, corner == 0u);`
  }
  let local_position = resident_position(raster_cluster, local_vertex);
  var world_pos_xyz = hot_instance_world_position(instance, local_position);
  if ((instance.flags & ${GPU_INSTANCE_FLAGS.WindAnimated}u) != 0u && foliage_wind_is_active()) {
    let cold_inst = source_instances[cluster_ref.instance_slot];
    let has_vc = resident_has_vertex_color(raster_cluster);
    let wind_bits = eengine_instance_wind_params_bits(cold_inst);
    world_pos_xyz += foliage_wind_displace(
      local_position,
      resident_normal(raster_cluster, local_vertex),
      world_pos_xyz,
      vec3f(instance.affine_0.w, instance.affine_1.w, instance.affine_2.w),
      cold_inst.bounds_min.xyz,
      cold_inst.bounds_max.xyz,
      has_vc,
      select(vec4f(1.0), resident_color(raster_cluster, local_vertex), has_vc),
      wind_bits,
      false
    );
  }
  var clip = view.clip_from_world * vec4f(world_pos_xyz, 1.0);
  clip.x += view.jitter_and_bias.x * clip.w;
  clip.y += view.jitter_and_bias.y * clip.w;
  output.position = clip;
  output.material = hot_instance_material(instance);
  output.uv0 = resident_uv(raster_cluster, local_vertex, 0u);
  output.uv1 = resident_uv(raster_cluster, local_vertex, 1u);
  output.uv2 = resident_uv(raster_cluster, local_vertex, 2u);
  return output;
}

@fragment
fn native_visibility_fragment(fragment: NativeVtFeedbackVertex) -> @location(0) vec4u {
  native_init_constant_offset();
  let uv0_dx = dpdx(fragment.uv0);
  let uv0_dy = dpdy(fragment.uv0);
  let uv1_dx = dpdx(fragment.uv1);
  let uv1_dy = dpdy(fragment.uv1);
  let uv2_dx = dpdx(fragment.uv2);
  let uv2_dy = dpdy(fragment.uv2);
  var out_ids = vec4u(0xffffffffu);
  let dir_count = vt_fb_table[0u];
  if (fragment.material >= dir_count) {
    return out_ids;
  }
  let hdr_base = 4u + fragment.material * 2u;
  let first_slot = vt_fb_table[hdr_base];
  let count_and_flags = vt_fb_table[hdr_base + 1u];
  let slot_count = count_and_flags & 0x7fffffffu;
  if (slot_count == 0u) {
    return out_ids;
  }
  let entry = native_material_entry(fragment.material);
  let fb_dims = vec2f(f32(view.dims_and_frame.x), f32(view.dims_and_frame.y));
  let is_imp = ((count_and_flags & 0x80000000u) != 0u) && all(abs(fragment.position.xy - fb_dims * 0.5) < fb_dims * 0.25);
  let imp_bit = select(0u, 0x20000000u, is_imp);
  let slot_table_offset = vt_fb_table[1u];
  for (var i = 0u; i < slot_count; i++) {
    if (slot_count > 4u && ((i + view.dims_and_frame.z) % slot_count) >= 4u) {
      continue;
    }
    let desc_off = slot_table_offset + (first_slot + i) * 4u;
    let w0 = vt_fb_table[desc_off];
    let w1 = vt_fb_table[desc_off + 1u];
    let w2 = vt_fb_table[desc_off + 2u];
    let metadata_slot = w0 & 0xffffu;
    let packed_meta = u32(native_material_constant(entry.constant_base, metadata_slot + 3u));
    if (packed_meta == 0u) {
      continue;
    }
    let sampler_slot = (w0 >> 16u) & 0xffffu;
    let transform_slot = w1 & 0xffffu;
    let share_slot = (w1 >> 16u) & 0xffffu;
    let uv_set_slot = w2 & 0xffffu;
    let static_uv_idx = (w2 >> 16u) & 3u;
    let uv_count = (w2 >> 18u) & 3u;
    let max_aniso_u = (w2 >> 20u) & 31u;
    var uv_idx = static_uv_idx;
    if (uv_set_slot != 0xffffu && uv_count > 1u) {
      uv_idx = (u32(native_material_constant(entry.constant_base, uv_set_slot)) >> 2u) & 3u;
    }
    let slot_uv = select(select(fragment.uv0, fragment.uv1, uv_idx == 1u), fragment.uv2, uv_idx >= 2u);
    let slot_dx = select(select(uv0_dx, uv1_dx, uv_idx == 1u), uv2_dx, uv_idx >= 2u);
    let slot_dy = select(select(uv0_dy, uv1_dy, uv_idx == 1u), uv2_dy, uv_idx >= 2u);
    let vt_meta = vt_fb_meta(entry.constant_base, metadata_slot, packed_meta);
    var coord: VtFbCoord;
    if (transform_slot != 0xffffu && share_slot != 0xffffu) {
      coord = vt_fb_transform_coord(entry.constant_base, transform_slot, metadata_slot, sampler_slot, share_slot, slot_uv, slot_dx, slot_dy);
    } else if (transform_slot != 0xffffu) {
      coord = vt_fb_transform_coord_always(entry.constant_base, transform_slot, metadata_slot, sampler_slot, slot_uv, slot_dx, slot_dy);
    } else {
      let extent = vec2f(native_material_constant(entry.constant_base, metadata_slot), native_material_constant(entry.constant_base, metadata_slot + 1u));
      let address = u32(native_material_constant(entry.constant_base, sampler_slot)) & 15u;
      coord = vt_fb_coord(extent, address, slot_uv, slot_dx, slot_dy);
    }
    let aniso = select(1.0, clamp(coord.pmax / max(coord.pmin, 1e-12), 1.0, f32(max_aniso_u)), max_aniso_u > 1u);
    let lambda = clamp(log2(max(coord.pmax / aniso, 1e-12)) + view.jitter_and_bias.z, 0.0, f32(vt_meta.levels - 1u));
    let level_lo = u32(floor(lambda));
    let level_jitter = vt_fb_dual_mip_jitter(vec2u(fragment.position.xy), view.dims_and_frame.z, i);
    let level = min(vt_meta.levels - 1u, level_lo + select(0u, 1u, fract(lambda) > level_jitter));
    let page = vt_fb_page_at(vt_meta, level, coord.uv);
    let encoded = (page & 0x00ffffffu) | ((level & 15u) << 24u) | select(0u, 0x10000000u, level >= vt_meta.tail) | imp_bit;
    out_ids = vt_fb_insert(out_ids, encoded);
  }
  return out_ids;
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
  const group0: GPUBindGroupLayoutEntry[] = [
    read(0, 1),
    read(2, 1),
    read(3, 1),
    uniform(4, 3, 96),
    ...(!useFirstInstance && !useImmediateRoute ? [uniform(5, 1, 16)] : []),
    ...(!useFirstInstance ? [read(6, 1)] : [])
  ];
  for (let bank = 0; bank < banks; bank++) group0.push(read(7 + bank, 1));
  const group1: GPUBindGroupLayoutEntry[] = [
    ...foliageWindConsumerLayoutEntries(1, 2, 3, 1),
    read(4, 1)
  ];
  const group2: GPUBindGroupLayoutEntry[] = [read(0, 2), read(1, 2)];
  return Object.freeze({
    source,
    groups: Object.freeze([group0, group1, group2]),
    vertexEntryPoint: "native_visibility_vertex",
    fragmentEntryPoint: "native_visibility_fragment",
    ...(useImmediateRoute ? { immediateSize: 16 } : {})
  });
}
