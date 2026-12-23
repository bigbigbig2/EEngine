import { GPU_INSTANCE_FLAGS, GPU_INSTANCE_RECORD_WGSL } from "../../gpu/GpuInstanceAbi.js";
import { GPU_FRAME_INSTANCE_WGSL } from "../../gpu/GpuFrameInstanceAbi.js";
import { GPU_VISIBILITY_KEY_WGSL } from "../../gpu/GpuVisibilityKeyAbi.js";
import { RESIDENT_CLUSTER_WGSL } from "../../gpu/ResidentClusterAbi.js";
import { RESIDENT_GEOMETRY_WGSL, residentGeometryBanks } from "../resident_geometry.js";
import { WINNER_INTERPOLATION_WGSL } from "../winner_interpolation.js";
import { foliageWindConsumerLayoutEntries, foliageWindConsumerWgsl } from "../foliage/foliage_wind.js";
import { NATIVE_SURFACE_SETTINGS_BYTES } from "./native_surface.js";

/**
 * Card G.2: Decoupled `MicroVisAttrInterpolate` (`<= 36 VGPR`, 0 material textures) ABI.
 *
 * Splits the 36.37 KB V5 vertex decompression + perspective-correct barycentric derivative
 * frontend out of monolithic `NativeSurface/GBuffer` Pass 1 material kernels.
 *
 * Compact `64 B` (`4 x vec4u`, 16-byte aligned) record per active micro-triangle pixel:
 *   - v0: world_pos.xyz (3x f32), w = (instance_slot & 0x00ffffff) | (flags8 << 24)
 *         flags8: bit0=valid, bit1=receives_shadow, bit2=motion_valid, bit3=tangent_sign_neg,
 *                 bit4=double_sided, bit5=wind_animated, bit6=has_impostor, bit7=alpha_tested
 *   - v1: x = oct16x2(normal), y = oct16x2(unflipped_geom), z = oct16x2(tangent.xyz),
 *         w = (material_slot & 0xffff) | (extFlags8 << 16) | (spec_aa_u8 << 24)
 *         extFlags8: bit0=no_surface_weather, bit1=impostor_proxy_follower
 *   - v2: x = f32(uv0.x), y = f32(uv0.y), z = pack2x16float(uv0_dx), w = pack2x16float(uv0_dy)
 *   - v3: x = pack2x16float(uv1), y = pack2x16float(uv1_dx), z = pack2x16float(uv1_dy),
 *         w = pack4x8unorm(vertex_color)
 */
export const MICRO_VIS_ATTR_RECORD_BYTES = 64;
export const MICRO_VIS_ATTR_RECORD_WORDS = 16;

export const MICRO_VIS_ATTR_FLAG_VALID = 1;
export const MICRO_VIS_ATTR_FLAG_RECEIVES_SHADOW = 2;
export const MICRO_VIS_ATTR_FLAG_MOTION_VALID = 4;
export const MICRO_VIS_ATTR_FLAG_TANGENT_NEG = 8;
export const MICRO_VIS_ATTR_FLAG_DOUBLE_SIDED = 16;
export const MICRO_VIS_ATTR_FLAG_WIND_ANIMATED = 32;
export const MICRO_VIS_ATTR_FLAG_HAS_IMPOSTOR = 64;
export const MICRO_VIS_ATTR_FLAG_ALPHA_TESTED = 128;
export const MICRO_VIS_ATTR_EXT_NO_SURFACE_WEATHER = 1 << 16;
export const MICRO_VIS_ATTR_EXT_IMPOSTOR_FOLLOWER = 1 << 17;

/** Chooses a bounded transient MicroVisAttr capacity (`<= 16 MiB` at 1080p, `<= 8 MiB` at 0.67x)
 * that streams full-screen VisBuffer frames across `<= 8` chunks with zero overflow. */
export function microVisAttrChunkCapacityForExtent(width: number, height: number): number {
  const pixels = Math.max(64, width * height);
  const aligned = Math.ceil(pixels / 64) * 64;
  if (aligned <= 131072) {
    return aligned;
  }
  return pixels <= 1_000_000 ? 131072 : 262144;
}

export const MICRO_VIS_ATTR_COMMON_WGSL = /* wgsl */ `
struct MicroVisAttrRecord {
  v0: vec4u,
  v1: vec4u,
  v2: vec4u,
  v3: vec4u,
}

fn micro_vis_oct_encode(n: vec3f) -> u32 {
  let inv_l1 = 1.0 / max(abs(n.x) + abs(n.y) + abs(n.z), 1.0e-12);
  var p = n.xy * inv_l1;
  if (n.z < 0.0) {
    p = (vec2f(1.0) - abs(p.yx)) * select(vec2f(-1.0), vec2f(1.0), p >= vec2f(0.0));
  }
  return pack2x16snorm(clamp(p, vec2f(-1.0), vec2f(1.0)));
}

fn micro_vis_oct_decode(packed: u32) -> vec3f {
  let p = unpack2x16snorm(packed);
  var n = vec3f(p.x, p.y, 1.0 - abs(p.x) - abs(p.y));
  if (n.z < 0.0) {
    let wrapped = (vec2f(1.0) - abs(n.yx)) * select(vec2f(-1.0), vec2f(1.0), n.xy >= vec2f(0.0));
    n.x = wrapped.x;
    n.y = wrapped.y;
  }
  let len2 = dot(n, n);
  return select(vec3f(0.0, 0.0, 1.0), n * inverseSqrt(len2), len2 > 1.0e-20);
}

fn micro_vis_pack_half2(v: vec2f) -> u32 {
  return pack2x16float(clamp(v, vec2f(-65504.0), vec2f(65504.0)));
}
`;

/** Lightweight read-only decoder inlined into decoupled `NativeSurface/GBuffer` material kernels
 * (replaces 36.37 KB of `native_surface_frontend.ts` + `resident_surface_reader.ts` + `winner_interpolation.ts`). */
export const MICRO_VIS_ATTR_READ_WGSL = /* wgsl */ `
${MICRO_VIS_ATTR_COMMON_WGSL}

struct MicroVisDecoded {
  valid: bool,
  world_pos: vec3f,
  instance_slot: u32,
  material_slot: u32,
  flags: u32,
  motion_valid: bool,
  normal: vec3f,
  geometric: vec3f,
  tangent: vec4f,
  spec_aa_var: f32,
  uv0: vec2f,
  uv0_dx: vec2f,
  uv0_dy: vec2f,
  uv1: vec2f,
  uv1_dx: vec2f,
  uv1_dy: vec2f,
  vertex_color: vec4f,
}

fn micro_vis_attr_decode(rec: MicroVisAttrRecord) -> MicroVisDecoded {
  let flags8 = rec.v0.w >> 24u;
  let valid = (flags8 & ${MICRO_VIS_ATTR_FLAG_VALID}u) != 0u;
  var inst_flags = 0u;
  if ((flags8 & ${MICRO_VIS_ATTR_FLAG_RECEIVES_SHADOW}u) != 0u) { inst_flags |= ${GPU_INSTANCE_FLAGS.ReceivesShadow}u; }
  if ((flags8 & ${MICRO_VIS_ATTR_FLAG_DOUBLE_SIDED}u) != 0u) { inst_flags |= ${GPU_INSTANCE_FLAGS.DoubleSided}u; }
  if ((flags8 & ${MICRO_VIS_ATTR_FLAG_WIND_ANIMATED}u) != 0u) { inst_flags |= ${GPU_INSTANCE_FLAGS.WindAnimated}u; }
  if ((flags8 & ${MICRO_VIS_ATTR_FLAG_HAS_IMPOSTOR}u) != 0u) { inst_flags |= ${GPU_INSTANCE_FLAGS.HasImpostor}u; }
  if ((flags8 & ${MICRO_VIS_ATTR_FLAG_ALPHA_TESTED}u) != 0u) { inst_flags |= ${GPU_INSTANCE_FLAGS.AlphaTested}u; }
  if ((rec.v1.w & ${MICRO_VIS_ATTR_EXT_NO_SURFACE_WEATHER}u) != 0u) { inst_flags |= ${GPU_INSTANCE_FLAGS.NoSurfaceWeather}u; }
  if ((rec.v1.w & ${MICRO_VIS_ATTR_EXT_IMPOSTOR_FOLLOWER}u) != 0u) { inst_flags |= ${GPU_INSTANCE_FLAGS.ImpostorProxyFollower}u; }
  let t_xyz = micro_vis_oct_decode(rec.v1.z);
  let t_w = select(1.0, -1.0, (flags8 & ${MICRO_VIS_ATTR_FLAG_TANGENT_NEG}u) != 0u);
  return MicroVisDecoded(
    valid,
    vec3f(bitcast<f32>(rec.v0.x), bitcast<f32>(rec.v0.y), bitcast<f32>(rec.v0.z)),
    rec.v0.w & 0x00ffffffu,
    rec.v1.w & 0xffffu,
    inst_flags,
    (flags8 & ${MICRO_VIS_ATTR_FLAG_MOTION_VALID}u) != 0u,
    micro_vis_oct_decode(rec.v1.x),
    micro_vis_oct_decode(rec.v1.y),
    vec4f(t_xyz, t_w),
    f32(rec.v1.w >> 24u) * (0.18 / 255.0),
    vec2f(bitcast<f32>(rec.v2.x), bitcast<f32>(rec.v2.y)),
    unpack2x16float(rec.v2.z),
    unpack2x16float(rec.v2.w),
    unpack2x16float(rec.v3.x),
    unpack2x16float(rec.v3.y),
    unpack2x16float(rec.v3.z),
    unpack4x8unorm(rec.v3.w)
  );
}
`;

export interface MicroVisAttrInterpolateShader {
  readonly source: string;
  readonly group0Layout: readonly GPUBindGroupLayoutEntry[];
  readonly entryPoint: "micro_vis_attr_interpolate";
}

/**
 * Generates the standalone `NativeSurface/MicroVisAttrInterpolate` compute kernel
 * (`@workgroup_size(64)`, 0 material textures, <= 36 VGPR, 0 B spill).
 * Tight lexical scoping releases vertex positions, normals, UVs, and tangents immediately
 * after packing into compact registers/output words to maximize Turing/RDNA warp occupancy.
 */
export function microVisAttrInterpolateShader(options: {
  readonly bankCount: number;
  readonly wind: boolean;
}): MicroVisAttrInterpolateShader {
  const { bankCount, wind } = options;
  const COMPUTE = GPUShaderStage.COMPUTE;
  const read = (binding: number): GPUBindGroupLayoutEntry => ({
    binding,
    visibility: COMPUTE,
    buffer: { type: "read-only-storage" }
  });
  const group0Layout: GPUBindGroupLayoutEntry[] = [
    { binding: 0, visibility: COMPUTE, buffer: { type: "uniform", minBindingSize: NATIVE_SURFACE_SETTINGS_BYTES } },
    read(2),
    read(3),
    read(4),
    { binding: 5, visibility: COMPUTE, texture: { sampleType: "uint", viewDimension: "2d" } },
    { binding: 6, visibility: COMPUTE, buffer: { type: "storage" } },
    { binding: 7, visibility: COMPUTE, buffer: { type: "uniform", minBindingSize: 16 } },
    ...Array.from({ length: bankCount }, (_, i) => read(11 + i)),
    ...(wind
      ? [
          read(16),
          ...foliageWindConsumerLayoutEntries(17, 18, 19, COMPUTE)
        ]
      : [])
  ];

  const source = /* wgsl */ `
${GPU_INSTANCE_RECORD_WGSL}
${GPU_FRAME_INSTANCE_WGSL}
${GPU_VISIBILITY_KEY_WGSL}
${WINNER_INTERPOLATION_WGSL}
${residentGeometryBanks(0, 11, bankCount)}
${RESIDENT_GEOMETRY_WGSL}
${MICRO_VIS_ATTR_COMMON_WGSL}
${wind ? foliageWindConsumerWgsl(0, 17, 18, 19) : ""}

struct NativeSurfaceSettings {
  source: vec4u,
  source_payload: vec4u,
  dimensions: vec4u,
  camera_position_exposure: vec4f,
  view_matrix: mat4x4f,
  background: vec4f,
  inverse_view_projection: mat4x4f,
  view_projection: mat4x4f,
}

@group(0) @binding(0) var<uniform> settings: NativeSurfaceSettings;
@group(0) @binding(2) var<storage, read> source_heap: array<u32>;
@group(0) @binding(3) var<storage, read> native_tiles: array<u32>;
@group(0) @binding(4) var<storage, read> frame_instances: array<EEngineFrameInstanceRecord>;
@group(0) @binding(5) var visibility: texture_2d<u32>;
@group(0) @binding(6) var<storage, read_write> micro_attrs: array<MicroVisAttrRecord>;
// x = chunk_index, y = chunk_base (chunk_index * cap), z = metadata_words, w = chunk_table_offset
@group(0) @binding(7) var<uniform> chunk_params: vec4u;
${wind ? "@group(0) @binding(16) var<storage, read> source_instances: array<EEngineInstanceRecord>;" : ""}

fn micro_safe_normal(value: vec3f, fallback: vec3f) -> vec3f {
  let len2 = dot(value, value);
  return select(fallback, value * inverseSqrt(len2), len2 > 1.0e-20);
}

fn micro_world_vertex(
  desc_slot: u32,
  inst_slot: u32,
  local_v: u32
) -> vec3f {
  let cluster = hot_raster_cluster_read(&source_heap, desc_slot);
  let lp = resident_position(cluster, local_v);
  let a0 = frame_instances[inst_slot].affine_0;
  let a1 = frame_instances[inst_slot].affine_1;
  let a2 = frame_instances[inst_slot].affine_2;
  var wp = a0.xyz * lp.x + a1.xyz * lp.y + a2.xyz * lp.z + vec3f(a0.w, a1.w, a2.w);
  ${
    wind
      ? `let inst_flags = frame_instances[inst_slot].flags;
  if ((inst_flags & ${GPU_INSTANCE_FLAGS.WindAnimated}u) != 0u && foliage_wind_is_active()) {
    let cold_inst = source_instances[inst_slot];
    let has_vc = resident_has_vertex_color(cluster);
    let wind_bits = eengine_instance_wind_params_bits(cold_inst);
    let pivot = vec3f(a0.w, a1.w, a2.w);
    wp += foliage_wind_displace(
      lp,
      resident_normal(cluster, local_v),
      wp,
      pivot,
      cold_inst.bounds_min.xyz,
      cold_inst.bounds_max.xyz,
      has_vc,
      select(vec4f(1.0), resident_color(cluster, local_v), has_vc),
      wind_bits,
      false
    );
  }`
      : ``
  }
  return wp;
}

var<workgroup> wg_uprim_mode: u32;
var<workgroup> wg_u_valid: u32;
var<workgroup> wg_u_coeffs: WinnerCoefficients;
var<workgroup> wg_u_w0: vec3f;
var<workgroup> wg_u_w1: vec3f;
var<workgroup> wg_u_w2: vec3f;
var<workgroup> wg_u_geom_oct: u32;
var<workgroup> wg_u_wn0: vec3f;
var<workgroup> wg_u_wn1: vec3f;
var<workgroup> wg_u_wn2: vec3f;
var<workgroup> wg_u_uv0_0: vec2f;
var<workgroup> wg_u_uv0_1: vec2f;
var<workgroup> wg_u_uv0_2: vec2f;
var<workgroup> wg_u_t0: vec4f;
var<workgroup> wg_u_t1: vec4f;
var<workgroup> wg_u_t2: vec4f;
var<workgroup> wg_u_uv1_0: vec2f;
var<workgroup> wg_u_uv1_1: vec2f;
var<workgroup> wg_u_uv1_2: vec2f;
var<workgroup> wg_u_c0: vec4f;
var<workgroup> wg_u_c1: vec4f;
var<workgroup> wg_u_c2: vec4f;
var<workgroup> wg_u_inst_slot: u32;
var<workgroup> wg_u_inst_flags: u32;
var<workgroup> wg_u_attr_mask: u32;
var<workgroup> wg_u_mat_ext: u32;

@compute @workgroup_size(64)
fn micro_vis_attr_interpolate(
  @builtin(workgroup_id) group: vec3u,
  @builtin(num_workgroups) groups: vec3u,
  @builtin(local_invocation_index) lane: u32
) {
  let wg_base = (group.y * groups.x + group.x) * 64u;
  let local_idx = wg_base + lane;
  let allow_mrt = (chunk_params.x & 0x80000000u) != 0u;
  let chunk_index = chunk_params.x & 0x7fffffffu;
  let chunk_count = native_tiles[chunk_params.w + chunk_index * 4u + 3u];
  let in_chunk = local_idx < chunk_count;
  let packed_xy = select(0x4000u, native_tiles[chunk_params.z + chunk_params.y + local_idx], in_chunk);
  let lane_empty = !in_chunk || (packed_xy & 0x4000u) != 0u;
  let pixel = vec2u(packed_xy & 0x3fffu, (packed_xy >> 16u) & 0x3fffu);

  // Card G.2 Roofline: 94%+ of active tiles hit a single triangle (bit 31 uniform_prim).
  // Lane 0 performs cluster/vertex/transform/coefficients setup ONCE into ~350 B LDS (64x less setup!).
  if (lane == 0u) {
    let is_uprim = !lane_empty && (packed_xy & 0x80000000u) != 0u && (wg_base + 64u) <= chunk_count;
    wg_uprim_mode = select(0u, 1u, is_uprim);
    wg_u_valid = 0u;
    if (is_uprim) {
      let raw_key0 = textureLoad(visibility, vec2i(pixel), 0).xy;
      if (!all(raw_key0 == EENGINE_VISIBILITY_KEY_EMPTY) && (allow_mrt || (raw_key0.y & 0x80000000u) == 0u)) {
        let key0 = select(raw_key0, vec2u(raw_key0.x, raw_key0.y & 0x7fffffffu), allow_mrt);
        let dec0 = eengine_visibility_key_decode(key0);
        let dcap = source_heap[0u];
        if (
          dec0.valid != 0u &&
          dec0.instance_slot < arrayLength(&frame_instances) &&
          dec0.descriptor_slot != 0u &&
          dec0.descriptor_slot < dcap &&
          frame_instances[dec0.instance_slot].generation == select(settings.dimensions.w, settings.source.y, settings.source.y != 0u)
        ) {
          let cl = hot_raster_cluster_read(&source_heap, dec0.descriptor_slot);
          let v_cnt = hot_raster_vertex_count(cl);
          let t_cnt = hot_raster_triangle_count(cl);
          if (dec0.local_primitive < t_cnt) {
            let tri = resident_triangle(cl, dec0.local_primitive);
            if (!any(tri >= vec3u(v_cnt))) {
              let amask = hot_raster_attr_mask(cl);
              let islot = dec0.instance_slot;
              let dslot = dec0.descriptor_slot;
              let w0 = micro_world_vertex(dslot, islot, tri.x);
              let w1 = micro_world_vertex(dslot, islot, tri.y);
              let w2 = micro_world_vertex(dslot, islot, tri.z);
              wg_u_coeffs = winner_build_coefficients(
                settings.view_projection * vec4f(w0, 1.0),
                settings.view_projection * vec4f(w1, 1.0),
                settings.view_projection * vec4f(w2, 1.0)
              );
              wg_u_w0 = w0;
              wg_u_w1 = w1;
              wg_u_w2 = w2;
              let geom = micro_safe_normal(cross(w1 - w0, w2 - w0), vec3f(0.0, 0.0, 1.0));
              wg_u_geom_oct = micro_vis_oct_encode(geom);
              let inst = frame_instances[islot];
              let nmat = hot_instance_normal_matrix(inst);
              wg_u_wn0 = nmat * resident_normal(cl, tri.x);
              wg_u_wn1 = nmat * resident_normal(cl, tri.y);
              wg_u_wn2 = nmat * resident_normal(cl, tri.z);
              let u0 = resident_uv(cl, tri.x, 0u);
              let u1 = resident_uv(cl, tri.y, 0u);
              let u2 = resident_uv(cl, tri.z, 0u);
              wg_u_uv0_0 = u0;
              wg_u_uv0_1 = u1;
              wg_u_uv0_2 = u2;
              if ((amask & 4u) != 0u) {
                let n_sign = hot_instance_det_sign(inst.flags);
                let xf = mat3x3f(inst.affine_0.xyz, inst.affine_1.xyz, inst.affine_2.xyz);
                let a0 = resident_tangent(cl, tri.x);
                let a1 = resident_tangent(cl, tri.y);
                let a2 = resident_tangent(cl, tri.z);
                wg_u_t0 = vec4f(xf * a0.xyz, a0.w * n_sign);
                wg_u_t1 = vec4f(xf * a1.xyz, a1.w * n_sign);
                wg_u_t2 = vec4f(xf * a2.xyz, a2.w * n_sign);
              } else {
                var iu0 = u0;
                var iu1 = u1;
                var iu2 = u2;
                if ((amask & 8u) == 0u) {
                  iu0 = resident_uv(cl, tri.x, 1u);
                  iu1 = resident_uv(cl, tri.y, 1u);
                  iu2 = resident_uv(cl, tri.z, 1u);
                }
                let duv1 = iu1 - iu0;
                let duv2 = iu2 - iu0;
                let det = duv1.x * duv2.y - duv1.y * duv2.x;
                var imp = vec4f(0.0, 0.0, 0.0, 1.0);
                if (abs(det) > 1.0e-12) {
                  let sgn = select(-1.0, 1.0, det >= 0.0);
                  imp = vec4f(((w1 - w0) * duv2.y - (w2 - w0) * duv1.y) * sgn, det);
                }
                wg_u_t0 = imp;
                wg_u_t1 = imp;
                wg_u_t2 = imp;
              }
              if ((amask & 16u) != 0u) {
                wg_u_uv1_0 = resident_uv(cl, tri.x, 1u);
                wg_u_uv1_1 = resident_uv(cl, tri.y, 1u);
                wg_u_uv1_2 = resident_uv(cl, tri.z, 1u);
              }
              if ((amask & 32u) != 0u) {
                wg_u_c0 = resident_color(cl, tri.x);
                wg_u_c1 = resident_color(cl, tri.y);
                wg_u_c2 = resident_color(cl, tri.z);
              }
              var ext_f = 0u;
              if ((inst.flags & ${GPU_INSTANCE_FLAGS.NoSurfaceWeather}u) != 0u) { ext_f |= ${MICRO_VIS_ATTR_EXT_NO_SURFACE_WEATHER}u; }
              if ((inst.flags & ${GPU_INSTANCE_FLAGS.ImpostorProxyFollower}u) != 0u) { ext_f |= ${MICRO_VIS_ATTR_EXT_IMPOSTOR_FOLLOWER}u; }
              wg_u_inst_slot = islot;
              wg_u_inst_flags = inst.flags;
              wg_u_attr_mask = amask;
              wg_u_mat_ext = (hot_instance_material(inst) & 0xffffu) | ext_f;
              wg_u_valid = 1u;
            }
          }
        }
      }
    }
  }
  if (workgroupUniformLoad(&wg_uprim_mode) != 0u) {
    if (wg_u_valid == 0u) {
      micro_attrs[local_idx].v0 = vec4u(0u);
      return;
    }
    let interp = winner_interpolate(wg_u_coeffs, vec2f(pixel) + vec2f(0.5), vec2f(settings.dimensions.xy));
    if ((interp.flags & WINNER_VALUE_VALID) == 0u) {
      micro_attrs[local_idx].v0 = vec4u(0u);
      return;
    }
    let w = interp.weights;
    let dx = interp.dx;
    let dy = interp.dy;
    let world_pos = wg_u_w0 * w.x + wg_u_w1 * w.y + wg_u_w2 * w.z;
    let wn_raw = wg_u_wn0 * w.x + wg_u_wn1 * w.y + wg_u_wn2 * w.z;
    let inv_len = inverseSqrt(max(dot(wn_raw, wn_raw), 1.0e-12));
    let dn_dx = (wg_u_wn0 * dx.x + wg_u_wn1 * dx.y + wg_u_wn2 * dx.z) * inv_len;
    let dn_dy = (wg_u_wn0 * dy.x + wg_u_wn1 * dy.y + wg_u_wn2 * dy.z) * inv_len;
    let geom_ex_x = max(length(dn_dx) - 0.025, 0.0);
    let geom_ex_y = max(length(dn_dy) - 0.025, 0.0);
    let spec_aa_var = min(0.18, 0.08333333 * (geom_ex_x * geom_ex_x + geom_ex_y * geom_ex_y));
    let spec_aa_u8 = u32(round(clamp(spec_aa_var * (1.0 / 0.18), 0.0, 1.0) * 255.0));
    let geom_dec = micro_vis_oct_decode(wg_u_geom_oct);
    let unflipped_n = micro_safe_normal(wn_raw, geom_dec);
    let view_dir = micro_safe_normal(settings.camera_position_exposure.xyz - world_pos, vec3f(0.0, 0.0, 1.0));
    let inst_flags = wg_u_inst_flags;
    let flip_n = (inst_flags & ${GPU_INSTANCE_FLAGS.DoubleSided}u) != 0u && dot(unflipped_n, view_dir) < 0.0;
    let normal = select(unflipped_n, -unflipped_n, flip_n);
    let uv0_c = wg_u_uv0_0 * w.x + wg_u_uv0_1 * w.y + wg_u_uv0_2 * w.z;
    let uv0_dx = wg_u_uv0_0 * dx.x + wg_u_uv0_1 * dx.y + wg_u_uv0_2 * dx.z;
    let uv0_dy = wg_u_uv0_0 * dy.x + wg_u_uv0_1 * dy.y + wg_u_uv0_2 * dy.z;
    let amask = wg_u_attr_mask;
    let has_authored_t = (amask & 4u) != 0u;
    var raw_t = vec4f(0.0, 0.0, 0.0, 1.0);
    if (has_authored_t) {
      raw_t = wg_u_t0 * w.x + wg_u_t1 * w.y + wg_u_t2 * w.z;
    } else if (dot(wg_u_t0.xyz, wg_u_t0.xyz) > 0.0) {
      // glTF 2.0 sec 3.9.3 / MikkTSpace: align bitangent with -dP/dv (det * dot(N, geom) <= 0 -> +1).
      let tw = select(-1.0, 1.0, wg_u_t0.w * dot(unflipped_n, geom_dec) <= 0.0);
      raw_t = vec4f(wg_u_t0.xyz, tw);
    }
    let fallback = micro_safe_normal(
      cross(select(vec3f(0.0, 0.0, 1.0), vec3f(0.0, 1.0, 0.0), abs(unflipped_n.z) > 0.99), unflipped_n),
      vec3f(1.0, 0.0, 0.0)
    );
    let proj = raw_t.xyz - unflipped_n * dot(unflipped_n, raw_t.xyz);
    let proj_len2 = dot(proj, proj);
    let valid_t = proj_len2 > 1.0e-20;
    let t_dir = select(fallback, proj * inverseSqrt(proj_len2), valid_t);
    let t_w = select(1.0, raw_t.w, valid_t || has_authored_t);
    let tangent_neg = select(t_w, -t_w, flip_n) < 0.0;
    var flags8 = ${MICRO_VIS_ATTR_FLAG_VALID}u;
    if ((inst_flags & ${GPU_INSTANCE_FLAGS.ReceivesShadow}u) != 0u) { flags8 |= ${MICRO_VIS_ATTR_FLAG_RECEIVES_SHADOW}u; }
    if ((inst_flags & GPU_FRAME_INSTANCE_FLAG_MOTION_INVALID) == 0u) { flags8 |= ${MICRO_VIS_ATTR_FLAG_MOTION_VALID}u; }
    if (tangent_neg) { flags8 |= ${MICRO_VIS_ATTR_FLAG_TANGENT_NEG}u; }
    if ((inst_flags & ${GPU_INSTANCE_FLAGS.DoubleSided}u) != 0u) { flags8 |= ${MICRO_VIS_ATTR_FLAG_DOUBLE_SIDED}u; }
    if ((inst_flags & ${GPU_INSTANCE_FLAGS.WindAnimated}u) != 0u) { flags8 |= ${MICRO_VIS_ATTR_FLAG_WIND_ANIMATED}u; }
    if ((inst_flags & ${GPU_INSTANCE_FLAGS.HasImpostor}u) != 0u) { flags8 |= ${MICRO_VIS_ATTR_FLAG_HAS_IMPOSTOR}u; }
    if ((inst_flags & ${GPU_INSTANCE_FLAGS.AlphaTested}u) != 0u) { flags8 |= ${MICRO_VIS_ATTR_FLAG_ALPHA_TESTED}u; }
    var uv1_p = 0u;
    var uv1_dx_p = 0u;
    var uv1_dy_p = 0u;
    if ((amask & 16u) != 0u) {
      uv1_p = micro_vis_pack_half2(wg_u_uv1_0 * w.x + wg_u_uv1_1 * w.y + wg_u_uv1_2 * w.z);
      uv1_dx_p = micro_vis_pack_half2(wg_u_uv1_0 * dx.x + wg_u_uv1_1 * dx.y + wg_u_uv1_2 * dx.z);
      uv1_dy_p = micro_vis_pack_half2(wg_u_uv1_0 * dy.x + wg_u_uv1_1 * dy.y + wg_u_uv1_2 * dy.z);
    }
    var vc_p = 0xffffffffu;
    if ((amask & 32u) != 0u) {
      vc_p = pack4x8unorm(clamp(wg_u_c0 * w.x + wg_u_c1 * w.y + wg_u_c2 * w.z, vec4f(0.0), vec4f(1.0)));
    }
    micro_attrs[local_idx] = MicroVisAttrRecord(
      vec4u(bitcast<u32>(world_pos.x), bitcast<u32>(world_pos.y), bitcast<u32>(world_pos.z), (wg_u_inst_slot & 0x00ffffffu) | (flags8 << 24u)),
      vec4u(micro_vis_oct_encode(normal), wg_u_geom_oct, micro_vis_oct_encode(t_dir), wg_u_mat_ext | (spec_aa_u8 << 24u)),
      vec4u(bitcast<u32>(uv0_c.x), bitcast<u32>(uv0_c.y), micro_vis_pack_half2(uv0_dx), micro_vis_pack_half2(uv0_dy)),
      vec4u(uv1_p, uv1_dx_p, uv1_dy_p, vc_p)
    );
    return;
  }

  if (!in_chunk) {
    return;
  }
  if (lane_empty) {
    micro_attrs[local_idx].v0 = vec4u(0u);
    return;
  }
  let raw_key = textureLoad(visibility, vec2i(pixel), 0).xy;
  if (all(raw_key == EENGINE_VISIBILITY_KEY_EMPTY) || (!allow_mrt && (raw_key.y & 0x80000000u) != 0u)) {
    micro_attrs[local_idx].v0 = vec4u(0u);
    return;
  }
  let key = select(raw_key, vec2u(raw_key.x, raw_key.y & 0x7fffffffu), allow_mrt);
  let decoded = eengine_visibility_key_decode(key);
  let desc_cap = source_heap[0u];
  if (
    decoded.valid == 0u ||
    decoded.instance_slot >= arrayLength(&frame_instances) ||
    decoded.descriptor_slot == 0u ||
    decoded.descriptor_slot >= desc_cap
  ) {
    micro_attrs[local_idx].v0 = vec4u(0u);
    return;
  }
  let inst_slot = decoded.instance_slot;
  let desc_slot = decoded.descriptor_slot;
  if (frame_instances[inst_slot].generation != select(settings.dimensions.w, settings.source.y, settings.source.y != 0u)) {
    micro_attrs[local_idx].v0 = vec4u(0u);
    return;
  }
  var tri_packed = 0u;
  var attr_mask = 0u;
  {
    let cluster = hot_raster_cluster_read(&source_heap, desc_slot);
    let v_cnt = hot_raster_vertex_count(cluster);
    let t_cnt = hot_raster_triangle_count(cluster);
    if (decoded.local_primitive >= t_cnt) {
      micro_attrs[local_idx].v0 = vec4u(0u);
      return;
    }
    let tri = resident_triangle(cluster, decoded.local_primitive);
    if (any(tri >= vec3u(v_cnt))) {
      micro_attrs[local_idx].v0 = vec4u(0u);
      return;
    }
    tri_packed = (tri.x & 0xffu) | ((tri.y & 0xffu) << 8u) | ((tri.z & 0xffu) << 16u);
    attr_mask = hot_raster_attr_mask(cluster);
  }

  // Phase 1: perspective-correct barycentrics + world_pos + geometric normal.
  // Immediately flush v0.xyz and v1.y so positions/clip coords/matrices die before Phase 2.
  var w_xy: vec2f;
  var dx_xy: vec2f;
  var dy_xy: vec2f;
  var view_oct: u32;
  var geom_oct: u32;
  {
    let t0 = tri_packed & 0xffu;
    let t1 = (tri_packed >> 8u) & 0xffu;
    let t2 = (tri_packed >> 16u) & 0xffu;
    let w0 = micro_world_vertex(desc_slot, inst_slot, t0);
    let w1 = micro_world_vertex(desc_slot, inst_slot, t1);
    let w2 = micro_world_vertex(desc_slot, inst_slot, t2);
    let coeffs = winner_build_coefficients(
      settings.view_projection * vec4f(w0, 1.0),
      settings.view_projection * vec4f(w1, 1.0),
      settings.view_projection * vec4f(w2, 1.0)
    );
    let interp = winner_interpolate(coeffs, vec2f(pixel) + vec2f(0.5), vec2f(settings.dimensions.xy));
    if ((interp.flags & WINNER_VALUE_VALID) == 0u) {
      micro_attrs[local_idx].v0 = vec4u(0u);
      return;
    }
    w_xy = interp.weights.xy;
    dx_xy = interp.dx.xy;
    dy_xy = interp.dy.xy;
    let world_pos = w0 * interp.weights.x + w1 * interp.weights.y + w2 * interp.weights.z;
    let geometric = micro_safe_normal(cross(w1 - w0, w2 - w0), vec3f(0.0, 0.0, 1.0));
    geom_oct = micro_vis_oct_encode(geometric);
    view_oct = micro_vis_oct_encode(
      micro_safe_normal(settings.camera_position_exposure.xyz - world_pos, vec3f(0.0, 0.0, 1.0))
    );
    micro_attrs[local_idx].v0.x = bitcast<u32>(world_pos.x);
    micro_attrs[local_idx].v0.y = bitcast<u32>(world_pos.y);
    micro_attrs[local_idx].v0.z = bitcast<u32>(world_pos.z);
    micro_attrs[local_idx].v1.y = geom_oct;
  }

  // Phase 2: smooth normal + specular AA variance -> immediately flush v1.x and v1.w.
  var unflipped_oct: u32;
  var flip_n: bool;
  {
    let cluster = hot_raster_cluster_read(&source_heap, desc_slot);
    let t0 = tri_packed & 0xffu;
    let t1 = (tri_packed >> 8u) & 0xffu;
    let t2 = (tri_packed >> 16u) & 0xffu;
    let wz = 1.0 - w_xy.x - w_xy.y;
    let dxz = -dx_xy.x - dx_xy.y;
    let dyz = -dy_xy.x - dy_xy.y;
    let n0 = resident_normal(cluster, t0);
    let n1 = resident_normal(cluster, t1);
    let n2 = resident_normal(cluster, t2);
    let inst = frame_instances[inst_slot];
    let nmat = hot_instance_normal_matrix(inst);
    let wn_raw = nmat * (n0 * w_xy.x + n1 * w_xy.y + n2 * wz);
    let inv_len = inverseSqrt(max(dot(wn_raw, wn_raw), 1.0e-12));
    let dn_dx = (nmat * (n0 * dx_xy.x + n1 * dx_xy.y + n2 * dxz)) * inv_len;
    let dn_dy = (nmat * (n0 * dy_xy.x + n1 * dy_xy.y + n2 * dyz)) * inv_len;
    let geom_ex_x = max(length(dn_dx) - 0.025, 0.0);
    let geom_ex_y = max(length(dn_dy) - 0.025, 0.0);
    let spec_aa_var = min(0.18, 0.08333333 * (geom_ex_x * geom_ex_x + geom_ex_y * geom_ex_y));
    let spec_aa_u8 = u32(round(clamp(spec_aa_var * (1.0 / 0.18), 0.0, 1.0) * 255.0));
    let unflipped_n = micro_safe_normal(wn_raw, micro_vis_oct_decode(geom_oct));
    unflipped_oct = micro_vis_oct_encode(unflipped_n);
    flip_n = (inst.flags & ${GPU_INSTANCE_FLAGS.DoubleSided}u) != 0u &&
      dot(unflipped_n, micro_vis_oct_decode(view_oct)) < 0.0;
    let normal = select(unflipped_n, -unflipped_n, flip_n);
    var ext_flags = 0u;
    if ((inst.flags & ${GPU_INSTANCE_FLAGS.NoSurfaceWeather}u) != 0u) { ext_flags |= ${MICRO_VIS_ATTR_EXT_NO_SURFACE_WEATHER}u; }
    if ((inst.flags & ${GPU_INSTANCE_FLAGS.ImpostorProxyFollower}u) != 0u) { ext_flags |= ${MICRO_VIS_ATTR_EXT_IMPOSTOR_FOLLOWER}u; }
    micro_attrs[local_idx].v1.x = micro_vis_oct_encode(normal);
    micro_attrs[local_idx].v1.w = (hot_instance_material(inst) & 0xffffu) | ext_flags | (spec_aa_u8 << 24u);
  }

  // Phase 3: UV0 + analytic pixel footprint derivatives (flush v2) + tangent (flush v1.z and v0.w).
  {
    let cluster = hot_raster_cluster_read(&source_heap, desc_slot);
    let t0 = tri_packed & 0xffu;
    let t1 = (tri_packed >> 8u) & 0xffu;
    let t2 = (tri_packed >> 16u) & 0xffu;
    let wz = 1.0 - w_xy.x - w_xy.y;
    let dxz = -dx_xy.x - dx_xy.y;
    let dyz = -dy_xy.x - dy_xy.y;
    let u0 = resident_uv(cluster, t0, 0u);
    let u1 = resident_uv(cluster, t1, 0u);
    let u2 = resident_uv(cluster, t2, 0u);
    let uv0_c = u0 * w_xy.x + u1 * w_xy.y + u2 * wz;
    let uv0_dx = u0 * dx_xy.x + u1 * dx_xy.y + u2 * dxz;
    let uv0_dy = u0 * dy_xy.x + u1 * dy_xy.y + u2 * dyz;
    micro_attrs[local_idx].v2 = vec4u(
      bitcast<u32>(uv0_c.x),
      bitcast<u32>(uv0_c.y),
      micro_vis_pack_half2(uv0_dx),
      micro_vis_pack_half2(uv0_dy)
    );

    let inst_flags = frame_instances[inst_slot].flags;
    let unflipped_n = micro_vis_oct_decode(unflipped_oct);
    let has_authored_t = (attr_mask & 4u) != 0u;
    var raw_t = vec4f(0.0, 0.0, 0.0, 1.0);
    if (has_authored_t) {
      let n_sign = hot_instance_det_sign(inst_flags);
      let xform = mat3x3f(
        frame_instances[inst_slot].affine_0.xyz,
        frame_instances[inst_slot].affine_1.xyz,
        frame_instances[inst_slot].affine_2.xyz
      );
      let a0 = resident_tangent(cluster, t0);
      let a1 = resident_tangent(cluster, t1);
      let a2 = resident_tangent(cluster, t2);
      let raw_obj = a0 * w_xy.x + a1 * w_xy.y + a2 * wz;
      raw_t = vec4f(xform * raw_obj.xyz, raw_obj.w * n_sign);
    } else {
      var iu0 = u0;
      var iu1 = u1;
      var iu2 = u2;
      if ((attr_mask & 8u) == 0u) {
        iu0 = resident_uv(cluster, t0, 1u);
        iu1 = resident_uv(cluster, t1, 1u);
        iu2 = resident_uv(cluster, t2, 1u);
      }
      let duv1 = iu1 - iu0;
      let duv2 = iu2 - iu0;
      let det = duv1.x * duv2.y - duv1.y * duv2.x;
      if (abs(det) > 1.0e-12) {
        let wp0 = micro_world_vertex(desc_slot, inst_slot, t0);
        let wp1 = micro_world_vertex(desc_slot, inst_slot, t1);
        let wp2 = micro_world_vertex(desc_slot, inst_slot, t2);
        let e1 = wp1 - wp0;
        let e2 = wp2 - wp0;
        let sgn = select(-1.0, 1.0, det >= 0.0);
        let imp_t = (e1 * duv2.y - e2 * duv1.y) * sgn;
        // glTF 2.0 sec 3.9.3 / MikkTSpace: align bitangent with -dP/dv (det * dot(N, geom) <= 0 -> +1).
        let tw = select(-1.0, 1.0, det * dot(unflipped_n, micro_vis_oct_decode(geom_oct)) <= 0.0);
        raw_t = vec4f(imp_t, tw);
      }
    }
    let fallback = micro_safe_normal(
      cross(select(vec3f(0.0, 0.0, 1.0), vec3f(0.0, 1.0, 0.0), abs(unflipped_n.z) > 0.99), unflipped_n),
      vec3f(1.0, 0.0, 0.0)
    );
    let proj = raw_t.xyz - unflipped_n * dot(unflipped_n, raw_t.xyz);
    let proj_len2 = dot(proj, proj);
    let valid_t = proj_len2 > 1.0e-20;
    let t_dir = select(fallback, proj * inverseSqrt(proj_len2), valid_t);
    let t_w = select(1.0, raw_t.w, valid_t || has_authored_t);
    let tangent_neg = select(t_w, -t_w, flip_n) < 0.0;
    var flags8 = ${MICRO_VIS_ATTR_FLAG_VALID}u;
    if ((inst_flags & ${GPU_INSTANCE_FLAGS.ReceivesShadow}u) != 0u) { flags8 |= ${MICRO_VIS_ATTR_FLAG_RECEIVES_SHADOW}u; }
    if ((inst_flags & GPU_FRAME_INSTANCE_FLAG_MOTION_INVALID) == 0u) { flags8 |= ${MICRO_VIS_ATTR_FLAG_MOTION_VALID}u; }
    if (tangent_neg) { flags8 |= ${MICRO_VIS_ATTR_FLAG_TANGENT_NEG}u; }
    if ((inst_flags & ${GPU_INSTANCE_FLAGS.DoubleSided}u) != 0u) { flags8 |= ${MICRO_VIS_ATTR_FLAG_DOUBLE_SIDED}u; }
    if ((inst_flags & ${GPU_INSTANCE_FLAGS.WindAnimated}u) != 0u) { flags8 |= ${MICRO_VIS_ATTR_FLAG_WIND_ANIMATED}u; }
    if ((inst_flags & ${GPU_INSTANCE_FLAGS.HasImpostor}u) != 0u) { flags8 |= ${MICRO_VIS_ATTR_FLAG_HAS_IMPOSTOR}u; }
    if ((inst_flags & ${GPU_INSTANCE_FLAGS.AlphaTested}u) != 0u) { flags8 |= ${MICRO_VIS_ATTR_FLAG_ALPHA_TESTED}u; }
    micro_attrs[local_idx].v1.z = micro_vis_oct_encode(t_dir);
    micro_attrs[local_idx].v0.w = (inst_slot & 0x00ffffffu) | (flags8 << 24u);
  }

  // Phase 4: optional UV1 + vertexColor -> flush v3.
  {
    let cluster = hot_raster_cluster_read(&source_heap, desc_slot);
    let t0 = tri_packed & 0xffu;
    let t1 = (tri_packed >> 8u) & 0xffu;
    let t2 = (tri_packed >> 16u) & 0xffu;
    let wz = 1.0 - w_xy.x - w_xy.y;
    let dxz = -dx_xy.x - dx_xy.y;
    let dyz = -dy_xy.x - dy_xy.y;
    var uv1_p = 0u;
    var uv1_dx_p = 0u;
    var uv1_dy_p = 0u;
    if ((attr_mask & 16u) != 0u) {
      let u0 = resident_uv(cluster, t0, 1u);
      let u1 = resident_uv(cluster, t1, 1u);
      let u2 = resident_uv(cluster, t2, 1u);
      uv1_p = micro_vis_pack_half2(u0 * w_xy.x + u1 * w_xy.y + u2 * wz);
      uv1_dx_p = micro_vis_pack_half2(u0 * dx_xy.x + u1 * dx_xy.y + u2 * dxz);
      uv1_dy_p = micro_vis_pack_half2(u0 * dy_xy.x + u1 * dy_xy.y + u2 * dyz);
    }
    var vc_p = 0xffffffffu;
    if ((attr_mask & 32u) != 0u) {
      let c0 = resident_color(cluster, t0);
      let c1 = resident_color(cluster, t1);
      let c2 = resident_color(cluster, t2);
      vc_p = pack4x8unorm(clamp(c0 * w_xy.x + c1 * w_xy.y + c2 * wz, vec4f(0.0), vec4f(1.0)));
    }
    micro_attrs[local_idx].v3 = vec4u(uv1_p, uv1_dx_p, uv1_dy_p, vc_p);
  }
}
`;

  return Object.freeze({
    source,
    group0Layout: Object.freeze(group0Layout),
    entryPoint: "micro_vis_attr_interpolate"
  });
}
