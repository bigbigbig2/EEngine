/**
 * ECP v2 Linear Float AOV Readback, Multi-Channel Pixel Microscope, and FrameGraph DAG Audit.
 *
 * Production invariant: 0 B GPU allocations and 0 FrameGraph passes when unused.
 * All pipelines and 1x1 fallback textures are lazily created on first ECP v2 invocation.
 */
import { mat4Invert, mat4Multiply } from "../core/math/Mat4.js";
import { decodeVisibilityKey } from "../gpu/GpuVisibilityKeyAbi.js";
import {
  NATIVE_TEMPORAL_GROUND_COVER_SENTINEL,
  NATIVE_TEMPORAL_IMPOSTOR_SENTINEL,
  NATIVE_TEMPORAL_SEED_VIEW_WGSL,
  NATIVE_TEMPORAL_SKY_SENTINEL,
  TEMPORAL_SEED_CODEC_WGSL,
  temporalMotionHelperWgsl
} from "../gpu/FinalPixelAbi.js";
import { GPU_INSTANCE_RECORD_STRIDE, GPU_INSTANCE_RECORD_WGSL } from "../gpu/GpuInstanceAbi.js";
import {
  INLINE_VBAO_SLICES,
  INLINE_VBAO_STEPS_PER_SIDE,
  inlineVbaoDiagnosticWgsl,
  packInlineVbaoParams
} from "../shaders/ao/inline_vbao.js";
import { AO_PROFILES } from "../render/ao/AmbientOcclusionSettings.js";
import { captureAmortizationOff } from "./CaptureOverrides.js";
import { setSunShadowAuditCapture, sunShadowAuditCaptureArmed } from "./LightingTermsCapture.js";
import { SPARSE_CLOSURE_POOL_READ_WGSL } from "../gpu/SparseTileClosurePoolAbi.js";
import { DEFERRED_CODEC_WGSL } from "../shaders/deferred_surface_read.js";
import { opaqueDeferredSunShadowProbeWgsl } from "../shaders/opaque_deferred_lighting.js";
import { LINEAR_REC2020_TO_REC709_WGSL } from "../shaders/working_color.js";
import type { PerspectiveCamera } from "../camera/PerspectiveCamera.js";
import type { SunShadowProbeInputs } from "../render/lighting/OpaqueDeferredLightingPass.js";
import type { Renderer } from "../render/pipeline/RendererCore.js";
import { unprojectReverseZPixel } from "./AgentBridge.js";
import { captureTapRecord, captureTapState } from "./CaptureTaps.js";

export type EcpAovChannel =
  | "linear_hdr"
  | "pre_taa_hdr"
  | "post_taa_hdr"
  | "physical_composite"
  | "post_translucency_hdr"
  | "pre_taa_hdr_legacy"
  | "albedo"
  | "normal"
  | "geo_normal"
  | "roughness_metallic"
  | "emissive"
  | "local_direct"
  | "indirect_diffuse"
  | "gi_irradiance"
  | "gi_sky_vis"
  | "indirect_specular"
  | "sssr_raw"
  | "sssr_trace"
  | "ao"
  | "sun_shadow"
  | "sun_shadow_probe"
  | "depth_linear"
  | "velocity"
  | "instance_id"
  | "term_emit"
  | "term_sun"
  | "term_local"
  | "term_diff_ind"
  | "term_spec_ind"
  | "term_total"
  | "term_local_diff"
  | "term_local_spec"
  | "term_ambient_fill"
  | "term_sun_diff"
  | "term_sun_spec"
  | "term_env_diff"
  | "term_gi_diff"
  | "term_env_spec"
  | "term_gi_spec"
  | "term_media"
  | "term_transmission";

/**
 * Lighting-term channels -> first f16 of their rgb triplet in the 30-half (15 u32 word, 60 B/px) record
 * (M0 / C0 / Card B composition contract; `LightingTermsCapture`). Half 15 is the attributed flag.
 */
const LIGHTING_TERM_SLOT: Readonly<Record<string, number>> = Object.freeze({
  term_emit: 0,
  term_sun: 3,
  term_local: 6,
  term_diff_ind: 9,
  term_spec_ind: 12,
  term_total: 16,
  // Card B RGB sub-terms of term_local (term_local_diff + term_local_spec == term_local; term_ambient_fill subset).
  term_local_diff: 19,
  // Legacy fallback luminance half (used only if extBuffer absent); Card E reads RGB term_sun_diff from extBuffer.
  term_sun_diff: 22,
  term_local_spec: 24,
  term_ambient_fill: 27
});

/** Card E extended RGB sub-term channels -> first f16 in the 18-half (9 u32 word, 36 B/px) extBuffer record. */
const LIGHTING_TERM_EXT_SLOT: Readonly<Record<string, number>> = Object.freeze({
  term_sun_diff: 0,
  term_sun_spec: 3,
  term_env_diff: 6,
  term_gi_diff: 9,
  term_env_spec: 12,
  term_gi_spec: 15
});

export const ECP_AOV_CHANNELS: readonly EcpAovChannel[] = Object.freeze([
  "linear_hdr",
  "pre_taa_hdr",
  "post_taa_hdr",
  "physical_composite",
  "post_translucency_hdr",
  "pre_taa_hdr_legacy",
  "albedo",
  "normal",
  "geo_normal",
  "roughness_metallic",
  "emissive",
  "local_direct",
  "indirect_diffuse",
  "gi_irradiance",
  "gi_sky_vis",
  "indirect_specular",
  "sssr_raw",
  "sssr_trace",
  "ao",
  "sun_shadow",
  "sun_shadow_probe",
  "depth_linear",
  "velocity",
  "instance_id",
  "term_emit",
  "term_sun",
  "term_local",
  "term_diff_ind",
  "term_spec_ind",
  "term_total",
  "term_local_diff",
  "term_local_spec",
  "term_ambient_fill",
  "term_sun_diff",
  "term_sun_spec",
  "term_env_diff",
  "term_gi_diff",
  "term_env_spec",
  "term_gi_spec",
  "term_media",
  "term_transmission"
]);

/**
 * Product catalog (render diagnostics v3 D2): every capturable channel declares what it is before it can be
 * registered. Lifecycle for all channels: products of the LAST COMPLETED frame, read after queue idle; no
 * channel renders a frame unless `alteredWorkload` says so. Units refer to the decoded readback, not storage.
 */
export interface EcpProductDescriptor {
  readonly channel: EcpAovChannel;
  readonly owner: string;
  readonly producer: string;
  readonly components: string;
  readonly units: string;
  readonly invalid: string;
  readonly resolution: "internal" | "output" | "half-internal" | "ao-native";
  readonly alteredWorkload: boolean;
  readonly note?: string;
}

const D = (d: EcpProductDescriptor) => Object.freeze(d);
const GBUF = "NativeSurface deferred GBuffer (Scheme 2B) decoded by ECP";
const TERM = (channel: EcpAovChannel, what: string): EcpProductDescriptor =>
  D({
    channel,
    owner: "native-surface",
    producer: "OpaqueDeferredLightingPass env-gi lighting-term buffer (same statements as the HDR pixel)",
    components: `rgb = ${what}, a = 1 for deferred pixels the terms cover (0: background / non-deferred bins)`,
    units: "linear Rec.709, pre-exposure removed (f16 storage)",
    invalid: "unavailable unless visual.set_lighting_terms is armed and the env-gi pass ran on the last frame",
    resolution: "internal",
    alteredWorkload: true,
    note: "capture-only shader variant; production WGSL unchanged. emit + sun + local + diff_ind + spec_ind == term_total (same frame, before environment-resolve / transparency / TAA). Full resolution only (maxWidth ignored)"
  });
export const ECP_PRODUCT_CATALOG: Readonly<Record<EcpAovChannel, EcpProductDescriptor>> = Object.freeze({
  physical_composite: D({ channel: "physical_composite", owner: "composition", producer: "physical.composite after separate translucency, before edge RCAS, precipitation, lightning and lens effects", components: "rgb", units: "linear Rec.709, pre-exposure removed", invalid: "requires a committed physical.composite tap", resolution: "output", alteredWorkload: true }),
  linear_hdr: D({ channel: "linear_hdr", owner: "temporal", producer: "NativeTaa/FSR3 output (falls back to NativeSurface HDR)", components: "rgb, a=raw alpha", units: "linear Rec.709, pre-exposure removed", invalid: "background = sky radiance", resolution: "output", alteredWorkload: false }),
  pre_taa_hdr: D({ channel: "pre_taa_hdr", owner: "temporal", producer: "CaptureTaps taa.input: in-pass copy of the NativeTaa / Native TSR colour input (the real reconstruction input, jittered, after environment / OIT)", components: "rgb, a=raw alpha", units: "linear Rec.709, pre-exposure removed", invalid: "unavailable unless visual.set_capture_taps armed taa.input and a frame committed since; stale when the tap frame != the committed TAA frame", resolution: "internal", alteredWorkload: true, note: "plan V2 §2.2 step 3 (A2): replaces the post-frame read of a recycled frame-graph transient (kept as pre_taa_hdr_legacy for the negative control). Armed tap = one copyTextureToTexture per frame, no shader change" }),
  post_taa_hdr: D({ channel: "post_taa_hdr", owner: "temporal", producer: "CaptureTaps taa.output: in-pass copy of the NativeTaa / Native TSR reconstructed linear HDR output before SeparateTranslucency, Bloom, tone-mapping, and SurfacePresentPass RCAS", components: "rgb, a=lock confidence", units: "linear Rec.709, pre-exposure removed", invalid: "unavailable unless visual.set_capture_taps armed taa.output and a frame committed since; stale when the tap frame != the committed TAA frame", resolution: "output", alteredWorkload: true, note: "TSR-a1 (a0): isolates pure temporal reconstruction output from downstream SeparateTranslucency, Bloom, and Present RCAS. Armed tap = one copyTextureToTexture per frame, zero shader change" }),
  post_translucency_hdr: D({ channel: "post_translucency_hdr", owner: "present", producer: "CaptureTaps present.input: in-pass copy of the exact linear HDR input to SurfacePresentPass (post-TAA/TSR, post-SeparateTranslucency, post-Precipitation/Lightning/DoF/MotionBlur, pre-tonemap/UI)", components: "rgb, a=raw alpha", units: "linear Rec.709, pre-exposure removed", invalid: "unavailable unless visual.set_capture_taps armed present.input and a frame committed since; stale when the tap frame != committed view frame - 1", resolution: "output", alteredWorkload: true, note: "M0 G-6 unified display-domain HDR tap: matches on-screen display across both opaque and transparent surfaces (zero transparent-mask exclusion needed). Armed tap = one copyTextureToTexture per frame, zero shader change" }),
  pre_taa_hdr_legacy: D({ channel: "pre_taa_hdr_legacy", owner: "temporal", producer: "NativeTaa lastInputTex read after submit (frame-graph transient, recycled)", components: "rgb, a=raw alpha", units: "linear Rec.709, pre-exposure removed", invalid: "content is whatever reused the slot; negative control only, never evidence", resolution: "internal", alteredWorkload: false }),
  albedo: D({ channel: "albedo", owner: "native-surface", producer: GBUF, components: "rgb", units: "linear Rec.709 reflectance", invalid: "0 on background", resolution: "internal", alteredWorkload: false }),
  normal: D({ channel: "normal", owner: "native-surface", producer: GBUF, components: "xyz shading normal", units: "world unit vector", invalid: "0 on background", resolution: "internal", alteredWorkload: false }),
  geo_normal: D({ channel: "geo_normal", owner: "native-surface", producer: GBUF, components: "xyz geometric (triangle) normal", units: "world unit vector", invalid: "0 on background", resolution: "internal", alteredWorkload: false }),
  roughness_metallic: D({ channel: "roughness_metallic", owner: "native-surface", producer: GBUF, components: "r=roughness, g=metallic", units: "linear scalar", invalid: "0 on background", resolution: "internal", alteredWorkload: false }),
  emissive: D({ channel: "emissive", owner: "native-surface", producer: GBUF, components: "rgb", units: "linear Rec.709, pre-exposure removed", invalid: "0 on background", resolution: "internal", alteredWorkload: false }),
  local_direct: D({ channel: "local_direct", owner: "local-lights", producer: "OpaqueDeferredLightingPass deferredLocalDirect", components: "rgb", units: "linear Rec.709, pre-exposure removed", invalid: "unavailable when no local lights ran", resolution: "internal", alteredWorkload: false }),
  indirect_diffuse: D({ channel: "indirect_diffuse", owner: "gi", producer: GBUF, components: "rgb", units: "linear Rec.709, pre-exposure removed", invalid: "0 on background", resolution: "internal", alteredWorkload: false }),
  gi_irradiance: D({ channel: "gi_irradiance", owner: "gi", producer: "OpaqueDeferredLightingPass half-res GI diffuse", components: "rgb", units: "irradiance / pi (camera pre-exposure storage scale removed)", invalid: "unavailable when GI inactive", resolution: "half-internal", alteredWorkload: false }),
  gi_sky_vis: D({ channel: "gi_sky_vis", owner: "gi", producer: "OpaqueDeferredLightingPass half-res GI specular alpha", components: "r=sky visibility", units: "0..1", invalid: "unavailable when GI inactive", resolution: "half-internal", alteredWorkload: false }),
  indirect_specular: D({ channel: "indirect_specular", owner: "sssr+gi", producer: GBUF, components: "rgb", units: "linear Rec.709, pre-exposure removed", invalid: "unavailable when neither SSSR nor GI specular ran", resolution: "internal", alteredWorkload: false }),
  sssr_raw: D({ channel: "sssr_raw", owner: "sssr", producer: "HybridReflectionsRuntime denoised radiance", components: "rgb", units: "linear Rec.709, pre-exposure removed", invalid: "unavailable when HybridReflections inactive", resolution: "internal", alteredWorkload: false }),
  sssr_trace: D({ channel: "sssr_trace", owner: "sssr", producer: "HybridReflectionsRuntime raw trace+shade product (64-Bin Classify -> HiZ/CWBVH-8/WorldSDF TraceGeometry -> ShadeHits, before Refl/Denoise)", components: "rgb, a=hit confidence", units: "linear Rec.709, pre-exposure removed", invalid: "unavailable when HybridReflections inactive", resolution: "internal", alteredWorkload: false, note: "stage split (plan V2 §2.2 step 3): sssr_trace = trace+shade, sssr_raw = denoise/temporal resolve, term_spec_ind = composed x BSDF (split into term_env_spec sky vs term_gi_spec bounce via sky_frac). Work resolution: map to the same pixel domain before masking" }),
  ao: D({ channel: "ao", owner: "ao", producer: "32-bit VBAO one-shot diagnostic capture", components: "r=visibility", units: "0..1", invalid: "unavailable when AO disabled", resolution: "ao-native", alteredWorkload: true, note: "renders one fresh VBAO frame so all channels stay frame-aligned" }),
  sun_shadow: D({ channel: "sun_shadow", owner: "vsm+hybrid-rt", producer: "SunShadowPass hybrid sun shadow mask (VSM + CWBVH-8/HZB contact + SIGMA-Pyramid)", components: "r=visibility (rgb = debug colour when a VSM debug view is active)", units: "0..1 unitless (raw texel)", invalid: "1 on background and invalid pixels", resolution: "internal", alteredWorkload: false }),
  sun_shadow_probe: D({ channel: "sun_shadow_probe", owner: "vsm", producer: "opaqueDeferredSunShadowProbeWgsl re-evaluated on the last frame's sun-shadow inputs", components: "uint32x4: x=f32 VSM filtered, y=f32 VSM production point-mode visibility (incl. clip transition blend), z=f32 reserved (1.0), w=SUN_SHADOW_PROBE_FLAGS", units: "0..1 unitless", invalid: "w status 7 (not queried) on background, invalid and non-receiver pixels", resolution: "internal", alteredWorkload: false, note: "full resolution only (maxWidth ignored)" }),
  depth_linear: D({ channel: "depth_linear", owner: "native-surface", producer: "NativeSurface depth", components: "x=camera distance, y=reverse-Z depth, z=valid, w=world Y", units: "meters", invalid: "all 0 on background", resolution: "internal", alteredWorkload: false }),
  velocity: D({ channel: "velocity", owner: "temporal", producer: "FinalPixelAbi temporal_reproject_pixel (the production Seed reprojection: static, rigid, dynamic seed, ground-cover / impostor, sky) minus the NativeTaa jitter delta", components: "xy = current - previous (prev_px = cur_px - v), z = production valid, w = VELOCITY_PATH code", units: "destination pixels, unjittered", invalid: "xy = 0 and z = 0 when production has no valid history (w says why)", resolution: "internal", alteredWorkload: false, note: "plan V2 §2.2 step 2 (A2): replaces the hand-written copy that had the static sign reversed, decoded the 21+21+22-bit seed as two halves and ignored rigid instances and sky" }),
  instance_id: D({ channel: "instance_id", owner: "visibility", producer: "Temporal seed identity", components: "instance slot", units: "id", invalid: "background sentinel", resolution: "internal", alteredWorkload: false }),
  term_emit: TERM("term_emit", "surface emission"),
  term_sun: TERM("term_sun", "physical sun / moon direct (diffuse + specular + coat + subsurface)"),
  term_local: TERM("term_local", "local-light direct incl. folded rect-light ambient fill"),
  term_diff_ind: TERM("term_diff_ind", "indirect diffuse (GI / sky IBL, incl. translucency back-lighting)"),
  term_spec_ind: TERM("term_spec_ind", "indirect specular (reflections / GI specular / sky IBL, base + coat)")
  ,
  term_total: TERM("term_total", "the composition's own total (direct + env) of the same pixel: closure reference"),
  term_local_diff: TERM("term_local_diff", "RGB DIFFUSE lobe of term_local (Direct + ReSTIR Mode A/B local diffuse + ambient-fill diffuse); sub-term: term_local_diff + term_local_spec == term_local"),
  term_local_spec: TERM("term_local_spec", "RGB SPECULAR lobe of term_local (Direct + ReSTIR Mode A/B local specular + ambient-fill specular); sub-term: term_local_diff + term_local_spec == term_local"),
  term_ambient_fill: TERM("term_ambient_fill", "RGB authored rect-light ambient-fill contribution inside term_local (subset of term_local_diff + term_local_spec)"),
  term_sun_diff: TERM("term_sun_diff", "RGB DIFFUSE + subsurface lobe of term_sun; sub-term: term_sun_diff + term_sun_spec == term_sun"),
  term_sun_spec: TERM("term_sun_spec", "RGB SPECULAR (base GGX + coat) lobe of term_sun; sub-term: term_sun_diff + term_sun_spec == term_sun"),
  term_env_diff: TERM("term_env_diff", "RGB 0-frame environment direct (SkyCloudField / IBL) portion of term_diff_ind; sub-term: term_env_diff + term_gi_diff == term_diff_ind"),
  term_gi_diff: TERM("term_gi_diff", "RGB finite-distance MultiBounce GI portion of term_diff_ind; sub-term: term_env_diff + term_gi_diff == term_diff_ind"),
  term_env_spec: TERM("term_env_spec", "RGB 0-frame environment direct (SkyCloudIBL / IBL) portion of term_spec_ind; sub-term: term_env_spec + term_gi_spec == term_spec_ind"),
  term_gi_spec: TERM("term_gi_spec", "RGB finite-distance MultiBounce GI + HybridReflections scene-hit portion of term_spec_ind (sky escapes routed to term_env_spec via sky_frac); sub-term: term_env_spec + term_gi_spec == term_spec_ind"),
  term_media: D({
    channel: "term_media",
    owner: "environment-resolve",
    producer: "EnvironmentResolvePass capture-only participating media delta (Froxel/height fog + aerial perspective + clouds)",
    components: "rgb = participating media delta (post_media - pre_media), a = 1 on opaque pixels (0 on sky)",
    units: "linear Rec.709, pre-exposure removed (f16 storage)",
    invalid: "unavailable unless visual.set_lighting_terms is armed and EnvironmentResolvePass ran on the last frame",
    resolution: "internal",
    alteredWorkload: true,
    note: "Card I/M6 multi-domain capture-only writer (0 B / byte-identical production WGSL when unarmed)"
  }),
  term_transmission: D({
    channel: "term_transmission",
    owner: "transparency",
    producer: "Capture-only RGB transmission/transparency delta across OIT, SeparateTranslucency, and SolidGlassRefraction",
    components: "rgb = transmission delta (post_trans - pre_trans), a = 1 on covered transparent/refractive pixels (0 otherwise)",
    units: "linear Rec.709, pre-exposure removed (f16 storage)",
    invalid: "unavailable unless visual.set_lighting_terms is armed and EnvironmentResolvePass ran on the last frame",
    resolution: "internal",
    alteredWorkload: true,
    note: "Card I/M6 multi-domain capture-only writer (0 B / byte-identical production WGSL when unarmed)"
  })
});

export interface EcpChannelStats {
  readonly count: number;
  readonly validCount: number;
  readonly nanCount: number;
  readonly infCount: number;
  readonly negCount: number;
  readonly min: readonly number[];
  readonly max: readonly number[];
  readonly mean: readonly number[];
  readonly lumaP50: number;
  readonly lumaP95: number;
  readonly lumaP99: number;
}

export interface EcpAovChannelResult {
  readonly channel: EcpAovChannel;
  readonly available: boolean;
  readonly reason?: string;
  readonly width?: number;
  readonly height?: number;
  readonly components?: number;
  readonly dtype?: "float16" | "float32" | "uint32";
  readonly colorSpace?: string;
  readonly preExposure?: number;
  readonly stats?: EcpChannelStats;
  readonly dataBase64?: string;
  readonly probe?: Readonly<Record<string, unknown>>;
}

// ── Shared WGSL compute kernels (lazy-compiled only on ECP v2 calls) ─────────

const AOV_HDR_REC709_WGSL = /* wgsl */ `
${LINEAR_REC2020_TO_REC709_WGSL}

struct Params {
  dst_width: u32,
  dst_height: u32,
  mode: u32, // 0 = Rec2020 * preExposure -> Rec709, 1 = raw Rec709 linear, 2 = GI half-res / 256, 3 = GI sky vis (spec.a), 4 = clamped mode 0, 5 = raw texel (unitless products, e.g. visibility)
  pad0: u32,
}

@group(0) @binding(0) var src_tex: texture_2d<f32>;
@group(0) @binding(1) var<storage, read> exposure_buf: array<f32>;
@group(0) @binding(2) var<uniform> params: Params;
@group(0) @binding(3) var<storage, read_write> out_f32: array<vec4f>;

@compute @workgroup_size(8, 8, 1)
fn main(@builtin(global_invocation_id) gid: vec3u) {
  if (gid.x >= params.dst_width || gid.y >= params.dst_height) {
    return;
  }
  let src_dims = vec2i(textureDimensions(src_tex));
  let u = (f32(gid.x) + 0.5) / f32(params.dst_width);
  let v = (f32(gid.y) + 0.5) / f32(params.dst_height);
  let sc = clamp(vec2i(i32(floor(u * f32(src_dims.x))), i32(floor(v * f32(src_dims.y)))), vec2i(0), max(src_dims - vec2i(1), vec2i(0)));
  let raw = textureLoad(src_tex, sc, 0);
  let pre_exp = max(exposure_buf[0], 1.0e-20);
  let gi_scale = clamp(pre_exp, 1.0e-4, 1.0e4);
  var out_val = raw;
  if (params.mode == 0u) {
    out_val = vec4f(eengine_linear_rec2020_to_rec709(raw.rgb) / pre_exp, raw.a);
  } else if (params.mode == 1u) {
    out_val = vec4f(raw.rgb / pre_exp, raw.a);
  } else if (params.mode == 2u) {
    out_val = vec4f(raw.rgb / gi_scale, raw.a);
  } else if (params.mode == 3u) {
    out_val = vec4f(raw.a, raw.rgb / gi_scale);
  } else if (params.mode == 4u) {
    out_val = vec4f(max(eengine_linear_rec2020_to_rec709(raw.rgb) / pre_exp, vec3f(0.0)), raw.a);
  }
  out_f32[gid.y * params.dst_width + gid.x] = out_val;
}
`;

const AOV_HDR_UINT_RGB9E5_WGSL = /* wgsl */ `
${DEFERRED_CODEC_WGSL}
${LINEAR_REC2020_TO_REC709_WGSL}

struct Params {
  dst_width: u32,
  dst_height: u32,
  mode: u32,
  pad0: u32,
}

@group(0) @binding(0) var src_tex: texture_2d<u32>;
@group(0) @binding(1) var<storage, read> exposure_buf: array<f32>;
@group(0) @binding(2) var<uniform> params: Params;
@group(0) @binding(3) var<storage, read_write> out_f32: array<vec4f>;

@compute @workgroup_size(8, 8, 1)
fn main(@builtin(global_invocation_id) gid: vec3u) {
  if (gid.x >= params.dst_width || gid.y >= params.dst_height) {
    return;
  }
  let src_dims = vec2i(textureDimensions(src_tex));
  let u = (f32(gid.x) + 0.5) / f32(params.dst_width);
  let v = (f32(gid.y) + 0.5) / f32(params.dst_height);
  let sc = clamp(vec2i(i32(floor(u * f32(src_dims.x))), i32(floor(v * f32(src_dims.y)))), vec2i(0), max(src_dims - vec2i(1), vec2i(0)));
  let tex = textureLoad(src_tex, sc, 0);
  let pre_exp = max(exposure_buf[0], 1.0e-20);
  let gi_scale = clamp(pre_exp, 1.0e-4, 1.0e4);
  if (params.mode == 1u) {
    let valid = select(0.0, 1.0, tex.w != 0u);
    let diff = select(vec3f(0.0), deferred_unpack_rgb9e5(tex.x) / gi_scale, tex.w != 0u);
    out_f32[gid.y * params.dst_width + gid.x] = vec4f(diff, valid);
    return;
  }
  if (params.mode == 2u) {
    let sky = select(0.0, unpack4x8unorm(tex.z).z, tex.w != 0u);
    let spec = select(vec3f(0.0), deferred_unpack_rgb9e5(tex.y) / gi_scale, tex.w != 0u);
    out_f32[gid.y * params.dst_width + gid.x] = vec4f(sky, spec);
    return;
  }
  let packed = tex.x;
  let conf = select(0.0, 1.0, packed != 0u);
  let raw_rgb = select(vec3f(0.0), deferred_unpack_rgb9e5(packed), packed != 0u);
  let rgb_709 = max(eengine_linear_rec2020_to_rec709(raw_rgb) / pre_exp, vec3f(0.0));
  out_f32[gid.y * params.dst_width + gid.x] = vec4f(rgb_709, conf);
}
`;

const AOV_GBUF_WGSL = /* wgsl */ `
${DEFERRED_CODEC_WGSL}
${SPARSE_CLOSURE_POOL_READ_WGSL}
${LINEAR_REC2020_TO_REC709_WGSL}

struct Params {
  dst_width: u32,
  dst_height: u32,
  mode: u32, // 0=albedo, 1=shading_normal, 2=geo_normal, 3=roughness_metallic, 4=emissive, 5=indirect_diffuse, 6=indirect_specular
  flags: u32, // bit0=has_gi, bit1=has_sssr
  inv_pre_exp: f32,
  sssr_max_alpha: f32,
  sssr_strength: f32,
  pad1: f32,
}

@group(0) @binding(0) var rt0_tex: texture_2d<f32>;
@group(0) @binding(1) var rt1_tex: texture_2d<f32>;
@group(0) @binding(2) var rt2_tex: texture_2d<u32>;
@group(0) @binding(3) var<storage, read> deferred_closure_pool: array<vec4u>;
@group(0) @binding(4) var gi_packed_tex: texture_2d<u32>;
@group(0) @binding(5) var<uniform> params: Params;
@group(0) @binding(6) var<storage, read_write> out_f32: array<vec4f>;
@group(0) @binding(7) var sssr_rad_tex: texture_2d<u32>;

@compute @workgroup_size(8, 8, 1)
fn main(@builtin(global_invocation_id) gid: vec3u) {
  if (gid.x >= params.dst_width || gid.y >= params.dst_height) {
    return;
  }
  let dims = vec2i(textureDimensions(rt0_tex));
  let u = (f32(gid.x) + 0.5) / f32(params.dst_width);
  let v = (f32(gid.y) + 0.5) / f32(params.dst_height);
  let sc = clamp(vec2i(i32(floor(u * f32(dims.x))), i32(floor(v * f32(dims.y)))), vec2i(0), max(dims - vec2i(1), vec2i(0)));

  let rt0 = textureLoad(rt0_tex, sc, 0);
  let rt1 = textureLoad(rt1_tex, sc, 0);
  let rt2 = textureLoad(rt2_tex, sc, 0);
  let valid = select(0.0, 1.0, deferred_has_pixel(rt2.y));
  let diffuse = rt0.rgb * rt0.rgb;
  let mat_occ = rt0.a;
  let f0 = rt1.rgb * rt1.rgb;
  let roughness = deferred_decode_roughness(rt1.a);

  var out_val = vec4f(0.0);
  if (params.mode == 0u) {
    out_val = vec4f(diffuse * valid, mat_occ * valid);
  } else if (params.mode == 1u) {
    let n = deferred_oct_decode(unpack2x16snorm(rt2.x));
    out_val = vec4f(n * valid, valid);
  } else if (params.mode == 2u) {
    let gn = deferred_unpack_oct8((rt2.y >> 8u) & 0xffffu);
    out_val = vec4f(gn * valid, valid);
  } else if (params.mode == 3u) {
    let f0_max = max(f0.r, max(f0.g, f0.b));
    let metallic = clamp((f0_max - 0.04) / 0.96, 0.0, 1.0);
    out_val = vec4f(roughness * valid, metallic * valid, f0_max * valid, mat_occ * valid);
  } else if (params.mode == 4u) {
    let has_emissive = (rt2.y & 64u) != 0u;
    if (has_emissive && closure_pool_active()) {
      out_val = vec4f(closure_slab1_emissive(closure_pool_load_slab1(vec2u(sc))), 1.0);
    } else {
      out_val = vec4f(0.0, 0.0, 0.0, 0.0);
    }
  } else if (params.mode == 5u) {
    let gdims = vec2i(textureDimensions(gi_packed_tex));
    let gc = clamp(vec2i(i32(floor(u * f32(gdims.x))), i32(floor(v * f32(gdims.y)))), vec2i(0), max(gdims - vec2i(1), vec2i(0)));
    let gp = textureLoad(gi_packed_tex, gc, 0);
    let inv_gi_scale = clamp(params.inv_pre_exp, 1.0e-4, 1.0e4);
    let gi_valid = select(0.0, 1.0, gp.w != 0u);
    let gi_irrad = select(vec3f(0.0), deferred_unpack_rgb9e5(gp.x) * inv_gi_scale, gp.w != 0u);
    out_val = vec4f(gi_irrad * diffuse * valid, gi_valid * valid);
  } else if (params.mode == 6u) {
    let alpha = roughness * roughness;
    var spec_rad = vec3f(0.0);
    var sssr_conf = 0.0;
    if ((params.flags & 1u) != 0u) {
      let gdims = vec2i(textureDimensions(gi_packed_tex));
      let gc = clamp(vec2i(i32(floor(u * f32(gdims.x))), i32(floor(v * f32(gdims.y)))), vec2i(0), max(gdims - vec2i(1), vec2i(0)));
      let gp = textureLoad(gi_packed_tex, gc, 0);
      let inv_gi_scale = clamp(params.inv_pre_exp, 1.0e-4, 1.0e4);
      let gi_spec = select(vec3f(0.0), deferred_unpack_rgb9e5(gp.y) * inv_gi_scale, gp.w != 0u);
      let gi_diff = select(vec3f(0.0), deferred_unpack_rgb9e5(gp.x) * inv_gi_scale, gp.w != 0u);
      spec_rad = mix(gi_spec, gi_diff, alpha);
    }
    if ((params.flags & 2u) != 0u && alpha < params.sssr_max_alpha && params.sssr_strength > 0.0) {
      let sdims = vec2i(textureDimensions(sssr_rad_tex));
      let sc_s = clamp(vec2i(i32(floor(u * f32(sdims.x))), i32(floor(v * f32(sdims.y)))), vec2i(0), max(sdims - vec2i(1), vec2i(0)));
      let s_packed = textureLoad(sssr_rad_tex, sc_s, 0).x;
      sssr_conf = select(0.0, 1.0, s_packed != 0u);
      let s_rgb = select(vec3f(0.0), deferred_unpack_rgb9e5(s_packed), s_packed != 0u);
      let s_709 = max(eengine_linear_rec2020_to_rec709(s_rgb) * params.inv_pre_exp, vec3f(0.0));
      let route_w = (1.0 - smoothstep(params.sssr_max_alpha * 0.64, params.sssr_max_alpha, alpha)) * params.sssr_strength;
      let eff_conf = sssr_conf * route_w;
      spec_rad = mix(spec_rad, s_709, eff_conf);
    }
    let f_env = f0 + (max(vec3f(1.0 - roughness), f0) - f0) * 0.12;
    out_val = vec4f(max(spec_rad * f_env * valid, vec3f(0.0)), sssr_conf * valid);
  }
  out_f32[gid.y * params.dst_width + gid.x] = out_val;
}
`;

const AOV_DEPTH_VEL_WGSL = /* wgsl */ `
${GPU_INSTANCE_RECORD_WGSL}
${NATIVE_TEMPORAL_SEED_VIEW_WGSL}
${TEMPORAL_SEED_CODEC_WGSL}

struct DepthVelParams {
  inv_view_proj: mat4x4f,
  cam_pos_mode: vec4f, // xyz = camPos, w = mode (0 = depth_linear, 1 = velocity)
  dims: vec4u,         // dst_w, dst_h, has_seed_view, has_jitter_delta
  jitter_delta: vec4f, // xy = NativeTaa jitter_delta_uv of the committed frame
}

@group(0) @binding(0) var depth_tex: texture_depth_2d;
@group(0) @binding(1) var dyn_vel_tex: texture_2d<u32>;
@group(0) @binding(2) var<uniform> seed_view: NativeTemporalSeedView;
@group(0) @binding(3) var<uniform> params: DepthVelParams;
@group(0) @binding(4) var<storage, read_write> out_f32: array<vec4f>;
@group(0) @binding(5) var identity_tex: texture_2d<u32>;
@group(0) @binding(6) var<storage, read> instance_revs: array<vec4u>;
@group(0) @binding(7) var<storage, read> source_instances: array<EEngineInstanceRecord>;
${temporalMotionHelperWgsl({
  view: "seed_view",
  dynamicVelocity: "dyn_vel_tex",
  instanceRevs: "instance_revs",
  sourceInstances: "source_instances"
})}

// VELOCITY_PATH codes (w). Labels mirror the branch order of temporal_reproject_pixel; the motion itself
// always comes from that function.
const VP_NO_HISTORY: f32 = 0.0;
const VP_STATIC: f32 = 1.0;
const VP_RIGID: f32 = 2.0;
const VP_DYNAMIC_SEED: f32 = 3.0;
const VP_SKY: f32 = 4.0;
const VP_SENTINEL_SEED: f32 = 5.0;
const VP_GRID_MISMATCH: f32 = 6.0;
const VP_NO_SEED_VIEW: f32 = 7.0;

fn velocity_path(pixel: vec2u, depth: f32, id: u32) -> f32 {
  if (seed_view.control.z == 0u || id == 0u) { return VP_NO_HISTORY; }
  if (id == ${NATIVE_TEMPORAL_GROUND_COVER_SENTINEL}u || id == ${NATIVE_TEMPORAL_IMPOSTOR_SENTINEL}u) { return VP_SENTINEL_SEED; }
  if (id == ${NATIVE_TEMPORAL_SKY_SENTINEL}u || !(depth > 0.0 && depth <= 1.0)) { return VP_SKY; }
  let slot = id - 1u;
  var rev_flags = 1u;
  if (slot < seed_view.rev_control.z && seed_view.rev_control.x + slot < arrayLength(&instance_revs)) {
    rev_flags = instance_revs[seed_view.rev_control.x + slot].w;
  }
  if ((rev_flags & 1u) == 0u) { return VP_NO_HISTORY; }
  if ((rev_flags & 4u) != 0u && seed_view.control.w != 0u && textureLoad(dyn_vel_tex, vec2i(pixel), 0).y != 0u) { return VP_DYNAMIC_SEED; }
  if ((rev_flags & 2u) != 0u && slot < arrayLength(&source_instances)) { return VP_RIGID; }
  return VP_STATIC;
}

@compute @workgroup_size(8, 8, 1)
fn main(@builtin(global_invocation_id) gid: vec3u) {
  let dst_w = params.dims.x;
  let dst_h = params.dims.y;
  if (gid.x >= dst_w || gid.y >= dst_h) {
    return;
  }
  let src_dims = vec2i(textureDimensions(depth_tex));
  let u = (f32(gid.x) + 0.5) / f32(dst_w);
  let v = (f32(gid.y) + 0.5) / f32(dst_h);
  let sc = clamp(vec2i(i32(floor(u * f32(src_dims.x))), i32(floor(v * f32(src_dims.y)))), vec2i(0), max(src_dims - vec2i(1), vec2i(0)));
  let depth = textureLoad(depth_tex, sc, 0);

  if (params.cam_pos_mode.w < 0.5) {
    if (depth <= 0.0) {
      out_f32[gid.y * dst_w + gid.x] = vec4f(0.0, 0.0, 0.0, 0.0);
      return;
    }
    let ndc = vec4f(u * 2.0 - 1.0, 1.0 - v * 2.0, depth, 1.0);
    let wp4 = params.inv_view_proj * ndc;
    let inv_w = select(0.0, 1.0 / wp4.w, abs(wp4.w) > 1.0e-12);
    let wp = wp4.xyz * inv_w;
    let dist = length(wp - params.cam_pos_mode.xyz);
    out_f32[gid.y * dst_w + gid.x] = vec4f(dist, depth, 1.0, wp.y);
    return;
  }

  // Velocity mode (plan V2 §2.2 step 2, A2): the production Seed reprojection at the source pixel, then the
  // same jitter removal NativeTaa applies (unjittered = motion - jitter_delta_uv). current - previous, in
  // destination pixels: prev_px = cur_px - v.
  let o = gid.y * dst_w + gid.x;
  if (params.dims.z == 0u) {
    out_f32[o] = vec4f(0.0, 0.0, 0.0, VP_NO_SEED_VIEW);
    return;
  }
  if (any(src_dims != vec2i(seed_view.control.xy))) {
    out_f32[o] = vec4f(0.0, 0.0, 0.0, VP_GRID_MISMATCH);
    return;
  }
  let pixel = vec2u(sc);
  let id = textureLoad(identity_tex, sc, 0).x;
  let r = temporal_reproject_pixel(pixel, depth, id);
  let path = velocity_path(pixel, depth, id);
  if (!r.valid) {
    out_f32[o] = vec4f(0.0, 0.0, 0.0, path);
    return;
  }
  let unjittered_uv = r.motion - select(vec2f(0.0), params.jitter_delta.xy, params.dims.w != 0u);
  let motion_px = unjittered_uv * vec2f(f32(dst_w), f32(dst_h));
  out_f32[o] = vec4f(motion_px, 1.0, path);
}
`;

const AOV_UINT_WGSL = /* wgsl */ `
struct Params {
  dst_width: u32,
  dst_height: u32,
  mode: u32, // 0 = raw u32 (instance_id), 1 = directional AO bitmask -> float32 bits
  pad0: u32,
}

@group(0) @binding(0) var src_tex: texture_2d<u32>;
@group(0) @binding(1) var<uniform> params: Params;
@group(0) @binding(2) var<storage, read_write> out_u32: array<u32>;

@compute @workgroup_size(8, 8, 1)
fn main(@builtin(global_invocation_id) gid: vec3u) {
  if (gid.x >= params.dst_width || gid.y >= params.dst_height) {
    return;
  }
  let src_dims = vec2i(textureDimensions(src_tex));
  let u = (f32(gid.x) + 0.5) / f32(params.dst_width);
  let v = (f32(gid.y) + 0.5) / f32(params.dst_height);
  let sc = clamp(vec2i(i32(floor(u * f32(src_dims.x))), i32(floor(v * f32(src_dims.y)))), vec2i(0), max(src_dims - vec2i(1), vec2i(0)));
  let v_u32 = textureLoad(src_tex, sc, 0).x;
  if (params.mode == 1u) {
    let vis = f32(countOneBits(v_u32)) * (1.0 / 32.0);
    out_u32[gid.y * params.dst_width + gid.x] = bitcast<u32>(vis);
  } else {
    out_u32[gid.y * params.dst_width + gid.x] = v_u32;
  }
}
`;

const PIXEL_PROBE_FULL_WGSL = /* wgsl */ `
${DEFERRED_CODEC_WGSL}
${SPARSE_CLOSURE_POOL_READ_WGSL}
${LINEAR_REC2020_TO_REC709_WGSL}

struct ProbeParams {
  px: u32,
  py: u32,
  width: u32,
  height: u32,
  flags: u32, // bit0=hasGbuf, bit1=hasRt3, bit2=hasLocalDirect, bit3=hasHalfGi, bit4=hasSssr, bit5=hasTaa, bit6=hasSunShadow, bit7=hasInstanceId
  pad0: u32,
  pad1: u32,
  pad2: u32,
}

@group(0) @binding(0) var depth_tex: texture_depth_2d;
@group(0) @binding(1) var vis_tex: texture_2d<u32>;
@group(0) @binding(2) var hdr_pre_tex: texture_2d<f32>;
@group(0) @binding(3) var hdr_post_tex: texture_2d<f32>;
@group(0) @binding(4) var rt0_tex: texture_2d<f32>;
@group(0) @binding(5) var rt1_tex: texture_2d<f32>;
@group(0) @binding(6) var rt2_tex: texture_2d<u32>;
@group(0) @binding(7) var<storage, read> deferred_closure_pool: array<vec4u>;
@group(0) @binding(8) var local_direct_tex: texture_2d<f32>;
@group(0) @binding(9) var gi_packed_tex: texture_2d<u32>;
@group(0) @binding(10) var sssr_tex: texture_2d<u32>;
@group(0) @binding(11) var sun_shadow_tex: texture_2d<f32>;
@group(0) @binding(12) var inst_tex: texture_2d<u32>;
@group(0) @binding(13) var<storage, read> exposure_buf: array<f32>;
@group(0) @binding(14) var<uniform> params: ProbeParams;
@group(0) @binding(15) var<storage, read_write> out_words: array<u32>;

fn scaled_coord(u: f32, v: f32, dims: vec2i) -> vec2i {
  return clamp(vec2i(i32(floor(u * f32(dims.x))), i32(floor(v * f32(dims.y)))), vec2i(0), max(dims - vec2i(1), vec2i(0)));
}

@compute @workgroup_size(1, 1, 1)
fn main() {
  let d_dims = vec2i(textureDimensions(depth_tex));
  let max_d = max(d_dims - vec2i(1), vec2i(0));
  let c = clamp(vec2i(i32(params.px), i32(params.py)), vec2i(0), max_d);
  let u = (f32(c.x) + 0.5) / f32(max(d_dims.x, 1));
  let v = (f32(c.y) + 0.5) / f32(max(d_dims.y, 1));

  // 0..2: depth center, right, down; 3..4: visKey
  out_words[0] = bitcast<u32>(textureLoad(depth_tex, c, 0));
  out_words[1] = bitcast<u32>(textureLoad(depth_tex, clamp(c + vec2i(1, 0), vec2i(0), max_d), 0));
  out_words[2] = bitcast<u32>(textureLoad(depth_tex, clamp(c + vec2i(0, 1), vec2i(0), max_d), 0));
  let vis = textureLoad(vis_tex, scaled_coord(u, v, vec2i(textureDimensions(vis_tex))), 0);
  out_words[3] = vis.x;
  out_words[4] = vis.y;

  // 5: preExposure
  let pre_exp = max(exposure_buf[0], 1.0e-20);
  out_words[5] = bitcast<u32>(pre_exp);

  // 6..9: pre-TAA physical Rec709 HDR RGBA
  let hp = textureLoad(hdr_pre_tex, scaled_coord(u, v, vec2i(textureDimensions(hdr_pre_tex))), 0);
  let hp_709 = eengine_linear_rec2020_to_rec709(hp.rgb) / pre_exp;
  out_words[6] = bitcast<u32>(hp_709.r);
  out_words[7] = bitcast<u32>(hp_709.g);
  out_words[8] = bitcast<u32>(hp_709.b);
  out_words[9] = bitcast<u32>(hp.a);

  // 10..13: post-TAA physical Rec709 HDR RGBA
  let ht = textureLoad(hdr_post_tex, scaled_coord(u, v, vec2i(textureDimensions(hdr_post_tex))), 0);
  let ht_709 = eengine_linear_rec2020_to_rec709(ht.rgb) / pre_exp;
  out_words[10] = bitcast<u32>(ht_709.r);
  out_words[11] = bitcast<u32>(ht_709.g);
  out_words[12] = bitcast<u32>(ht_709.b);
  out_words[13] = bitcast<u32>(ht.a);

  // 14..17: albedo.rgb + mat_occ
  let rt0 = textureLoad(rt0_tex, scaled_coord(u, v, vec2i(textureDimensions(rt0_tex))), 0);
  let albedo = rt0.rgb * rt0.rgb;
  out_words[14] = bitcast<u32>(albedo.r);
  out_words[15] = bitcast<u32>(albedo.g);
  out_words[16] = bitcast<u32>(albedo.b);
  out_words[17] = bitcast<u32>(rt0.a);

  // 18..21: f0.rgb + roughness
  let rt1 = textureLoad(rt1_tex, scaled_coord(u, v, vec2i(textureDimensions(rt1_tex))), 0);
  let f0 = rt1.rgb * rt1.rgb;
  out_words[18] = bitcast<u32>(f0.r);
  out_words[19] = bitcast<u32>(f0.g);
  out_words[20] = bitcast<u32>(f0.b);
  out_words[21] = bitcast<u32>(deferred_decode_roughness(rt1.a));

  // 22..24: shading normal, 25..27: geo normal, 28: rt2.y flags
  let rt2 = textureLoad(rt2_tex, scaled_coord(u, v, vec2i(textureDimensions(rt2_tex))), 0);
  let sn = deferred_oct_decode(unpack2x16snorm(rt2.x));
  let gn = deferred_unpack_oct8((rt2.y >> 8u) & 0xffffu);
  out_words[22] = bitcast<u32>(sn.x);
  out_words[23] = bitcast<u32>(sn.y);
  out_words[24] = bitcast<u32>(sn.z);
  out_words[25] = bitcast<u32>(gn.x);
  out_words[26] = bitcast<u32>(gn.y);
  out_words[27] = bitcast<u32>(gn.z);
  out_words[28] = rt2.y;

  // 29..31: emissive
  var em = vec3f(0.0);
  if ((params.flags & 2u) != 0u && (rt2.y & 64u) != 0u && closure_pool_active()) {
    let sc2 = scaled_coord(u, v, vec2i(textureDimensions(rt2_tex)));
    em = closure_slab1_emissive(closure_pool_load_slab1(vec2u(sc2)));
  }
  out_words[29] = bitcast<u32>(em.x);
  out_words[30] = bitcast<u32>(em.y);
  out_words[31] = bitcast<u32>(em.z);

  // 32..35: local_direct (stored pre-exposed in FP16; divide by pre_exp for physical cd/m^2)
  let ld = textureLoad(local_direct_tex, scaled_coord(u, v, vec2i(textureDimensions(local_direct_tex))), 0);
  let ld_phys = ld.rgb / pre_exp;
  out_words[32] = bitcast<u32>(ld_phys.r);
  out_words[33] = bitcast<u32>(ld_phys.g);
  out_words[34] = bitcast<u32>(ld_phys.b);
  out_words[35] = bitcast<u32>(ld.a);

  // 36..43: GI irradiance / gi_scale + gi_valid & GI spec / gi_scale + gi_sky (fused rgba32uint)
  let gi_scale = clamp(pre_exp, 1.0e-4, 1.0e4);
  let gp = textureLoad(gi_packed_tex, scaled_coord(u, v, vec2i(textureDimensions(gi_packed_tex))), 0);
  let gi_valid = select(0.0, 1.0, gp.w != 0u);
  let gi_rgb = select(vec3f(0.0), deferred_unpack_rgb9e5(gp.x) / gi_scale, gp.w != 0u);
  out_words[36] = bitcast<u32>(gi_rgb.r);
  out_words[37] = bitcast<u32>(gi_rgb.g);
  out_words[38] = bitcast<u32>(gi_rgb.b);
  out_words[39] = bitcast<u32>(gi_valid);

  let gs_rgb = select(vec3f(0.0), deferred_unpack_rgb9e5(gp.y) / gi_scale, gp.w != 0u);
  let gi_sky = select(0.0, unpack4x8unorm(gp.z).z, gp.w != 0u);
  out_words[40] = bitcast<u32>(gs_rgb.r);
  out_words[41] = bitcast<u32>(gs_rgb.g);
  out_words[42] = bitcast<u32>(gs_rgb.b);
  out_words[43] = bitcast<u32>(gi_sky);

  // 44..47: SSSR Rec709 / preExposure + confidence (M4 packed RGB9E5 r32uint, 0u = invalid)
  let sr_packed = textureLoad(sssr_tex, scaled_coord(u, v, vec2i(textureDimensions(sssr_tex))), 0).x;
  let sr_conf = select(0.0, 1.0, sr_packed != 0u);
  let sr_rgb = select(vec3f(0.0), deferred_unpack_rgb9e5(sr_packed), sr_packed != 0u);
  let sr_709 = eengine_linear_rec2020_to_rec709(sr_rgb) / pre_exp;
  out_words[44] = bitcast<u32>(sr_709.r);
  out_words[45] = bitcast<u32>(sr_709.g);
  out_words[46] = bitcast<u32>(sr_709.b);
  out_words[47] = bitcast<u32>(sr_conf);

  // 48: sun shadow mask, 49: instance_id
  let ss = textureLoad(sun_shadow_tex, scaled_coord(u, v, vec2i(textureDimensions(sun_shadow_tex))), 0);
  out_words[48] = bitcast<u32>(ss.r);
  let iid = textureLoad(inst_tex, scaled_coord(u, v, vec2i(textureDimensions(inst_tex))), 0);
  out_words[49] = iid.x;
}
`;

// ── IEEE-754 Float32 -> Float16 conversion + Base64 helpers ──────────────────

const F32_SCRATCH = new Float32Array(1);
const U32_SCRATCH = new Uint32Array(F32_SCRATCH.buffer);

function float32ToFloat16Bits(val: number): number {
  F32_SCRATCH[0] = val;
  const x = U32_SCRATCH[0]!;
  const sign = (x >>> 16) & 0x8000;
  let exp = ((x >>> 23) & 0xff) - 112;
  let mant = x & 0x007fffff;
  if (exp <= 0) {
    if (exp < -10) {
      return sign;
    }
    mant = (mant | 0x00800000) >>> (1 - exp);
    return sign | ((mant + 0x00001000) >>> 13);
  }
  if (exp === 143) {
    return mant === 0 ? sign | 0x7c00 : sign | 0x7e00;
  }
  if (exp > 30) {
    return sign | 0x7bff; // clamp finite overflow to max half 65504
  }
  const mag = (exp << 10) + ((mant + 0x00001000) >>> 13);
  return sign | (mag > 0x7bff ? 0x7bff : mag);
}

function float16BitsToFloat32(h: number): number {
  const s = h & 0x8000 ? -1 : 1;
  const e = (h >> 10) & 0x1f;
  const f = h & 0x3ff;
  if (e === 0) return s * f * 2 ** -24;
  if (e === 31) return f ? NaN : s * Infinity;
  return s * (1 + f / 1024) * 2 ** (e - 15);
}

function encodeFloat32AsFloat16Base64(data: Float32Array): string {
  const half = new Uint16Array(data.length);
  for (let i = 0; i < data.length; i++) {
    half[i] = float32ToFloat16Bits(data[i]!);
  }
  return bytesToBase64(new Uint8Array(half.buffer, half.byteOffset, half.byteLength));
}

function bytesToBase64(bytes: Uint8Array): string {
  const nativeToBase64 = (bytes as unknown as { toBase64?: () => string }).toBase64;
  if (typeof nativeToBase64 === "function") {
    return nativeToBase64.call(bytes);
  }
  const chunks: string[] = [];
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    chunks.push(String.fromCharCode(...bytes.subarray(i, Math.min(i + chunk, bytes.length))));
  }
  return btoa(chunks.join(""));
}

function roundNum(v: number, digits = 5): number {
  if (!Number.isFinite(v)) {
    return v;
  }
  const f = 10 ** digits;
  const r = Math.round(v * f) / f;
  return Object.is(r, -0) ? 0 : r;
}

function computeFloat4Stats(data: Float32Array, components = 4): EcpChannelStats {
  const pixelCount = Math.floor(data.length / 4);
  const min = [Infinity, Infinity, Infinity, Infinity];
  const max = [-Infinity, -Infinity, -Infinity, -Infinity];
  const sum = [0, 0, 0, 0];
  let validCount = 0;
  let nanCount = 0;
  let infCount = 0;
  let negCount = 0;

  // Subsample up to 65536 pixels for fast exact quantile estimation
  const stride = Math.max(1, Math.floor(pixelCount / 65536));
  const lumaSamples: number[] = [];

  for (let p = 0; p < pixelCount; p++) {
    const base = p * 4;
    const r = data[base]!;
    const g = data[base + 1]!;
    const b = data[base + 2]!;
    const a = data[base + 3]!;
    const hasNan = Number.isNaN(r) || Number.isNaN(g) || Number.isNaN(b) || Number.isNaN(a);
    if (hasNan) {
      nanCount++;
      continue;
    }
    const hasInf =
      !Number.isFinite(r) || !Number.isFinite(g) || !Number.isFinite(b) || !Number.isFinite(a);
    if (hasInf) {
      infCount++;
      continue;
    }
    if (r < 0 || g < 0 || b < 0) {
      negCount++;
    }
    validCount++;
    const vals = [r, g, b, a];
    for (let c = 0; c < components; c++) {
      const v = vals[c]!;
      if (v < min[c]!) min[c] = v;
      if (v > max[c]!) max[c] = v;
      sum[c] = sum[c]! + v;
    }
    if (p % stride === 0) {
      const luma = components >= 3 ? 0.2126 * r + 0.7152 * g + 0.0722 * b : r;
      lumaSamples.push(luma);
    }
  }
  lumaSamples.sort((a, b) => a - b);
  const pickQ = (q: number): number => {
    if (lumaSamples.length === 0) return 0;
    const idx = Math.min(lumaSamples.length - 1, Math.max(0, Math.floor(q * (lumaSamples.length - 1))));
    return roundNum(lumaSamples[idx]!, 6);
  };
  const denom = Math.max(1, validCount);
  return {
    count: pixelCount,
    validCount,
    nanCount,
    infCount,
    negCount,
    min: min.slice(0, components).map((v) => (Number.isFinite(v) ? roundNum(v, 6) : 0)),
    max: max.slice(0, components).map((v) => (Number.isFinite(v) ? roundNum(v, 6) : 0)),
    mean: sum.slice(0, components).map((v) => roundNum(v / denom, 6)),
    lumaP50: pickQ(0.5),
    lumaP95: pickQ(0.95),
    lumaP99: pickQ(0.99)
  };
}

function nextAnimationFrame(): Promise<void> {
  if (typeof requestAnimationFrame === "function") {
    return new Promise((resolve) => requestAnimationFrame(() => resolve()));
  }
  return new Promise((resolve) => setTimeout(resolve, 16));
}

// ── Stateful lazy ECP v2 GPU readback owner (0 B until first call) ───────────

interface LazyPipelines {
  readonly device: GPUDevice;
  readonly hdrLayout: GPUBindGroupLayout;
  readonly hdrPipeline: GPUComputePipeline;
  readonly hdrUintRgb9e5Layout: GPUBindGroupLayout;
  readonly hdrUintRgb9e5Pipeline: GPUComputePipeline;
  readonly gbufLayout: GPUBindGroupLayout;
  readonly gbufPipeline: GPUComputePipeline;
  readonly depthVelLayout: GPUBindGroupLayout;
  readonly depthVelPipeline: GPUComputePipeline;
  readonly uintLayout: GPUBindGroupLayout;
  readonly uintPipeline: GPUComputePipeline;
  readonly fullProbeLayout: GPUBindGroupLayout;
  readonly fullProbePipeline: GPUComputePipeline;
  readonly dummyFloatTex: GPUTexture;
  readonly dummyUintTex: GPUTexture;
  readonly dummyExposureBuf: GPUBuffer;
  readonly dummySeedViewBuf: GPUBuffer;
  readonly dummyStorageBuf: GPUBuffer;
}

export class EcpAuditReadback {
  private cache: LazyPipelines | null = null;
  private readonly sunProbePipelines = new Map<string, { device: GPUDevice; pipeline: GPUComputePipeline; layouts: GPUBindGroupLayout[] } | { device: GPUDevice; error: string }>();
  /**
   * One lighting-term channel (M0 / C0 / Card B): streams the env-gi pass's capture-only 60 B/px term buffer
   * in <=16 MiB row strips directly from WebGPU's mapped range (zero 124 MiB `ArrayBuffer.slice(0)` allocation in
   * COOP/COEP PartitionAlloc) and decodes one term's f16 triplet per pixel. a = 1 where attributed.
   */
  private async extractLightingTerm(
    device: GPUDevice,
    terms: Readonly<{ buffer: GPUBuffer; extBuffer?: GPUBuffer | null; width: number; height: number; frame: number }> | null | undefined,
    ch: EcpAovChannel,
    preExposure: number,
    includeBinary: boolean,
    forceFloat32: boolean
  ): Promise<EcpAovChannelResult> {
    if (!terms) {
      return {
        channel: ch,
        available: false,
        reason: "lighting terms not armed (visual.set_lighting_terms) or the deferred env-gi pass did not run on the last frame"
      };
    }
    const { width: w, height: h } = terms;
    const extSlot = LIGHTING_TERM_EXT_SLOT[ch];
    const useExt = extSlot !== undefined && terms.extBuffer !== null && terms.extBuffer !== undefined;
    if (extSlot !== undefined && !useExt && ch !== "term_sun_diff") {
      return {
        channel: ch,
        available: false,
        reason: `extended lighting terms buffer unavailable for ${ch}`
      };
    }
    const slot = useExt ? extSlot : LIGHTING_TERM_SLOT[ch]!;
    const grey = !useExt && ch === "term_sun_diff";
    const inv = 1.0 / Math.max(preExposure, 1e-20);
    const n = w * h;
    const out = new Float32Array(n * 4);
    const rowBytes = w * 60;
    const extRowBytes = w * 36;
    const stripRows = Math.max(1, Math.min(h, Math.floor((16 * 1024 * 1024) / Math.max(rowBytes, 60))));
    const maxStripBytes = stripRows * rowBytes;
    const read = device.createBuffer({
      label: "ECP2/lighting-terms-strip",
      size: maxStripBytes,
      usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST
    });
    const readExt = useExt
      ? device.createBuffer({
          label: "ECP2/lighting-terms-ext-strip",
          size: stripRows * extRowBytes,
          usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST
        })
      : null;
    try {
      for (let y0 = 0; y0 < h; y0 += stripRows) {
        const rows = Math.min(stripRows, h - y0);
        const stripBytes = rows * rowBytes;
        const srcOffset = y0 * rowBytes;
        const extStripBytes = rows * extRowBytes;
        const extSrcOffset = y0 * extRowBytes;
        const encoder = device.createCommandEncoder({ label: "ECP2/lighting-terms-copy" });
        encoder.copyBufferToBuffer(terms.buffer, srcOffset, read, 0, stripBytes);
        if (useExt && readExt !== null) {
          encoder.copyBufferToBuffer(terms.extBuffer!, extSrcOffset, readExt, 0, extStripBytes);
        }
        device.queue.submit([encoder.finish()]);
        await (useExt && readExt !== null
          ? Promise.all([read.mapAsync(GPUMapMode.READ, 0, stripBytes), readExt.mapAsync(GPUMapMode.READ, 0, extStripBytes)])
          : read.mapAsync(GPUMapMode.READ, 0, stripBytes));
        try {
          const words = new Uint32Array(read.getMappedRange(0, stripBytes));
          const extWords = useExt && readExt !== null ? new Uint32Array(readExt.getMappedRange(0, extStripBytes)) : null;
          const stripPixels = rows * w;
          const dstBasePixel = y0 * w;
          for (let lp = 0; lp < stripPixels; lp++) {
            const wBase = lp * 15;
            const halfAt = (j: number): number => {
              const word = words[wBase + (j >> 1)]!;
              return float16BitsToFloat32((j & 1) === 0 ? word & 0xffff : word >>> 16);
            };
            const o = (dstBasePixel + lp) * 4;
            if (useExt && extWords !== null) {
              const eBase = lp * 9;
              const extHalfAt = (j: number): number => {
                const word = extWords[eBase + (j >> 1)]!;
                return float16BitsToFloat32((j & 1) === 0 ? word & 0xffff : word >>> 16);
              };
              out[o] = extHalfAt(slot) * inv;
              out[o + 1] = extHalfAt(slot + 1) * inv;
              out[o + 2] = extHalfAt(slot + 2) * inv;
              out[o + 3] = halfAt(15);
            } else {
              const rVal = halfAt(slot) * inv;
              out[o] = rVal;
              // Legacy fallback: term_sun_diff is one half (luminance): replicate, never read past the 30-half record.
              out[o + 1] = grey ? rVal : halfAt(slot + 1) * inv;
              out[o + 2] = grey ? rVal : halfAt(slot + 2) * inv;
              out[o + 3] = halfAt(15);
            }
          }
        } finally {
          read.unmap();
          readExt?.unmap();
        }
      }
    } finally {
      read.destroy();
      readExt?.destroy();
    }
    const dtype = forceFloat32 ? "float32" : "float16";
    return {
      channel: ch,
      available: true,
      width: w,
      height: h,
      components: 4,
      dtype,
      colorSpace: "linear-rec709-cdm2",
      preExposure: roundNum(preExposure, 6),
      stats: computeFloat4Stats(out, 3),
      ...(includeBinary
        ? {
            dataBase64:
              dtype === "float32" ? bytesToBase64(new Uint8Array(out.buffer)) : encodeFloat32AsFloat16Base64(out)
          }
        : {})
    };
  }

  private async extractMultiDomainTerm(
    device: GPUDevice,
    terms: Readonly<{
      mediaBuffer: GPUBuffer;
      transmissionBuffer: GPUBuffer;
      width: number;
      height: number;
      frame: number;
    }> | null | undefined,
    ch: "term_media" | "term_transmission",
    preExposure: number,
    includeBinary: boolean,
    forceFloat32: boolean
  ): Promise<EcpAovChannelResult> {
    if (!terms) {
      return {
        channel: ch,
        available: false,
        reason: "multi-domain lighting terms not armed (visual.set_lighting_terms) or EnvironmentResolvePass did not run"
      };
    }
    const { width: w, height: h } = terms;
    const srcBuf = ch === "term_media" ? terms.mediaBuffer : terms.transmissionBuffer;
    const n = w * h;
    const out = new Float32Array(n * 4);
    const totalBytes = n * 8;
    const read = device.createBuffer({
      label: `ECP2/${ch}-read`,
      size: totalBytes,
      usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST
    });
    try {
      const encoder = device.createCommandEncoder({ label: `ECP2/${ch}-copy` });
      encoder.copyBufferToBuffer(srcBuf, 0, read, 0, totalBytes);
      device.queue.submit([encoder.finish()]);
      await read.mapAsync(GPUMapMode.READ, 0, totalBytes);
      try {
        const words = new Uint32Array(read.getMappedRange(0, totalBytes));
        for (let p = 0; p < n; p++) {
          const w0 = words[p * 2]!;
          const w1 = words[p * 2 + 1]!;
          const o = p * 4;
          out[o] = float16BitsToFloat32(w0 & 0xffff);
          out[o + 1] = float16BitsToFloat32(w0 >>> 16);
          out[o + 2] = float16BitsToFloat32(w1 & 0xffff);
          out[o + 3] = float16BitsToFloat32(w1 >>> 16);
        }
      } finally {
        read.unmap();
      }
    } finally {
      read.destroy();
    }
    const dtype = forceFloat32 ? "float32" : "float16";
    return {
      channel: ch,
      available: true,
      width: w,
      height: h,
      components: 4,
      dtype,
      colorSpace: "linear-rec709-cdm2",
      preExposure: roundNum(preExposure, 6),
      stats: computeFloat4Stats(out, 3),
      ...(includeBinary
        ? {
            dataBase64:
              dtype === "float32" ? bytesToBase64(new Uint8Array(out.buffer)) : encodeFloat32AsFloat16Base64(out)
          }
        : {})
    };
  }

  /**
   * Re-evaluates the last frame's sun-shadow pass as a visibility decomposition (see
   * opaqueDeferredSunShadowProbeWgsl). Reads only resources the production pass bound; writes one storage
   * buffer owned by this call. Full internal resolution; no frame is rendered.
   */
  private async captureSunShadowProbe(
    device: GPUDevice,
    inputs: Readonly<SunShadowProbeInputs> | undefined,
    surfaceWidth: number,
    surfaceHeight: number,
    includeBinary: boolean
  ): Promise<EcpAovChannelResult> {
    const ch = "sun_shadow_probe" as const;
    if (!inputs || !inputs.active || !inputs.settings || !inputs.rt2View || !inputs.depthView) {
      return { channel: ch, available: false, reason: "sun-shadow pass did not run on the last frame" };
    }
    if (inputs.width !== surfaceWidth || inputs.height !== surfaceHeight) {
      return { channel: ch, available: false, reason: `sun-shadow inputs ${inputs.width}x${inputs.height} are stale for surface ${surfaceWidth}x${surfaceHeight}` };
    }
    const key = inputs.vsmFilter;
    let entry = this.sunProbePipelines.get(key);
    if (!entry || entry.device !== device) {
      const COMPUTE_STAGE = GPUShaderStage.COMPUTE;
      const uniform = (binding: number): GPUBindGroupLayoutEntry => ({ binding, visibility: COMPUTE_STAGE, buffer: { type: "uniform" } });
      const texture = (binding: number, sampleType: GPUTextureSampleType): GPUBindGroupLayoutEntry => ({ binding, visibility: COMPUTE_STAGE, texture: { sampleType } });
      const g1Bindings = new Set(inputs.lightingEntries.map((e) => e.binding));
      const g1: GPUBindGroupLayoutEntry[] = [
        { binding: 2, visibility: COMPUTE_STAGE, buffer: { type: "read-only-storage" } },
        uniform(4),
        uniform(8),
        uniform(9),
        texture(10, "depth"),
        uniform(12),
        ...[...g1Bindings].filter((b) => ![2, 4, 8, 9, 10, 12, 16].includes(b)).map((b) => texture(b, "unfilterable-float")),
        { binding: 16, visibility: COMPUTE_STAGE, sampler: { type: "non-filtering" } }
      ];
      const layouts = [
        device.createBindGroupLayout({
          label: "ECP2/sun-probe-g0",
          entries: [
            uniform(0),
            texture(1, "uint"),
            texture(2, "depth"),
            { binding: 3, visibility: COMPUTE_STAGE, buffer: { type: "storage" } }
          ]
        }),
        device.createBindGroupLayout({ label: "ECP2/sun-probe-g1", entries: g1 })
      ];
      device.pushErrorScope("validation");
      let pipeline: GPUComputePipeline | null = null;
      let failure: string | null = null;
      try {
        const module = device.createShaderModule({ label: "ECP2/sun-shadow-probe", code: opaqueDeferredSunShadowProbeWgsl(inputs.vsmFilter) });
        pipeline = await device.createComputePipelineAsync({
          label: "ECP2/sun-shadow-probe",
          layout: device.createPipelineLayout({ bindGroupLayouts: layouts }),
          compute: { module, entryPoint: "main" }
        });
      } catch (error) {
        failure = error instanceof Error ? error.message : String(error);
      }
      const scoped = await device.popErrorScope();
      if (scoped) failure = failure ?? scoped.message;
      entry = failure || !pipeline ? { device, error: failure ?? "pipeline creation failed" } : { device, pipeline, layouts };
      this.sunProbePipelines.set(key, entry);
    }
    if ("error" in entry) {
      return { channel: ch, available: false, reason: `sun-shadow probe compile failed: ${entry.error.slice(0, 600)}` };
    }
    const w = inputs.width, h = inputs.height;
    const byteLength = w * h * 16;
    const outBuf = device.createBuffer({ label: "ECP2/sun-probe-out", size: byteLength, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC });
    const staging = device.createBuffer({ label: "ECP2/sun-probe-staging", size: byteLength, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
    try {
      device.pushErrorScope("validation");
      const g0 = device.createBindGroup({
        label: "ECP2/sun-probe-g0",
        layout: entry.layouts[0]!,
        entries: [
          { binding: 0, resource: { buffer: inputs.settings } },
          { binding: 1, resource: inputs.rt2View },
          { binding: 2, resource: inputs.depthView },
          { binding: 3, resource: { buffer: outBuf } }
        ]
      });
      const g1 = device.createBindGroup({ label: "ECP2/sun-probe-g1", layout: entry.layouts[1]!, entries: [...inputs.lightingEntries] });
      const encoder = device.createCommandEncoder({ label: "ECP2/sun-probe" });
      const pass = encoder.beginComputePass({ label: "ECP2/sun-probe-pass" });
      pass.setPipeline(entry.pipeline);
      pass.setBindGroup(0, g0);
      pass.setBindGroup(1, g1);
      pass.dispatchWorkgroups(Math.ceil(w / 8), Math.ceil(h / 8), 1);
      pass.end();
      encoder.copyBufferToBuffer(outBuf, 0, staging, 0, byteLength);
      device.queue.submit([encoder.finish()]);
      const bindError = await device.popErrorScope();
      if (bindError) {
        return { channel: ch, available: false, reason: `sun-shadow probe bind/dispatch rejected: ${bindError.message.slice(0, 600)}` };
      }
      await staging.mapAsync(GPUMapMode.READ, 0, byteLength);
      const raw = staging.getMappedRange(0, byteLength).slice(0);
      staging.unmap();
      const words = new Uint32Array(raw);
      const statusCounts = new Array<number>(8).fill(0);
      for (let i = 3; i < words.length; i += 4) statusCounts[words[i]! & 0xf]!++;
      return {
        channel: ch,
        available: true,
        width: w,
        height: h,
        components: 4,
        dtype: "uint32",
        colorSpace: "sun-shadow-probe-v1",
        probe: { vsmFilter: inputs.vsmFilter, statusCounts },
        ...(includeBinary ? { dataBase64: bytesToBase64(new Uint8Array(raw)) } : {})
      };
    } finally {
      outBuf.destroy();
      staging.destroy();
    }
  }

  private ensurePipelines(device: GPUDevice): LazyPipelines {
    if (this.cache !== null && this.cache.device === device) {
      return this.cache;
    }

    const hdrLayout = device.createBindGroupLayout({
      label: "ECP2/aov-hdr-layout",
      entries: [
        { binding: 0, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "unfilterable-float" } },
        { binding: 1, visibility: GPUShaderStage.COMPUTE, buffer: { type: "read-only-storage" } },
        { binding: 2, visibility: GPUShaderStage.COMPUTE, buffer: { type: "uniform" } },
        { binding: 3, visibility: GPUShaderStage.COMPUTE, buffer: { type: "storage" } }
      ]
    });
    const hdrPipeline = device.createComputePipeline({
      label: "ECP2/aov-hdr-pipeline",
      layout: device.createPipelineLayout({ bindGroupLayouts: [hdrLayout] }),
      compute: {
        module: device.createShaderModule({ label: "ECP2/aov-hdr-wgsl", code: AOV_HDR_REC709_WGSL }),
        entryPoint: "main"
      }
    });

    const hdrUintRgb9e5Layout = device.createBindGroupLayout({
      label: "ECP2/aov-hdr-uint-rgb9e5-layout",
      entries: [
        { binding: 0, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "uint" } },
        { binding: 1, visibility: GPUShaderStage.COMPUTE, buffer: { type: "read-only-storage" } },
        { binding: 2, visibility: GPUShaderStage.COMPUTE, buffer: { type: "uniform" } },
        { binding: 3, visibility: GPUShaderStage.COMPUTE, buffer: { type: "storage" } }
      ]
    });
    const hdrUintRgb9e5Pipeline = device.createComputePipeline({
      label: "ECP2/aov-hdr-uint-rgb9e5-pipeline",
      layout: device.createPipelineLayout({ bindGroupLayouts: [hdrUintRgb9e5Layout] }),
      compute: {
        module: device.createShaderModule({ label: "ECP2/aov-hdr-uint-rgb9e5-wgsl", code: AOV_HDR_UINT_RGB9E5_WGSL }),
        entryPoint: "main"
      }
    });

    const gbufLayout = device.createBindGroupLayout({
      label: "ECP2/aov-gbuf-layout",
      entries: [
        { binding: 0, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "unfilterable-float" } },
        { binding: 1, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "unfilterable-float" } },
        { binding: 2, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "uint" } },
        { binding: 3, visibility: GPUShaderStage.COMPUTE, buffer: { type: "read-only-storage" } },
        { binding: 4, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "uint" } },
        { binding: 5, visibility: GPUShaderStage.COMPUTE, buffer: { type: "uniform" } },
        { binding: 6, visibility: GPUShaderStage.COMPUTE, buffer: { type: "storage" } },
        { binding: 7, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "uint" } }
      ]
    });
    const gbufPipeline = device.createComputePipeline({
      label: "ECP2/aov-gbuf-pipeline",
      layout: device.createPipelineLayout({ bindGroupLayouts: [gbufLayout] }),
      compute: {
        module: device.createShaderModule({ label: "ECP2/aov-gbuf-wgsl", code: AOV_GBUF_WGSL }),
        entryPoint: "main"
      }
    });

    const depthVelLayout = device.createBindGroupLayout({
      label: "ECP2/aov-depth-vel-layout",
      entries: [
        { binding: 0, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "depth" } },
        { binding: 1, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "uint" } },
        { binding: 2, visibility: GPUShaderStage.COMPUTE, buffer: { type: "uniform" } },
        { binding: 3, visibility: GPUShaderStage.COMPUTE, buffer: { type: "uniform" } },
        { binding: 4, visibility: GPUShaderStage.COMPUTE, buffer: { type: "storage" } },
        { binding: 5, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "uint" } },
        { binding: 6, visibility: GPUShaderStage.COMPUTE, buffer: { type: "read-only-storage" } },
        { binding: 7, visibility: GPUShaderStage.COMPUTE, buffer: { type: "read-only-storage" } }
      ]
    });
    const depthVelPipeline = device.createComputePipeline({
      label: "ECP2/aov-depth-vel-pipeline",
      layout: device.createPipelineLayout({ bindGroupLayouts: [depthVelLayout] }),
      compute: {
        module: device.createShaderModule({ label: "ECP2/aov-depth-vel-wgsl", code: AOV_DEPTH_VEL_WGSL }),
        entryPoint: "main"
      }
    });

    const uintLayout = device.createBindGroupLayout({
      label: "ECP2/aov-uint-layout",
      entries: [
        { binding: 0, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "uint" } },
        { binding: 1, visibility: GPUShaderStage.COMPUTE, buffer: { type: "uniform" } },
        { binding: 2, visibility: GPUShaderStage.COMPUTE, buffer: { type: "storage" } }
      ]
    });
    const uintPipeline = device.createComputePipeline({
      label: "ECP2/aov-uint-pipeline",
      layout: device.createPipelineLayout({ bindGroupLayouts: [uintLayout] }),
      compute: {
        module: device.createShaderModule({ label: "ECP2/aov-uint-wgsl", code: AOV_UINT_WGSL }),
        entryPoint: "main"
      }
    });

    const fullProbeLayout = device.createBindGroupLayout({
      label: "ECP2/pixel-probe-full-layout",
      entries: [
        { binding: 0, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "depth" } },
        { binding: 1, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "uint" } },
        { binding: 2, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "unfilterable-float" } },
        { binding: 3, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "unfilterable-float" } },
        { binding: 4, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "unfilterable-float" } },
        { binding: 5, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "unfilterable-float" } },
        { binding: 6, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "uint" } },
        { binding: 7, visibility: GPUShaderStage.COMPUTE, buffer: { type: "read-only-storage" } },
        { binding: 8, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "unfilterable-float" } },
        { binding: 9, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "uint" } },
        { binding: 10, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "uint" } },
        { binding: 11, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "unfilterable-float" } },
        { binding: 12, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "uint" } },
        { binding: 13, visibility: GPUShaderStage.COMPUTE, buffer: { type: "read-only-storage" } },
        { binding: 14, visibility: GPUShaderStage.COMPUTE, buffer: { type: "uniform" } },
        { binding: 15, visibility: GPUShaderStage.COMPUTE, buffer: { type: "storage" } }
      ]
    });
    const fullProbePipeline = device.createComputePipeline({
      label: "ECP2/pixel-probe-full-pipeline",
      layout: device.createPipelineLayout({ bindGroupLayouts: [fullProbeLayout] }),
      compute: {
        module: device.createShaderModule({ label: "ECP2/pixel-probe-full-wgsl", code: PIXEL_PROBE_FULL_WGSL }),
        entryPoint: "main"
      }
    });

    const dummyFloatTex = device.createTexture({
      label: "ECP2/dummy-float",
      size: [1, 1],
      format: "rgba16float",
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST
    });
    const dummyUintTex = device.createTexture({
      label: "ECP2/dummy-uint",
      size: [1, 1],
      format: "rgba32uint",
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST
    });
    const dummyExposureBuf = device.createBuffer({
      label: "ECP2/dummy-exposure",
      size: 32,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST
    });
    device.queue.writeBuffer(dummyExposureBuf, 0, new Float32Array([1.0, 0.18, 0.18, 0, 0, 0, 0, 0]));
    const dummySeedViewBuf = device.createBuffer({
      label: "ECP2/dummy-seed-view",
      size: 512,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
    });
    // Read-only storage stand-ins for instance revisions / source instance records (one zero record each).
    const dummyStorageBuf = device.createBuffer({
      label: "ECP2/dummy-storage",
      size: Math.max(16, GPU_INSTANCE_RECORD_STRIDE),
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST
    });

    this.cache = {
      device,
      hdrLayout,
      hdrPipeline,
      hdrUintRgb9e5Layout,
      hdrUintRgb9e5Pipeline,
      gbufLayout,
      gbufPipeline,
      depthVelLayout,
      depthVelPipeline,
      uintLayout,
      uintPipeline,
      fullProbeLayout,
      fullProbePipeline,
      dummyFloatTex,
      dummyUintTex,
      dummyExposureBuf,
      dummySeedViewBuf,
      dummyStorageBuf
    };
    return this.cache;
  }

  private async readCurrentPreExposure(renderer: Renderer): Promise<number> {
    try {
      const diag = await renderer.readExposureDiagnostics();
      if (Number.isFinite(diag.exposure) && diag.exposure > 1e-20) {
        return diag.exposure;
      }
    } catch {
      // Fall back to 1.0 when exposure diagnostics are unavailable.
    }
    return 1.0;
  }

  private resolveTargetSize(
    srcWidth: number,
    srcHeight: number,
    maxWidth?: number
  ): readonly [number, number] {
    if (typeof maxWidth === "number" && Number.isFinite(maxWidth) && maxWidth > 0 && srcWidth > maxWidth) {
      const scale = maxWidth / srcWidth;
      return [Math.max(1, Math.round(maxWidth)), Math.max(1, Math.round(srcHeight * scale))];
    }
    return [srcWidth, srcHeight];
  }

  private vbaoDiagPipeline: GPUComputePipeline | null = null;
  private vbaoDiagDevice: GPUDevice | null = null;

  private async captureOneShotAoTexture(
    renderer: Renderer,
    camera: PerspectiveCamera
  ): Promise<{ texture: GPUTexture; directional: boolean } | null> {
    const audit = renderer.inspectAuditProducts();
    if (!audit || !audit.aoSettings.enabled || audit.aoSettings.strength <= 0) {
      return null;
    }
    const device = renderer.device;
    const pipes = this.ensurePipelines(device);
    if (this.vbaoDiagPipeline === null || this.vbaoDiagDevice !== device) {
      this.vbaoDiagPipeline = device.createComputePipeline({
        label: "ECP2/cold-inline-vbao-diagnostic",
        layout: "auto",
        compute: {
          module: device.createShaderModule({ code: inlineVbaoDiagnosticWgsl() }),
          entryPoint: "inline_vbao_diagnostic"
        }
      });
      this.vbaoDiagDevice = device;
    }
    const w = audit.surface.width;
    const h = audit.surface.height;
    const dst = device.createTexture({
      label: "ECP2/one-shot-vbao",
      size: [w, h],
      format: "rgba16float",
      usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING
    });
    const uboBytes = 128; // mat4x4f (64) + 3*vec4f (48) + vec4u (16)
    const ubo = device.createBuffer({
      label: "ECP2/one-shot-vbao-ubo",
      size: uboBytes,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
    });
    camera.update();
    const proj = audit.jitteredProjectionMatrix ?? camera.projectionMatrix;
    const aoMode = audit.aoSettings.mode;
    const revertVbao = captureAmortizationOff("revert.m3-vbao-fixes");
    const aoProfile = AO_PROFILES[aoMode];
    const packed = packInlineVbaoParams({
      width: w,
      height: h,
      projection: proj,
      radiusMeters: audit.aoSettings.radiusMeters,
      metersPerWorldUnit: audit.aoSettings.metersPerWorldUnit,
      strength: audit.aoSettings.strength,
      finalValuePower: audit.aoSettings.finalValuePower,
      noiseIndex: audit.frameIndex & 63,
      giActive: audit.giActive,
      mode: aoMode,
      revertVbaoFixes: revertVbao
    });
    const raw = new ArrayBuffer(uboBytes);
    const f32 = new Float32Array(raw);
    const u32 = new Uint32Array(raw);
    for (let i = 0; i < 16; i++) f32[i] = Number(camera.viewMatrix[i] ?? 0);
    f32.set(packed, 16);
    u32[28] = w;
    u32[29] = h;
    u32[30] =
      (audit.surface.deferredGbuf !== null ? 1 : 0) |
      ((revertVbao ? INLINE_VBAO_SLICES : aoProfile.slices) << 8) |
      ((revertVbao ? INLINE_VBAO_STEPS_PER_SIDE : aoProfile.steps) << 16) |
      ((revertVbao ? 1 : 0) << 24);
    f32[31] = 0.25;
    device.queue.writeBuffer(ubo, 0, raw);

    const pyrTex = audit.surface.depthPyramid ?? pipes.dummyFloatTex;
    const rt2Tex = audit.surface.deferredGbuf?.rt2 ?? pipes.dummyUintTex;
    const bg = device.createBindGroup({
      layout: this.vbaoDiagPipeline.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: audit.surface.depth.createView() },
        { binding: 1, resource: pyrTex.createView() },
        { binding: 2, resource: rt2Tex.createView() },
        { binding: 3, resource: { buffer: ubo } },
        { binding: 4, resource: dst.createView() }
      ]
    });
    const encoder = device.createCommandEncoder({ label: "ECP2/one-shot-vbao" });
    const pass = encoder.beginComputePass({ label: "ECP2/one-shot-vbao" });
    pass.setPipeline(this.vbaoDiagPipeline);
    pass.setBindGroup(0, bg);
    pass.dispatchWorkgroups(Math.ceil(w / 8), Math.ceil(h / 8));
    pass.end();
    device.queue.submit([encoder.finish()]);
    await device.queue.onSubmittedWorkDone();
    ubo.destroy();
    return { texture: dst, directional: false };
  }

  private async runComputeReadback(
    device: GPUDevice,
    pipeline: GPUComputePipeline,
    bindGroup: GPUBindGroup,
    outBuf: GPUBuffer,
    byteLength: number,
    width: number,
    height: number
  ): Promise<ArrayBuffer> {
    const staging = device.createBuffer({
      label: "ECP2/readback-staging",
      size: byteLength,
      usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ
    });
    try {
      const encoder = device.createCommandEncoder({ label: "ECP2/aov-readback" });
      const pass = encoder.beginComputePass({ label: "ECP2/aov-readback-pass" });
      pass.setPipeline(pipeline);
      pass.setBindGroup(0, bindGroup);
      pass.dispatchWorkgroups(Math.ceil(width / 8), Math.ceil(height / 8), 1);
      pass.end();
      encoder.copyBufferToBuffer(outBuf, 0, staging, 0, byteLength);
      device.queue.submit([encoder.finish()]);
      await staging.mapAsync(GPUMapMode.READ, 0, byteLength);
      const copy = staging.getMappedRange(0, byteLength).slice(0);
      staging.unmap();
      return copy;
    } finally {
      staging.destroy();
    }
  }

  async captureAovChannels(
    renderer: Renderer,
    camera: PerspectiveCamera,
    args: Record<string, unknown>
  ): Promise<Record<string, unknown>> {
    const requestedRaw = Array.isArray(args.channels)
      ? args.channels.map(String)
      : typeof args.channel === "string"
        ? [args.channel]
        : [
            "linear_hdr",
            "albedo",
            "normal",
            "roughness_metallic",
            "indirect_diffuse",
            "indirect_specular",
            "ao",
            "depth_linear"
          ];
    const requested = requestedRaw.filter((c): c is EcpAovChannel =>
      (ECP_AOV_CHANNELS as readonly string[]).includes(c)
    );
    if (requested.length === 0) {
      throw new Error(`No valid AOV channels requested. Supported: ${ECP_AOV_CHANNELS.join(", ")}`);
    }
    const maxWidth =
      typeof args.maxWidth === "number" && Number.isFinite(args.maxWidth) && args.maxWidth > 0
        ? Math.floor(args.maxWidth)
        : undefined;
    const includeBinary = args.includeBinary !== false;
    const forceFloat32 = args.float32 === true;

    const device = renderer.device;
    const pipes = this.ensurePipelines(device);

    // If sun_shadow is requested and the unaliased audit snapshot hasn't been captured yet, arm it and
    // wait for a live frame so OpaqueDeferredLightingPass copies SunShadowMask before FrameGraph aliases the transient texture.
    const wantsSunShadow = requested.includes("sun_shadow");
    const preAudit = wantsSunShadow ? renderer.inspectAuditProducts() : null;
    if (wantsSunShadow && preAudit && !preAudit.surface.deferredLightingAudit.sunShadowMaskUnaliased && !sunShadowAuditCaptureArmed()) {
      setSunShadowAuditCapture(true);
      if (typeof globalThis.requestAnimationFrame === "function") {
        await new Promise<void>((resolve) => {
          globalThis.requestAnimationFrame(() => globalThis.requestAnimationFrame(() => resolve()));
        });
      }
    }

    // If AO is requested, capture one fresh frame first so AO & all other channels stay frame-aligned.
    let aoShot: { texture: GPUTexture; directional: boolean } | null = null;
    if (requested.includes("ao")) {
      await device.queue.onSubmittedWorkDone();
      aoShot = await this.captureOneShotAoTexture(renderer, camera);
    } else {
      await device.queue.onSubmittedWorkDone();
    }

    const audit = renderer.inspectAuditProducts();
    if (!audit) {
      aoShot?.texture.destroy();
      throw new Error("ECP2: No prepared audit products yet (render at least one frame first)");
    }

    const preExposure = await this.readCurrentPreExposure(renderer);
    const expBuf = audit.exposureBuffer ?? pipes.dummyExposureBuf;
    const results: Record<string, EcpAovChannelResult> = {};

    camera.update();
    const invVP = new Float32Array(16);
    if (audit.jitteredProjectionMatrix) {
      const jitteredVP = new Float32Array(16);
      mat4Multiply(jitteredVP, audit.jitteredProjectionMatrix, camera.viewMatrix);
      mat4Invert(invVP, jitteredVP);
    } else {
      mat4Invert(invVP, camera.viewProjectionMatrix);
    }

    try {
      for (const ch of requested) {
        results[ch] = await this.extractSingleChannel(
          device,
          pipes,
          audit,
          camera,
          invVP,
          expBuf,
          preExposure,
          aoShot,
          ch,
          maxWidth,
          includeBinary,
          forceFloat32
        );
      }
    } finally {
      aoShot?.texture.destroy();
    }

    if (renderer.inspectAuditProducts()?.frameIndex !== audit.frameIndex) throw new Error("AOV view changed during readback");
    return {
      protocol: "ecp-aov-v2",
      viewFrame: audit.frameIndex,
      taaFrame: audit.seed.jitterDelta?.frameIndex ?? null,
      lightingSerial: audit.surface.deferredLightingAudit.lightingTerms?.frame ?? null,
      mediumSerial: audit.multiDomainTerms?.frame ?? null,
      frameCount: renderer.frame_count,
      internalResolution: [audit.internalWidth, audit.internalHeight],
      outputResolution: [audit.outputWidth, audit.outputHeight],
      preExposure: roundNum(preExposure, 6),
      displayExposure: roundNum(renderer.displayExposure, 6),
      camera: {
        position: [
          roundNum(camera.position.x, 5),
          roundNum(camera.position.y, 5),
          roundNum(camera.position.z, 5)
        ],
        fovDegrees: roundNum((camera.fovRadians * 180) / Math.PI, 4),
        near: camera.near,
        far: camera.far,
        viewMatrix: [...camera.viewMatrix],
        projectionMatrix: [...camera.projectionMatrix],
        jitteredProjectionMatrix: audit.jitteredProjectionMatrix
          ? [...audit.jitteredProjectionMatrix]
          : undefined
      },
      channels: results
    };
  }

  private async extractSingleChannel(
    device: GPUDevice,
    pipes: LazyPipelines,
    audit: NonNullable<ReturnType<Renderer["inspectAuditProducts"]>>,
    camera: PerspectiveCamera,
    invVP: Float32Array,
    expBuf: GPUBuffer,
    preExposure: number,
    aoShot: { texture: GPUTexture; directional: boolean } | null,
    ch: EcpAovChannel,
    maxWidth: number | undefined,
    includeBinary: boolean,
    forceFloat32: boolean
  ): Promise<EcpAovChannelResult> {
    const surface = audit.surface;
    const gbuf = surface.deferredGbuf;
    const halfGi = surface.deferredLightingAudit;

    const runHdrLike = async (
      srcTex: GPUTexture | null,
      mode: number,
      colorSpace: string,
      components: number,
      useF32: boolean,
      missingReason: string
    ): Promise<EcpAovChannelResult> => {
      if (!srcTex) {
        return { channel: ch, available: false, reason: missingReason };
      }
      const [w, h] = this.resolveTargetSize(srcTex.width, srcTex.height, maxWidth);
      const byteLength = w * h * 16;
      const paramBuf = device.createBuffer({
        label: `ECP2/params-${ch}`,
        size: 16,
        usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
      });
      const outBuf = device.createBuffer({
        label: `ECP2/out-${ch}`,
        size: byteLength,
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC
      });
      try {
        device.queue.writeBuffer(paramBuf, 0, new Uint32Array([w, h, mode, 0]));
        const bg = device.createBindGroup({
          label: `ECP2/bg-${ch}`,
          layout: pipes.hdrLayout,
          entries: [
            { binding: 0, resource: srcTex.createView() },
            { binding: 1, resource: { buffer: expBuf } },
            { binding: 2, resource: { buffer: paramBuf } },
            { binding: 3, resource: { buffer: outBuf } }
          ]
        });
        const raw = await this.runComputeReadback(device, pipes.hdrPipeline, bg, outBuf, byteLength, w, h);
        const f32 = new Float32Array(raw);
        const stats = computeFloat4Stats(f32, components);
        const dtype = useF32 || forceFloat32 ? "float32" : "float16";
        return {
          channel: ch,
          available: true,
          width: w,
          height: h,
          components: 4,
          dtype,
          colorSpace,
          preExposure: roundNum(preExposure, 6),
          stats,
          ...(includeBinary
            ? {
                dataBase64:
                  dtype === "float32"
                    ? bytesToBase64(new Uint8Array(raw))
                    : encodeFloat32AsFloat16Base64(f32)
              }
            : {})
        };
      } finally {
        paramBuf.destroy();
        outBuf.destroy();
      }
    };

    const runUintRgb9e5HdrLike = async (
      srcTex: GPUTexture | null,
      colorSpace: string,
      components: number,
      useF32: boolean,
      missingReason: string,
      mode = 0
    ): Promise<EcpAovChannelResult> => {
      if (!srcTex) {
        return { channel: ch, available: false, reason: missingReason };
      }
      const [w, h] = this.resolveTargetSize(srcTex.width, srcTex.height, maxWidth);
      const byteLength = w * h * 16;
      const paramBuf = device.createBuffer({
        label: `ECP2/params-${ch}`,
        size: 16,
        usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
      });
      const outBuf = device.createBuffer({
        label: `ECP2/out-${ch}`,
        size: byteLength,
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC
      });
      try {
        device.queue.writeBuffer(paramBuf, 0, new Uint32Array([w, h, mode, 0]));
        const bg = device.createBindGroup({
          label: `ECP2/bg-${ch}`,
          layout: pipes.hdrUintRgb9e5Layout,
          entries: [
            { binding: 0, resource: srcTex.createView() },
            { binding: 1, resource: { buffer: expBuf } },
            { binding: 2, resource: { buffer: paramBuf } },
            { binding: 3, resource: { buffer: outBuf } }
          ]
        });
        const raw = await this.runComputeReadback(device, pipes.hdrUintRgb9e5Pipeline, bg, outBuf, byteLength, w, h);
        const f32 = new Float32Array(raw);
        const stats = computeFloat4Stats(f32, components);
        const dtype = useF32 || forceFloat32 ? "float32" : "float16";
        return {
          channel: ch,
          available: true,
          width: w,
          height: h,
          components: 4,
          dtype,
          colorSpace,
          preExposure: roundNum(preExposure, 6),
          stats,
          ...(includeBinary
            ? {
                dataBase64:
                  dtype === "float32"
                    ? bytesToBase64(new Uint8Array(raw))
                    : encodeFloat32AsFloat16Base64(f32)
              }
            : {})
        };
      } finally {
        paramBuf.destroy();
        outBuf.destroy();
      }
    };

    const runGbufLike = async (
      mode: number,
      colorSpace: string,
      requireGi: boolean
    ): Promise<EcpAovChannelResult> => {
      if (!gbuf) {
        return { channel: ch, available: false, reason: "Deferred GBuffer is inactive on this frame" };
      }
      if (requireGi && !halfGi.halfGiPacked) {
        return { channel: ch, available: false, reason: "Half-res GI product is inactive" };
      }
      const [w, h] = this.resolveTargetSize(gbuf.rt0.width, gbuf.rt0.height, maxWidth);
      const byteLength = w * h * 16;
      const paramBuf = device.createBuffer({
        label: `ECP2/gbuf-params-${ch}`,
        size: 32,
        usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
      });
      const outBuf = device.createBuffer({
        label: `ECP2/gbuf-out-${ch}`,
        size: byteLength,
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC
      });
      try {
        const pBuf = new ArrayBuffer(32);
        const pU32 = new Uint32Array(pBuf);
        const pF32 = new Float32Array(pBuf);
        const hasGi = Boolean(halfGi.halfGiPacked);
        const hasSssr = Boolean(audit.sssr?.radiance);
        pU32[0] = w;
        pU32[1] = h;
        pU32[2] = mode;
        pU32[3] = (hasGi ? 1 : 0) | (hasSssr ? 2 : 0);
        pF32[4] = 1.0 / Math.max(preExposure, 1e-20);
        pF32[5] = audit.sssr?.maxAlpha ?? 0.1225;
        pF32[6] = audit.sssr?.strength ?? 0.0;
        pF32[7] = 0.0;
        device.queue.writeBuffer(paramBuf, 0, pBuf);
        const bg = device.createBindGroup({
          label: `ECP2/gbuf-bg-${ch}`,
          layout: pipes.gbufLayout,
          entries: [
            { binding: 0, resource: gbuf.rt0.createView() },
            { binding: 1, resource: gbuf.rt1.createView() },
            { binding: 2, resource: gbuf.rt2.createView() },
            { binding: 3, resource: { buffer: gbuf.closurePool ?? pipes.dummyStorageBuf } },
            { binding: 4, resource: (halfGi.halfGiPacked ?? pipes.dummyUintTex).createView() },
            { binding: 5, resource: { buffer: paramBuf } },
            { binding: 6, resource: { buffer: outBuf } },
            { binding: 7, resource: (audit.sssr?.radiance ?? pipes.dummyUintTex).createView() }
          ]
        });
        const raw = await this.runComputeReadback(device, pipes.gbufPipeline, bg, outBuf, byteLength, w, h);
        const f32 = new Float32Array(raw);
        const stats = computeFloat4Stats(f32, 4);
        const dtype = forceFloat32 ? "float32" : "float16";
        return {
          channel: ch,
          available: true,
          width: w,
          height: h,
          components: 4,
          dtype,
          colorSpace,
          preExposure: roundNum(preExposure, 6),
          stats,
          ...(includeBinary
            ? {
                dataBase64:
                  dtype === "float32"
                    ? bytesToBase64(new Uint8Array(raw))
                    : encodeFloat32AsFloat16Base64(f32)
              }
            : {})
        };
      } finally {
        paramBuf.destroy();
        outBuf.destroy();
      }
    };

    switch (ch) {
      case "term_emit":
      case "term_sun":
      case "term_local":
      case "term_diff_ind":
      case "term_spec_ind":
      case "term_total":
      case "term_local_diff":
      case "term_local_spec":
      case "term_ambient_fill":
      case "term_sun_diff":
      case "term_sun_spec":
      case "term_env_diff":
      case "term_gi_diff":
      case "term_env_spec":
      case "term_gi_spec":
        return this.extractLightingTerm(device, halfGi.lightingTerms, ch, preExposure, includeBinary, forceFloat32);
      case "term_media":
      case "term_transmission":
        return this.extractMultiDomainTerm(device, audit.multiDomainTerms, ch, preExposure, includeBinary, forceFloat32);
      case "linear_hdr":
        return runHdrLike(
          audit.taaHdr ?? surface.hdr,
          0,
          "linear-rec709-cdm2",
          3,
          false,
          "No linear HDR texture available"
        );
      case "pre_taa_hdr": {
        // Real write domain only (A2): no fallback to the transient or to surface.hdr.
        const { record, reason } = captureTapRecord("taa.input");
        if (!record) return { channel: ch, available: false, reason: reason ?? "taa.input tap unavailable" };
        const committed = audit.seed.jitterDelta?.frameIndex ?? null;
        if (committed === null || record.ownerFrame !== committed) {
          return { channel: ch, available: false, reason: `stale taa.input tap: tap frame ${record.ownerFrame}, committed TAA frame ${committed}` };
        }
        const r = await runHdrLike(record.texture, 0, "linear-rec709-cdm2", 3, false, "taa.input tap texture missing");
        return { ...r, probe: { source: "capture-tap taa.input", taaFrame: record.ownerFrame, commitSerial: record.commitSerial, sourceLabel: record.sourceLabel, grid: [record.width, record.height], tap: captureTapState() } };
      }
      case "post_taa_hdr": {
        const { record, reason } = captureTapRecord("taa.output");
        if (!record) {
          return { channel: ch, available: false, reason: reason ?? "taa.output tap unavailable" };
        }
        const committed = audit.seed.jitterDelta?.frameIndex ?? null;
        if (committed === null || record.ownerFrame !== committed) {
          return {
            channel: ch,
            available: false,
            reason: `stale taa.output tap: tap frame ${record.ownerFrame}, committed TAA frame ${committed}`
          };
        }
        const r = await runHdrLike(
          record.texture,
          0,
          "linear-rec709-cdm2",
          3,
          false,
          "taa.output tap texture missing"
        );
        return {
          ...r,
          probe: {
            source: "capture-tap taa.output",
            taaFrame: record.ownerFrame,
            commitSerial: record.commitSerial,
            sourceLabel: record.sourceLabel,
            grid: [record.width, record.height],
            tap: captureTapState()
          }
        };
      }
      case "physical_composite":
      case "post_translucency_hdr": {
        const tap = ch === "physical_composite" ? "physical.composite" : "present.input";
        const { record, reason } = captureTapRecord(tap);
        if (!record) {
          return { channel: ch, available: false, reason: reason ?? tap + " tap unavailable" };
        }
        const expectedOwnerFrame = audit.frameIndex - 1;
        if (record.ownerFrame !== expectedOwnerFrame) {
          return {
            channel: ch,
            available: false,
            reason: `stale ${tap} tap: tap frame ${record.ownerFrame}, committed view sample ${expectedOwnerFrame}`
          };
        }
        const r = await runHdrLike(
          record.texture,
          0,
          "linear-rec709-cdm2",
          3,
          false,
          tap + " tap texture missing"
        );
        return {
          ...r,
          probe: {
            source: "capture-tap " + tap,
            ownerFrame: record.ownerFrame,
            commitSerial: record.commitSerial,
            sourceLabel: record.sourceLabel,
            grid: [record.width, record.height],
            tap: captureTapState()
          }
        };
      }
      case "pre_taa_hdr_legacy":
        return runHdrLike(
          (audit as { preTaaHdr?: GPUTexture | null }).preTaaHdr ?? null,
          0,
          "linear-rec709-cdm2",
          3,
          false,
          "NativeTaa has not recorded an input texture"
        );
      case "albedo":
        return runGbufLike(0, "linear-rec709", false);
      case "normal":
        return runGbufLike(1, "world-unit-xyz", false);
      case "geo_normal":
        return runGbufLike(2, "world-unit-xyz", false);
      case "roughness_metallic":
        return runGbufLike(3, "linear-scalar", false);
      case "emissive":
        return runGbufLike(4, "linear-rec709-cdm2", false);
      case "indirect_diffuse":
        return runGbufLike(5, "linear-rec709-cdm2", true);
      case "local_direct":
        return runHdrLike(
          surface.deferredLocalDirect,
          1,
          "linear-rec709-cdm2",
          3,
          false,
          "No deferred local_direct texture on this frame"
        );
      case "gi_irradiance":
        return runUintRgb9e5HdrLike(
          halfGi.halfGiPacked,
          "linear-rec709-irradiance-over-pi",
          3,
          false,
          "Half-res GI diffuse product is inactive",
          1
        );
      case "gi_sky_vis":
        return runUintRgb9e5HdrLike(
          halfGi.halfGiPacked,
          "linear-scalar-sky-vis",
          1,
          false,
          "Half-res GI specular/sky product is inactive",
          2
        );
      case "indirect_specular":
        if (!audit.sssr?.radiance && !halfGi.halfGiPacked) {
          return { channel: ch, available: false, reason: "Neither SSSR nor GI specular product is active" };
        }
        return runGbufLike(6, "linear-rec709-cdm2", false);
      case "sssr_trace":
        return {
          channel: ch,
          available: false,
          reason: "M4 aliases pre-denoise trace scratch in-place for zero-VRAM À-Trous ping-pong; read sssr_raw for denoised reflections"
        };
      case "sssr_raw":
        return runUintRgb9e5HdrLike(
          audit.sssr?.radiance ?? null,
          "linear-rec709-cdm2",
          3,
          false,
          "SSSR reflection product is inactive"
        );
      case "sun_shadow_probe":
        return this.captureSunShadowProbe(device, halfGi.sunShadowInputs, surface.depth.width, surface.depth.height, includeBinary);
      case "sun_shadow":
        // Unitless 0..1 visibility (rgba8unorm): read the raw texel. Dividing by pre-exposure (mode 1) scaled
        // fully lit pixels to 1/preExposure and made every consumer of this channel misread lit as shadowed.
        return runHdrLike(
          halfGi.sunShadowMask,
          5,
          "linear-scalar-01",
          1,
          false,
          "Sun shadow mask product is inactive"
        );
      case "ao": {
        if (!aoShot) {
          return { channel: ch, available: false, reason: "Ambient occlusion is disabled or unavailable" };
        }
        if (!aoShot.directional) {
          // Unitless 0..1 visibility (rgba16float): read raw texel (mode 5), never divide by pre-exposure (mode 1).
          return runHdrLike(aoShot.texture, 5, "linear-scalar-01", 1, true, "AO capture missing");
        }
        // Directional r32uint bitmask -> decode countOneBits / 32.0 into float32
        const [w, h] = this.resolveTargetSize(aoShot.texture.width, aoShot.texture.height, maxWidth);
        const byteLength = w * h * 4;
        const paramBuf = device.createBuffer({
          label: "ECP2/ao-dir-params",
          size: 16,
          usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
        });
        const outBuf = device.createBuffer({
          label: "ECP2/ao-dir-out",
          size: byteLength,
          usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC
        });
        try {
          device.queue.writeBuffer(paramBuf, 0, new Uint32Array([w, h, 1, 0]));
          const bg = device.createBindGroup({
            label: "ECP2/ao-dir-bg",
            layout: pipes.uintLayout,
            entries: [
              { binding: 0, resource: aoShot.texture.createView() },
              { binding: 1, resource: { buffer: paramBuf } },
              { binding: 2, resource: { buffer: outBuf } }
            ]
          });
          const raw = await this.runComputeReadback(device, pipes.uintPipeline, bg, outBuf, byteLength, w, h);
          const f32 = new Float32Array(raw);
          const expanded = new Float32Array(w * h * 4);
          for (let i = 0; i < f32.length; i++) {
            expanded[i * 4] = f32[i]!;
          }
          const stats = computeFloat4Stats(expanded, 1);
          return {
            channel: ch,
            available: true,
            width: w,
            height: h,
            components: 1,
            dtype: "float32",
            colorSpace: "linear-scalar-01",
            stats,
            ...(includeBinary ? { dataBase64: bytesToBase64(new Uint8Array(raw)) } : {})
          };
        } finally {
          paramBuf.destroy();
          outBuf.destroy();
        }
      }
      case "depth_linear":
      case "velocity": {
        const [w, h] = this.resolveTargetSize(surface.depth.width, surface.depth.height, maxWidth);
        const byteLength = w * h * 16;
        const paramRaw = new ArrayBuffer(112);
        const paramF32 = new Float32Array(paramRaw);
        const paramU32 = new Uint32Array(paramRaw);
        paramF32.set(invVP, 0);
        paramF32[16] = camera.position.x;
        paramF32[17] = camera.position.y;
        paramF32[18] = camera.position.z;
        paramF32[19] = ch === "velocity" ? 1.0 : 0.0;
        paramU32[20] = w;
        paramU32[21] = h;
        paramU32[22] = audit.seed.viewBuffer ? 1 : 0;
        const jitterDelta = audit.seed.jitterDelta;
        paramU32[23] = jitterDelta ? 1 : 0;
        paramF32[24] = jitterDelta?.uv[0] ?? 0;
        paramF32[25] = jitterDelta?.uv[1] ?? 0;

        const paramBuf = device.createBuffer({
          label: `ECP2/dv-params-${ch}`,
          size: 112,
          usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
        });
        const outBuf = device.createBuffer({
          label: `ECP2/dv-out-${ch}`,
          size: byteLength,
          usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC
        });
        try {
          device.queue.writeBuffer(paramBuf, 0, paramRaw);
          const bg = device.createBindGroup({
            label: `ECP2/dv-bg-${ch}`,
            layout: pipes.depthVelLayout,
            entries: [
              { binding: 0, resource: surface.depth.createView({ aspect: "depth-only" }) },
              { binding: 1, resource: (audit.seed.dynamicVelocity ?? pipes.dummyUintTex).createView() },
              { binding: 2, resource: { buffer: audit.seed.viewBuffer ?? pipes.dummySeedViewBuf } },
              { binding: 3, resource: { buffer: paramBuf } },
              { binding: 4, resource: { buffer: outBuf } },
              { binding: 5, resource: (audit.seed.identity ?? pipes.dummyUintTex).createView() },
              { binding: 6, resource: { buffer: audit.seed.instanceRevs ?? pipes.dummyStorageBuf } },
              { binding: 7, resource: { buffer: audit.seed.sourceInstances ?? pipes.dummyStorageBuf } }
            ]
          });
          const raw = await this.runComputeReadback(device, pipes.depthVelPipeline, bg, outBuf, byteLength, w, h);
          const f32 = new Float32Array(raw);
          const stats = computeFloat4Stats(f32, ch === "velocity" ? 2 : 1);
          return {
            channel: ch,
            available: true,
            width: w,
            height: h,
            components: 4,
            dtype: "float32",
            colorSpace: ch === "velocity" ? "screen-pixels-xy" : "meters-reverse-z",
            stats,
            ...(ch === "velocity"
              ? {
                  probe: {
                    convention: "current-minus-previous",
                    grid: [w, h],
                    sourceGrid: [surface.depth.width, surface.depth.height],
                    jitterRemoved: jitterDelta ? { uv: [...jitterDelta.uv], taaFrameIndex: jitterDelta.frameIndex } : null,
                    paths: { 0: "no-history", 1: "static", 2: "rigid", 3: "dynamic-seed", 4: "sky", 5: "sentinel-seed", 6: "grid-mismatch", 7: "no-seed-view" }
                  }
                }
              : {}),
            ...(includeBinary ? { dataBase64: bytesToBase64(new Uint8Array(raw)) } : {})
          };
        } finally {
          paramBuf.destroy();
          outBuf.destroy();
        }
      }
      case "instance_id": {
        const idTex = audit.seed.identity;
        if (!idTex) {
          return { channel: ch, available: false, reason: "Temporal identity texture is unavailable" };
        }
        const [w, h] = this.resolveTargetSize(idTex.width, idTex.height, maxWidth);
        const byteLength = w * h * 4;
        const paramBuf = device.createBuffer({
          label: "ECP2/id-params",
          size: 16,
          usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
        });
        const outBuf = device.createBuffer({
          label: "ECP2/id-out",
          size: byteLength,
          usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC
        });
        try {
          device.queue.writeBuffer(paramBuf, 0, new Uint32Array([w, h, 0, 0]));
          const bg = device.createBindGroup({
            label: "ECP2/id-bg",
            layout: pipes.uintLayout,
            entries: [
              { binding: 0, resource: idTex.createView() },
              { binding: 1, resource: { buffer: paramBuf } },
              { binding: 2, resource: { buffer: outBuf } }
            ]
          });
          const raw = await this.runComputeReadback(device, pipes.uintPipeline, bg, outBuf, byteLength, w, h);
          const u32 = new Uint32Array(raw);
          const unique = new Set<number>();
          let nonZero = 0;
          for (let i = 0; i < u32.length; i++) {
            const v = u32[i]!;
            if (v !== 0) {
              nonZero++;
              if (unique.size < 4096) unique.add(v);
            }
          }
          return {
            channel: ch,
            available: true,
            width: w,
            height: h,
            components: 1,
            dtype: "uint32",
            colorSpace: "instance-id-u32",
            stats: {
              count: u32.length,
              validCount: nonZero,
              nanCount: 0,
              infCount: 0,
              negCount: 0,
              min: [0],
              max: [unique.size],
              mean: [roundNum(nonZero / Math.max(1, u32.length), 5)],
              lumaP50: 0,
              lumaP95: 0,
              lumaP99: 0
            },
            ...(includeBinary ? { dataBase64: bytesToBase64(new Uint8Array(raw)) } : {})
          };
        } finally {
          paramBuf.destroy();
          outBuf.destroy();
        }
      }
    }
  }

  async inspectPixelFull(
    renderer: Renderer,
    camera: PerspectiveCamera,
    args: Record<string, unknown>,
    resolveIdentity: (instanceSlot: number) => {
      mesh: Record<string, unknown> | null;
      material: Record<string, unknown> | null;
    } | null
  ): Promise<Record<string, unknown>> {
    const audit = renderer.inspectAuditProducts();
    if (!audit) {
      throw new Error("ECP2: No prepared audit products yet");
    }
    const device = renderer.device;
    const pipes = this.ensurePipelines(device);
    const surface = audit.surface;
    const gbuf = surface.deferredGbuf;
    const halfGi = surface.deferredLightingAudit;
    const width = surface.depth.width;
    const height = surface.depth.height;

    let px: number;
    let py: number;
    if (typeof args.x === "number" && typeof args.y === "number") {
      px = Math.max(0, Math.min(width - 1, Math.round(args.x)));
      py = Math.max(0, Math.min(height - 1, Math.round(args.y)));
    } else {
      const uIn = typeof args.u === "number" && Number.isFinite(args.u) ? args.u : 0.5;
      const vIn = typeof args.v === "number" && Number.isFinite(args.v) ? args.v : 0.5;
      px = Math.max(0, Math.min(width - 1, Math.floor(Math.max(0, Math.min(1, uIn)) * width)));
      py = Math.max(0, Math.min(height - 1, Math.floor(Math.max(0, Math.min(1, vIn)) * height)));
    }

    const flags =
      (gbuf ? 1 : 0) |
      (gbuf?.closurePool ? 2 : 0) |
      (surface.deferredLocalDirect ? 4 : 0) |
      (halfGi.halfGiPacked ? 8 : 0) |
      (audit.sssr ? 16 : 0) |
      (audit.taaHdr ? 32 : 0) |
      (halfGi.sunShadowMask ? 64 : 0) |
      (audit.seed.identity ? 128 : 0);

    const outBytes = 64 * 4;
    const paramBuf = device.createBuffer({
      label: "ECP2/full-probe-params",
      size: 32,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
    });
    const outBuf = device.createBuffer({
      label: "ECP2/full-probe-out",
      size: outBytes,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC
    });
    const stagingBuf = device.createBuffer({
      label: "ECP2/full-probe-staging",
      size: outBytes,
      usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ
    });

    try {
      device.queue.writeBuffer(paramBuf, 0, new Uint32Array([px, py, width, height, flags, 0, 0, 0]));
      const bg = device.createBindGroup({
        label: "ECP2/full-probe-bg",
        layout: pipes.fullProbeLayout,
        entries: [
          { binding: 0, resource: surface.depth.createView({ aspect: "depth-only" }) },
          { binding: 1, resource: surface.visibility.createView() },
          { binding: 2, resource: surface.hdr.createView() },
          { binding: 3, resource: (audit.taaHdr ?? surface.hdr).createView() },
          { binding: 4, resource: (gbuf?.rt0 ?? pipes.dummyFloatTex).createView() },
          { binding: 5, resource: (gbuf?.rt1 ?? pipes.dummyFloatTex).createView() },
          { binding: 6, resource: (gbuf?.rt2 ?? pipes.dummyUintTex).createView() },
          { binding: 7, resource: { buffer: gbuf?.closurePool ?? pipes.dummyStorageBuf } },
          { binding: 8, resource: (surface.deferredLocalDirect ?? pipes.dummyFloatTex).createView() },
          { binding: 9, resource: (halfGi.halfGiPacked ?? pipes.dummyUintTex).createView() },
          { binding: 10, resource: (audit.sssr?.radiance ?? pipes.dummyUintTex).createView() },
          { binding: 11, resource: (halfGi.sunShadowMask ?? pipes.dummyFloatTex).createView() },
          { binding: 12, resource: (audit.seed.identity ?? pipes.dummyUintTex).createView() },
          { binding: 13, resource: { buffer: audit.exposureBuffer ?? pipes.dummyExposureBuf } },
          { binding: 14, resource: { buffer: paramBuf } },
          { binding: 15, resource: { buffer: outBuf } }
        ]
      });

      const encoder = device.createCommandEncoder({ label: "ECP2/full-probe" });
      const pass = encoder.beginComputePass({ label: "ECP2/full-probe-pass" });
      pass.setPipeline(pipes.fullProbePipeline);
      pass.setBindGroup(0, bg);
      pass.dispatchWorkgroups(1, 1, 1);
      pass.end();
      encoder.copyBufferToBuffer(outBuf, 0, stagingBuf, 0, outBytes);
      device.queue.submit([encoder.finish()]);

      await stagingBuf.mapAsync(GPUMapMode.READ, 0, outBytes);
      const u32 = new Uint32Array(stagingBuf.getMappedRange(0, outBytes).slice(0));
      const f32 = new Float32Array(u32.buffer);
      stagingBuf.unmap();

      const depth = f32[0]!;
      const uCenter = (px + 0.5) / width;
      const vCenter = (py + 0.5) / height;
      camera.update();
      const invVP = new Float32Array(16);
      const inverted = mat4Invert(invVP, camera.viewProjectionMatrix);
      const camPos = [camera.position.x, camera.position.y, camera.position.z] as const;
      const unproj = inverted
        ? unprojectReverseZPixel(uCenter, vCenter, depth, invVP, camPos)
        : { hit: false, worldPos: null, linearDistance: null };

      const vis = decodeVisibilityKey([u32[3]!, u32[4]!]);
      const identity = vis.kind === "valid" ? resolveIdentity(vis.instanceSlot) : null;
      const vec3 = (i: number) => [roundNum(f32[i]!, 6), roundNum(f32[i + 1]!, 6), roundNum(f32[i + 2]!, 6)];
      const vec4 = (i: number) => [
        roundNum(f32[i]!, 6),
        roundNum(f32[i + 1]!, 6),
        roundNum(f32[i + 2]!, 6),
        roundNum(f32[i + 3]!, 6)
      ];

      const albedo = vec3(14);
      const giIrrad = vec3(36);
      const giDiffuse = [
        roundNum(albedo[0]! * giIrrad[0]!, 6),
        roundNum(albedo[1]! * giIrrad[1]!, 6),
        roundNum(albedo[2]! * giIrrad[2]!, 6)
      ];
      const f0 = vec3(18);
      const f0Max = Math.max(f0[0]!, f0[1]!, f0[2]!);
      const metallicEst = roundNum(Math.max(0, Math.min(1, (f0Max - 0.04) / 0.96)), 4);

      return {
        pixel: [px, py],
        uv: [roundNum(uCenter, 5), roundNum(vCenter, 5)],
        resolution: [width, height],
        depthReverseZ: roundNum(depth, 7),
        linearDistance: unproj.linearDistance !== null ? roundNum(unproj.linearDistance, 4) : null,
        worldPos: unproj.worldPos ? unproj.worldPos.map((n) => roundNum(n, 4)) : null,
        preExposure: roundNum(f32[5]!, 6),
        hdrPreTaaRec709CdM2: vec4(6),
        hdrPostTaaRec709CdM2: (flags & 32) !== 0 ? vec4(10) : null,
        gbuffer:
          (flags & 1) !== 0
            ? {
                valid: (u32[28]! & 1) !== 0,
                albedo,
                materialOcclusion: roundNum(f32[17]!, 5),
                f0,
                roughness: roundNum(f32[21]!, 5),
                metallicEst,
                shadingNormal: vec3(22),
                geoNormal: vec3(25),
                flagsHex: `0x${(u32[28]! >>> 0).toString(16).padStart(8, "0")}`,
                emissiveRec709CdM2: vec3(29)
              }
            : null,
        localDirectRec709CdM2: (flags & 4) !== 0 ? vec3(32) : null,
        gi:
          (flags & 8) !== 0
            ? {
                irradianceOverPi: giIrrad,
                indirectDiffuseCdM2: giDiffuse,
                valid: roundNum(f32[39]!, 4),
                localSpecRadiance: vec3(40),
                skyVisibility: roundNum(f32[43]!, 4)
              }
            : null,
        sssr:
          (flags & 16) !== 0
            ? {
                indirectSpecularRec709CdM2: vec3(44),
                confidence: roundNum(f32[47]!, 4)
              }
            : null,
        sunShadow: (flags & 64) !== 0 ? roundNum(f32[48]!, 5) : null,
        instanceId: (flags & 128) !== 0 ? u32[49]! : null,
        visibility: vis,
        mesh: identity?.mesh ?? null,
        material: identity?.material ?? null
      };
    } finally {
      paramBuf.destroy();
      outBuf.destroy();
      stagingBuf.destroy();
    }
  }

  async auditFrameGraph(renderer: Renderer): Promise<Record<string, unknown>> {
    const fg = renderer.mainFrameGraphEvidence();
    const temporal = renderer.temporalHistoryAudit();
    const submission = renderer.frameSubmissionEvidence();
    const memory = renderer.memoryEvidence();
    let exposureDiag: Record<string, unknown> | null = null;
    try {
      exposureDiag = (await renderer.readExposureDiagnostics()) as unknown as Record<string, unknown>;
    } catch {
      exposureDiag = null;
    }

    if (!fg) {
      return {
        available: false,
        reason: "No compiled main FrameGraph yet",
        temporal,
        submission,
        memory,
        exposure: exposureDiag
      };
    }

    const dump = fg.dump;
    const passes = dump.passes.map((p, idx) => ({
      index: idx,
      name: p.name,
      stage: p.stage ?? null,
      owner: p.owner ?? null,
      culled: p.culled,
      reads: p.reads.length,
      writes: p.writes.length
    }));
    const livePasses = passes.filter((p) => !p.culled);
    const culledPasses = passes.filter((p) => p.culled);

    // Detect unconsumed transient writes (dead products that were not culled).
    const readResourceNames = new Set<string>();
    for (const p of dump.passes) {
      if (!p.culled) {
        for (const r of p.reads) {
          readResourceNames.add(String(r));
        }
      }
    }
    const deadResources = dump.resources
      .filter((r) => r.firstUsePass === undefined || (r.transient && r.firstUsePass === r.lastUsePass))
      .map((r) => ({
        name: r.name,
        transient: r.transient,
        imported: r.imported,
        firstUsePass: r.firstUsePass ?? null,
        lastUsePass: r.lastUsePass ?? null,
        description: r.description ?? null
      }));

    // Flag temporal history invalidation storms (> 3 invalidations on steady session).
    const historyStorms = (temporal?.histories ?? []).filter(
      (h) => h.invalidationCount > 3 && h.active
    );

    return {
      available: true,
      frameCount: renderer.frame_count,
      cacheKey: fg.cacheKey,
      summary: {
        totalPasses: passes.length,
        livePassCount: livePasses.length,
        culledPassCount: culledPasses.length,
        resources: fg.resources,
        deadOrSingleUseResourceCount: deadResources.length,
        historyStormCount: historyStorms.length
      },
      programFacts: fg.program.facts,
      programStages: fg.program.stages,
      passes: livePasses,
      culledPasses: culledPasses.map((p) => p.name),
      deadOrSingleUseResources: deadResources.slice(0, 40),
      temporal,
      historyStorms,
      submission,
      exposure: exposureDiag,
      memory
    };
  }
}
