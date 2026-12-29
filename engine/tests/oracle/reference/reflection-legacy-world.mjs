// Historical independent shader reference; never imported by production. Pre-retirement source checkpoint 0e63b9eb.
import { GI_SECONDARY_MATERIAL_WGSL } from "../../../.test-dist/shaders/gi/gi_secondary_material.js";
import { AUTHORED_INDEPENDENT_DIRECTIONAL_ENERGY_WGSL } from "../../../.test-dist/shaders/authored_independent_directional_energy.js";
import { giInlineShadowAlphaAppendWgsl, giInlineShadowAlphaReadWgsl } from "../../../.test-dist/shaders/gi/gi_inline_shadow_alpha.js";
import { GI_SCENE_RAY_WGSL } from "../../../.test-dist/shaders/gi/gi_scene_query.js";
import { GPU_INSTANCE_RECORD_WGSL, GPU_INSTANCE_FLAGS } from "../../../.test-dist/gpu/GpuInstanceAbi.js";
import { FOG_TYPES_AND_SAMPLING_WGSL } from "../../../.test-dist/shaders/fog.js";
import { fogOffAxisQualifiedWgsl } from "../../../.test-dist/shaders/atmosphere/height_fog.js";
import { SSSR_SURFACE_LOBES_WGSL } from "../../../.test-dist/shaders/sssr/sssr_surface_lobes.js";
import { REFL_SECONDARY_REQUEST_BITS, REFL_SECONDARY_REQUEST_MASK, REFL_SECONDARY_POOL_WGSL, SSSR_INDIRECT_LAYOUT_WGSL, SSSR_RECEIVER_LOBES_WGSL } from "../../../.test-dist/render/reflections/SssrAbi.js";
import { REFL_OCT8_CODEC_WGSL, SSSR_FRAME_WGSL, SSSR_MATH_WGSL, SSSR_VNDF_WGSL } from "../../../.test-dist/shaders/sssr/sssr_common.js";
import { REFL_CHUNK_AND_QUEUE_WGSL } from "../../../.test-dist/shaders/sssr/refl_hit_light.js";
import { REFL_CWBVH_SHADED_WGSL, reflCwbvhDirectEvalWgsl, reflCwbvhDirectShadowWgsl, reflCwbvhDirectAlphaResolveWgsl, reflCwbvhMirrorBounceWgsl, reflCwbvhResolveAttrsWgsl } from "./reflection-legacy-hit-light.mjs";
import { GI_WORLD_TRACE_KIND, GI_WORLD_TRACE_WGSL } from "./gi-world-sdf-legacy-trace.mjs";
import { GI_SURFACE_CACHE_LEGACY_LOOKUP_WGSL as GI_SURFACE_CACHE_LOOKUP_WGSL } from "./gi-surface-cache-legacy-lookup.mjs";
import { giWorldEnvironmentWgsl } from "../../../.test-dist/shaders/gi/gi_world_environment.js";
import { GI_CWBVH8_MASK_ALPHA_OMM, GI_CWBVH8_MASK_OPAQUE, GI_CWBVH8_MASK_TRANSPARENT_TINT, giCwbvh8RefractTraceInlineWgsl } from "../../../.test-dist/shaders/gi/gi_cwbvh8.js";
const REFL_MEDIA_AND_OCT_HELPERS_WGSL = (air, fog, rgbExtinction = false, directionalIncident = false) => /* wgsl */ `
struct ReflGiProbeGeom {
  positionDepth: vec4f,
  normalValid: vec4f,
}

fn refl_gi_probe_local(n: vec3f, dir: vec3f) -> vec3f {
  let s = select(-1.0, 1.0, n.z >= 0.0);
  let a = -1.0 / (s + n.z);
  let b = n.x * n.y * a;
  let t = vec3f(1.0 + s * n.x * n.x * a, s * b, -s * n.x);
  let bit = vec3f(b, s + n.y * n.y * a, -n.y);
  return vec3f(dot(dir, t), dot(dir, bit), max(dot(dir, n), 0.05));
}

fn refl_gi_hemi_oct_encode(v: vec3f) -> vec2f {
  let vz = max(v.z, 0.0);
  let p = v.xy / max(abs(v.x) + abs(v.y) + vz, 1e-7);
  return vec2f(p.x + p.y, p.x - p.y);
}

fn refl_sample_gi_oct(
  full_pixel: vec2u,
  world_pos: vec3f,
  view_depth: f32,
  surface_normal: vec3f,
  reflection_dir: vec3f,
  inv_oct_scale: f32
) -> vec4f {
  let probe_dims = (frame.dimensions.xy + vec2u(15u)) / 16u;
  let oct_dims = textureDimensions(gi_oct_filtered, 0);
  let probe_count = probe_dims.x * probe_dims.y;
  if (
    oct_dims.x <= 1u ||
    probe_dims.x == 0u ||
    probe_dims.y == 0u ||
    oct_dims.x < probe_dims.x * 4u ||
    arrayLength(&gi_probe_geom) < probe_count
  ) {
    return vec4f(0.0, 0.0, 0.0, -1.0);
  }
  let oct_size_f = f32(oct_dims.x / probe_dims.x);
  let p_grid = (vec2f(full_pixel) - vec2f(8.0)) * (1.0 / 16.0);
  let p0 = vec2i(floor(p_grid));
  let pf_lin = clamp(p_grid - vec2f(p0), vec2f(0.0), vec2f(1.0));
  let pf = pf_lin * pf_lin * (vec2f(3.0) - 2.0 * pf_lin);
  let max_probe = vec2i(probe_dims) - vec2i(1);
  let plane_tol = max(0.18, view_depth * 0.04);

  var rad_acc = vec3f(0.0);
  var sky_acc = 0.0;
  var w_acc = 0.0;
  for (var corner = 0u; corner < 4u; corner++) {
    let dx = i32(corner & 1u);
    let dy = i32(corner >> 1u);
    let at = clamp(p0 + vec2i(dx, dy), vec2i(0), max_probe);
    let geom = gi_probe_geom[u32(at.y) * probe_dims.x + u32(at.x)];
    if (geom.normalValid.w <= 0.5) {
      continue;
    }
    let p_n = geom.normalValid.xyz;
    let n_dot = dot(p_n, surface_normal);
    let rel_d = abs(geom.positionDepth.w - view_depth) / max(view_depth, 0.1);
    let plane_d = abs(dot(world_pos - geom.positionDepth.xyz, surface_normal));
    let rel_lim = select(0.16, 0.38, n_dot >= 0.92 && plane_d <= 0.14);
    if (n_dot < 0.52 || rel_d > rel_lim || plane_d > plane_tol) {
      continue;
    }
    let bx = select(1.0 - pf.x, pf.x, dx == 1);
    let by = select(1.0 - pf.y, pf.y, dy == 1);
    let nd2 = n_dot * n_dot;
    let w_geom = smoothstep(0.52, 0.76, n_dot) *
      (1.0 - smoothstep(rel_lim * 0.65, rel_lim, rel_d)) *
      (1.0 - smoothstep(plane_tol * 0.65, plane_tol, plane_d));
    let w = (bx * by) * w_geom * (nd2 * nd2);
    let local_raw = refl_gi_probe_local(p_n, reflection_dir);
    let local_len2 = dot(local_raw, local_raw);
    if (w <= 1e-6 || !(local_len2 > 1e-8)) {
      continue;
    }
    let local_dir = local_raw * inverseSqrt(local_len2);
    let oct_uv = refl_gi_hemi_oct_encode(local_dir) * 0.5 + vec2f(0.5);
    let cell_px = clamp(oct_uv * oct_size_f, vec2f(0.5), vec2f(oct_size_f - 0.5));
    let texel_f=cell_px-vec2f(0.5);
    let lo=vec2i(floor(texel_f));
    let frac=fract(texel_f);
    var oct_val=vec4f(0.0);
    var valid_oct=true;
    for(var tap=0u;tap<4u;tap++){
      let d=vec2i(i32(tap&1u),i32(tap>>1u));
      let tw=select(1.0-frac.x,frac.x,d.x!=0)*select(1.0-frac.y,frac.y,d.y!=0);
      if(tw>0.0){
        let p=at*i32(oct_size_f)+clamp(lo+d,vec2i(0),vec2i(i32(oct_size_f)-1));
        let v=textureLoad(gi_oct_filtered,p,0);
        if(!(v.a>=0.0 && v.a<=1.0)){valid_oct=false;}
        oct_val+=v*tw;
      }
    }
    if(!valid_oct){continue;}
    let rad709 = clamp(max(oct_val.rgb, vec3f(0.0)) * inv_oct_scale, vec3f(0.0), vec3f(65000.0));
    if (oct_val.a >= 0.0 && sssr_finite3(rad709)) {
      rad_acc += rad709 * w;
      sky_acc += saturate(oct_val.a) * w;
      w_acc += w;
    }
  }
  if (w_acc <= 1e-5) {
    return vec4f(0.0, 0.0, 0.0, -1.0);
  }
  return vec4f(rad_acc / w_acc, saturate(sky_acc / w_acc));
}

fn refl_apply_media(
  world_origin: vec3f,
  hit_world: vec3f,
  hit_uv: vec2f,
  distance: f32,
  rad709_in: vec3f
) -> vec4f {
  var rad = rad709_in;var media_valid=true;
  ${air
    ? `if (atmosphere.diagnostic_mode == 0u && ((atmosphere.aerial_disabled==0u&&distance>=12.0) || (frame.work.w & 1u) != 0u)) {
    var seg_inscatter = vec3f(0.0);
    var seg_trans = vec3f(1.0);
    if (atmosphere.aerial_disabled==0u&&distance >= 12.0) {
      let start_km = atmosphere_world_to_planet_radius(world_origin, atmosphere.world_to_unit, atmosphere.bottom_radius);
      let end_km = atmosphere_world_to_planet_radius(hit_world, atmosphere.world_to_unit, atmosphere.bottom_radius);
      let transport = atmosphere_aerial_lookup_offset(
        clamp(hit_uv, vec2f(0.001), vec2f(0.999)),
        start_km,
        end_km,
        atmosphere.aerial_start_distance_km,
        atmosphere,
        transmittance,
        air_aerial_lut,
        atmosphere_sampler
      );
      seg_inscatter = transport.inscattering * atmosphere.sky_luminance_scale;
      seg_trans = transport.transmittance;
    }
    ${fog
        ? `if ((frame.work.w & 1u) != 0u && fog_is_enabled(fog_params)) {
      let fog_seg = fog_evaluate_off_axis_qualified(
        world_origin,
        hit_world,
        frame.view_projection,
        fog_params,
        atmosphere,
        fog_scatter_3d,${rgbExtinction ? "fog_extinction_3d," : ""}
        transmittance,
        sky_irradiance_lut,
        ${directionalIncident ? "sky_view," : ""}
        atmosphere_sampler
      );
      media_valid=fog_seg.valid;
      seg_inscatter = fog_seg.optical.inscattering + fog_seg.optical.transmittance * seg_inscatter;
      seg_trans *= fog_seg.optical.transmittance;
    }`
        : ""}
    rad = seg_inscatter + seg_trans * rad;
  }`
    : ""}
  return vec4f(max(rad,vec3f(0.0)),f32(media_valid));
}
fn refl_apply_escape_media(origin:vec3f,direction:vec3f,rad:vec3f)->vec4f {
  ${fog && air ? `
  if (frame.work.w&1u)!=0u&&fog_is_enabled(fog_params) {
    let q=fog_evaluate_escape_qualified(origin,direction,fog_params,atmosphere,transmittance,sky_irradiance_lut,atmosphere_sampler);
    return vec4f(max(q.optical.inscattering+q.optical.transmittance*rad,vec3f(0.0)),f32(q.valid));
  }` : ""}
  return vec4f(rad,1.0);
}
`;

const REFL_WRITE_OUTPUT_WGSL = /* wgsl */ `
fn refl_write_raw_output(
  is_secondary: bool,
  trace_idx: u32,
  trace_xy: vec2u,
  sub: u32,
  rad709: vec3f,
  conf: f32,
  dist_m: f32,
  is_sky: bool,
  is_sdf: bool,
  sky_frac: f32,
  hit_ordinal: u32,
  source_ordinal:u32, source_kind:u32,
  exp_cur: f32
) {
  let rad2020 = clamp(sssr_to2020(rad709 * exp_cur), vec3f(0.0), vec3f(65000.0));
  let packed_rad = refl_pack_rad_u32(rad2020, conf > 0.001);
  // Kind 4 remains generic provisional incident. Kinds 6/7 carry a
  // current SCREEN/WORLD static source identity for display reconstruction
  // only, with the high bit separating them from exact hit samples in the
  // same private metadata word. Unknown current products stay generic.
  let display_kind=source_kind==6u||source_kind==7u;
  let display_identity=refl_source_pack(source_ordinal,select(2u,3u,source_kind==7u));
  var exact_source=select(select(refl_source_pack(source_ordinal,select(source_kind,1u,is_sky)),0x00ffffffu,source_kind==4u),0x00fffffeu,source_kind==5u);
  if display_kind {exact_source=select(0x00ffffffu,display_identity|0x80000000u,display_identity!=0u&&!is_secondary);}
  exact_source=select(0u,exact_source,packed_rad!=REFL_RADIANCE_INVALID);
  if (!is_secondary) {
    let source_word=refl_primary_trace_source_word(trace_xy);
    if source_word<arrayLength(&secondary_base) {secondary_base[source_word]=exact_source;}
    raw_and_aux[trace_idx] = vec2u(
      packed_rad,
      refl_pack_shade_aux(sub, dist_m, is_sky, is_sdf, sky_frac, hit_ordinal)
    );
  } else {
    let tiles_x = secondary_base[2];
    let tiles_y = (secondary_base[1] + 7u) >> 3u;
    let tiles_total = max(tiles_x * tiles_y, 1u);
    let tile_xy = trace_xy >> vec2u(3u);
    let tile_idx = tile_xy.y * tiles_x + tile_xy.x;
    let bank = refl_sec_write_bank();
    let slot = secondary_base[4u + bank * tiles_total + tile_idx];
    let max_sec = secondary_base[3];
    if (slot < max_sec) {
      let w = refl_secondary_pool_word_bank(trace_xy, tiles_x, secondary_base[1], max_sec, slot, bank);
      if (w != 0u && w < arrayLength(&secondary_base)) {
        secondary_base[w] = packed_rad;
        let candidate_word = refl_secondary_candidate_word(trace_xy);
        let request = secondary_base[candidate_word] & (0xfff80000u | ${REFL_SECONDARY_REQUEST_MASK}u);
        let d10=refl_pack_hit_dist10(dist_m,is_sky);
        secondary_base[candidate_word] = request | (d10 << ${REFL_SECONDARY_REQUEST_BITS}u);
        let meta_word=refl_secondary_history_meta_word(trace_xy,bank);
        if meta_word<arrayLength(&secondary_base) {
          secondary_base[meta_word]=select(0u,refl_secondary_meta_pack(1u,sub,hit_ordinal,d10,is_sdf),packed_rad!=REFL_RADIANCE_INVALID);
        }
        let source_word=refl_secondary_history_source_word(trace_xy,bank);
        if source_word<arrayLength(&secondary_base) {secondary_base[source_word]=exact_source;}
      }
    }
  }
}
`;

export function reflTraceWorldCwbvh8Wgsl(gatherExact = false, withWpo = false) {
    return /* wgsl */ `
${SSSR_FRAME_WGSL}
${SSSR_MATH_WGSL}
${SSSR_VNDF_WGSL}
${REFL_OCT8_CODEC_WGSL}
${SSSR_INDIRECT_LAYOUT_WGSL}
${REFL_SECONDARY_POOL_WGSL}
${REFL_CHUNK_AND_QUEUE_WGSL}
${gatherExact ? giInlineShadowAlphaAppendWgsl(0, 10, 11) : giCwbvh8RefractTraceInlineWgsl(64, 1, true, 12, { leanOpaque: true, needGeoAttrs: true, allowAnyHit: false, withWpo })}

@group(0) @binding(0) var<uniform> frame: SssrFrame;
@group(0) @binding(1) var<uniform> work_args: SssrIndirectWork;
@group(0) @binding(2) var<uniform> chunk: ReflChunkUniform;
@group(0) @binding(3) var<storage, read> raw_and_aux: array<vec2u>;
@group(0) @binding(4) var<storage, read> ray_miss_buf: array<vec2u>;
@group(0) @binding(5) var<storage, read> secondary_base: array<u32>;
@group(0) @binding(6) var gbuf_rt2: texture_2d<u32>;
@group(0) @binding(7) var final_depth: texture_depth_2d;
@group(0) @binding(8) var<storage, read_write> refl_cwbvh_geo: array<vec4u>;
@group(0) @binding(9) var<storage, read_write> hit_work_u32: array<vec4u>;
${gatherExact ? `@group(0) @binding(12) var exact_rt1:texture_2d<f32>;
@group(0) @binding(13) var reflection_lobes:texture_2d<u32>;
${SSSR_SURFACE_LOBES_WGSL}
${SSSR_RECEIVER_LOBES_WGSL}` : ""}
@compute @workgroup_size(64)
fn main(
  @builtin(workgroup_id) group: vec3u,
  @builtin(num_workgroups) groups: vec3u,
  @builtin(local_invocation_index) lane: u32
) {
  let local_i = (group.y * groups.x + group.x) * 64u + lane;
  let c_idx = chunk.info.x;
  let chunk_cnt = work_args.chunk64[c_idx].w;
  if (local_i < chunk_cnt && local_i < arrayLength(&refl_cwbvh_geo)) {
    ${gatherExact ? "if (refl_cwbvh_geo[local_i].w & 0x08000000u)==0u {return;}" : ""}
    let miss_idx = chunk.info.y + local_i;
    if (miss_idx >= arrayLength(&ray_miss_buf)) {
      refl_cwbvh_geo[local_i] = vec4u(0u);
    } else {
      let entry = ray_miss_buf[miss_idx];
      let trace_idx = refl_entry_trace_idx(entry);
      let sub = refl_entry_sub(entry);
      let is_secondary = refl_entry_is_secondary(entry);
      let tdims = refl_trace_dims();
      let trace_xy = vec2u(trace_idx % tdims.x, trace_idx / tdims.x);
      let chosen_pixel = refl_trace_to_full_pixel(trace_xy, sub);
      let chosen_z = textureLoad(final_depth, vec2i(chosen_pixel), 0);
      let uv = sssr_uv(vec2i(chosen_pixel));
      let view_origin = sssr_unproject(vec3f(uv, chosen_z), frame.inv_projection);
      let world_origin = (frame.inv_view * vec4f(view_origin, 1.0)).xyz;
      let rt2 = textureLoad(gbuf_rt2, vec2i(chosen_pixel), 0).xy;
      let surf_n = deferred_unpack_oct8((rt2.y>>8u)&0xffffu);

      var world_dir: vec3f;
      if (!is_secondary) {
        world_dir = deferred_oct_decode(unpack2x16snorm(raw_and_aux[trace_idx].x));
      } else {
        let tiles_x = secondary_base[2];
        let tiles_y = (secondary_base[1] + 7u) >> 3u;
        let tiles_total = max(tiles_x * tiles_y, 1u);
        let tile_idx = (trace_xy.y >> 3u) * tiles_x + (trace_xy.x >> 3u);
        let bank = refl_sec_write_bank();
        let slot = refl_secondary_read_slot(tile_idx, tiles_total, bank);
        let sec_word = refl_secondary_pool_word_bank(trace_xy, tiles_x, secondary_base[1], secondary_base[3], slot, bank);
        if (sec_word != 0u) {
          world_dir = deferred_oct_decode(unpack2x16snorm(secondary_base[sec_word]));
        } else { return; }
      }

      let bias = clamp(0.002 + abs(view_origin.z) * 0.0004, 0.002, 0.025);
      let ray_origin = world_origin + surf_n * bias;
      let ray_mask = ${GI_CWBVH8_MASK_OPAQUE}u | ${GI_CWBVH8_MASK_ALPHA_OMM}u | ${GI_CWBVH8_MASK_TRANSPARENT_TINT}u;
      ${gatherExact ? `
      // Match the existing ResolveAttrs ray cone, including the primary coat
      // sampling proxy; actual Native coverage still uses the same source UVs.
      let baseR=deferred_decode_base_roughness(textureLoad(exact_rt1,vec2i(chosen_pixel),0).a);
      let lobes=refl_receiver_lobes(chosen_pixel,rt2.y,deferred_oct_decode(unpack2x16snorm(rt2.x)),baseR*baseR,frame.physical.y>0.5,frame.settings.x);
      let alpha=refl_receiver_alpha(lobes,is_secondary);
      let pixelAngle=abs(frame.inv_projection[1][1])*(2.0/max(f32(frame.dimensions.y),1.0));
      let ggx=0.5*alpha;let cone=sqrt(pixelAngle*pixelAngle+ggx*ggx);
      _=shi_append_geometry_exact(ray_origin,world_dir,0.005,512.0,ray_mask,cone,local_i);
      ` : `
      let hit = rfr_trace_closest_hit(ray_origin, world_dir, 0.005, 512.0, ray_mask, 0xffffffffu, false, lane);

      if (hit.hit) {
        let hit_inst = shi_instances[hit.ordinal];
        if (hit_inst.flags&${GPU_INSTANCE_FLAGS.Transparent}u)!=0u {
          // Preserve the actual first optical interface identity. This world
          // shading route has no complete Glass continuation yet.
          refl_cwbvh_geo[local_i]=vec4u(0u,0u,0u,0x08000000u|(hit.ordinal&0x00ffffffu));return;
        }
        let is_dyn = select(0u, 1u, eengine_instance_motion_valid(hit_inst) && !eengine_instance_motion_identity(hit_inst));
        let packedBary = pack2x16unorm(clamp(hit.baryUV, vec2f(0.0), vec2f(1.0)));
        refl_cwbvh_geo[local_i] = vec4u(
          hit.dirBase,
          (hit.leafRow << 7u) | (hit.localPrim & 127u),
          packedBary,
          (hit.ordinal & 0x00ffffffu) | 0x01000000u | (is_dyn << 25u)
        );
        let slot_base = local_i * 12u;
        if ((slot_base + 2u) < arrayLength(&hit_work_u32)) {
          hit_work_u32[slot_base + 2u] = vec4u(bitcast<u32>(clamp(hit.hitT, 0.0, 65000.0)), 0u, 0u, 0u);
        }
      } else if (hit.escaped) {
        // Bit 26 = proven sky escape (zero HitLight needed, shaded directly via gi_environment in ShadeWorldCwbvh).
        refl_cwbvh_geo[local_i] = vec4u(0u, 0u, 0u, 0x04000000u);
      } else {
        refl_cwbvh_geo[local_i] = vec4u(0u,0u,0u,0x08000000u);
      }`}
    }
  }
}
`;
}

export function reflResolveWorldExactAlphaWgsl() {
    return /* wgsl */ `
${GI_SCENE_RAY_WGSL}
${GPU_INSTANCE_RECORD_WGSL}
${giInlineShadowAlphaReadWgsl(1, 0, 1, 2)}
@group(0) @binding(0) var<storage,read_write> geo:array<vec4u>;
@group(0) @binding(1) var<storage,read_write> hit_work:array<vec4u>;
@group(0) @binding(2) var<storage,read> instances:array<EEngineInstanceRecord>;
@group(1) @binding(3) var<storage,read> exact_hit:array<GiSceneHit>;
@compute @workgroup_size(64)
fn main(@builtin(global_invocation_id) gid:vec3u) {
  let slot=gid.x;if slot>=shi_alpha_count.w {return;}
  let dst=shi_alpha_resolve_id(slot);
  if dst>=arrayLength(&geo)||dst*12u+2u>=arrayLength(&hit_work) {return;}
  let key=shi_alpha_state[slot*2u+1u];
  if key.y==0xfffffffeu {return;}
  if key.y==0xffffffffu {geo[dst]=vec4u(0u,0u,0u,0x04000000u);return;}
  let h=exact_hit[slot];
  if key.y>=arrayLength(&instances)||h.identity.y!=key.y||h.work.z==0xffffffffu {return;}
  let inst=instances[key.y];
  if (inst.flags&${GPU_INSTANCE_FLAGS.Transparent}u)!=0u {geo[dst]=vec4u(0u,0u,0u,0x08000000u|(key.y&0x00ffffffu));return;}
  let dynamic=select(0u,1u,eengine_instance_motion_valid(inst)&&!eengine_instance_motion_identity(inst));
  geo[dst]=vec4u(h.work.z,bitcast<u32>(h.uvUnknown.w),key.w,(key.y&0x00ffffffu)|0x01000000u|(dynamic<<25u)|0x10000000u);
  hit_work[dst*12u+2u]=vec4u(key.x,0u,0u,0u);
}
`;
}

export function reflShadeWorldCwbvhWgsl(air = false, fog = false, hasSurfaceCache = false, rgbExtinction = false, directionalIncident = false, secondaryExact = false) {
    return /* wgsl */ `
${SSSR_FRAME_WGSL}
${SSSR_MATH_WGSL}
${AUTHORED_INDEPENDENT_DIRECTIONAL_ENERGY_WGSL}
${secondaryExact ? GI_SECONDARY_MATERIAL_WGSL : ""}
${REFL_OCT8_CODEC_WGSL}
${SSSR_INDIRECT_LAYOUT_WGSL}
${REFL_SECONDARY_POOL_WGSL}
${SSSR_SURFACE_LOBES_WGSL}
${SSSR_RECEIVER_LOBES_WGSL}
${REFL_CHUNK_AND_QUEUE_WGSL}
${hasSurfaceCache ? GI_SURFACE_CACHE_LOOKUP_WGSL : ""}
${giWorldEnvironmentWgsl(air)}
${fog && air ? FOG_TYPES_AND_SAMPLING_WGSL + fogOffAxisQualifiedWgsl(rgbExtinction, directionalIncident) : ""}

@group(0) @binding(0) var<uniform> frame: SssrFrame;
@group(0) @binding(1) var<uniform> work_args: SssrIndirectWork;
@group(0) @binding(2) var<uniform> chunk: ReflChunkUniform;
@group(0) @binding(3) var gbuf_rt1: texture_2d<f32>;
@group(0) @binding(4) var gbuf_rt2: texture_2d<u32>;
@group(0) @binding(5) var final_depth: texture_depth_2d;
@group(0) @binding(6) var<storage, read> current_exposure: array<f32>;
@group(0) @binding(7) var<storage, read> ray_miss_buf: array<vec2u>;
@group(0) @binding(8) var<storage, read> refl_cwbvh_geo_mat: array<vec4u>;
@group(0) @binding(9) var<storage, read> hit_work_u32: array<vec4u>;
@group(0) @binding(10) var linear_sampler: sampler;
@group(0) @binding(11) var reflection_lobes: texture_2d<u32>;
${secondaryExact ? "@group(0) @binding(12) var<storage,read> exact_materials:array<GiSecondaryMaterial>;" : ""}

@group(2) @binding(0) var gi_oct_filtered: texture_2d<f32>;
@group(2) @binding(1) var<storage, read> gi_probe_geom: array<ReflGiProbeGeom>;
@group(2) @binding(8) var env_specular_atlas: texture_2d<f32>;
${air ? `@group(2) @binding(6) var air_aerial_lut: texture_3d<f32>;` : ""}
${fog && air
        ? `
@group(2) @binding(9) var<uniform> fog_params: FogParameters;
@group(2) @binding(10) var fog_scatter_3d: texture_3d<f32>;
${rgbExtinction ? "@group(2) @binding(12) var fog_extinction_3d:texture_3d<f32>;" : ""}
${directionalIncident ? "@group(2) @binding(13) var<storage,read> fog_incident:array<u32>;" : ""}
@group(2) @binding(11) var sky_irradiance_lut: texture_2d<f32>;
`
        : ""}

@group(3) @binding(0) var<storage, read_write> raw_and_aux: array<vec2u>;
@group(3) @binding(1) var<storage, read_write> secondary_base: array<u32>;
${(fog && air) || secondaryExact ? "@group(3) @binding(2) var<storage,read_write> medium_counts:array<atomic<u32>>;" : ""}

${REFL_MEDIA_AND_OCT_HELPERS_WGSL(air, fog, rgbExtinction, directionalIncident)}
${REFL_WRITE_OUTPUT_WGSL}

@compute @workgroup_size(64)
fn main(
  @builtin(workgroup_id) group: vec3u,
  @builtin(num_workgroups) groups: vec3u,
  @builtin(local_invocation_index) lane: u32
) {
  let local_i = (group.y * groups.x + group.x) * 64u + lane;
  let c_idx = chunk.info.x;
  let chunk_cnt = work_args.chunk64[c_idx].w;
  let slot_stride = 12u;
  let slot_base = local_i * slot_stride;
  if (
    local_i >= chunk_cnt ||
    local_i >= arrayLength(&refl_cwbvh_geo_mat) ||
    (slot_base + 2u) >= arrayLength(&hit_work_u32)
  ) {
    return;
  }
  let miss_idx = chunk.info.y + local_i;
  if (miss_idx >= arrayLength(&ray_miss_buf)) {
    return;
  }

  let entry = ray_miss_buf[miss_idx];
  let trace_idx = refl_entry_trace_idx(entry);
  let sub = refl_entry_sub(entry);
  let is_secondary = refl_entry_is_secondary(entry);
  let tdims = refl_trace_dims();
  let trace_xy = vec2u(trace_idx % tdims.x, trace_idx / tdims.x);
  let chosen_pixel = refl_trace_to_full_pixel(trace_xy, sub);
  let chosen_z = textureLoad(final_depth, vec2i(chosen_pixel), 0);
  let uv = sssr_uv(vec2i(chosen_pixel));
  let view_origin = sssr_unproject(vec3f(uv, chosen_z), frame.inv_projection);
  let world_origin = (frame.inv_view * vec4f(view_origin, 1.0)).xyz;
  let rt2 = textureLoad(gbuf_rt2, vec2i(chosen_pixel), 0).xy;
  let mapped_normal=deferred_oct_decode(unpack2x16snorm(rt2.x));
  let base_r=deferred_decode_base_roughness(textureLoad(gbuf_rt1,vec2i(chosen_pixel),0).a);
  let lobes=refl_receiver_lobes(chosen_pixel,rt2.y,mapped_normal,base_r*base_r,frame.physical.y>0.5,frame.settings.x);
  let chosen_normal=refl_receiver_normal(lobes,is_secondary);
  let chosen_r=sqrt(max(refl_receiver_alpha(lobes,is_secondary),0.0));
  let chosen_geom=deferred_unpack_oct8((rt2.y>>8u)&0xffffu);
  let exp_cur = current_exposure[0];

  var world_dir: vec3f;
  if (!is_secondary) {
    world_dir = deferred_oct_decode(unpack2x16snorm(raw_and_aux[trace_idx].x));
  } else {
    let tiles_x = secondary_base[2];
    let tiles_y = (secondary_base[1] + 7u) >> 3u;
    let tiles_total = max(tiles_x * tiles_y, 1u);
    let tile_idx = (trace_xy.y >> 3u) * tiles_x + (trace_xy.x >> 3u);
    let bank = refl_sec_write_bank();
    let slot = secondary_base[4u + bank * tiles_total + tile_idx];
    let sec_word = refl_secondary_pool_word_bank(trace_xy, tiles_x, secondary_base[1], secondary_base[3], slot, bank);
    if (sec_word != 0u) {
      world_dir = deferred_oct_decode(unpack2x16snorm(secondary_base[sec_word]));
    } else {
      return;
    }
  }

  let geo_mat = refl_cwbvh_geo_mat[local_i];
  let s0 = geo_mat;
  let s1 = hit_work_u32[slot_base];
  let s2 = hit_work_u32[slot_base + 1u];
  let s3 = hit_work_u32[slot_base + 2u];
  if ((s0.x==0u && (s0.w&0x08000000u)!=0u) || (s0.x!=0u && (s1.w&64u)!=0u)) {
    // Actual material/visibility remains unresolved; do not replace the known
    // hit by a GI oct radiance or publish it as a complete reflection.
    ${(fog && air) || secondaryExact ? "atomicAdd(&medium_counts[396u],1u);" : ""}refl_write_raw_output(is_secondary,trace_idx,trace_xy,sub,vec3f(0.0),0.0,-1.0,false,false,0.0,0xffffffu,0xffffffu,0u,exp_cur);return;
  }

  var rad709 = vec3f(0.0);
  var conf = 0.0;
  var out_dist = -1.0;
  var is_sky = false;
  var is_stoch_b2 = false;
  var sky_frac = 0.0;
  var hit_ordinal = 0xffffffu;

  if (s0.x != 0u) {
    ${secondaryExact ? `let sm=exact_materials[local_i];if !(sm.energy.w==1.0||sm.energy.w==2.0){atomicAdd(&medium_counts[396u],1u);refl_write_raw_output(is_secondary,trace_idx,trace_xy,sub,vec3f(0.0),0.0,-1.0,false,false,0.0,0xffffffu,0xffffffu,0u,exp_cur);return;}` : ""}
    let hit_dist = bitcast<f32>(s2.w);
    let b2_meta = s1.w;
    let b2_kind = b2_meta & 3u;
    let is_dyn = (b2_meta & 4u) != 0u;
    // Forward CWBVH-8 per-instance dynamic flag via sentinel 0x3ffeu (compacted GiSceneLease
    // ordinals are not in GpuScene physical-slot space; avoids looking up a static slot in Temporal).
    hit_ordinal = select(0xffffffu, 0x3ffeu, is_dyn);
    let bias = clamp(0.002 + abs(view_origin.z) * 0.0004, 0.002, 0.025);
    let hit_world = world_origin + chosen_geom * bias + world_dir * hit_dist;

    let e_rt0 = unpack4x8unorm(s0.x);
    let e_albedo = ${secondaryExact ? "sm.diffuse.rgb" : "e_rt0.rgb * e_rt0.rgb"};
    let disable_emit = (frame.work.w & 16u) != 0u;
    let disable_local = (frame.work.w & 64u) != 0u;
    let disable_ind = (frame.work.w & 128u) != 0u;
    let e_emission = select(${secondaryExact ? "sm.emission.rgb" : "deferred_unpack_rgb9e5(s0.y)"}, vec3f(0.0), disable_emit);
    // The actual Native material publication certifies a pure authored
    // directional emitter; zero Le is valid black, not a missed terminal.
    if (${secondaryExact ? "sm.energy.w==2.0" : "(s1.y&0x80000000u)!=0u"}) {
      rad709=e_emission;
    } else {
    let e_kind=${secondaryExact ? "bitcast<u32>(sm.glossy.w)" : "(s1.y>>24u)&3u"};
    var e_normal = ${secondaryExact ? "sm.normal.xyz" : "deferred_oct_decode(unpack2x16snorm(s0.z))"};
    let e_view_dir = -world_dir;
    if (e_kind==0u&&dot(e_normal, e_view_dir) < 0.0) {
      e_normal = -e_normal;
    }
    var e_glossy_normal=e_normal;
    if e_kind!=0u {
      e_glossy_normal=${secondaryExact ? "sm.glossy.xyz" : "deferred_oct_decode(unpack2x16snorm(hit_work_u32[slot_base+7u].x))"};
    }
    let e_spec4 = select(vec4f(0.2, 0.2, 0.2, 0.93808315), unpack4x8unorm(s0.w), s0.w != 0u);
    let e_f0 = ${secondaryExact ? "sm.specular.rgb" : "e_spec4.rgb * e_spec4.rgb"};
    let e_r = ${secondaryExact ? "sm.normal.w" : "select(max(0.002,e_spec4.a*e_spec4.a),e_spec4.a*e_spec4.a,e_kind!=0u)"};
    let e_coat4 = select(vec4f(0.0), unpack4x8unorm(s1.y), s1.y != 0u);
    let e_coat_w=${secondaryExact ? "0.0" : "select(e_coat4.x,0.0,e_kind!=0u)"};
    let e_coat_r = max(0.002, e_coat4.y * e_coat4.y);
    let e_direct = deferred_unpack_rgb9e5(s1.x);

    let e_ndotv = clamp(dot(e_normal, e_view_dir), 0.001, 1.0);
    let e_om = 1.0 - e_ndotv;
    let e_om2 = e_om * e_om;
    let e_om5 = e_om2 * e_om2 * e_om;
    let e_g_schlick = (1.0 - e_r) * (1.0 - e_r) * e_om5;
    let e_diff_f0 = min(e_f0, vec3f(0.04));
    let e_f90=${secondaryExact ? "sm.specular.w" : "1.0"};
    let e_fd_env = select(e_diff_f0 + (vec3f(e_f90) - e_diff_f0) * e_g_schlick,vec3f(0.0),e_kind!=0u);
    var e_f_env=e_f0+(vec3f(e_f90)-e_f0)*e_g_schlick;
    ${secondaryExact ? `e_f_env=bitcast<vec3f>(hit_work_u32[slot_base+7u].xyz);` : `
    if(e_kind!=0u){
      e_f_env=e_f0*authored_independent_directional_energy(e_kind,e_r,dot(e_glossy_normal,e_view_dir));
    }`}
    let e_coat_g = (1.0 - e_coat_r) * (1.0 - e_coat_r) * e_om5;
    let e_coat_fresnel = (0.04 + 0.96 * e_coat_g) * e_coat_w;

    var e_ind_d = vec3f(0.0);
    var e_sun_vis = 0.0;var e_ind_valid=false;
    // Skip redundant primary SHaRC query when hitting a pure uncoated mirror with resolved bounce2 (e.g. overflow-hall:
    // e_albedo == 0 & e_coat_w == 0 & b2_kind != 0 -> e_ind_d is multiplied by 0!).
    let need_primary_ind = b2_kind == 0u || dot(e_albedo, vec3f(1.0)) > 1.0e-3 || e_coat_w > 1.0e-3;
    ${hasSurfaceCache
        ? secondaryExact ? `` : `if (!disable_ind && need_primary_ind) {
      let fast_q = gi_world_indirect_radiance_fast(hit_world, e_normal, !is_dyn);
      if (fast_q.w >= 0.0) {
        e_ind_d = max(fast_q.rgb, vec3f(0.0));
        e_sun_vis = fast_q.w;e_ind_valid=true;
      }
    }`
        : ""}

    let independentBounceStatus=${secondaryExact ? "hit_work_u32[slot_base+7u].w" : "select(0u,hit_work_u32[slot_base+7u].y,e_kind!=0u)"};
    if !disable_ind&&(e_kind!=0u||${secondaryExact})&&(independentBounceStatus==3u||(independentBounceStatus==1u&&b2_kind==0u)) {
      ${(fog && air) || secondaryExact ? "atomicAdd(&medium_counts[396u],1u);" : ""}refl_write_raw_output(is_secondary,trace_idx,trace_xy,sub,vec3f(0.0),0.0,-1.0,false,false,0.0,0xffffffu,0xffffffu,0u,exp_cur);return;
    }
    var e_spec_ind=select(e_ind_d,vec3f(0.0),e_kind!=0u||${secondaryExact});
    if (!disable_ind && b2_kind == 2u) {
      let b2_dir = bitcast<vec3f>(s2.xyz);
      let b2_rad = deferred_unpack_rgb9e5(s1.z);
      let b2_tp = deferred_unpack_rgb9e5(s3.z);
      var b2_sky = vec3f(0.0);
      if (textureDimensions(environment_map, 0).x > 1u || ${air ? "true" : "false"}) {
        b2_sky = max(gi_environment(hit_world, b2_dir), vec3f(0.0));
      } else if (textureDimensions(env_specular_atlas, 0).x > 1u) {
        b2_sky = max(sample_native_environment_atlas(env_specular_atlas, linear_sampler, b2_dir, e_r), vec3f(0.0));
      }
      let b2_medium=refl_apply_escape_media(hit_world,b2_dir,b2_sky);
      if b2_medium.w<=0.5 {${(fog && air) || secondaryExact ? "atomicAdd(&medium_counts[396u],1u);" : ""}refl_write_raw_output(is_secondary,trace_idx,trace_xy,sub,b2_medium.rgb,0.0,-1.0,false,false,0.0,0xffffffu,0xffffffu,0u,exp_cur);return;}
      e_spec_ind = max(b2_rad + b2_tp * b2_medium.rgb, vec3f(0.0));
    } else if (!disable_ind && b2_kind == 1u) {
      ${secondaryExact ? "if any(e_f_env>vec3f(0.0)){atomicAdd(&medium_counts[396u],1u);refl_write_raw_output(is_secondary,trace_idx,trace_xy,sub,vec3f(0.0),0.0,-1.0,false,false,0.0,0xffffffu,0xffffffu,0u,exp_cur);return;}" : ""}
      let b2_pos = bitcast<vec3f>(s2.xyz);
      let b2_rad = deferred_unpack_rgb9e5(s1.z);
      let b2_ind_w = unpack4x8unorm(s3.x).rgb;
      let b2_n = deferred_oct_decode(unpack2x16snorm(s3.y));
      let b2_tp = deferred_unpack_rgb9e5(s3.z);
      var b2_ind = select(e_ind_d,vec3f(0.0),e_kind!=0u);
      var b2_ind_valid=e_kind==0u;
      ${hasSurfaceCache
        ? `let b2_q=gi_world_indirect_radiance_1tap_ex_demand(b2_pos,b2_n,!disable_local,any(b2_tp*b2_ind_w*e_f_env*(1.0-e_coat_fresnel)>vec3f(0.0)));
      if (b2_q.w >= 0.0) {
        b2_ind = max(b2_q.rgb, vec3f(0.0));b2_ind_valid=true;
      }`
        : ""}
      if !b2_ind_valid&&any(b2_ind_w>vec3f(0.0)) {
        refl_write_raw_output(is_secondary,trace_idx,trace_xy,sub,vec3f(0.0),0.0,-1.0,false,false,0.0,0xffffffu,0xffffffu,0u,exp_cur);return;
      }
      e_spec_ind = max(b2_rad + b2_tp * b2_ind_w * b2_ind, vec3f(0.0));
    } else if (!${secondaryExact} && e_kind==0u && e_sun_vis > 0.01 && textureDimensions(env_specular_atlas, 0).x > 1u) {
      let e_refl = reflect(-e_view_dir, e_glossy_normal);
      let e_sky_w = e_sun_vis * smoothstep(-0.08, 0.12, e_refl.y) * smoothstep(0.65, 0.15, e_r);
      if (e_sky_w > 0.005) {
        let e_env_spec = max(sample_native_environment_atlas(env_specular_atlas, linear_sampler, e_refl, e_r), vec3f(0.0));
        e_spec_ind = mix(e_ind_d, e_env_spec, e_sky_w);
      }
    }

    ${secondaryExact ? `if !disable_ind&&frame.physical.z>0.5&&any(e_albedo>vec3f(0.0))&&(!e_ind_valid||sm.diffuse.w>0.0){atomicAdd(&medium_counts[396u],1u);refl_write_raw_output(is_secondary,trace_idx,trace_xy,sub,vec3f(0.0),0.0,-1.0,false,false,0.0,0xffffffu,0xffffffu,0u,exp_cur);return;}` : ""}
    let e_diff_support=select(1.0,0.0,e_kind!=0u&&dot(e_normal,e_view_dir)<=0.0);
    let e_base_ind = e_albedo * (vec3f(1.0) - e_fd_env) * e_ind_d * e_diff_support + e_f_env * e_spec_ind;
    let e_ind_lo = e_base_ind * (1.0 - e_coat_fresnel) + vec3f(e_coat_fresnel) * e_ind_d;
    rad709 = max(e_emission + e_direct + e_ind_lo, vec3f(0.0));
    is_stoch_b2 = !disable_ind && b2_kind != 0u && e_r >= 0.12 && chosen_r < 0.08;
    }
    let hit_clip = frame.view_projection * vec4f(hit_world, 1.0);
    let hit_uv = select(vec2f(0.5), (hit_clip.xy / max(hit_clip.w, 1e-4)) * vec2f(0.5, -0.5) + vec2f(0.5), hit_clip.w > 1e-4);
    let media=refl_apply_media(world_origin,hit_world,hit_uv,hit_dist,rad709);rad709=media.rgb;
    if media.w<=0.5 {${(fog && air) || secondaryExact ? "atomicAdd(&medium_counts[396u],1u);" : ""}refl_write_raw_output(is_secondary,trace_idx,trace_xy,sub,rad709,0.0,-1.0,false,false,0.0,0xffffffu,0xffffffu,0u,exp_cur);return;}
    conf = 1.0;
    out_dist = hit_dist;
  } else if ((geo_mat.w & 0x04000000u) != 0u) {
    // Proven full-TLAS sky escape.
    if (textureDimensions(environment_map, 0).x > 1u || ${air ? "true" : "false"}) {
      rad709 = max(gi_environment(world_origin, world_dir), vec3f(0.0));
    } else if (textureDimensions(env_specular_atlas, 0).x > 1u) {
      rad709 = max(sample_native_environment_atlas(env_specular_atlas, linear_sampler, world_dir, 0.0), vec3f(0.0));
    }
    let escape_medium=refl_apply_escape_media(world_origin,world_dir,rad709);rad709=escape_medium.rgb;
    if escape_medium.w<=0.5 {${(fog && air) || secondaryExact ? "atomicAdd(&medium_counts[396u],1u);" : ""}refl_write_raw_output(is_secondary,trace_idx,trace_xy,sub,rad709,0.0,-1.0,false,false,0.0,0xffffffu,0xffffffu,0u,exp_cur);return;}
    conf = 1.0;
    is_sky = true;
    sky_frac = 1.0;
    out_dist = 512.0;
  }

  // An actual exact hit demand cannot be replaced by unrelated screen cache.
  ${secondaryExact ? "if conf<0.99{atomicAdd(&medium_counts[396u],1u);refl_write_raw_output(is_secondary,trace_idx,trace_xy,sub,rad709,0.0,-1.0,false,false,0.0,0xffffffu,0xffffffu,0u,exp_cur);return;}" : ""}
  // Fallback for unresolved legacy world hits: GI octFiltered.
  if (conf < 0.99 && frame.physical.z > 0.5) {
    let inv_oct_scale = 1.0 / clamp(exp_cur, 1.0e-4, 1.0e4);
    let gi_oct = refl_sample_gi_oct(chosen_pixel, world_origin, abs(view_origin.z), chosen_normal, world_dir, inv_oct_scale);
    if (gi_oct.a >= 0.0) {
      let oct_sky = select(
        vec3f(0.0),
        gi_oct.a * sample_native_environment_atlas(env_specular_atlas, linear_sampler, world_dir, 0.0),
        gi_oct.a > 1.0e-4 && textureDimensions(env_specular_atlas, 0).x > 1u
      );
      rad709 = gi_oct.rgb + oct_sky;
      sky_frac = gi_oct.a;
      conf = 1.0;
      out_dist = 8.0;
    }
  }

  refl_write_raw_output(
    is_secondary,
    trace_idx,
    trace_xy,
    sub,
    rad709,
    conf,
    out_dist,
    is_sky,
    is_stoch_b2,
    sky_frac,
    hit_ordinal,
    select(0xffffffu,hit_work_u32[slot_base+5u].x,s0.x!=0u),3u,
    exp_cur
  );
}
`;
}

export function reflTraceWorldSdfWgsl() {
    return /* wgsl */ `
${GI_WORLD_TRACE_WGSL}
${SSSR_FRAME_WGSL}
${SSSR_MATH_WGSL}
${REFL_OCT8_CODEC_WGSL}
${SSSR_INDIRECT_LAYOUT_WGSL}
${REFL_SECONDARY_POOL_WGSL}
${REFL_CHUNK_AND_QUEUE_WGSL}

@group(1) @binding(0) var<uniform> frame: SssrFrame;
@group(1) @binding(1) var<uniform> work_args: SssrIndirectWork;
@group(1) @binding(2) var<storage, read> raw_and_aux: array<vec2u>;
@group(1) @binding(3) var<storage, read> ray_miss_buf: array<vec2u>;
@group(1) @binding(4) var<storage, read> secondary_base: array<u32>;
@group(1) @binding(5) var gbuf_rt1: texture_2d<f32>;
@group(1) @binding(6) var gbuf_rt2: texture_2d<u32>;
@group(1) @binding(7) var final_depth: texture_depth_2d;
@group(1) @binding(8) var<storage, read_write> sdf_hits: array<u32>;
@group(1) @binding(9) var reflection_lobes:texture_2d<u32>;
${SSSR_SURFACE_LOBES_WGSL}
${SSSR_RECEIVER_LOBES_WGSL}

@compute @workgroup_size(64)
fn main(
  @builtin(workgroup_id) group: vec3u,
  @builtin(num_workgroups) groups: vec3u,
  @builtin(local_invocation_index) lane: u32
) {
  let sdf_idx = (group.y * groups.x + group.x) * 64u + lane;
  if (sdf_idx >= work_args.sdf_args.w || sdf_idx >= arrayLength(&sdf_hits)) {
    return;
  }
  let cap = frame.capacity.w;
  let q_pos = cap - 1u - sdf_idx;
  if (q_pos >= arrayLength(&ray_miss_buf)) {
    sdf_hits[sdf_idx] = 0u;
    return;
  }
  let entry = ray_miss_buf[q_pos];
  let trace_idx = refl_entry_trace_idx(entry);
  let sub = refl_entry_sub(entry);
  let is_secondary = refl_entry_is_secondary(entry);
  let tdims = refl_trace_dims();
  let trace_xy = vec2u(trace_idx % tdims.x, trace_idx / tdims.x);
  let chosen_pixel = refl_trace_to_full_pixel(trace_xy, sub);
  let chosen_z = textureLoad(final_depth, vec2i(chosen_pixel), 0);
  let uv = sssr_uv(vec2i(chosen_pixel));
  let view_origin = sssr_unproject(vec3f(uv, chosen_z), frame.inv_projection);
  let world_origin = (frame.inv_view * vec4f(view_origin, 1.0)).xyz;
  let base_r=deferred_decode_base_roughness(textureLoad(gbuf_rt1,vec2i(chosen_pixel),0).a);
  let rt2=textureLoad(gbuf_rt2,vec2i(chosen_pixel),0).xy;
  let lobes=refl_receiver_lobes(chosen_pixel,rt2.y,deferred_oct_decode(unpack2x16snorm(rt2.x)),base_r*base_r,frame.physical.y>0.5,frame.settings.x);
  let chosen_r=sqrt(refl_receiver_alpha(lobes,is_secondary));
  let surf_n = deferred_unpack_oct8((rt2.y>>8u)&0xffffu);

  var world_dir: vec3f;
  if (!is_secondary) {
    world_dir = deferred_oct_decode(unpack2x16snorm(raw_and_aux[trace_idx].x));
  } else {
    let tiles_x = secondary_base[2];
    let tiles_y = (secondary_base[1] + 7u) >> 3u;
    let tiles_total = max(tiles_x * tiles_y, 1u);
    let tile_idx = (trace_xy.y >> 3u) * tiles_x + (trace_xy.x >> 3u);
    let bank = refl_sec_write_bank();
    let slot = refl_secondary_read_slot(tile_idx, tiles_total, bank);
    let sec_word = refl_secondary_pool_word_bank(trace_xy, tiles_x, secondary_base[1], secondary_base[3], slot, bank);
    if (sec_word != 0u) {
      world_dir = deferred_oct_decode(unpack2x16snorm(secondary_base[sec_word]));
    } else { return; }
  }

  let mirror_bias = clamp(0.085 + abs(view_origin.z) * 0.008, 0.095, 0.16);
  let bias_dir = sssr_normalize(surf_n + world_dir * 0.45);
  let sdf_origin = world_origin + bias_dir * mirror_bias + world_dir * 0.025;
  let mirror_fine_max = mix(GI_WORLD_TRACE_FINE_RADIUS * 3.0, 5.0, smoothstep(0.34, 0.55, chosen_r));
  let trace_t_max = select(144.0, 512.0, gi_world_trace_has_far());
  let cont_t_cap = select(42.0, GI_WORLD_TRACE_FAR_RADIUS, gi_world_trace_has_far());

  var hit: GiWorldHit;
  var trace_origin = sdf_origin;
  var trace_max_t = trace_t_max;
  var trace_fine_max = mirror_fine_max;
  var base_t = 0.0;
  for (var trace_pass = 0u; trace_pass < 2u; trace_pass++) {
    hit = gi_world_trace_sdf_only(trace_origin, world_dir, trace_max_t, trace_fine_max, true);
    hit.t += base_t;
    if (
      trace_pass == 0u &&
      hit.kind == ${GI_WORLD_TRACE_KIND.unknown}u &&
      hit.steps >= GI_WORLD_TRACE_S_MAX &&
      hit.t > 2.0 &&
      hit.t < cont_t_cap
    ) {
      base_t = hit.t;
      trace_origin = sdf_origin + world_dir * base_t;
      trace_max_t = trace_t_max - base_t;
      trace_fine_max = 0.0;
      continue;
    }
    break;
  }
  let local_t_max = select(trace_t_max, hit.t, hit.kind == ${GI_WORLD_TRACE_KIND.hit}u);
  let local_hit = gi_world_trace_local_instances(sdf_origin, world_dir, local_t_max, 1.0, true);
  if (local_hit.kind == ${GI_WORLD_TRACE_KIND.hit}u && (hit.kind != ${GI_WORLD_TRACE_KIND.hit}u || local_hit.t <= hit.t)) {
    hit = local_hit;
  }

  if (hit.kind == ${GI_WORLD_TRACE_KIND.hit}u) {
    let hit_n = gi_world_hit_facing_normal(hit, world_dir);
    let is_dyn = select(0u, 1u, (u32(hit.reserved3) & 8u) != 0u);
    let is_fine = select(0u, 1u, hit.fine_level == 1u);
    let dist12 = 1u + u32(round(clamp(log2(max(hit.t, 0.004) * 250.0) * (4093.0 / 17.0), 0.0, 4093.0)));
    let oct8_n = refl_pack_oct8(hit_n);
    sdf_hits[sdf_idx] = (dist12 & 4095u) | (oct8_n << 12u) | (1u << 28u) | (is_dyn << 30u) | (is_fine << 31u);
  } else if (hit.kind == ${GI_WORLD_TRACE_KIND.escape}u) {
    sdf_hits[sdf_idx] = 4095u | (1u << 29u);
  } else {
    sdf_hits[sdf_idx] = 0u;
  }
}
`;
}

export function reflShadeWorldSdfWgsl(air = false, fog = false, hasSurfaceCache = false, rgbExtinction = false, directionalIncident = false) {
    return /* wgsl */ `
${SSSR_FRAME_WGSL}
${SSSR_MATH_WGSL}
${REFL_OCT8_CODEC_WGSL}
${SSSR_INDIRECT_LAYOUT_WGSL}
${REFL_SECONDARY_POOL_WGSL}
${SSSR_SURFACE_LOBES_WGSL}
${SSSR_RECEIVER_LOBES_WGSL}
${REFL_CHUNK_AND_QUEUE_WGSL}
${hasSurfaceCache ? GI_SURFACE_CACHE_LOOKUP_WGSL : ""}
${giWorldEnvironmentWgsl(air)}
${fog && air ? FOG_TYPES_AND_SAMPLING_WGSL + fogOffAxisQualifiedWgsl(rgbExtinction, directionalIncident) : ""}

@group(0) @binding(0) var<uniform> frame: SssrFrame;
@group(0) @binding(1) var<uniform> work_args: SssrIndirectWork;
@group(0) @binding(2) var gbuf_rt1: texture_2d<f32>;
@group(0) @binding(3) var gbuf_rt2: texture_2d<u32>;
@group(0) @binding(4) var final_depth: texture_depth_2d;
@group(0) @binding(5) var<storage, read> current_exposure: array<f32>;
@group(0) @binding(6) var<storage, read> ray_miss_buf: array<vec2u>;
@group(0) @binding(7) var<storage, read> sdf_hits: array<u32>;
@group(0) @binding(8) var linear_sampler: sampler;
@group(0) @binding(9) var reflection_lobes: texture_2d<u32>;

@group(2) @binding(0) var gi_oct_filtered: texture_2d<f32>;
@group(2) @binding(1) var<storage, read> gi_probe_geom: array<ReflGiProbeGeom>;
@group(2) @binding(8) var env_specular_atlas: texture_2d<f32>;
${air ? `@group(2) @binding(6) var air_aerial_lut: texture_3d<f32>;` : ""}
${fog && air
        ? `
@group(2) @binding(9) var<uniform> fog_params: FogParameters;
@group(2) @binding(10) var fog_scatter_3d: texture_3d<f32>;
${rgbExtinction ? "@group(2) @binding(12) var fog_extinction_3d:texture_3d<f32>;" : ""}
${directionalIncident ? "@group(2) @binding(13) var<storage,read> fog_incident:array<u32>;" : ""}
@group(2) @binding(11) var sky_irradiance_lut: texture_2d<f32>;
`
        : ""}

@group(3) @binding(0) var<storage, read_write> raw_and_aux: array<vec2u>;
@group(3) @binding(1) var<storage, read_write> secondary_base: array<u32>;
${fog && air ? "@group(3) @binding(2) var<storage,read_write> medium_counts:array<atomic<u32>>;" : ""}

${REFL_MEDIA_AND_OCT_HELPERS_WGSL(air, fog, rgbExtinction, directionalIncident)}
${REFL_WRITE_OUTPUT_WGSL}

@compute @workgroup_size(64)
fn main(
  @builtin(workgroup_id) group: vec3u,
  @builtin(num_workgroups) groups: vec3u,
  @builtin(local_invocation_index) lane: u32
) {
  let sdf_idx = (group.y * groups.x + group.x) * 64u + lane;
  if (sdf_idx >= work_args.sdf_args.w || sdf_idx >= arrayLength(&sdf_hits)) {
    return;
  }
  let cap = frame.capacity.w;
  let q_pos = cap - 1u - sdf_idx;
  if (q_pos >= arrayLength(&ray_miss_buf)) {
    return;
  }
  let entry = ray_miss_buf[q_pos];
  let trace_idx = refl_entry_trace_idx(entry);
  let sub = refl_entry_sub(entry);
  let is_secondary = refl_entry_is_secondary(entry);
  let tdims = refl_trace_dims();
  let trace_xy = vec2u(trace_idx % tdims.x, trace_idx / tdims.x);
  let chosen_pixel = refl_trace_to_full_pixel(trace_xy, sub);
  let chosen_z = textureLoad(final_depth, vec2i(chosen_pixel), 0);
  let uv = sssr_uv(vec2i(chosen_pixel));
  let view_origin = sssr_unproject(vec3f(uv, chosen_z), frame.inv_projection);
  let world_origin = (frame.inv_view * vec4f(view_origin, 1.0)).xyz;
  let rt2 = textureLoad(gbuf_rt2, vec2i(chosen_pixel), 0).xy;
  let mapped_normal=deferred_oct_decode(unpack2x16snorm(rt2.x));
  let base_r=deferred_decode_base_roughness(textureLoad(gbuf_rt1,vec2i(chosen_pixel),0).a);
  let lobes=refl_receiver_lobes(chosen_pixel,rt2.y,mapped_normal,base_r*base_r,frame.physical.y>0.5,frame.settings.x);
  let chosen_normal=refl_receiver_normal(lobes,is_secondary);
  let chosen_r=sqrt(max(refl_receiver_alpha(lobes,is_secondary),0.0));
  let chosen_geom=deferred_unpack_oct8((rt2.y>>8u)&0xffffu);
  let exp_cur = current_exposure[0];

  var world_dir: vec3f;
  if (!is_secondary) {
    world_dir = deferred_oct_decode(unpack2x16snorm(raw_and_aux[trace_idx].x));
  } else {
    let tiles_x = secondary_base[2];
    let tiles_y = (secondary_base[1] + 7u) >> 3u;
    let tiles_total = max(tiles_x * tiles_y, 1u);
    let tile_idx = (trace_xy.y >> 3u) * tiles_x + (trace_xy.x >> 3u);
    let bank = refl_sec_write_bank();
    let slot = secondary_base[4u + bank * tiles_total + tile_idx];
    let sec_word = refl_secondary_pool_word_bank(trace_xy, tiles_x, secondary_base[1], secondary_base[3], slot, bank);
    if (sec_word != 0u) {
      world_dir = deferred_oct_decode(unpack2x16snorm(secondary_base[sec_word]));
    } else {
      return;
    }
  }

  let rec = sdf_hits[sdf_idx];
  let is_hit = (rec & (1u << 28u)) != 0u;
  let is_sky_hit = (rec & (1u << 29u)) != 0u;
  let is_dyn = (rec & (1u << 30u)) != 0u;
  let is_fine = (rec & (1u << 31u)) != 0u;

  var rad709 = vec3f(0.0);
  var conf = 0.0;
  var out_dist = -1.0;
  var sky_frac = 0.0;

  if (is_hit) {
    let d_code = rec & 4095u;
    let hit_dist = 0.004 * exp2(f32(max(d_code, 1u) - 1u) * (17.0 / 4093.0));
    let hit_n = refl_unpack_oct8((rec >> 12u) & 0xffffu);
    let mirror_bias = clamp(0.085 + abs(view_origin.z) * 0.008, 0.095, 0.16);
    let hit_origin = world_origin + sssr_normalize(chosen_geom + world_dir * 0.45) * mirror_bias + world_dir * 0.025;
    let hit_world = hit_origin + world_dir * hit_dist;
    let cone_r = max(hit_dist, 0.05) * (0.5 * chosen_r * chosen_r);
    ${hasSurfaceCache
        ? `if (!is_dyn) {
      let q_create = select(2u, 1u, is_fine);
      let sc = gi_world_radiance_cone_ex(hit_world, hit_n, -world_dir, chosen_r, cone_r, q_create);
      if (sc.ready) {
        rad709 = max(sc.Lo, vec3f(0.0));
        conf = 1.0;
      }
    }`
        : ""}
    if (conf > 0.0) {
      let hit_clip = frame.view_projection * vec4f(hit_world, 1.0);
      let hit_uv = select(vec2f(0.5), (hit_clip.xy / max(hit_clip.w, 1e-4)) * vec2f(0.5, -0.5) + vec2f(0.5), hit_clip.w > 1e-4);
      let media=refl_apply_media(world_origin,hit_world,hit_uv,hit_dist,rad709);rad709=media.rgb;
      if media.w<=0.5 {${fog && air ? "atomicAdd(&medium_counts[396u],1u);" : ""}refl_write_raw_output(is_secondary,trace_idx,trace_xy,sub,rad709,0.0,-1.0,false,false,0.0,0xffffffu,0xffffffu,0u,exp_cur);return;}
      out_dist = hit_dist;
    }
  } else if (is_sky_hit) {
    if (textureDimensions(environment_map, 0).x > 1u || ${air ? "true" : "false"}) {
      rad709 = max(gi_environment(world_origin, world_dir), vec3f(0.0));
    } else if (textureDimensions(env_specular_atlas, 0).x > 1u) {
      rad709 = max(sample_native_environment_atlas(env_specular_atlas, linear_sampler, world_dir, 0.0), vec3f(0.0));
    }
    let escape_medium=refl_apply_escape_media(world_origin,world_dir,rad709);rad709=escape_medium.rgb;
    if escape_medium.w<=0.5 {${fog && air ? "atomicAdd(&medium_counts[396u],1u);" : ""}refl_write_raw_output(is_secondary,trace_idx,trace_xy,sub,rad709,0.0,-1.0,false,false,0.0,0xffffffu,0xffffffu,0u,exp_cur);return;}
    conf = 1.0;
    sky_frac = 1.0;
    out_dist = 512.0;
  }

  if (conf < 0.99 && frame.physical.z > 0.5) {
    let inv_oct_scale = 1.0 / clamp(exp_cur, 1.0e-4, 1.0e4);
    let gi_oct = refl_sample_gi_oct(chosen_pixel, world_origin, abs(view_origin.z), chosen_normal, world_dir, inv_oct_scale);
    if (gi_oct.a >= 0.0) {
      let oct_sky = select(
        vec3f(0.0),
        gi_oct.a * sample_native_environment_atlas(env_specular_atlas, linear_sampler, world_dir, 0.0),
        gi_oct.a > 1.0e-4 && textureDimensions(env_specular_atlas, 0).x > 1u
      );
      rad709 = gi_oct.rgb + oct_sky;
      sky_frac = gi_oct.a;
      conf = 1.0;
      out_dist = 8.0;
    }
  }

  refl_write_raw_output(
    is_secondary,
    trace_idx,
    trace_xy,
    sub,
    rad709,
    conf,
    out_dist,
    is_sky_hit,
    is_hit,
    sky_frac,
    0xffffffu,
    0xffffffu,0u,
    exp_cur
  );
}
`;
}

export const reflShadeWorldWgsl = reflShadeWorldCwbvhWgsl;

export const reflShadeHitsWgsl = reflShadeWorldCwbvhWgsl;

export const reflMirrorSdfTraceWgsl = reflTraceWorldSdfWgsl;

export { REFL_CWBVH_SHADED_WGSL, reflCwbvhResolveAttrsWgsl, reflCwbvhDirectEvalWgsl, reflCwbvhDirectShadowWgsl, reflCwbvhDirectAlphaResolveWgsl, reflCwbvhMirrorBounceWgsl } from "./reflection-legacy-hit-light.mjs";
