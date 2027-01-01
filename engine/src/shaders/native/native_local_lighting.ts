import {
  DIRECTIONAL_LIGHT_DESCRIPTOR,
  LIGHT_DATABASE_READ_CHUNK,
  LIGHT_FLAG_SOURCE_SHADOW,
  LIGHT_FLAG_TWO_SIDED,
  POINT_LIGHT_DESCRIPTOR,
  RECT_AREA_LIGHT_DESCRIPTOR,
  SPOT_LIGHT_DESCRIPTOR
} from "../../gpu/LightDatabase.js";
import { LOCAL_LIGHT_TYPES_WGSL, localLightConsumerHelpersWgsl } from "../../gpu/GpuLocalLightWorkAbi.js";
import { LIGHTING_BRDF_MATH_WGSL, LIGHTING_BRDF_TYPES_WGSL } from "../lighting_brdf.js";
import { ltcGgxWgsl } from "../ltc_ggx.js";
import {
  OPAQUE_DEFERRED_FLAG_RECEIVES_SHADOW,
  OPAQUE_DEFERRED_FLAG_COAT,
  OPAQUE_DEFERRED_FLAG_TRANSLUCENT,
  OPAQUE_DEFERRED_FLAG_CANOPY
} from "../deferred_surface_read.js";
import {
  CLOSURE_TILE_FLAG_SLAB2, CLOSURE_TILE_FLAG_THIN_FILM, CLOSURE_TILE_FLAG_INDEPENDENT, CLOSURE_PIXEL_FLAG_THIN_FILM, CLOSURE_PIXEL_FLAG_SLAB2, CLOSURE_PIXEL_FLAG_INDEPENDENT,
  SPARSE_CLOSURE_POOL_META_V4, SPARSE_CLOSURE_TILE_HEADER_V4
} from "../../gpu/SparseTileClosurePoolAbi.js";
import { PRIMARY_VISIBILITY_WGSL } from "../transport/primary_visibility.js";
import { VSM_LOCAL_SAMPLING_WGSL } from "../vsm/vsm_local_sampling.js";

/** Classification is the actual direct closure, not storage residency.
 * EON and emissive-only pixels use base; zero-slab water coat remains extended.
 * Tile headers are immutable during a consumer wave; actual Slab1 flags prove complex material routes. */
export const DEFERRED_LOCAL_DIRECT_CLASSIFICATION_WGSL = /* wgsl */ `
fn deferred_local_requires_extended_from_s1(flags:u32,s1:ClosureSlab1Load) -> bool {
  return (flags & ${OPAQUE_DEFERRED_FLAG_COAT|OPAQUE_DEFERRED_FLAG_TRANSLUCENT|OPAQUE_DEFERRED_FLAG_CANOPY}u) != 0u ||
    (s1.pixel_flags & ${CLOSURE_PIXEL_FLAG_THIN_FILM|CLOSURE_PIXEL_FLAG_SLAB2|CLOSURE_PIXEL_FLAG_INDEPENDENT}u) != 0u || closure_slab1_f90_source(s1)!=0u;
}

fn deferred_local_requires_extended(pixel: vec2u, flags: u32) -> bool {
  if ((flags & ${OPAQUE_DEFERRED_FLAG_COAT|OPAQUE_DEFERRED_FLAG_TRANSLUCENT|OPAQUE_DEFERRED_FLAG_CANOPY}u) != 0u) {
    return true;
  }
  let m = deferred_closure_pool[0u];
  if (m.x == 0u) { return false; }
  let bit = ((pixel.y & 7u) << 3u) | (pixel.x & 7u);
  let hi = ${SPARSE_CLOSURE_POOL_META_V4}u + ((pixel.y >> 3u) * m.x + (pixel.x >> 3u)) * ${SPARSE_CLOSURE_TILE_HEADER_V4}u;
  let header = deferred_closure_pool[hi];
  if (!closure_mask_has_bit(header.x, header.y, bit)) { return false; }
  // Header reservations are conservative for dynamic material values. The
  // accepted Slab1's actual per-pixel flags, not reserved Slab2 membership,
  // determine the precise direct closure; match deferred_local_load_route.
  if ((header.w & ${CLOSURE_TILE_FLAG_SLAB2|CLOSURE_TILE_FLAG_THIN_FILM|CLOSURE_TILE_FLAG_INDEPENDENT}u) != 0u) {
    let s1 = closure_pool_load_slab1(pixel);
    if ((s1.pixel_flags & ${CLOSURE_PIXEL_FLAG_SLAB2|CLOSURE_PIXEL_FLAG_THIN_FILM|CLOSURE_PIXEL_FLAG_INDEPENDENT}u) != 0u||closure_slab1_f90_source(s1)!=0u) { return true; }
  }
  return false;
}

// Generic Direct owns one physical classification and one Slab1 payload per
// receiver. The payload-free tile test remains useful to the split Fast route.
struct NativeLocalClosureRoute { extended:bool, s1:ClosureSlab1Load }
fn deferred_local_load_route(pixel:vec2u, flags:u32) -> NativeLocalClosureRoute {
  let empty=ClosureSlab1Load(false, vec4u(0u), 0u, 0u, 0u);
  if ((flags & ${OPAQUE_DEFERRED_FLAG_COAT|OPAQUE_DEFERRED_FLAG_TRANSLUCENT|OPAQUE_DEFERRED_FLAG_CANOPY}u) != 0u) {
    return NativeLocalClosureRoute(true,closure_pool_load_slab1(pixel));
  }
  let route_meta=deferred_closure_pool[0u];
  if (route_meta.x == 0u) { return NativeLocalClosureRoute(false,empty); }
  let bit=((pixel.y & 7u) << 3u)|(pixel.x & 7u);
  let h_v4=${SPARSE_CLOSURE_POOL_META_V4}u+((pixel.y >> 3u)*route_meta.x+(pixel.x >> 3u))*${SPARSE_CLOSURE_TILE_HEADER_V4}u;
  let header=deferred_closure_pool[h_v4];
  if (!closure_mask_has_bit(header.x,header.y,bit) || (header.w & ${CLOSURE_TILE_FLAG_SLAB2|CLOSURE_TILE_FLAG_THIN_FILM|CLOSURE_TILE_FLAG_INDEPENDENT}u)==0u) {
    return NativeLocalClosureRoute(false,empty);
  }
  let s1=closure_pool_load_slab1(pixel);
  return NativeLocalClosureRoute(deferred_local_requires_extended_from_s1(flags,s1),s1);
}
`;

/** Exact compact base+EON response shared by normal and local-fast kernels. */
export const DEFERRED_LOCAL_BASE_BRDF_WGSL = /* wgsl */ `
fn re_direct_base_eon(
  incident: GpuPrimitiveTypeTable,
  n: vec3f,
  v: vec3f,
  diffuse: vec3f, f0: vec3f, f90:f32, roughness: f32, base_alpha: f32, ms_comp: vec3f, no_v: f32, eon: f32,
  reflected: ptr<function, ReflectedLight>
) {
  let l = incident.direction;
  let no_l = saturate(dot(n, l));
  if (no_l <= 0.0) {
    return;
  }
  let h = normalize(l + v);
  var h_spec = h;
  var no_h_spec = saturate(dot(n, h));
  var vo_h_spec = saturate(dot(v, h));
  var spec_alpha = base_alpha;
  var mrp_norm_spec = 1.0;
  let radius_clamped = clamp(incident.radius, 0.0, 0.95);
  if (radius_clamped > 1.0e-4) {
    let rho_h = 0.5 * radius_clamped;
    let mrp_t = smoothstep(0.35 * base_alpha, 1.15 * base_alpha, rho_h);
    if (mrp_t > 1.0e-4) {
      let sin_r = sin(radius_clamped * mrp_t);
      let r_vec = reflect(-v, n);
      let c2r = max(dot(l, r_vec), 0.0) * r_vec - l;
      let c2r_len = length(c2r);
      let l_cand = l + c2r * clamp(sin_r / max(c2r_len, 1.0e-6), 0.0, 1.0);
      let l_len2 = dot(l_cand, l_cand);
      if (l_len2 > 1.0e-12) {
        let hs_raw = l_cand * inverseSqrt(l_len2) + v;
        let hs_len2 = dot(hs_raw, hs_raw);
        if (hs_len2 > 1.0e-12) {
          h_spec = hs_raw * inverseSqrt(hs_len2);
          no_h_spec = saturate(dot(n, h_spec));
          vo_h_spec = saturate(dot(v, h_spec));
        }
      }
      let a2 = base_alpha * base_alpha;
      mrp_norm_spec = a2 / max(a2 + mrp_t * (rho_h * rho_h) / max(vo_h_spec, 0.05), 1.0e-8);
    }
    spec_alpha = clamp(sqrt(base_alpha * base_alpha + (1.0 - mrp_t) * 0.0625 * radius_clamped * radius_clamped), 1.0e-4, 1.0);
  }
  let direct_fresnel = F_OpenPBR_Direct(f0, vec3f(1.0), f90, vo_h_spec, false);
  let dv_spec = V_GGX_SmithCorrelated(spec_alpha, no_l, no_v) * D_GGX_Projected(spec_alpha * spec_alpha, n, h_spec, no_h_spec) * mrp_norm_spec;
  let spec_radiance = incident.color * (no_l * dv_spec) * direct_fresnel * ms_comp;
  let diff_trans = select(vec3f(1.0),openpbr_dielectric_diffuse_trans(f0, direct_fresnel, no_v, roughness, false, false,f90),f90>0.0);
  let eon_diff = openpbr_eon_diffuse_brdf_pi(diffuse, eon, no_l, no_v, dot(l, v));
  let diff_radiance = incident.color * (eon_diff * diff_trans * RECIPROCAL_PI * no_l);
  let contrib = diff_radiance + spec_radiance;
  if (all(vec3<bool>(finite_f32(contrib.x), finite_f32(contrib.y), finite_f32(contrib.z)))) {
    (*reflected).specular += spec_radiance;
    (*reflected).diffuse += diff_radiance;
  }
}

fn re_direct_base_eon_precomp(
  inc_dir: vec3f,
  inc_col: vec3f,
  inc_rad: f32,
  n: vec3f,
  v: vec3f,
  diffuse: vec3f,
  f0: vec3f,
  f90: f32,
  base_alpha: f32,
  ms_comp: vec3f,
  no_v: f32,
  pre: OpenPbrDirectPrecomp,
  reflected: ptr<function, ReflectedLight>
) {
  let no_l = saturate(dot(n, inc_dir));
  if (no_l <= 0.0) {
    return;
  }
  let h = normalize(inc_dir + v);
  var h_spec = h;
  var no_h_spec = saturate(dot(n, h));
  var vo_h_spec = saturate(dot(v, h));
  var spec_alpha = base_alpha;
  var mrp_norm_spec = 1.0;
  let radius_clamped = clamp(inc_rad, 0.0, 0.95);
  if (radius_clamped > 1.0e-4) {
    let rho_h = 0.5 * radius_clamped;
    let mrp_t = smoothstep(0.35 * base_alpha, 1.15 * base_alpha, rho_h);
    let a2 = base_alpha * base_alpha;
    if (mrp_t > 1.0e-4) {
      let sin_r = sin(radius_clamped * mrp_t);
      let r_vec = reflect(-v, n);
      let c2r = max(dot(inc_dir, r_vec), 0.0) * r_vec - inc_dir;
      let c2r_len = length(c2r);
      let l_cand = inc_dir + c2r * clamp(sin_r / max(c2r_len, 1.0e-6), 0.0, 1.0);
      let l_len2 = dot(l_cand, l_cand);
      if (l_len2 > 1.0e-12) {
        let hs_raw = l_cand * inverseSqrt(l_len2) + v;
        let hs_len2 = dot(hs_raw, hs_raw);
        if (hs_len2 > 1.0e-12) {
          h_spec = hs_raw * inverseSqrt(hs_len2);
          no_h_spec = saturate(dot(n, h_spec));
          vo_h_spec = saturate(dot(v, h_spec));
        }
      }
      mrp_norm_spec = a2 / max(a2 + mrp_t * (rho_h * rho_h) / max(vo_h_spec, 0.05), 1.0e-8);
    }
    spec_alpha = clamp(sqrt(a2 + (1.0 - mrp_t) * 0.0625 * radius_clamped * radius_clamped), 1.0e-4, 1.0);
  }
  let direct_fresnel = F_OpenPBR_Direct_Precomp(f0, f90, vo_h_spec, pre);
  let dv_spec = V_GGX_SmithCorrelated(spec_alpha, no_l, no_v) * D_GGX_Projected(spec_alpha * spec_alpha, n, h_spec, no_h_spec) * mrp_norm_spec;
  let spec_radiance = inc_col * (no_l * dv_spec) * direct_fresnel * ms_comp;
  let eon_diff = openpbr_eon_diffuse_brdf_pi_precomp(diffuse, no_l, no_v, dot(inc_dir, v), pre);
  let diff_radiance = inc_col * (eon_diff * pre.diff_trans_pi * no_l);
  let contrib = diff_radiance + spec_radiance;
  if (all(vec3<bool>(finite_f32(contrib.x), finite_f32(contrib.y), finite_f32(contrib.z)))) {
    (*reflected).specular += spec_radiance;
    (*reflected).diffuse += diff_radiance;
  }
}

fn re_direct_base_eon_precomp_rgb(
  inc_dir: vec3f,
  inc_col: vec3f,
  inc_rad: f32,
  n: vec3f,
  v: vec3f,
  diffuse: vec3f,
  f0: vec3f,
  f90: f32,
  base_alpha: f32,
  ms_comp: vec3f,
  no_v: f32,
  pre: OpenPbrDirectPrecomp
) -> vec3f {
  let no_l = saturate(dot(n, inc_dir));
  if (no_l <= 0.0) {
    return vec3f(0.0);
  }
  let h = normalize(inc_dir + v);
  var h_spec = h;
  var no_h_spec = saturate(dot(n, h));
  var vo_h_spec = saturate(dot(v, h));
  var spec_alpha = base_alpha;
  var mrp_norm_spec = 1.0;
  let radius_clamped = clamp(inc_rad, 0.0, 0.95);
  if (radius_clamped > 1.0e-4) {
    let rho_h = 0.5 * radius_clamped;
    let mrp_t = smoothstep(0.35 * base_alpha, 1.15 * base_alpha, rho_h);
    let a2 = base_alpha * base_alpha;
    if (mrp_t > 1.0e-4) {
      let sin_r = sin(radius_clamped * mrp_t);
      let r_vec = reflect(-v, n);
      let c2r = max(dot(inc_dir, r_vec), 0.0) * r_vec - inc_dir;
      let c2r_len = length(c2r);
      let l_cand = inc_dir + c2r * clamp(sin_r / max(c2r_len, 1.0e-6), 0.0, 1.0);
      let l_len2 = dot(l_cand, l_cand);
      if (l_len2 > 1.0e-12) {
        let hs_raw = l_cand * inverseSqrt(l_len2) + v;
        let hs_len2 = dot(hs_raw, hs_raw);
        if (hs_len2 > 1.0e-12) {
          h_spec = hs_raw * inverseSqrt(hs_len2);
          no_h_spec = saturate(dot(n, h_spec));
          vo_h_spec = saturate(dot(v, h_spec));
        }
      }
      mrp_norm_spec = a2 / max(a2 + mrp_t * (rho_h * rho_h) / max(vo_h_spec, 0.05), 1.0e-8);
    }
    spec_alpha = clamp(sqrt(a2 + (1.0 - mrp_t) * 0.0625 * radius_clamped * radius_clamped), 1.0e-4, 1.0);
  }
  let direct_fresnel = F_OpenPBR_Direct_Precomp(f0, f90, vo_h_spec, pre);
  let dv_spec = V_GGX_SmithCorrelated(spec_alpha, no_l, no_v) * D_GGX_Projected(spec_alpha * spec_alpha, n, h_spec, no_h_spec) * mrp_norm_spec;
  let spec_radiance = inc_col * (no_l * dv_spec) * direct_fresnel * ms_comp;
  let eon_diff = openpbr_eon_diffuse_brdf_pi_precomp(diffuse, no_l, no_v, dot(inc_dir, v), pre);
  let diff_radiance = inc_col * (eon_diff * pre.diff_trans_pi * no_l);
  let contrib = diff_radiance + spec_radiance;
  return select(vec3f(0.0), contrib, all(vec3<bool>(finite_f32(contrib.x), finite_f32(contrib.y), finite_f32(contrib.z))));
}

`;

/** New local-light consumer. Reads only finalized products; never owns work generation. */
export function nativeLocalLighting(
  finalPixel = false,
  localShadows = false,
  ltcTexture = false,
  deferredPacked = false,
  includeRectLights = true,
  precomputedLocalVsmMask = false,
  assumeExtendedRoute = false,
  assumeBaseRoute = false,
  wavePreloadedSlab1 = false
): { declarations: string; source: string } {
  const lookupDeclaration = finalPixel
    ? ""
    : "@group(1) @binding(2) var<storage, read> local_lookup: array<LocalLightLookup>;";
  const lookup = finalPixel
    ? deferredPacked
      ? "final_pixel_receiver_lookup(local_light_cluster(pixel_u, view_depth, local_parameters))"
      : "final_pixel_receiver_lookup(local_light_cluster(vec2u(pixel), view_depth, local_parameters))"
    : "local_lookup[local_light_cluster(vec2u(pixel), view_depth, local_parameters)]";
  const usePrecomputedMask = finalPixel && localShadows && deferredPacked;
  const localShadowHelpers = finalPixel && localShadows && !usePrecomputedMask ? VSM_LOCAL_SAMPLING_WGSL : "";
  const localVisibilityPending = finalPixel && localShadows ? `var<private> native_local_visibility_pending:bool;${usePrecomputedMask ? `\nvar<private> native_local_sh_mask: vec4u;
fn native_sample_half_local_shadow_mask(pixel_u: vec2u, dims: vec2u, rz: f32) -> vec4u {
  let hdims = textureDimensions(local_shadow_mask);
  let hc = min(pixel_u >> vec2u(1u), hdims - vec2u(1u));
  if (((pixel_u.x | pixel_u.y) & 1u) == 0u) {
    return textureLoad(local_shadow_mask, vec2i(hc), 0);
  }
  let dmax = vec2i(dims) - vec2i(1);
  let z_c = textureLoad(scene_depth, clamp(vec2i(hc * 2u), vec2i(0), dmax), 0);
  let target_geom=(textureLoad(deferred_rt2,vec2i(pixel_u),0).y>>8u)&0xffffu;
  let sample_geom=(textureLoad(deferred_rt2,clamp(vec2i(hc*2u),vec2i(0),dmax),0).y>>8u)&0xffffu;
  if (rz>0.0 && z_c>0.0 && sample_geom==target_geom && abs(rz - z_c) <= max(rz,z_c)*0.04) {
    return textureLoad(local_shadow_mask, vec2i(hc), 0);
  }
  var best_hc=hc;
  var best_dz=1e30;
  let sx = select(-1, 1, (pixel_u.x & 1u) != 0u);
  let sy = select(-1, 1, (pixel_u.y & 1u) != 0u);
  let hmax = vec2i(hdims) - vec2i(1);
  let c1 = vec2u(clamp(vec2i(hc) + vec2i(sx, 0), vec2i(0), hmax));
  let p1=clamp(vec2i(c1*2u),vec2i(0),dmax);
  let z1=textureLoad(scene_depth,p1,0);
  let dz1=abs(rz-z1);
  let n1=(textureLoad(deferred_rt2,p1,0).y>>8u)&0xffffu;
  if(rz>0.0&&z1>0.0&&n1==target_geom&&dz1<=max(rz,z1)*0.04&&dz1<best_dz){best_dz=dz1;best_hc=c1;}
  let c2 = vec2u(clamp(vec2i(hc) + vec2i(0, sy), vec2i(0), hmax));
  let p2=clamp(vec2i(c2*2u),vec2i(0),dmax);
  let z2=textureLoad(scene_depth,p2,0);
  let dz2=abs(rz-z2);
  let n2=(textureLoad(deferred_rt2,p2,0).y>>8u)&0xffffu;
  if(rz>0.0&&z2>0.0&&n2==target_geom&&dz2<=max(rz,z2)*0.04&&dz2<best_dz){best_dz=dz2;best_hc=c2;}
  let c3 = vec2u(clamp(vec2i(hc) + vec2i(sx, sy), vec2i(0), hmax));
  let p3=clamp(vec2i(c3*2u),vec2i(0),dmax);
  let z3=textureLoad(scene_depth,p3,0);
  let dz3=abs(rz-z3);
  let n3=(textureLoad(deferred_rt2,p3,0).y>>8u)&0xffffu;
  if(rz>0.0&&z3>0.0&&n3==target_geom&&dz3<=max(rz,z3)*0.04&&dz3<best_dz){best_dz=dz3;best_hc=c3;}
  if(best_dz==1e30){return vec4u(0xffffffffu);}
  return textureLoad(local_shadow_mask,vec2i(best_hc),0);
}` : ""}` : "";
  const exactPrimary = usePrecomputedMask && !assumeBaseRoute;
  const localShadowEval =
    finalPixel && localShadows
      ? usePrecomputedMask
        ? `if ((rt2.y & ${OPAQUE_DEFERRED_FLAG_RECEIVES_SHADOW}u)!=0u && shadow>0.0) {
      let visibility_route=local_light_visibility_route(light_flags,light_shadow_id);
      if(visibility_route==LIGHT_VISIBILITY_EXACT || (visibility_route==LIGHT_VISIBILITY_ATLAS && light_shadow_id>=lighting_ranges.local_shadow_meta.y)){
        native_local_visibility_pending=true; shadow=0.0;
      }else if(visibility_route==LIGHT_VISIBILITY_ATLAS){
        let sh_word=native_local_sh_mask[light_shadow_id>>2u];
        let q=(sh_word>>((light_shadow_id&3u)*8u))&0xffu;
        if(q==255u){native_local_visibility_pending=true;shadow=0.0;}
        else{shadow=min(shadow,f32(q)*(1.0/254.0));}
      }
    }`
        : `if(shadow>0.0){
      let visibility_route=local_light_visibility_route(light_flags,light_shadow_id);
      if(visibility_route==LIGHT_VISIBILITY_EXACT){native_local_visibility_pending=true;shadow=0.0;}
      else if(visibility_route==LIGHT_VISIBILITY_ATLAS){
        let qv=vsm_sample_local_shadow_qualified(light_shadow_id,light_pos,geometry.position,geometry.geometric_normal,geometry.shading_normal,pixel,false,-1.0);
        if(!qv.valid){native_local_visibility_pending=true;shadow=0.0;}
        else{shadow=min(shadow,qv.visibility);}
      }
    }`
      : "";
  const ltcDecl = includeRectLights ? ltcGgxWgsl(ltcTexture) : "";
  const ltcParam = includeRectLights ? "\n  ltc_ctx: ptr<function, LtcPixelContext>," : "";
  const ltcArg = includeRectLights ? ", &ltc_ctx" : "";
  const ltcVarInit = includeRectLights
    ? "  var ltc_ctx: LtcPixelContext;\n  ltc_ctx.flags_coat_f = 0u;"
    : "";

  // Rect Direct has one light record and one nearest emitting point. Keeping
  // its full LTC/closure state out of the punctual branch removes overlapping
  // temporaries; visibility and both finite support checks retain the exact
  // canonical arithmetic and light/receiver provenance.
  // The exact producer consumes this invocation's actual physical sample.
  // Known atlas and unshadowed paths retain their existing fast integration.
  const exactRect = exactPrimary ? `if(primary_local_visibility(rt2,source.flags,source.shadow_id)<0.0){
    native_primary_consider(tuple,pixel_u,rt2,local_s1,world_pos,mapped_normal,view_dir,
      fast_surf,extended,surf_ext,ext_ready,primary_visibility_incident(&node,tuple,world_pos,pixel_u,shading_view.frame_index));
    return;
  }` : "";
  const exactPunctual = exactPrimary ? `if(primary_local_visibility(rt2,source.flags,source.shadow_id)<0.0){
    native_primary_consider(tuple,pixel_u,rt2,local_s1,world_pos,mapped_normal,view_dir,
      fast_surf,extended,surf_ext,ext_ready,primary_visibility_incident(&node,tuple,world_pos,pixel_u,shading_view.frame_index));
    return;
  }` : "";
  const deferredRectAccumulator = includeRectLights ? /* wgsl */ `
fn native_local_accumulate_rect(
  tuple:u32,slot:u32,pixel_u:vec2u,rt2:vec2u,local_s1:ClosureSlab1Load,
  world_pos:vec3f,mapped_normal:vec3f,view_dir:vec3f,
  fast_surf:ptr<function,NativeFastLocalSurface>,extended:bool,
  surf_ext:ptr<function,DeferredLocalSurfaceUnpacked>,ext_ready:ptr<function,u32>,
  ltc_ctx:ptr<function,LtcPixelContext>,reflected:ptr<function,ReflectedLight>) {
    let source = ${RECT_AREA_LIGHT_DESCRIPTOR.marshalling_method_read}(&node, slot);
    ${exactRect}
    if (!any(source.color != vec3f(0.0)) && !authored_rect_needs_sample(source)) {
      return;
    }
    let two_sided = (source.flags & ${LIGHT_FLAG_TWO_SIDED}u) != 0u;
    let to_point = world_pos - source.position;
    if (!two_sided && dot(to_point, source.direction) <= 0.0) {
      return;
    }
    let max_z_n =
      dot(-to_point, mapped_normal) +
      abs(dot(source.right_half, mapped_normal)) +
      abs(dot(source.up_half, mapped_normal));
    if (max_z_n <= 0.0) {
      let independent=closure_slab1_independent_kind(local_s1)!=0u;
      if ((rt2.y & ${OPAQUE_DEFERRED_FLAG_COAT}u) == 0u && !independent) {
        return;
      }
      let cn_chk = select(deferred_read_coat_normal_from_s1(local_s1, rt2.y, mapped_normal),closure_slab1_independent_normal(local_s1,mapped_normal),independent);
      let max_z_coat =
        dot(-to_point, cn_chk) +
        abs(dot(source.right_half, cn_chk)) +
        abs(dot(source.up_half, cn_chk));
      if (max_z_coat <= 0.0) {
        return;
      }
    }
    let light_flags = source.flags;
    let light_shadow_id = source.shadow_id;
    let light_pos = source.position;
    var shadow = 1.0;
    ${localShadowEval}
    if (shadow <= 0.0) { return; }
    let rx = max(dot(source.right_half, source.right_half), 1.0e-8);
    let ry = max(dot(source.up_half, source.up_half), 1.0e-8);
    let u = clamp(dot(to_point, source.right_half) / rx, -1.0, 1.0);
    let v = clamp(dot(to_point, source.up_half) / ry, -1.0, 1.0);
    let closest = source.position + source.right_half * u + source.up_half * v;
    let to_closest_vec = closest - world_pos;
    let dist2 = dot(to_closest_vec, to_closest_vec);
    if (source.distance > 0.0 && source.distance < 1.0e18 && dist2 >= source.distance * source.distance) {
      return;
    }

    if (shadow <= 0.0) { return; }
    native_ensure_fast_surface(pixel_u, mapped_normal, view_dir, fast_surf);
    if (closure_slab1_independent_kind(local_s1) != 0u) {
      // Exact analytic 2-lobe LTC for independent diffuse(mapped_normal) + glossy(independentGlossyNormal) closures
      // (zero re_direct_physical / StandardMaterial register spill, zero sampling noise!).
      let inv_dist_ind = inverseSqrt(max(dist2, 1.0e-10));
      var range_win_ind = 1.0;
      if (source.distance > 0.0 && source.distance < 1.0e18) {
        let ratio_i = (dist2 * inv_dist_ind) / source.distance;
        let r2_i = ratio_i * ratio_i;
        let w_i = saturate(1.0 - r2_i * r2_i);
        range_win_ind = w_i * w_i;
      }
      let to_cl_ind = select(-source.direction, to_closest_vec * inv_dist_ind, dist2 > 1.0e-10);
      let vis_ind = native_light_visibility(shadow, native_micro_aperture(dot(mapped_normal, to_cl_ind), (*fast_surf).occ_vis));
      var rect_le_ind = source.color;
      if (authored_rect_needs_sample(source)) {
        rect_le_ind = authored_rect_le_fast(&node, slot, source, normalize(world_pos - source.position));
      }
      let eff_ind = rect_le_ind * (vis_ind * range_win_ind * light_quadratic_smooth_factor(dist2, source.quadratic_smooth));
      let d_center_ind = source.position - world_pos;
      let behind_ind = dot(d_center_ind, cross(source.right_half, source.up_half)) < 0.0;
      var diff_ind = vec3f(0.0);
      if (max_z_n > 0.0 && any((*fast_surf).diffuse > vec3f(1.0e-5))) {
        let f_d = ltc_eval_rect_world(d_center_ind, source.right_half, source.up_half, mapped_normal, view_dir, vec4f(1.0, 0.0, 0.0, 1.0), behind_ind, true);
        diff_ind = eff_ind * (*fast_surf).diffuse * f_d;
      }
      var spec_ind = vec3f(0.0);
      if (any((*fast_surf).f0 > vec3f(1.0e-5))) {
        let n_gloss = closure_slab1_independent_normal(local_s1, mapped_normal);
        let max_z_g = dot(-to_point, n_gloss) + abs(dot(source.right_half, n_gloss)) + abs(dot(source.up_half, n_gloss));
        if (max_z_g > 0.0) {
          let ltc_g = ltc_prepare_base_pixel(n_gloss, view_dir, (*fast_surf).roughness, vec3f(1.0), 1.0);
          let f_g = ltc_eval_rect_world(d_center_ind, source.right_half, source.up_half, n_gloss, view_dir, ltc_ctx_inv_m(ltc_g), behind_ind, false);
          spec_ind = eff_ind * (*fast_surf).f0 * (ltc_ctx_spec_fresnel(ltc_g, 1.0) * f_g);
        }
      }
      let contrib_ind = diff_ind + spec_ind;
      if (all(vec3<bool>(finite_f32(contrib_ind.x), finite_f32(contrib_ind.y), finite_f32(contrib_ind.z)))) {
        (*reflected).diffuse += diff_ind;
        (*reflected).specular += spec_ind;
      }
      return;
    }
    if (!ltc_ctx_ready(*ltc_ctx)) {
      if (!extended) {
        *ltc_ctx = ltc_prepare_base_pixel(mapped_normal, view_dir, (*fast_surf).roughness, (*fast_surf).f0, (*fast_surf).f90);
      } else {
        ensure_direct_extended_surface(pixel_u, rt2, local_s1, surf_ext, ext_ready);
        *ltc_ctx = ltc_prepare_pixel(SurfaceGeometry(mapped_normal, mapped_normal, world_pos, view_dir), (*surf_ext).material);
      }
    }
    let inv_dist = inverseSqrt(max(dist2, 1.0e-10));
    var range_window = 1.0;
    if (source.distance > 0.0 && source.distance < 1.0e18) {
      let ratio = (dist2 * inv_dist) / source.distance;
      let r2 = ratio * ratio;
      let w = saturate(1.0 - r2 * r2);
      range_window = w * w;
    }
    let to_closest_dir = select(-source.direction, to_closest_vec * inv_dist, dist2 > 1.0e-10);
    let visibility = native_light_visibility(shadow, native_micro_aperture(dot(mapped_normal, to_closest_dir), (*fast_surf).occ_vis));
    var rect_le = source.color;
    if (authored_rect_needs_sample(source)) {
      let emit_dir = normalize(world_pos - source.position);
      rect_le = authored_rect_le_fast(&node, slot, source, emit_dir);
    }
    let smooth_atten = light_quadratic_smooth_factor(dist2, source.quadratic_smooth);
    let eff_radiance = rect_le * (visibility * range_window * smooth_atten);
    let ctx = *ltc_ctx;

    let d_center = source.position - world_pos;
    let behind = dot(d_center, cross(source.right_half, source.up_half)) < 0.0;
    let base_above = max_z_n > 0.0;
    let has_coat_ctx = ltc_ctx_has_coat(ctx);
    if (!base_above && (!has_coat_ctx || ltc_ctx_same_coat_normal(ctx))) {
      return;
    }
    let need_spec = base_above && ltc_ctx_need_spec_full(ctx);
    var f_diff = 0.0;
    var f_spec = 0.0;
    var coat_f = 0.0;
    let lobe_count = select(2u, 3u, has_coat_ctx);
    for (var lobe = 0u; lobe < lobe_count; lobe++) {
      if (lobe == 0u && !base_above) {
        continue;
      }
      if (lobe == 1u && !need_spec) {
        f_spec = f_diff;
        continue;
      }
      var ln = mapped_normal;
      if (lobe == 2u && !ltc_ctx_same_coat_normal(ctx)) {
        ln = deferred_read_coat_normal_from_s1(local_s1, rt2.y, mapped_normal);
      }
      let inv_m = select(
        select(ltc_ctx_coat_inv_m(ctx), ltc_ctx_inv_m(ctx), lobe == 1u),
        vec4f(1.0, 0.0, 0.0, 1.0),
        lobe == 0u
      );
      let val = ltc_eval_rect_world(d_center, source.right_half, source.up_half, ln, view_dir, inv_m, behind, lobe == 0u);
      if (lobe == 0u) {
        f_diff = val;
      } else if (lobe == 1u) {
        f_spec = val;
      } else {
        coat_f = val;
      }
    }
    var source_f90=(*fast_surf).f90;
    if extended{source_f90=(*surf_ext).material.specularF90;}
    let spec_fresnel = ltc_ctx_spec_fresnel(ctx,source_f90);
    let base_atten = ltc_ctx_base_attenuation(ctx);
    let coat_radiance = select(vec3f(0.0), eff_radiance * (ltc_ctx_coat_fresnel(ctx) * coat_f), has_coat_ctx);
    let total_diff = eff_radiance * (*fast_surf).diffuse * (f_diff * base_atten);
    let total_spec = eff_radiance * spec_fresnel * (f_spec * base_atten) + coat_radiance;
    let contrib = total_diff + total_spec;
    if (all(vec3<bool>(finite_f32(contrib.x), finite_f32(contrib.y), finite_f32(contrib.z)))) {
      (*reflected).diffuse += total_diff;
      (*reflected).specular += total_spec;
    }
}
` : "";

  const fastSurfaceWgsl = /* wgsl */ `
// Compact pixel surface cache (base+EON, vs ~70-float StandardMaterial) loaded ONCE lazily
// per pixel across all lights; eliminates Turing local-memory register spills on 8+ local lights.
struct NativeFastLocalSurface {
  diffuse: vec3f,
  roughness: f32,
  f0: vec3f,
  f90:f32,
  base_alpha: f32,
  ms_comp: vec3f,
  no_v: f32,
  occ_vis: f32,
  eon: f32,
  ready: u32,
}

fn native_ensure_fast_surface(
  pixel_u: vec2u,
  mapped_normal: vec3f,
  view_dir: vec3f,
  surf: ptr<function, NativeFastLocalSurface>
) {
  if ((*surf).ready != 0u) {
    return;
  }
  let rt0 = textureLoad(deferred_rt0, vec2i(pixel_u), 0);
  let rt1 = textureLoad(deferred_rt1, vec2i(pixel_u), 0);
  let roughness = deferred_decode_base_roughness(rt1.a);
  let f0 = rt1.rgb * rt1.rgb;
  let no_v = saturate(dot(mapped_normal, view_dir));
  let ms_p = clamp(roughness, 0.002, 1.0);
  let ms_p2 = ms_p * ms_p;
  let ms_e = clamp(
    1.0 - ms_p2 * (0.39976 + 0.24150 * no_v + 0.09411 * ms_p + 1.26988 * no_v * ms_p - 0.82848 * no_v * no_v - 0.46991 * ms_p2),
    0.28,
    1.0
  );
  (*surf).diffuse = rt0.rgb * rt0.rgb;
  (*surf).roughness = roughness;
  (*surf).f0 = f0;
  (*surf).f90=deferred_base_f90(rt1.a);
  (*surf).base_alpha = max(roughness * roughness, 1.0e-4);
  (*surf).ms_comp = vec3f(1.0) + f0 * (1.0 / ms_e - 1.0);
  (*surf).no_v = no_v;
  (*surf).occ_vis = rt0.a;
  (*surf).eon = closure_pool_eon_roughness(pixel_u);
  (*surf).ready = 1u;
}

// Algebraically identical to re_direct_physical when no extended closure slab (coat/fuzz/aniso/thin-film/SSS/EON) is active.
fn re_direct_standard_fast(incident: GpuPrimitiveTypeTable,n: vec3f,v: vec3f,surf: NativeFastLocalSurface,reflected: ptr<function,ReflectedLight>) {
  re_direct_base_eon(incident,n,v,surf.diffuse,surf.f0,surf.f90,surf.roughness,surf.base_alpha,surf.ms_comp,surf.no_v,surf.eon,reflected);
}

`;

  // Rect Fast is a physically classified base receiver. No extended material
  // unpack or full BRDF is reachable in this PSO. The same light count/order,
  // exact finite-support tests, LUT context and accumulation equations as the
  // generic Direct consumer are retained.
  const baseRect = /* wgsl */ `
  if (kind == 2u) {
    let source = ${RECT_AREA_LIGHT_DESCRIPTOR.marshalling_method_read}(&node, slot);
    if (!any(source.color != vec3f(0.0)) && !authored_rect_needs_sample(source)) { return; }
    let two_sided = (source.flags & ${LIGHT_FLAG_TWO_SIDED}u) != 0u;
    let to_point = world_pos - source.position;
    if (!two_sided && dot(to_point, source.direction) <= 0.0) { return; }
    let max_z_n = dot(-to_point,mapped_normal)+abs(dot(source.right_half,mapped_normal))+abs(dot(source.up_half,mapped_normal));
    if (max_z_n <= 0.0) { return; }
    light_flags=source.flags; light_shadow_id=source.shadow_id; light_pos=source.position;
    var shadow=1.0;
    ${localShadowEval}
    if (shadow<=0.0) { return; }
    let rx = max(dot(source.right_half,source.right_half),1.0e-8);
    let ry = max(dot(source.up_half,source.up_half),1.0e-8);
    let u = clamp(dot(to_point,source.right_half)/rx,-1.0,1.0);
    let v = clamp(dot(to_point,source.up_half)/ry,-1.0,1.0);
    let closest = source.position+source.right_half*u+source.up_half*v;
    let to_closest_vec = closest-world_pos;
    let dist2 = dot(to_closest_vec,to_closest_vec);
    if (source.distance>0.0 && source.distance<1.0e18 && dist2>=source.distance*source.distance) { return; }

    if (shadow<=0.0) { return; }
    native_ensure_fast_surface(pixel_u,mapped_normal,view_dir,fast_surf);
    if (!ltc_ctx_ready(*ltc_ctx)) {
      *ltc_ctx=ltc_prepare_base_pixel(mapped_normal,view_dir,(*fast_surf).roughness,(*fast_surf).f0,(*fast_surf).f90);
    }
    let inv_dist=inverseSqrt(max(dist2,1.0e-10));
    var range_window=1.0;
    if (source.distance>0.0 && source.distance<1.0e18) {
      let ratio=(dist2*inv_dist)/source.distance;
      let r2=ratio*ratio;
      let w=saturate(1.0-r2*r2);
      range_window=w*w;
    }
    let to_closest_dir=select(-source.direction,to_closest_vec*inv_dist,dist2>1.0e-10);
    let visibility=native_light_visibility(shadow,native_micro_aperture(dot(mapped_normal,to_closest_dir),(*fast_surf).occ_vis));
    var rect_le = source.color;
    if (authored_rect_needs_sample(source)) {
      let emit_dir = normalize(world_pos - source.position);
      rect_le = authored_rect_le_fast(&node, slot, source, emit_dir);
    }
    let smooth_atten = light_quadratic_smooth_factor(dist2, source.quadratic_smooth);
    let eff_radiance = rect_le * (visibility * range_window * smooth_atten);
    let ctx=*ltc_ctx;
    let d_center=source.position-world_pos;
    let behind=dot(d_center,cross(source.right_half,source.up_half))<0.0;
    let f_diff=ltc_eval_rect_world(d_center,source.right_half,source.up_half,mapped_normal,view_dir,vec4f(1.0,0.0,0.0,1.0),behind,true);
    var f_spec=f_diff;
    if ltc_ctx_need_spec_full(ctx) {
      f_spec=ltc_eval_rect_world(d_center,source.right_half,source.up_half,mapped_normal,view_dir,ltc_ctx_inv_m(ctx),behind,false);
    }
    let spec_fresnel=ltc_ctx_spec_fresnel(ctx,(*fast_surf).f90);
    let base_atten=ltc_ctx_base_attenuation(ctx);
    let total_diff=eff_radiance*(*fast_surf).diffuse*(f_diff*base_atten);
    let total_spec=eff_radiance*spec_fresnel*(f_spec*base_atten);
    let contrib=total_diff+total_spec;
    if all(vec3<bool>(finite_f32(contrib.x),finite_f32(contrib.y),finite_f32(contrib.z))) {
      (*reflected).diffuse+=total_diff;
      (*reflected).specular+=total_spec;
    }
    return;
  }
`;
  if (assumeBaseRoute && (!deferredPacked || !includeRectLights || assumeExtendedRoute || localShadows)) {
    throw new Error("native Local Rect Fast requires classified packed base receiver");
  }
  if (wavePreloadedSlab1 && (!deferredPacked || assumeBaseRoute || assumeExtendedRoute)) {
    throw new Error("preloaded Slab1 applies only to generic deferred Direct waves");
  }
  const shadingBody = assumeBaseRoute
    ? /* wgsl */ `
${DEFERRED_LOCAL_DIRECT_CLASSIFICATION_WGSL}
${DEFERRED_LOCAL_BASE_BRDF_WGSL}
${fastSurfaceWgsl}
fn native_local_accumulate_base(tuple:u32,pixel_u:vec2u,rt2:vec2u,world_pos:vec3f,mapped_normal:vec3f,view_dir:vec3f,
    fast_surf:ptr<function,NativeFastLocalSurface>,ltc_ctx:ptr<function,LtcPixelContext>,reflected:ptr<function,ReflectedLight>) {
  let slot=tuple & 0xffffffu;
  let kind=tuple >> 24u;
  var light_flags=0u;
  var light_shadow_id=0u;
  var light_pos=vec3f(0.0);
${baseRect}
  var inc_punctual:GpuPrimitiveTypeTable;
  if kind==0u {
    let source=${POINT_LIGHT_DESCRIPTOR.marshalling_method_read}(&node,slot);
    light_flags=source.flags;light_shadow_id=source.shadow_id;light_pos=source.position;
    inc_punctual=get_point_light_info(source,world_pos);
  } else {
    let source=${SPOT_LIGHT_DESCRIPTOR.marshalling_method_read}(&node,slot);
    light_flags=source.flags;light_shadow_id=source.shadow_id;light_pos=source.position;
    inc_punctual=get_spot_light_info(source,world_pos);
  }
  if (!any(inc_punctual.color!=vec3f(0.0)) || dot(mapped_normal,inc_punctual.direction)<=0.0) { return; }
  var shadow=1.0;

  ${localShadowEval}
  if shadow<=0.0 { return; }
  native_ensure_fast_surface(pixel_u,mapped_normal,view_dir,fast_surf);
  inc_punctual.color*=native_light_visibility(shadow,native_micro_aperture(dot(mapped_normal,inc_punctual.direction),(*fast_surf).occ_vis));
  re_direct_standard_fast(inc_punctual,mapped_normal,view_dir,*fast_surf,reflected);
}
fn shade_standard_material_direct(pixel_u:vec2u,dims:vec2u,reverse_z:f32,rt2:vec2u,world_pos:vec3f,mapped_normal:vec3f,view_dir:vec3f,view_depth:f32)->vec4f {
  var reflected:ReflectedLight;
  var fast_surf=NativeFastLocalSurface(vec3f(0.0),0.5,vec3f(0.04),1.0,0.25,vec3f(1.0),0.5,1.0,0.0,0u);
  var directional_mask=directional_lights_iteration_mask(&node);
  if directional_mask!=0u {
    native_ensure_fast_surface(pixel_u,mapped_normal,view_dir,&fast_surf);
    while directional_mask!=0u {
      let slot=countTrailingZeros(directional_mask);directional_mask&=~(1u<<slot);
      let source=${DIRECTIONAL_LIGHT_DESCRIPTOR.marshalling_method_read}(&node,slot);
      var incident=get_directional_light_info(source);
      incident.color*=native_light_visibility(1.0,native_micro_aperture(dot(mapped_normal,incident.direction),fast_surf.occ_vis));
      re_direct_standard_fast(incident,mapped_normal,view_dir,fast_surf,&reflected);
    }
  }
  if local_data.abi != 1u || local_data.epoch != local_parameters.context.x || local_data.frame != local_parameters.context.y || local_data.frame != shading_view.frame_index || local_parameters.grid.x != shading_view.width || local_parameters.grid.y != shading_view.height || local_data.publication != local_parameters.context.z || local_data.admitted != local_parameters.context.w || (local_data.flags & 12u) != 0u {
    return vec4f(vec3f(3.402823e38),1.0);
  }
  var ltc_ctx:LtcPixelContext;ltc_ctx.flags_coat_f=0u;
  var range=LocalLightLookup(0u,0u);
  if local_data.mode==2u {range=${lookup};}
  ${usePrecomputedMask ? "native_local_sh_mask = select(vec4u(0xffffffffu), native_sample_half_local_shadow_mask(pixel_u, dims, reverse_z), lighting_ranges.local_shadow_meta.y > 0u);" : ""}
  let total_local=local_light_receiver_count(range.count);
  for(var i=0u;i<total_local;i++) {
    let tuple=local_light_receiver_tuple(i,range.offset,range.count);
    native_local_accumulate_base(tuple,pixel_u,rt2,world_pos,mapped_normal,view_dir,&fast_surf,&ltc_ctx,&reflected);
  }
  return vec4f(reflected.diffuse+reflected.specular,1.0);
}
`
    : deferredPacked
    ? /* wgsl */ `
${DEFERRED_LOCAL_DIRECT_CLASSIFICATION_WGSL}
${DEFERRED_LOCAL_BASE_BRDF_WGSL}
${fastSurfaceWgsl}
// Extended material identity and decode are fixed once, lazily at the first eligible light.
fn ensure_direct_extended_surface(pixel_u:vec2u,rt2:vec2u,s1:ClosureSlab1Load,
  surf:ptr<function,DeferredLocalSurfaceUnpacked>,ready:ptr<function,u32>) {
  if (*ready == 0u) {
    *surf = deferred_surface_unpack_local_with_s1(pixel_u,rt2,s1);
    *ready = 1u;
  }
}

${exactPrimary ? `
fn primary_local_visibility(rt2:vec2u,flags:u32,slot:u32)->f32 {
  if((rt2.y & ${OPAQUE_DEFERRED_FLAG_RECEIVES_SHADOW}u)==0u){return 1.0;}
  let route=local_light_visibility_route(flags,slot);
  if(route==LIGHT_VISIBILITY_EXACT){return -1.0;}
  if(route!=LIGHT_VISIBILITY_ATLAS){return 1.0;}
  if(slot>=lighting_ranges.local_shadow_meta.y){return -1.0;}
  let q=(native_local_sh_mask[slot>>2u]>>((slot&3u)*8u))&255u;
  return select(f32(q)*(1.0/254.0),-1.0,q==255u);
}
fn native_primary_consider(tuple:u32,pixel_u:vec2u,rt2:vec2u,local_s1:ClosureSlab1Load,
  world_pos:vec3f,mapped_normal:vec3f,view_dir:vec3f,fast_surf:ptr<function,NativeFastLocalSurface>,
  extended:bool,surf_ext:ptr<function,DeferredLocalSurfaceUnpacked>,ext_ready:ptr<function,u32>,
  sample:GpuPrimitiveTypeTable) {
  if(any(sample.color<vec3f(0.0))||!all(vec3<bool>(finite_f32(sample.color.x),finite_f32(sample.color.y),finite_f32(sample.color.z)))){
    primary_visibility_invalid=true;return;
  }
  if(!any(sample.color>vec3f(0.0))){return;}
  native_ensure_fast_surface(pixel_u,mapped_normal,view_dir,fast_surf);
  var incident=sample;
  incident.color*=native_light_visibility(1.0,native_micro_aperture(dot(mapped_normal,incident.direction),(*fast_surf).occ_vis));
  var response:ReflectedLight;
  if(!extended){
    re_direct_standard_fast(incident,mapped_normal,view_dir,*fast_surf,&response);
  }else{
    ensure_direct_extended_surface(pixel_u,rt2,local_s1,surf_ext,ext_ready);
    re_direct_physical(incident,SurfaceGeometry(mapped_normal,(*surf_ext).geometry_normal,world_pos,view_dir),(*surf_ext).material,&response);
  }
  primary_visibility_consider(pixel_u,shading_view.frame_index,tuple,world_pos,sample, response);
}
` : ""}
${deferredRectAccumulator}
fn native_local_accumulate(
  tuple: u32,
  pixel_u: vec2u,
  rt2: vec2u,
  local_s1: ClosureSlab1Load,
  world_pos: vec3f,
  mapped_normal: vec3f,
  view_dir: vec3f,
  fast_surf: ptr<function, NativeFastLocalSurface>,
  extended: bool,
  surf_ext: ptr<function, DeferredLocalSurfaceUnpacked>,
  ext_ready: ptr<function, u32>,${ltcParam}
  reflected: ptr<function, ReflectedLight>
) {
  let slot = tuple & 0xffffffu;
  let kind = tuple >> 24u;
  if (kind == 2u) {
    ${includeRectLights ? "native_local_accumulate_rect(tuple,slot,pixel_u,rt2,local_s1,world_pos,mapped_normal,view_dir,fast_surf,extended,surf_ext,ext_ready,ltc_ctx,reflected);" : ""}
    return;
  }
  var light_flags = 0u;
  var light_shadow_id = 0u;
  var light_pos = vec3f(0.0);
  var inc_punctual: GpuPrimitiveTypeTable;
  {
    if (kind == 0u) {
      let source = ${POINT_LIGHT_DESCRIPTOR.marshalling_method_read}(&node, slot);
      ${exactPunctual}
      light_flags = source.flags;
      light_shadow_id = source.shadow_id;
      light_pos = source.position;
      inc_punctual = get_point_light_info(source, world_pos);
    } else {
      let source = ${SPOT_LIGHT_DESCRIPTOR.marshalling_method_read}(&node, slot);
      ${exactPunctual}
      light_flags = source.flags;
      light_shadow_id = source.shadow_id;
      light_pos = source.position;
      inc_punctual = get_spot_light_info(source, world_pos);
    }
    if (!any(inc_punctual.color != vec3f(0.0))) {
      return;
    }
    var can_light = dot(mapped_normal, inc_punctual.direction) > 0.0;
    if (!can_light) {
      let has_trans = (rt2.y & ${OPAQUE_DEFERRED_FLAG_TRANSLUCENT}u) != 0u;
      let has_coat = (rt2.y & ${OPAQUE_DEFERRED_FLAG_COAT}u) != 0u;
      let independent = closure_slab1_independent_kind(local_s1)!=0u;
      can_light = has_trans || (has_coat && dot(deferred_read_coat_normal_from_s1(local_s1, rt2.y, mapped_normal), inc_punctual.direction) > 0.0) ||
        (independent && dot(closure_slab1_independent_normal(local_s1,mapped_normal),inc_punctual.direction)>0.0);
    }
    if (!can_light) {
      return;
    }
  }

  var shadow = 1.0;

  ${localShadowEval}
  if (shadow <= 0.0) {
    return;
  }
  native_ensure_fast_surface(pixel_u, mapped_normal, view_dir, fast_surf);

  {
    inc_punctual.color *= native_light_visibility(shadow, native_micro_aperture(dot(mapped_normal, inc_punctual.direction), (*fast_surf).occ_vis));
    if (!extended) {
      re_direct_standard_fast(inc_punctual, mapped_normal, view_dir, *fast_surf, reflected);
    } else {
      ensure_direct_extended_surface(pixel_u,rt2,local_s1,surf_ext,ext_ready);
      let geom_ps = SurfaceGeometry(mapped_normal, (*surf_ext).geometry_normal, world_pos, view_dir);
      re_direct_physical(inc_punctual, geom_ps, (*surf_ext).material, reflected);
    }
  }
}

fn shade_standard_material_direct(
  pixel_u: vec2u,
  dims: vec2u,
  reverse_z: f32,
  rt2: vec2u,
  world_pos: vec3f,
  mapped_normal: vec3f,
  view_dir: vec3f,
  view_depth: f32${wavePreloadedSlab1 ? ", wave_s1:ClosureSlab1Load, wave_preloaded:bool" : ""}
) -> vec4f {
  ${exactPrimary ? "primary_visibility_begin(pixel_u,shading_view.frame_index);" : ""}
  var reflected:ReflectedLight;
  var fast_surf = NativeFastLocalSurface(vec3f(0.0),0.5,vec3f(0.04),1.0, 0.25, vec3f(1.0), 0.5, 1.0, 0.0, 0u);
  ${wavePreloadedSlab1 ? `var route:NativeLocalClosureRoute;
  if wave_preloaded {
    route=NativeLocalClosureRoute(deferred_local_requires_extended_from_s1(rt2.y,wave_s1),wave_s1);
  } else {
    route=deferred_local_load_route(pixel_u,rt2.y);
  }` : `let route = ${assumeExtendedRoute ? "NativeLocalClosureRoute(true,closure_pool_load_slab1(pixel_u))" : "deferred_local_load_route(pixel_u, rt2.y)"};`}
  let extended = route.extended;
  let local_s1 = route.s1;
  var surf_ext: DeferredLocalSurfaceUnpacked;
  var ext_ready = 0u;
  var directional_mask = directional_lights_iteration_mask(&node);
  if (directional_mask != 0u) {
    native_ensure_fast_surface(pixel_u, mapped_normal, view_dir, &fast_surf);
    if (!extended) {
      while directional_mask != 0u {
        let slot = countTrailingZeros(directional_mask);
        directional_mask &= ~(1u << slot);
        let source = ${DIRECTIONAL_LIGHT_DESCRIPTOR.marshalling_method_read}(&node, slot);
        ${exactPrimary ? `if((rt2.y & ${OPAQUE_DEFERRED_FLAG_RECEIVES_SHADOW}u)!=0u && (source.flags & ${LIGHT_FLAG_SOURCE_SHADOW}u)!=0u){
          let tuple=(3u<<24u)|slot;
          native_primary_consider(tuple,pixel_u,rt2,local_s1,world_pos,mapped_normal,view_dir,&fast_surf,extended,&surf_ext,&ext_ready,
            primary_visibility_incident(&node,tuple,world_pos,pixel_u,shading_view.frame_index));
          continue;
        }` : ""}
        var incident = get_directional_light_info(source);
        incident.color *= native_light_visibility(1.0, native_micro_aperture(dot(mapped_normal, incident.direction), fast_surf.occ_vis));
        re_direct_standard_fast(incident, mapped_normal, view_dir, fast_surf, &reflected);
      }
    } else {
      ensure_direct_extended_surface(pixel_u,rt2,local_s1,&surf_ext,&ext_ready);
      let geom_d = SurfaceGeometry(mapped_normal, surf_ext.geometry_normal, world_pos, view_dir);
      while directional_mask != 0u {
        let slot = countTrailingZeros(directional_mask);
        directional_mask &= ~(1u << slot);
        let source = ${DIRECTIONAL_LIGHT_DESCRIPTOR.marshalling_method_read}(&node, slot);
        ${exactPrimary ? `if((rt2.y & ${OPAQUE_DEFERRED_FLAG_RECEIVES_SHADOW}u)!=0u && (source.flags & ${LIGHT_FLAG_SOURCE_SHADOW}u)!=0u){
          let tuple=(3u<<24u)|slot;
          native_primary_consider(tuple,pixel_u,rt2,local_s1,world_pos,mapped_normal,view_dir,&fast_surf,extended,&surf_ext,&ext_ready,
            primary_visibility_incident(&node,tuple,world_pos,pixel_u,shading_view.frame_index));
          continue;
        }` : ""}
        var incident = get_directional_light_info(source);
        incident.color *= native_light_visibility(1.0, native_micro_aperture(dot(mapped_normal, incident.direction), fast_surf.occ_vis));
        re_direct_physical(incident, geom_d, surf_ext.material, &reflected);
      }
    }
  }
  if local_data.abi != 1u || local_data.epoch != local_parameters.context.x || local_data.frame != local_parameters.context.y || local_data.frame != shading_view.frame_index || local_parameters.grid.x != shading_view.width || local_parameters.grid.y != shading_view.height || local_data.publication != local_parameters.context.z || local_data.admitted != local_parameters.context.w || (local_data.flags & 12u) != 0u {
    ${exactPrimary ? "primary_visibility_invalid=true;primary_visibility_finalize();native_local_visibility_pending=true;" : ""}
    return vec4f(vec3f(3.402823e38),1.0);
  }
${ltcVarInit}
  var range = LocalLightLookup(0u, 0u);
  if (local_data.mode == 2u) {
    range = ${lookup};
  }
  // LightDatabase activeLocalLightIds + disjoint global/cluster assignment in local_light_work.ts
  // guarantee strictly unique tuples per receiver (O(N^2) per-pixel dedup deleted).
  ${usePrecomputedMask ? "native_local_sh_mask = select(vec4u(0xffffffffu), native_sample_half_local_shadow_mask(pixel_u, dims, reverse_z), lighting_ranges.local_shadow_meta.y > 0u);" : ""}
  let total_local = local_light_receiver_count(range.count);
  for (var i = 0u; i < total_local; i++) {
    let tuple = local_light_receiver_tuple(i, range.offset, range.count);
    native_local_accumulate(tuple, pixel_u, rt2, local_s1, world_pos, mapped_normal, view_dir, &fast_surf, extended, &surf_ext, &ext_ready${ltcArg}, &reflected);
  }
  ${exactPrimary ? "primary_visibility_finalize(); native_local_visibility_pending=native_primary_visibility_demand.valid!=0u;" : ""}
  let canopy_atten=select(1.0,closure_slab1_canopy_atten(local_s1),local_s1.valid&&(rt2.y & ${OPAQUE_DEFERRED_FLAG_CANOPY}u)!=0u);
  return vec4f(reflected.diffuse + reflected.specular,canopy_atten);
}`
    : /* wgsl */ `
${""}
fn native_local_accumulate(tuple: u32, geometry: SurfaceGeometry, material: StandardMaterial, occlusion: NativeSurfaceOcclusion, pixel: vec2f, ltc_ctx: ptr<function, LtcPixelContext>, reflected: ptr<function, ReflectedLight>) {
  let slot = tuple & 0xffffffu;
  let kind = tuple >> 24u;
  var light_flags = 0u;
  var light_shadow_id = 0u;
  var light_pos = vec3f(0.0);
  var inc_punctual: GpuPrimitiveTypeTable;
  if (kind == 2u) {
    let source = ${RECT_AREA_LIGHT_DESCRIPTOR.marshalling_method_read}(&node, slot);
    // Unshadowed authored source is a true sample of the original emission, not LTC at the center.
    // Shadowed authored sources require a qualified actual visibility route at frame admission.
    if (${"authored_rect_needs_sample(source) || material.independentKind != 0u"}) {
      ${""}
      ${finalPixel&&localShadows?`if ((source.flags & ${LIGHT_FLAG_SOURCE_SHADOW}u) != 0u) { native_local_visibility_pending=true; return; }`:""}
      let xi=authored_light_sample_xi(vec2u(pixel),shading_view.frame_index,tuple);
      ${"re_direct_physical(authored_rect_sample_incident(&node,slot,source,geometry.position,xi),geometry,material,reflected);"}
      return;
    }
    if (!any(source.color != vec3f(0.0))) {
      return;
    }
    let two_sided = (source.flags & ${LIGHT_FLAG_TWO_SIDED}u) != 0u;
    let to_point = geometry.position - source.position;
    if (!two_sided && dot(to_point, source.direction) <= 0.0) {
      return;
    }
    let n = geometry.shading_normal;
    let max_z_n =
      dot(-to_point, n) +
      abs(dot(source.right_half, n)) +
      abs(dot(source.up_half, n));
    if (max_z_n <= 0.0) {
      let max_z_coat = select(
        -1.0,
        dot(-to_point, material.coatNormal) +
          abs(dot(source.right_half, material.coatNormal)) +
          abs(dot(source.up_half, material.coatNormal)),
        material.coatFactor > 0.0
      );
      if (max_z_coat <= 0.0) {
        return;
      }
    }
    let rx = max(dot(source.right_half, source.right_half), 1.0e-8);
    let ry = max(dot(source.up_half, source.up_half), 1.0e-8);
    let u = clamp(dot(to_point, source.right_half) / rx, -1.0, 1.0);
    let v = clamp(dot(to_point, source.up_half) / ry, -1.0, 1.0);
    let closest = source.position + source.right_half * u + source.up_half * v;
    let to_closest_vec = closest - geometry.position;
    let dist2 = dot(to_closest_vec, to_closest_vec);
    if (source.distance > 0.0 && source.distance < 1.0e18 && dist2 >= source.distance * source.distance) {
      return;
    }
    light_flags = source.flags;
    light_shadow_id = source.shadow_id;
    light_pos = source.position;
  } else {
    if (kind == 0u) {
      let source = ${POINT_LIGHT_DESCRIPTOR.marshalling_method_read}(&node, slot);
      ${""}
      if (source.quadratic_smooth > 0.0 || (material.independentKind != 0u && source.radius > 0.0)) {
        ${finalPixel&&localShadows?`if ((source.flags & ${LIGHT_FLAG_SOURCE_SHADOW}u) != 0u) { native_local_visibility_pending=true; return; }`:""}
        let xi=authored_light_sample_xi(vec2u(pixel),shading_view.frame_index,tuple);
        ${"re_direct_physical(sample_finite_point_incident(source,geometry.position,xi),geometry,material,reflected);"}
        return;
      }
      light_flags = source.flags;
      light_shadow_id = source.shadow_id;
      light_pos = source.position;
      inc_punctual = get_point_light_info(source, geometry.position);
    } else {
      let source = ${SPOT_LIGHT_DESCRIPTOR.marshalling_method_read}(&node, slot);
      ${""}
      if (source.quadratic_smooth > 0.0 || (material.independentKind != 0u && source.radius > 0.0)) {
        ${finalPixel&&localShadows?`if ((source.flags & ${LIGHT_FLAG_SOURCE_SHADOW}u) != 0u) { native_local_visibility_pending=true; return; }`:""}
        let xi=authored_light_sample_xi(vec2u(pixel),shading_view.frame_index,tuple);
        ${"re_direct_physical(sample_finite_spot_incident(source,geometry.position,xi),geometry,material,reflected);"}
        return;
      }
      light_flags = source.flags;
      light_shadow_id = source.shadow_id;
      light_pos = source.position;
      inc_punctual = get_spot_light_info(source, geometry.position);
    }
    if (!any(inc_punctual.color != vec3f(0.0))) {
      return;
    }
    let can_light =
      dot(geometry.shading_normal, inc_punctual.direction) > 0.0 ||
      material.translucencyWeight > 0.0 ||
      (material.coatFactor > 0.0 && dot(material.coatNormal, inc_punctual.direction) > 0.0);
    if (!can_light${""}) {
      return;
    }
  }

  var shadow = 1.0;

  ${localShadowEval}
  if (shadow <= 0.0) {
    return;
  }

  if (kind == 2u) {
    let source = ${RECT_AREA_LIGHT_DESCRIPTOR.marshalling_method_read}(&node, slot);
    let to_point = geometry.position - source.position;
    let rx = max(dot(source.right_half, source.right_half), 1.0e-8);
    let ry = max(dot(source.up_half, source.up_half), 1.0e-8);
    let u = clamp(dot(to_point, source.right_half) / rx, -1.0, 1.0);
    let v = clamp(dot(to_point, source.up_half) / ry, -1.0, 1.0);
    let closest = source.position + source.right_half * u + source.up_half * v;
    let to_closest_vec = closest - geometry.position;
    let dist2 = dot(to_closest_vec, to_closest_vec);
    let inv_dist = inverseSqrt(max(dist2, 1.0e-10));
    var range_window = 1.0;
    if (source.distance > 0.0 && source.distance < 1.0e18) {
      let ratio = (dist2 * inv_dist) / source.distance;
      let r2 = ratio * ratio;
      let w = saturate(1.0 - r2 * r2);
      range_window = w * w;
    }
    let to_closest_dir = select(-source.direction, to_closest_vec * inv_dist, dist2 > 1.0e-10);
    if (!ltc_ctx_ready(*ltc_ctx)) {
      *ltc_ctx = ltc_prepare_pixel(geometry, material);
    }
    let visibility = native_light_visibility(shadow, native_micro_visibility(to_closest_dir, occlusion));
    re_direct_rect_area_prepared(
      source.position,
      source.right_half,
      source.up_half,
      source.color * (visibility * range_window),
      geometry,
      material,
      *ltc_ctx,
      reflected
    );
  } else {
    inc_punctual.color *= native_light_visibility(shadow, native_micro_visibility(inc_punctual.direction, occlusion));
    re_direct_physical(inc_punctual, geometry, material, reflected);
  }
}
fn shade_standard_material_direct(material: StandardMaterial, geometry: SurfaceGeometry, pixel: vec2f, view_depth: f32, occlusion: NativeSurfaceOcclusion) -> vec3f {
  var reflected: ReflectedLight;
  var directional_mask = directional_lights_iteration_mask(&node);
  while directional_mask != 0u {
    let slot = countTrailingZeros(directional_mask);
    directional_mask &= ~(1u << slot);
    let source = ${DIRECTIONAL_LIGHT_DESCRIPTOR.marshalling_method_read}(&node, slot);
    var incident = get_directional_light_info(source);
    // LightDatabase rejects authored directional shadow references before publication.
    // Directional VSM belongs exclusively to Physical Sun's mask consumer.
    incident.color *= native_light_visibility(1.0, native_micro_visibility(incident.direction, occlusion));
    re_direct_physical(incident, geometry, material, &reflected);
  }
  // Poison stale output for the HDR numeric gate; rgba16float may clamp the sentinel.
  if local_data.abi != 1u || local_data.epoch != local_parameters.context.x || local_data.frame != local_parameters.context.y || local_data.frame != shading_view.frame_index || local_parameters.grid.x != shading_view.width || local_parameters.grid.y != shading_view.height || local_data.publication != local_parameters.context.z || local_data.admitted != local_parameters.context.w || (local_data.flags & 12u) != 0u {
    ${"return vec3f(3.402823e38);"}
  }
  var ltc_ctx: LtcPixelContext;
  ltc_ctx.flags_coat_f = 0u;
  var range = LocalLightLookup(0u, 0u);
  if (local_data.mode == 2u) {
    range = ${lookup};
  }
  let total_local = local_light_receiver_count(range.count);
  for (var i = 0u; i < total_local; i++) {
    let tuple = local_light_receiver_tuple(i, range.offset, range.count);
    native_local_accumulate(tuple, geometry, material, occlusion, pixel, &ltc_ctx, &reflected);
  }
  // Direct-only diagnostics exclude emission without subtractive cancellation.
  let emissive = select(material.emissive, vec3f(0.0), shading_view.lighting_mode == 4u);
  return reflected.diffuse + reflected.specular + emissive;
}`;
  return {
    declarations: /* wgsl */ `
${LOCAL_LIGHT_TYPES_WGSL}
@group(1) @binding(1) var<uniform> local_parameters: LocalLightParameters;
${lookupDeclaration}
@group(1) @binding(3) var<storage, read> local_data: LocalLightData;
${localLightConsumerHelpersWgsl("local_data", "local_light")}
`,
    source: /* wgsl */ `
const PI: f32 = 3.1415926535897932384626433832795;
const RECIPROCAL_PI: f32 = 0.318309886183790671537767526745028724;
const EPSILON: f32 = 1e-6;
fn saturate(value: f32) -> f32 {
  return clamp(value, 0.0, 1.0);
}

${LIGHT_DATABASE_READ_CHUNK.compile().text}
${LIGHTING_BRDF_TYPES_WGSL}
${LIGHTING_BRDF_MATH_WGSL}
${ltcDecl}
${localShadowHelpers}
${localVisibilityPending}
${exactPrimary ? PRIMARY_VISIBILITY_WGSL : ""}
${shadingBody}
`,
  };
}

/** Core types/math needed by physical Sun/VSM when the scene has no local-light consumer. */
export function nativeLightingCoreWgsl(): string {
  return `const PI: f32 = 3.1415926535897932384626433832795;
const RECIPROCAL_PI: f32 = 0.318309886183790671537767526745028724;
const EPSILON: f32 = 1e-6;
struct GpuPrimitiveTypeTable {
  direction: vec3f,
  color: vec3f,
  radius: f32,
  distance: f32,
}
${LOCAL_LIGHT_TYPES_WGSL}
${LIGHTING_BRDF_TYPES_WGSL}
${LIGHTING_BRDF_MATH_WGSL}`;
}

export const NATIVE_LOCAL_LIGHTING = nativeLocalLighting();
