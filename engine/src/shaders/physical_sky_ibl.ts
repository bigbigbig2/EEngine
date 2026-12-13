import { ATMOSPHERE_RUNTIME_WGSL } from "./atmosphere/runtime.js";
import { cloudBindingsWgsl, CLOUD_IBL_WGSL } from "./clouds.js";

/** Analytic solid-angle radiance injection for 0..1400 m cloud-to-ground forked lightning channels
 * (USGRF Pillar 1). Ensures SkyCloudField + SH-L2 capture below-cloud lightning on frame f0 with
 * strict 0.000 contribution when bolt_top_intensity.w <= 0. */
export const SKY_LIGHTNING_BOLT_SPLAT_WGSL = /* wgsl */ `
fn sky_eval_lightning_bolt_splat(
  camera_world_m: vec3f,
  direction: vec3f,
  bolt_top_m: vec3f,
  bolt_ground_m: vec3f,
  bolt_intensity: f32,
  bolt_color: vec3f
) -> vec3f {
  if (bolt_intensity <= 1e-5) {
    return vec3f(0.0);
  }
  let ab = bolt_top_m - bolt_ground_m;
  let ab_len2 = dot(ab, ab);
  if (ab_len2 <= 1.0) {
    return vec3f(0.0);
  }
  // Closest point on the vertical/slanted lightning channel segment [bolt_ground_m, bolt_top_m] to ray (cam, dir).
  let ca = bolt_ground_m - camera_world_m;
  let d_dot_ab = dot(direction, ab);
  let d_dot_ca = dot(direction, ca);
  let ab_dot_ca = dot(ab, ca);
  let denom = max(ab_len2 - d_dot_ab * d_dot_ab, 1e-3);
  let s = clamp((d_dot_ab * d_dot_ca - ab_dot_ca) / denom, 0.0, 1.0);
  let closest_pt = bolt_ground_m + ab * s;
  let to_pt = closest_pt - camera_world_m;
  let dist_m = max(length(to_pt), 10.0);
  let pt_dir = to_pt / dist_m;
  let cos_ang = clamp(dot(direction, pt_dir), -1.0, 1.0);
  let sin2_ang = max(1.0 - cos_ang * cos_ang, 0.0);
  // Core channel + atmospheric Mie corona (broadened gently to match 64x64 octahedral texel solid angle)
  let core = exp(-sin2_ang * 140.0);
  let corona = exp(-sin2_ang * 14.0) * 0.28;
  let inv_dist_scale = clamp(900.0 / dist_m, 0.08, 4.0);
  return bolt_color * (bolt_intensity * inv_dist_scale * (core + corona) * select(0.0, 1.0, cos_ang > 0.0));
}
`;

export function physicalSkyRadianceWgsl(clouds = false): string {
  return PHYSICAL_SKY_RADIANCE_WGSL.replace(
    "@compute @workgroup_size(8,8,1)",
    `${
      clouds
        ? cloudBindingsWgsl(0, 6, false) + "\n" + CLOUD_IBL_WGSL
        : ""
    }\n@compute @workgroup_size(8,8,1)`,
  )
    .replace("let value = atmosphere_sky_radiance_lut", "var value = atmosphere_sky_radiance_lut")
    .replace(
      "  textureStore(output_radiance",
      clouds
        ? `
  let cloud_opt = cloud_eval_ibl(probe.camera_world, direction, transmittance, lut_sampler);
  value = (cloud_opt.luminance * probe.sky_scale) + value * cloud_opt.transmittance;
  let cam_m = probe.camera_world * (probe.world_to_unit * 1000.0);
  value += sky_eval_lightning_bolt_splat(
    cam_m,
    direction,
    probe.bolt_top_intensity.xyz,
    probe.bolt_ground_flash.xyz,
    probe.bolt_top_intensity.w,
    probe.bolt_color_pad.rgb
  ) * probe.sky_scale;
  textureStore(output_radiance`
        : `
  let cam_m = probe.camera_world * (probe.world_to_unit * 1000.0);
  value += sky_eval_lightning_bolt_splat(
    cam_m,
    direction,
    probe.bolt_top_intensity.xyz,
    probe.bolt_ground_flash.xyz,
    probe.bolt_top_intensity.w,
    probe.bolt_color_pad.rgb
  ) * probe.sky_scale;
  textureStore(output_radiance`,
    );
}

/**
 * USGRF Pillar 1: Single-pass 0-frame 64x64 SkyCloudField octahedral radiance + workgroup LDS SH-L2 partial
 * reduction (8x8 workgroups = 64 WGs -> 64x9 vec4f partials), plus 1-WG SH-L2 finalize (9xvec4f = 144 B)
 * and analytic Clamped-Cosine SH-L2 -> 34x35 diffuse atlas pass.
 */
export const SKY_CLOUD_FIELD_RADIANCE_SH_WGSL = /* wgsl */ `
${ATMOSPHERE_RUNTIME_WGSL}
${SKY_LIGHTNING_BOLT_SPLAT_WGSL}
struct SkyProbe {
  sun_direction: vec3f,
  sky_scale: f32,
  camera_world: vec3f,
  world_to_unit: f32,
  tile: vec4u,
  bolt_top_intensity: vec4f,
  bolt_ground_flash: vec4f,
  bolt_color_pad: vec4f,
};
@group(0) @binding(0) var<uniform> probe: SkyProbe;
@group(0) @binding(1) var<uniform> environment: PhysicalEnvironmentParameters;
@group(0) @binding(2) var transmittance: texture_2d<f32>;
@group(0) @binding(3) var sky_view: texture_2d<f32>;
@group(0) @binding(4) var lut_sampler: sampler;
@group(0) @binding(5) var output_radiance: texture_storage_2d<rgba16float, write>;
${cloudBindingsWgsl(0, 6, false)}
${CLOUD_IBL_WGSL}
@group(0) @binding(15) var<storage, read_write> sh_partials: array<vec4f>;

fn oct_decode(uv: vec2f) -> vec3f {
  let p = uv * 2.0 - 1.0;
  var d = vec3f(p, 1.0 - abs(p.x) - abs(p.y));
  let f = max(-d.z, 0.0);
  d.x += select(f, -f, d.x > 0.0);
  d.y += select(f, -f, d.y > 0.0);
  return normalize(d);
}

// Exact solid angle of a texel on the octahedral map (Jacobian = 4 / (|x|+|y|+|z|)^3 * du * dv).
fn oct_texel_solid_angle(uv: vec2f, inv_dim: f32) -> f32 {
  let p = uv * 2.0 - 1.0;
  var v = vec3f(p, 1.0 - abs(p.x) - abs(p.y));
  let f = max(-v.z, 0.0);
  v.x += select(f, -f, v.x > 0.0);
  v.y += select(f, -f, v.y > 0.0);
  let len = length(v);
  let duv = 2.0 * inv_dim;
  return (duv * duv) / max(len * len * len, 1e-5);
}

var<workgroup> wg_sh0: array<vec3f, 64>;
var<workgroup> wg_sh1: array<vec3f, 64>;
var<workgroup> wg_sh2: array<vec3f, 64>;
var<workgroup> wg_sh3: array<vec3f, 64>;
var<workgroup> wg_sh4: array<vec3f, 64>;
var<workgroup> wg_sh5: array<vec3f, 64>;
var<workgroup> wg_sh6: array<vec3f, 64>;
var<workgroup> wg_sh7: array<vec3f, 64>;
var<workgroup> wg_sh8: array<vec3f, 64>;

@compute @workgroup_size(8, 8, 1)
fn radiance_sh(
  @builtin(global_invocation_id) id: vec3u,
  @builtin(workgroup_id) wg_id: vec3u,
  @builtin(local_invocation_index) lane: u32
) {
  let dims = textureDimensions(output_radiance);
  let in_bounds = all(id.xy < dims);
  var rad = vec3f(0.0);
  var d_omega = 0.0;
  var dir = vec3f(0.0, 1.0, 0.0);

  if (in_bounds) {
    let inv_dim = 1.0 / f32(dims.x);
    let uv = (vec2f(id.xy) + 0.5) * inv_dim;
    dir = oct_decode(uv);
    d_omega = oct_texel_solid_angle(uv, inv_dim);
    let pos = atmosphere_world_to_planet_radius(
      probe.camera_world,
      probe.world_to_unit,
      environment.bottom_radius
    );
    var value = atmosphere_sky_radiance_lut(
      pos,
      dir,
      environment,
      transmittance,
      sky_view,
      lut_sampler
    ) * probe.sky_scale;
    let cloud_opt = cloud_eval_ibl(probe.camera_world, dir, transmittance, lut_sampler);
    value = (cloud_opt.luminance * probe.sky_scale) + value * cloud_opt.transmittance;
    let cam_m = probe.camera_world * (probe.world_to_unit * 1000.0);
    value += sky_eval_lightning_bolt_splat(
      cam_m,
      dir,
      probe.bolt_top_intensity.xyz,
      probe.bolt_ground_flash.xyz,
      probe.bolt_top_intensity.w,
      probe.bolt_color_pad.rgb
    ) * probe.sky_scale;
    rad = clamp(max(value, vec3f(0.0)), vec3f(0.0), vec3f(65000.0));
    textureStore(output_radiance, id.xy, vec4f(rad, 1.0));
  }

  // Real orthonormal SH-L2 basis (Ramamoorthi & Hanrahan 2001)
  let rw = rad * d_omega;
  wg_sh0[lane] = rw * 0.28209479;
  wg_sh1[lane] = rw * (0.48860251 * dir.y);
  wg_sh2[lane] = rw * (0.48860251 * dir.z);
  wg_sh3[lane] = rw * (0.48860251 * dir.x);
  wg_sh4[lane] = rw * (1.09254843 * dir.x * dir.y);
  wg_sh5[lane] = rw * (1.09254843 * dir.y * dir.z);
  wg_sh6[lane] = rw * (0.31539157 * (3.0 * dir.z * dir.z - 1.0));
  wg_sh7[lane] = rw * (1.09254843 * dir.x * dir.z);
  wg_sh8[lane] = rw * (0.54627422 * (dir.x * dir.x - dir.y * dir.y));
  workgroupBarrier();

  for (var stride = 32u; stride > 0u; stride >>= 1u) {
    if (lane < stride) {
      wg_sh0[lane] += wg_sh0[lane + stride];
      wg_sh1[lane] += wg_sh1[lane + stride];
      wg_sh2[lane] += wg_sh2[lane + stride];
      wg_sh3[lane] += wg_sh3[lane + stride];
      wg_sh4[lane] += wg_sh4[lane + stride];
      wg_sh5[lane] += wg_sh5[lane + stride];
      wg_sh6[lane] += wg_sh6[lane + stride];
      wg_sh7[lane] += wg_sh7[lane + stride];
      wg_sh8[lane] += wg_sh8[lane + stride];
    }
    workgroupBarrier();
  }

  if (lane == 0u) {
    let wg_cols = max((dims.x + 7u) >> 3u, 1u);
    let base = (wg_id.y * wg_cols + wg_id.x) * 9u;
    sh_partials[base + 0u] = vec4f(wg_sh0[0], 0.0);
    sh_partials[base + 1u] = vec4f(wg_sh1[0], 0.0);
    sh_partials[base + 2u] = vec4f(wg_sh2[0], 0.0);
    sh_partials[base + 3u] = vec4f(wg_sh3[0], 0.0);
    sh_partials[base + 4u] = vec4f(wg_sh4[0], 0.0);
    sh_partials[base + 5u] = vec4f(wg_sh5[0], 0.0);
    sh_partials[base + 6u] = vec4f(wg_sh6[0], 0.0);
    sh_partials[base + 7u] = vec4f(wg_sh7[0], 0.0);
    sh_partials[base + 8u] = vec4f(wg_sh8[0], 0.0);
  }
}
`;

export const SKY_CLOUD_SH_FINALIZE_WGSL = /* wgsl */ `
@group(0) @binding(0) var<storage, read> sh_partials: array<vec4f>;
@group(0) @binding(1) var<storage, read_write> sh_out: array<vec4f>;

@compute @workgroup_size(9, 1, 1)
fn finalize_sh(@builtin(local_invocation_index) coef: u32) {
  let count = arrayLength(&sh_partials) / 9u;
  var acc = vec3f(0.0);
  for (var i = 0u; i < count; i++) {
    acc += sh_partials[i * 9u + coef].rgb;
  }
  sh_out[coef] = vec4f(acc, 0.0);
}
`;

/** Evaluates Clamped-Cosine irradiance (A0=pi, A1=2*pi/3, A2=pi/4) from 9 SH-L2 coefficients directly
 * into the 34x35 octahedral diffuse atlas (1-texel border wrap matching OctahedralAtlas.ts). */
export const SKY_CLOUD_SH_DIFFUSE_ATLAS_WGSL = /* wgsl */ `
@group(0) @binding(0) var<storage, read> sh_in: array<vec4f>;
@group(0) @binding(1) var output_diffuse: texture_storage_2d<rgba16float, write>;

fn oct_decode_diffuse(uv: vec2f) -> vec3f {
  let p = uv * 2.0 - 1.0;
  var d = vec3f(p, 1.0 - abs(p.x) - abs(p.y));
  let f = max(-d.z, 0.0);
  d.x += select(f, -f, d.x > 0.0);
  d.y += select(f, -f, d.y > 0.0);
  return normalize(d);
}

fn wrap_oct_coord(p: vec2i, n: i32) -> vec2i {
  let w = ((p % n) + n) % n;
  let cx = abs(p.x / n) + i32(p.x < 0);
  let cy = abs(p.y / n) + i32(p.y < 0);
  return select(w, vec2i(n - 1) - w, ((cx ^ cy) & 1) != 0);
}

@compute @workgroup_size(8, 8, 1)
fn sh_to_diffuse(@builtin(global_invocation_id) id: vec3u) {
  let dims = textureDimensions(output_diffuse);
  if (any(id.xy >= dims)) {
    return;
  }
  // Diffuse atlas is 32x32 + 1-texel border (34x34 interior starting at y = 0; row 34 unused padding).
  let n = 32;
  let local = vec2i(id.xy) - vec2i(1, 1);
  let wrapped = wrap_oct_coord(local, n);
  let uv = (vec2f(wrapped) + 0.5) / f32(n);
  let dir = oct_decode_diffuse(uv);

  // Ramamoorthi & Hanrahan (2001) Clamped-Cosine irradiance convolution: A0=pi, A1=2*pi/3, A2=pi/4
  let c0 = 3.14159265 * 0.28209479;
  let c1 = 2.09439510 * 0.48860251;
  let c2 = 0.78539816 * 1.09254843;
  let c3 = 0.78539816 * 0.31539157;
  let c4 = 0.78539816 * 0.54627422;

  var irr = sh_in[0].rgb * c0
    + sh_in[1].rgb * (c1 * dir.y)
    + sh_in[2].rgb * (c1 * dir.z)
    + sh_in[3].rgb * (c1 * dir.x)
    + sh_in[4].rgb * (c2 * dir.x * dir.y)
    + sh_in[5].rgb * (c2 * dir.y * dir.z)
    + sh_in[6].rgb * (c3 * (3.0 * dir.z * dir.z - 1.0))
    + sh_in[7].rgb * (c2 * dir.x * dir.z)
    + sh_in[8].rgb * (c4 * (dir.x * dir.x - dir.y * dir.y));
  textureStore(output_diffuse, id.xy, vec4f(clamp(max(irr, vec3f(0.0)), vec3f(0.0), vec3f(65000.0)), 1.0));
}
`;

/** Physical sky radiance, evaluated at the current quantized probe location. */
export const PHYSICAL_SKY_RADIANCE_WGSL = /* wgsl */ `
${ATMOSPHERE_RUNTIME_WGSL}
${SKY_LIGHTNING_BOLT_SPLAT_WGSL}
struct SkyProbe {
  sun_direction: vec3f,
  sky_scale: f32,
  camera_world: vec3f,
  world_to_unit: f32,
  tile: vec4u,
  bolt_top_intensity: vec4f,
  bolt_ground_flash: vec4f,
  bolt_color_pad: vec4f,
};
@group(0) @binding(0) var<uniform> probe: SkyProbe;
@group(0) @binding(1) var<uniform> environment: PhysicalEnvironmentParameters;
@group(0) @binding(2) var transmittance: texture_2d<f32>;
@group(0) @binding(3) var sky_view: texture_2d<f32>;
@group(0) @binding(4) var lut_sampler: sampler;
@group(0) @binding(5) var output_radiance: texture_storage_2d<rgba16float, write>;
fn oct_decode(uv: vec2f) -> vec3f {
  let p = uv * 2.0 - 1.0;
  var d = vec3f(p, 1.0 - abs(p.x) - abs(p.y));
  let f = max(-d.z, 0.0);
  d.x += select(f, -f, d.x > 0.0);
  d.y += select(f, -f, d.y > 0.0);
  return normalize(d);
}
@compute @workgroup_size(8,8,1)
fn radiance(@builtin(global_invocation_id) raw_id: vec3u) {
  let id = raw_id + vec3u(0u, probe.tile.x, 0u);
  let dimensions = textureDimensions(output_radiance);
  if (any(id.xy >= dimensions) || id.y < probe.tile.x || id.y >= probe.tile.y) {
    return;
  }
  let direction = oct_decode((vec2f(id.xy) + 0.5) / vec2f(dimensions));
  let position = atmosphere_world_to_planet_radius(
    probe.camera_world,
    probe.world_to_unit,
    environment.bottom_radius
  );
  let value = atmosphere_sky_radiance_lut(
    position,
    direction,
    environment,
    transmittance,
    sky_view,
    lut_sampler
  ) * probe.sky_scale;
  textureStore(output_radiance, id.xy, vec4f(max(value, vec3f(0.0)), 1.0));
}
`;

/** Local octahedral physical storage mip construction, before Filament filtering. */
export const PHYSICAL_SKY_MIP_WGSL = /* wgsl */ `
@group(0) @binding(0) var source: texture_2d<f32>;
@group(0) @binding(1) var output_image: texture_storage_2d<rgba16float, write>;
@compute @workgroup_size(8,8,1)
fn downsample(@builtin(global_invocation_id) id: vec3u) {
  let size=textureDimensions(output_image);
  if any(id.xy>=size) { return; }
  // Exact box integration also includes the last source row/column for NPOT
  // authored maps. Power-of-two dimensions reduce to the same four taps.
  let ratio=vec2f(textureDimensions(source))/vec2f(size);
  let low=vec2f(id.xy)*ratio; let high=vec2f(id.xy+vec2u(1u))*ratio;
  var value=vec4f(0.0);
  for(var y=i32(floor(low.y));y<i32(ceil(high.y));y++) {
    let wy=max(0.0,min(high.y,f32(y+1))-max(low.y,f32(y)));
    for(var x=i32(floor(low.x));x<i32(ceil(high.x));x++) {
      let wx=max(0.0,min(high.x,f32(x+1))-max(low.x,f32(x)));
      value+=textureLoad(source,vec2i(x,y),0)*(wx*wy);
    }
  }
  textureStore(output_image,id.xy,value/(ratio.x*ratio.y));
}
`;

/** Filament CubemapIBL.cpp::DFV_Multiscatter. R stores Fc and G stores total
 * visibility, matching surface_light_indirect.fs::specularDFG and the energy
 * compensation denominator in surface_shading_lit.fs. */
export const PHYSICAL_SKY_DFG_WGSL = /* wgsl */ `
const PI: f32=3.141592653589793;
@group(0) @binding(0) var output_image: texture_storage_2d<rgba16float, write>;
fn hammersley(i:u32,n:u32)->vec2f { return vec2f(f32(i)/f32(n),f32(reverseBits(i))*2.3283064365386963e-10); }
fn ggx_half(u:vec2f,a:f32)->vec3f {
  let phi=2.0*PI*u.x;
  let a2=a*a;
  let cos_theta=sqrt((1.0-u.y)/max(1.0+(a2-1.0)*u.y,1e-6));
  return vec3f(cos(phi)*sqrt(max(1.0-cos_theta*cos_theta,0.0)),
    sin(phi)*sqrt(max(1.0-cos_theta*cos_theta,0.0)),cos_theta);
}
fn smith_correlated(a:f32,nv:f32,nl:f32)->f32 {
  let a2=a*a;
  let lv=nl*sqrt(nv*nv*(1.0-a2)+a2);
  let ll=nv*sqrt(nl*nl*(1.0-a2)+a2);
  return 0.5/max(lv+ll,1e-6);
}
@compute @workgroup_size(8,8,1)
fn dfg(@builtin(global_invocation_id) id:vec3u) {
  let size=textureDimensions(output_image);
  if any(id.xy>=size) { return; }
  let nv=clamp((f32(id.x)+0.5)/f32(size.x),1e-5,1.0);
  let p=clamp((f32(id.y)+0.5)/f32(size.y),0.0,1.0);
  let a=max(p*p,1e-4);
  let v=vec3f(sqrt(max(1.0-nv*nv,0.0)),0.0,nv);
  var result=vec2f(0.0);
  for(var i=0u;i<1024u;i++) {
    let h=ggx_half(hammersley(i,1024u),a);
    let vh=clamp(dot(v,h),0.0,1.0);
    let l=2.0*vh*h-v;
    let nl=clamp(l.z,0.0,1.0);
    if nl>0.0 {
      let visibility=smith_correlated(a,nv,nl)*nl*vh/max(h.z,1e-6);
      let f=pow(1.0-vh,5.0);
      result+=visibility*vec2f(f,1.0);
    }
  }
  textureStore(output_image,id.xy,vec4f(result*(4.0/1024.0),0.0,1.0));
}
`;

/** CubemapIBL.cpp::roughnessFilter: Hammersley GGX, NoL normalization,
 * PDF-based source mip and filtered roughness levels; octahedral views are the
 * WebGPU storage adaptation. The mip-0 path copies radiance exactly. */
export const PHYSICAL_SKY_PREFILTER_WGSL = /* wgsl */ `
const PI: f32=3.141592653589793;
struct FilterParams { perceptual_roughness:f32, sample_count:u32, source_resolution:u32, max_source_mip:u32, };
@group(0) @binding(0) var<uniform> params:FilterParams;
@group(0) @binding(1) var source:texture_2d<f32>;
@group(0) @binding(2) var output_image:texture_storage_2d<rgba16float,write>;
fn oct_sign(p:vec2f)->vec2f { return select(vec2f(1.0),vec2f(-1.0),p<vec2f(0.0)); }
fn oct_encode(d:vec3f)->vec2f {
  var p=d.xy/(abs(d.x)+abs(d.y)+abs(d.z));
  if d.z<0.0 { p=(1.0-abs(p.yx))*oct_sign(p); }
  return p*0.5+0.5;
}
fn wrap(p:vec2i,n:i32)->vec2i {
  let w=((p%n)+n)%n;
  let cx=abs(p.x/n)+i32(p.x<0);
  let cy=abs(p.y/n)+i32(p.y<0);
  return select(w,vec2i(n-1)-w,((cx^cy)&1)!=0);
}
fn bilinear(d:vec3f,mip:u32)->vec3f {
  let n=i32(textureDimensions(source,i32(mip)).x);
  let texel=oct_encode(d)*f32(n)-0.5;
  let base=vec2i(floor(texel)); let f=fract(texel);
  let c00=textureLoad(source,wrap(base,n),i32(mip)).rgb;
  let c10=textureLoad(source,wrap(base+vec2i(1,0),n),i32(mip)).rgb;
  let c01=textureLoad(source,wrap(base+vec2i(0,1),n),i32(mip)).rgb;
  let c11=textureLoad(source,wrap(base+vec2i(1,1),n),i32(mip)).rgb;
  return mix(mix(c00,c10,f.x),mix(c01,c11,f.x),f.y);
}
fn source_at(d:vec3f,lod:f32)->vec3f {
  let l0=u32(floor(lod)); let l1=min(l0+1u,params.max_source_mip);
  return mix(bilinear(d,l0),bilinear(d,l1),fract(lod));
}
fn oct_decode(uv:vec2f)->vec3f {
  let p=uv*2.0-1.0;var d=vec3f(p,1.0-abs(p.x)-abs(p.y));
  let f=max(-d.z,0.0);d.x+=select(f,-f,d.x>0.0);d.y+=select(f,-f,d.y>0.0);
  return normalize(d);
}
fn hammersley(i:u32,n:u32)->vec2f { return vec2f(f32(i)/f32(n),f32(reverseBits(i))*2.3283064365386963e-10); }
fn basis(n:vec3f)->mat3x3f {
  let up=select(vec3f(0.0,0.0,1.0),vec3f(1.0,0.0,0.0),abs(n.z)>0.999);
  let x=normalize(cross(up,n));return mat3x3f(x,cross(n,x),n);
}
fn ggx_half(u:vec2f,a:f32)->vec3f {
  let phi=2.0*PI*u.x;let a2=a*a;
  let h=sqrt((1.0-u.y)/max(1.0+(a2-1.0)*u.y,1e-6));
  let s=sqrt(max(1.0-h*h,0.0));return vec3f(cos(phi)*s,sin(phi)*s,h);
}
@compute @workgroup_size(8,8,1)
fn prefilter(@builtin(global_invocation_id) id:vec3u) {
  let size=textureDimensions(output_image);if any(id.xy>=size){return;}
  let n=oct_decode((vec2f(id.xy)+0.5)/vec2f(size));
  if params.perceptual_roughness==0.0 {
    textureStore(output_image,id.xy,vec4f(source_at(n,0.0),1.0));return;
  }
  let a=max(params.perceptual_roughness*params.perceptual_roughness,1e-4);
  let a2=a*a;
  let omega_p=4.0*PI/(f32(params.source_resolution)*f32(params.source_resolution));
  let frame=basis(n);
  var sum=vec3f(0.0);var weight=0.0;
  for(var i=0u;i<params.sample_count;i++) {
    let h=normalize(frame*ggx_half(hammersley(i,params.sample_count),a));
    let nh=clamp(dot(n,h),0.0,1.0);
    let l=normalize(2.0*nh*h-n);
    let nl=clamp(dot(n,l),0.0,1.0);
    if nl>0.0 {
      let denom=nh*nh*(a2-1.0)+1.0;
      let distribution=a2/(PI*denom*denom);
      let pdf=max(distribution*0.25,1e-6);
      let omega_s=1.0/(f32(params.sample_count)*pdf);
      let lod=clamp(0.5*log2(max(omega_s/omega_p,1e-6))+1.0,
        0.0,f32(params.max_source_mip));
      sum+=source_at(l,lod)*nl;weight+=nl;
    }
  }
  textureStore(output_image,id.xy,vec4f(sum/max(weight,1e-5),1.0));
}
`;
