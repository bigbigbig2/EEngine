import { FOG_TYPES_AND_SAMPLING_WGSL } from "../fog.js";
import { projectNativeMaterial, type NativeMaterialProgram } from "./native_material.js";
import { nativePacketVisibilityShader } from "./native_packet_visibility.js";
import { nativeSurfaceBindingGroups, nativeSurfaceShadingWgsl } from "./native_surface.js";
import { NATIVE_DIFFUSE_AO_WGSL } from "../ambient_occlusion_composition.js";
import { OPTICAL_TRANSPORT_WGSL } from "../working_color.js";
import { ATMOSPHERE_RUNTIME_WGSL } from "../atmosphere/runtime.js";
import { VIRTUAL_TEXTURE_FRAGMENT_FEEDBACK_WGSL } from "../virtual_texture.js";
import type { VsmFilterMode } from "../../gpu/GpuVsmFilterAbi.js";
import type { AppearanceRenderDescriptor } from "../../gpu/AppearanceProgramRegistry.js";
import { NATIVE_TEMPORAL_SEED_VIEW_WGSL } from "../../gpu/FinalPixelAbi.js";

/** McGuire/Bavoil corrected 2014 paper, equations (6)/(9). Mathematical
 * expression, not copied listing code. worldToUnit converts world units to km. */
export const NATIVE_OIT_WEIGHT_WGSL = /* wgsl */ `
fn native_oit_weight(alpha: f32, camera_z: f32, world_to_unit: f32) -> f32 {
  let meters = abs(camera_z) * world_to_unit * 1000.0;
  let distance = meters / 200.0;
  let squared = distance * distance;
  return alpha * clamp(0.03 / (1e-5 + squared * squared), 1e-2, 3e3) / 3e3;
}
`;

/** DiligentSamples 41fdf49f, Tutorial29_OIT (Apache-2.0): adapted additive
 * accumulation + multiplicative reveal blend. Weight is the named paper profile;
 * FP32 attachments preserve low-alpha coverage. See docs/porting/renderer.md. */
export const NATIVE_OIT_TARGETS: readonly GPUColorTargetState[] = [
  {
    format: "rgba32float",
    blend: {
      color: { srcFactor: "one", dstFactor: "one", operation: "add" },
      alpha: { srcFactor: "one", dstFactor: "one", operation: "add" }
    }
  },
  {
    format: "r32float",
    blend: {
      color: { srcFactor: "zero", dstFactor: "one-minus-src", operation: "add" },
      alpha: { srcFactor: "zero", dstFactor: "one", operation: "add" }
    }
  }
];

export const NATIVE_OIT_LAYER_COUNT = 4;
/** Adapted Diligent Tutorial29 layered OIT: bounded atomicMin insertion and
 * ordered near-layer transmission. The overflow tail uses the
 * existing weighted estimator, with unquantized FP32 total revealage. */
export const NATIVE_LAYERED_OIT_WGSL = /* wgsl */ `
const NATIVE_OIT_LAYERS: u32 = ${NATIVE_OIT_LAYER_COUNT}u;
fn native_oit_pack(depth: f32, alpha: f32) -> u32 {
  // Positive Reverse-Z IEEE order, retain exponent and high mantissa. Avoid
  // catastrophic far-plane quantization from computing 1 - reverse_depth.
  let d = (~bitcast<u32>(clamp(depth, 0.0, 1.0))) >> 8u;
  return (d << 8u) | u32(round(clamp(1.0 - alpha, 0.0, 1.0) * 255.0));
}
fn native_oit_transmission(layer: u32) -> f32 {
  return f32(layer & 255u) / 255.0;
}
`;

export const NATIVE_LAYERED_OIT_TARGETS: readonly GPUColorTargetState[] = [
  ...NATIVE_OIT_TARGETS,
  {
    format: "rgba16float",
    blend: {
      color: { srcFactor: "one", dstFactor: "one", operation: "add" },
      alpha: { srcFactor: "one", dstFactor: "one", operation: "add" }
    }
  }
];

export function nativeTransparencyDescriptor(
  program: NativeMaterialProgram,
  materialLayout: readonly GPUBindGroupLayoutEntry[],
  profile: {
    unlit: boolean;
    physical: boolean;
    vsmFilter: VsmFilterMode;
    layers: "insert" | "shade" | "temporal";
    clouds?: boolean;
    fog?: boolean;
    indirectFirstInstance?: boolean;
    bankCount?: number;
  }
): AppearanceRenderDescriptor {
  const isAlphaOnlyPhase = profile.layers === "insert" || profile.layers === "temporal";
  // Project insert and temporal phases to alpha only so non-alpha VT/PBR textures,
  // normals, tangents and feedback atomics are eliminated while keeping the exact constant ABI.
  const projectedProgram = isAlphaOnlyPhase
    ? projectNativeMaterial(program, program.outputs.alpha ? ["alpha"] : [])
    : program;
  const evalStart = projectedProgram.source.indexOf("fn native_material_evaluate(");
  const evalBody = evalStart >= 0 ? projectedProgram.source.slice(evalStart) : projectedProgram.source;
  const phaseUsesSamples =
    profile.layers === "shade" ||
    /native_material_(sample|product)_\d+\(/.test(evalBody);
  const rotateStart = projectedProgram.source.indexOf("fn native_material_rotate(");
  const effectiveProgram =
    isAlphaOnlyPhase && !phaseUsesSamples && rotateStart > 0
      ? Object.freeze({
          ...projectedProgram,
          virtualTextures: false,
          source: projectedProgram.source.slice(rotateStart),
          key: `${projectedProgram.key}/scalar-alpha`
        })
      : projectedProgram;
  const phaseNeedsFeedback = !!program.virtualTextures && phaseUsesSamples;
  const phaseMaterialLayout = phaseUsesSamples ? materialLayout : [];
  const shading = {
    compact: false,
    unlit: profile.unlit,
    reactive: false,
    finalPixel: false,
    vsmFilter: profile.vsmFilter,
    physicalSun: profile.physical && !profile.unlit,
    forward: true,
    clouds: profile.clouds,
    ambientOcclusion: "off" as const,
    reflections: "off" as const,
    costSlice: "G" as const
  };
  // Explicit forward specialization reuses eager Sun and complete material math,
  // without compute diagnostic, screen AO/GI, SSSR or temporal side effects.
  const shared =
    profile.layers === "shade"
      ? nativeSurfaceShadingWgsl(effectiveProgram, { ...shading, forward: true })
      : { lighting: "", material: "" };
  const layout =
    profile.layers === "shade"
      ? nativeSurfaceBindingGroups([], shading)[1]!
          .filter((entry) => entry.binding !== 14 && entry.binding !== 20)
          .map((entry) => ({
            ...entry,
            visibility: GPUShaderStage.FRAGMENT,
            ...(entry.buffer?.type === "storage"
              ? { buffer: { ...entry.buffer, type: "read-only-storage" as const } }
              : {})
          }))
      : [];
  const physicalBindings: GPUBindGroupLayoutEntry[] =
    profile.layers === "shade" && profile.physical
      ? [
          {
            binding: 14,
            visibility: 2,
            texture: {
              sampleType: "float" as const,
              viewDimension: "2d" as const
            }
          },
          {
            binding: 19,
            visibility: 2,
            texture: {
              sampleType: "float" as const,
              viewDimension: "3d" as const
            }
          },
          { binding: 20, visibility: 2, sampler: { type: "filtering" } },
          ...(profile.unlit ? [{ binding: 12, visibility: 2, buffer: { type: "uniform" as const } }] : [])
        ]
      : [];
  const fogBindings: GPUBindGroupLayoutEntry[] =
    profile.layers === "shade" && profile.physical && profile.fog
      ? [
          { binding: 23, visibility: 2, buffer: { type: "uniform" as const } },
          { binding: 24, visibility: 2, texture: { sampleType: "float" as const, viewDimension: "3d" as const } },
          { binding: 25, visibility: 2, texture: { sampleType: "float" as const, viewDimension: "2d" as const } }
        ]
      : [];
  const scalar = (name: string, fallback: string): string =>
    effectiveProgram.outputs[name] ? `values[${effectiveProgram.outputs[name]![0]}u]` : fallback;
  const bankCount = profile.bankCount ?? 4;
  const shader = nativePacketVisibilityShader(
    effectiveProgram,
    phaseMaterialLayout,
    bankCount,
    {
      primitiveIndex: false,
      indirectFirstInstance: profile.indirectFirstInstance ?? true
    },
    {
    lit: profile.layers === "shade" && !profile.unlit,
    feedback: phaseNeedsFeedback,
    voidOutput: profile.layers === "insert",
    needsWorldPosition: profile.layers !== "insert",
    lightingLayout: [
      ...layout,
      ...physicalBindings,
      ...fogBindings
    ],
    geometryLayout: [
      { binding: 13, visibility: 2, texture: { sampleType: "depth" } },
      { binding: 14, visibility: 2, buffer: { type: "uniform", minBindingSize: 16 } },
      ...(profile.layers === "temporal"
        ? [
            { binding: 16, visibility: 2, buffer: { type: "uniform" as const } },
            { binding: 17, visibility: 2, buffer: { type: "read-only-storage" as const } }
          ]
        : [
            {
              binding: 15,
              visibility: 2,
              buffer: {
                type: profile.layers === "insert" ? ("storage" as const) : ("read-only-storage" as const)
              }
            }
          ])
    ],
    declarations: /* wgsl */ `
struct NativeForwardSettings { camera_position_exposure: vec4f, view_matrix: mat4x4f }
var<private> settings: NativeForwardSettings;
@group(0) @binding(13) var opaque_depth: texture_depth_2d;
@group(0) @binding(14) var<uniform> forward_parameters: vec4f; // P, km/world, frame, diagnostic
${
  profile.physical && profile.layers === "shade"
    ? `
${profile.unlit ? ATMOSPHERE_RUNTIME_WGSL + "@group(1) @binding(12) var<uniform> native_physical_sun: PhysicalEnvironmentParameters;" : ""}
${profile.unlit ? "@group(1) @binding(14) var air_transmittance: texture_2d<f32>;" : ""}
@group(1) @binding(19) var air_aerial_perspective: texture_3d<f32>;
${profile.unlit ? "@group(1) @binding(20) var air_sampler: sampler;" : ""}
`
    : ""
}
${profile.layers === "shade" ? shared.lighting : ""}
${
  profile.physical && profile.fog && profile.layers === "shade"
    ? `${FOG_TYPES_AND_SAMPLING_WGSL}
@group(1) @binding(23) var<uniform> fog_params: FogParameters;
@group(1) @binding(24) var fog_integrated: texture_3d<f32>;
@group(1) @binding(25) var fog_sky_irradiance: texture_2d<f32>;`
    : ""
}
${profile.layers === "shade" ? NATIVE_DIFFUSE_AO_WGSL : ""}
${profile.layers === "shade" ? OPTICAL_TRANSPORT_WGSL : ""}
${phaseNeedsFeedback ? VIRTUAL_TEXTURE_FRAGMENT_FEEDBACK_WGSL : ""}
${profile.layers === "shade" ? NATIVE_OIT_WEIGHT_WGSL : ""}
${
  profile.layers === "temporal"
    ? ""
    : NATIVE_LAYERED_OIT_WGSL +
      (profile.layers === "insert"
        ? "@group(0) @binding(15) var<storage, read_write> oit_layers: array<atomic<u32>>;"
        : "@group(0) @binding(15) var<storage, read> oit_layers: array<u32>;")
}
${
  profile.layers === "shade"
    ? `fn native_safe_normal(value: vec3f, fallback: vec3f) -> vec3f {
  let squared = dot(value, value);
  if (squared > 1e-20) { return value * inverseSqrt(squared); }
  return fallback;
}`
    : ""
}
${
  profile.layers === "temporal"
    ? `${NATIVE_TEMPORAL_SEED_VIEW_WGSL}
@group(0) @binding(16) var<uniform> temporal_view: NativeTemporalSeedView;
@group(0) @binding(17) var<storage, read> source_instances: array<EEngineInstanceRecord>;`
    : ""
}
${profile.layers === "temporal" ? "alias NativeOitOutput = vec4f;" : profile.layers === "shade" ? "struct NativeOitOutput { @location(0) accumulation: vec4f, @location(1) reveal: f32, @location(2) near_color: vec4f }" : ""}
`,
    body: /* wgsl */ `
  // All C/X/Y derivatives above precede discard. Reject occluded fragments
  // before evaluating material/VT when writable storage or separate depth disables hardware early-Z.
  let pixel = vec2u(fragment.position.xy);
  ${
    profile.layers === "shade" && !phaseNeedsFeedback
      ? ""
      : "if (fragment.position.z <= textureLoad(opaque_depth, vec2i(pixel), 0)) { discard; }"
  }
  ${
    phaseNeedsFeedback
      ? `let vt_frame = u32(forward_parameters.z);
  native_vt_feedback_active = ((pixel.x ^ vt_frame) & 1u) == 0u && ((pixel.y ^ (vt_frame >> 1u)) & 1u) == 0u;
  ${program.virtualTextureScreenPriority ? "native_vt_important = all(abs(vec2f(pixel) + vec2f(0.5) - vec2f(textureDimensions(opaque_depth)) * 0.5) < vec2f(textureDimensions(opaque_depth)) * 0.25);" : ""}`
      : ""
  }
  ${
    profile.layers === "shade"
      ? `settings.camera_position_exposure = vec4f(view.camera_position.xyz, forward_parameters.x);
  settings.view_matrix = view.view_matrix;`
      : ""
  }
  let values = native_material_evaluate(entry.constant_base, inputs);
  let alpha = clamp(${scalar("alpha", "1.0")}, 0.0, 1.0);
  if (alpha == 0.0) { discard; }
${
  profile.layers === "temporal"
    ? `
  let hot_inst = frame_instances[fragment.identity.x];
  var previous_world = fragment.world_position;
  if (!hot_instance_motion_identity(hot_inst)) {
    previous_world = eengine_instance_previous_from_current(source_instances[fragment.identity.x]) * fragment.world_position;
  }
  let previous_clip = temporal_view.previous_projection * temporal_view.previous_view * previous_world;
  let previous_uv = previous_clip.xy / previous_clip.w * vec2f(0.5, -0.5) + vec2f(0.5);
  let current_uv = fragment.position.xy / vec2f(temporal_view.control.xy);
  let valid = temporal_view.control.z != 0u && hot_instance_motion_valid(hot_inst) &&
    previous_clip.w > 1e-6 && previous_clip.z >= 0.0 && previous_clip.z <= previous_clip.w &&
    all(previous_uv >= vec2f(0.0)) && all(previous_uv < vec2f(1.0)) &&
    all(abs(previous_clip) < vec4f(3.402823466e38));
  return vec4f(select(vec2f(0.0), current_uv - previous_uv, valid), fragment.position.z,
    select(-alpha, alpha, valid));
`
    : profile.layers === "insert"
      ? `
  {
    let offset = (pixel.y * textureDimensions(opaque_depth).x + pixel.x) * NATIVE_OIT_LAYERS;
    var layer = native_oit_pack(fragment.position.z, alpha);
    for (var i = 0u; i < NATIVE_OIT_LAYERS; i++) {
      let original = atomicMin(&oit_layers[offset + i], layer);
      if (original == 0xffffffffu || original == layer) { break; }
      layer = max(layer, original);
    }
  }
`
      : `
  let position = fragment.world_position.xyz;
  ${
    profile.unlit
      ? ""
      : `
  let basis = mat3x3f(tangent, cross(normal, tangent) * tangent_w, normal);
  let resolved_position = position;
    let resolved = NativeForwardReceiver(fragment.flags, vec4f(geometric, 0.0));
  var sun_visibility = 1.0;
  ${
    profile.physical
      ? `if (native_physical_sun.solar_disabled == 0u && vsm_constants.depth_range.w != 0.0 && (fragment.flags & 4u) != 0u) {
    var incident: GpuPrimitiveTypeTable;
    incident.direction = normalize(native_physical_sun.sun_direction_world);
    incident.color = vec3f(1.0);
    sun_visibility = vsm_sample_directional(position, geometric, incident, pixel);
  }`
      : ""
  }
  `
  }
${shared.material}
  var radiance = eengine_linear_rec709_to_rec2020(color) * forward_parameters.x;
  ${
    profile.physical
      ? `{
    var seg_inscatter = vec3f(0.0);
    var seg_trans = vec3f(1.0);
    let cam_pos = view.camera_position.xyz;
    let delta_world = position - cam_pos;
    let ray_dist = length(delta_world);
    let screen_uv = fragment.position.xy / max(vec2f(textureDimensions(opaque_depth)), vec2f(1.0));
    let linear_depth = max(-(view.view_matrix * vec4f(position, 1.0)).z, 0.0);
    ${
      profile.fog
        ? `if (fog_is_enabled(fog_params)) {
      let ray_dir = delta_world / max(ray_dist, 1e-5);
      let fog_opt = fog_evaluate_unified(
        screen_uv,
        cam_pos,
        ray_dir,
        linear_depth,
        ray_dist,
        false,
        fog_params,
        native_physical_sun,
        fog_integrated,
        air_transmittance,
        fog_sky_irradiance,
        air_sampler
      );
      seg_inscatter = fog_opt.inscattering;
      seg_trans = fog_opt.transmittance;
    }`
        : ""
    }
    if (native_physical_sun.aerial_disabled == 0u &&
      (native_physical_sun.diagnostic_mode == 0u || native_physical_sun.diagnostic_mode == 5u)) {
      let cos_view_ap = max(linear_depth / max(ray_dist, 1e-4), 0.1);
      let aerial_start_km = native_physical_sun.aerial_start_distance_km / cos_view_ap;
      let transport = atmosphere_aerial_lookup_offset(
        screen_uv,
        atmosphere_world_to_planet_radius(cam_pos, native_physical_sun.world_to_unit, native_physical_sun.bottom_radius),
        atmosphere_world_to_planet_radius(position, native_physical_sun.world_to_unit, native_physical_sun.bottom_radius),
        aerial_start_km,
        native_physical_sun,
        air_transmittance,
        air_aerial_perspective,
        air_sampler
      );
      seg_inscatter += seg_trans * transport.inscattering * native_physical_sun.sky_luminance_scale;
      seg_trans *= transport.transmittance;
    }
    radiance = eengine_apply_optical_transport(radiance, seg_inscatter * forward_parameters.x, seg_trans);
  }`
      : ""
  }
  let weight = native_oit_weight(alpha, (view.view_matrix * vec4f(position, 1.0)).z, forward_parameters.y);
  let offset = (pixel.y * textureDimensions(opaque_depth).x + pixel.x) * NATIVE_OIT_LAYERS;
  let packed = native_oit_pack(fragment.position.z, alpha);
  var transmission = 1.0;
  var near_layer = false;
  for (var i = 0u; i < NATIVE_OIT_LAYERS; i++) {
    let layer = oit_layers[offset + i];
    if (packed >> 8u) <= (layer >> 8u) + 1u {
      near_layer = layer != 0xffffffffu;
      break;
    }
    if layer != 0xffffffffu { transmission *= native_oit_transmission(layer); }
  }
  if near_layer {
    return NativeOitOutput(vec4f(0.0), alpha, vec4f(radiance * alpha * transmission, alpha * transmission));
  }
  return NativeOitOutput(vec4f(radiance * alpha, alpha) * weight, alpha, vec4f(0.0));
`
}
`
  });
  return {
    source:
      (profile.layers === "temporal"
        ? shader.source.replace("-> NativeOitOutput {", "-> @location(0) NativeOitOutput {")
        : shader.source) +
      `
struct NativeForwardReceiver { flags: u32, world_plane: vec4f, }
`,
    groups: shader.groups,
    vertexEntryPoint: shader.vertexEntryPoint,
    fragmentEntryPoint: shader.fragmentEntryPoint,
    depthWrite: profile.layers === "temporal",
    targets:
      profile.layers === "temporal"
        ? [{ format: "rgba32float" }]
        : profile.layers === "insert"
          ? []
          : NATIVE_LAYERED_OIT_TARGETS
  };
}
