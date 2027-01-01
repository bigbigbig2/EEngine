import { GPU_VISIBILITY_KEY_WGSL } from "../../gpu/GpuVisibilityKeyAbi.js";
import { DEFERRED_OCT_CODEC_WGSL } from "../deferred_surface_read.js";
import { GI_SCENE_RAY_WGSL } from "../gi/gi_scene_query.js";

export const INCIDENT_SCREEN_HIT_BYTES = 48;
export const INCIDENT_SCREEN_SETTINGS_BYTES = 144;
export const INCIDENT_SCREEN_WORKGROUP = 64;

/** Hierarchical ray traversal adapted from FidelityFX SSSR SDK v1.1.4,
 * sdk/include/FidelityFX/gpu/sssr/ffx_sssr_intersect.h (InitialAdvanceRay,
 * AdvanceRay, HierarchicalRaymarch, ValidateHit).
 * https://github.com/GPUOpen-LibrariesAndSDKs/FidelityFX-SDK/blob/v1.1.4/sdk/include/FidelityFX/gpu/sssr/ffx_sssr_intersect.h
 * Copyright (C) 2024 Advanced Micro Devices, Inc.
 *
 * Permission is hereby granted, free of charge, to any person obtaining a copy
 * of this software and associated documentation files (the "Software"), to deal
 * in the Software without restriction, including without limitation the rights
 * to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
 * copies of the Software, and to permit persons to whom the Software is furnished
 * to do so, subject to the following conditions:
 * The above copyright notice and this permission notice shall be included in all
 * copies or substantial portions of the Software.
 * THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
 * IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
 * FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
 * AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
 * LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
 * OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
 * SOFTWARE.
 *
 * This producer is intentionally a geometric candidate, not a visibility
 * oracle. It never converts incomplete screen coverage, a rejected hit, or
 * bounded traversal exhaustion to sky. The world-domain competition must still
 * establish the actual physical hit. No view-dependent color is exported.
 */
export const INCIDENT_SCREEN_TRACE_WGSL = /* wgsl */ `
${GI_SCENE_RAY_WGSL}
${GPU_VISIBILITY_KEY_WGSL}
${DEFERRED_OCT_CODEC_WGSL}

struct ScreenSettings {
  viewProjection: mat4x4f,
  inverseViewProjection: mat4x4f,
  control: vec4u, // span capacity, current frame, actual count word (or UINT_MAX), reserved
}
struct WorldDistanceHit {
  pointT: vec4f,       // actual raster sample position, candidate ray parameter
  normalScale: vec4f,  // current visible geometric normal, projected pixel footprint
  identity: vec4u,    // 1=candidate, 2=unresolved; raw VisibilityKey xy; linear raster pixel
}
struct ScreenAdvance {
  parameter: f32,
  skipped: bool,
}
@group(0) @binding(0) var<uniform> settings: ScreenSettings;
@group(0) @binding(1) var<storage, read> rays: array<GiSceneRay>;
@group(0) @binding(2) var<storage, read_write> hits: array<WorldDistanceHit>;
@group(0) @binding(3) var currentDepth: texture_depth_2d;
@group(0) @binding(4) var currentVisibility: texture_2d<u32>;
@group(0) @binding(5) var currentRT2: texture_2d<u32>;
@group(0) @binding(6) var currentHzb: texture_2d<f32>;
@group(0) @binding(7) var<storage, read> actualDispatch: array<u32>;

const SCREEN_INFINITY: f32 = 3.402823466e38;
const SCREEN_MAX_MIP: i32 = 6;
const SCREEN_MAX_STEPS: u32 = 64u;

fn screen_finite(v: vec3f) -> bool { return all(abs(v) <= vec3f(SCREEN_INFINITY)); }
fn screen_unknown() -> WorldDistanceHit {
  return WorldDistanceHit(vec4f(0.0), vec4f(0.0), vec4u(2u, 0u, 0u, 0u));
}
fn screen_inside(uv: vec2f) -> bool {
  return all(uv >= vec2f(0.0)) && all(uv < vec2f(1.0));
}
// Homogeneous clipping is needed for arbitrary GI rays (SSSR's original
// reflected ray always starts at an on-screen depth sample). No projection
// of a point behind the eye and no offscreen texture fetch is allowed.
fn screen_clip_plane(interval: vec2f, a: f32, b: f32) -> vec2f {
  if b > 0.0 { return vec2f(max(interval.x, -a / b), interval.y); }
  if b < 0.0 { return vec2f(interval.x, min(interval.y, -a / b)); }
  if a < 0.0 { return vec2f(1.0, 0.0); }
  return interval;
}
fn screen_clip(o: vec4f, d: vec4f, interval: vec2f) -> vec2f {
  var t = screen_clip_plane(interval, o.w + o.x, d.w + d.x);
  t = screen_clip_plane(t, o.w - o.x, d.w - d.x);
  t = screen_clip_plane(t, o.w + o.y, d.w + d.y);
  t = screen_clip_plane(t, o.w - o.y, d.w - d.y);
  t = screen_clip_plane(t, o.z, d.z);
  t = screen_clip_plane(t, o.w - o.z, d.w - d.z);
  return screen_clip_plane(t, o.w - 1.0e-6, d.w);
}
fn screen_project(h: vec4f) -> vec3f {
  let q = h.xyz / h.w;
  return vec3f(q.x * 0.5 + 0.5, 0.5 - 0.5 * q.y, q.z);
}
fn screen_unproject(uv: vec2f, z: f32) -> vec3f {
  let h = settings.inverseViewProjection * vec4f(uv.x * 2.0 - 1.0, 1.0 - uv.y * 2.0, z, 1.0);
  return h.xyz / h.w;
}
fn screen_mip_resolution(mip: i32) -> vec2u {
  // HZB level zero covers the first 2x2 reduction, unlike SSSR's level
  // zero which is the original depth. Use actual dimensions, including NPOT.
  if mip == 0 { return textureDimensions(currentDepth); }
  return textureDimensions(currentHzb, mip - 1);
}
fn screen_load_depth(cell: vec2i, mip: i32) -> f32 {
  if mip == 0 { return textureLoad(currentDepth, cell, 0); }
  // UnifiedDepthPyramid g=max reverse-Z (nearest), r=min (farthest).
  return textureLoad(currentHzb, cell, mip - 1).y;
}
fn screen_xy_exit(origin: vec3f, direction: vec3f, position: vec3f, resolution: vec2u, uvOffset: vec2f) -> f32 {
  let dims = vec2f(resolution);
  let farCell = floor(position.xy * dims) + select(vec2f(0.0), vec2f(1.0), direction.xy >= vec2f(0.0));
  let plane = farCell / dims + uvOffset;
  var t = vec2f(SCREEN_INFINITY);
  if direction.x != 0.0 { t.x = (plane.x - origin.x) / direction.x; }
  if direction.y != 0.0 { t.y = (plane.y - origin.y) / direction.y; }
  return min(t.x, t.y);
}
fn screen_advance(origin: vec3f, direction: vec3f, parameter: f32, resolution: vec2u, uvOffset: vec2f, surfaceZ: f32) -> ScreenAdvance {
  let position = origin + direction * parameter;
  let xy = screen_xy_exit(origin, direction, position, resolution, uvOffset);
  // reverse-Z: while in front of a tile, intersect its nearest-depth plane
  // only when moving away from the eye. Otherwise only advance to XY edge.
  // At or behind the surface, refine this tile instead of leaping through it.
  if position.z <= surfaceZ && surfaceZ > 0.0 {
    return ScreenAdvance(parameter, false);
  }
  var z = SCREEN_INFINITY;
  if direction.z < 0.0 && surfaceZ > 0.0 {
    z = max((surfaceZ - origin.z) / direction.z, parameter);
  }
  let next = min(xy, z);
  return ScreenAdvance(next, xy < z || surfaceZ == 0.0);
}
fn screen_validate(ray: GiSceneRay, sample: vec3f, originUv: vec2f, rayStartedOnscreen: bool, dims: vec2u) -> WorldDistanceHit {
  if !screen_inside(sample.xy) || !screen_finite(sample) { return screen_unknown(); }
  let pixel = vec2u(floor(sample.xy * vec2f(dims)));
  let z = textureLoad(currentDepth, vec2i(pixel), 0);
  if !(z > 0.0 && z <= 1.0) { return screen_unknown(); }
  let key = textureLoad(currentVisibility, vec2i(pixel), 0).xy;
  if !eengine_visibility_key_is_valid(key) { return screen_unknown(); }
  let rt2 = textureLoad(currentRT2, vec2i(pixel), 0).xy;
  if !deferred_is_valid_pixel(rt2.y, settings.control.y) { return screen_unknown(); }
  let uv = (vec2f(pixel) + vec2f(0.5)) / vec2f(dims);
  // Reject same source pixel if the original ray was already visible. Unlike
  // SSSR an offscreen entry isn't necessarily a self intersection.
  if rayStartedOnscreen && all(abs((uv-originUv) * vec2f(dims)) < vec2f(1.0)) { return screen_unknown(); }
  let p = screen_unproject(uv, z);
  let further = screen_unproject(uv, z * 0.5);
  if !screen_finite(p) || !screen_finite(further) { return screen_unknown(); }
  var normal = deferred_unpack_oct8((rt2.y >> 8u) & 0xffffu);
  if dot(normal, p - further) < 0.0 { normal = -normal; }
  let rd = ray.directionFar.xyz;
  let rd2 = dot(rd, rd);
  // A rasterized face visible from camera is not necessarily visible from
  // the actual physical ray. Reject back-facing candidates here; world query
  // resolves real double-sided/transparent/masked geometry separately.
  if !screen_finite(normal) || dot(normal, rd) >= 0.0 { return screen_unknown(); }
  let dx = distance(p, screen_unproject(uv + vec2f(1.0 / f32(dims.x), 0.0), z));
  let dy = distance(p, screen_unproject(uv + vec2f(0.0, 1.0 / f32(dims.y)), z));
  let scale = max(dx, dy);
  if !(scale > 0.0 && scale < SCREEN_INFINITY) { return screen_unknown(); }
  let t = dot(p - ray.originNear.xyz, rd) / rd2;
  if !(t > ray.originNear.w && t <= ray.directionFar.w) { return screen_unknown(); }
  let hit = ray.originNear.xyz + rd * t;
  // ValidateHit's world-space depth agreement, adapted to actual pixel
  // support rather than a fixed thick world slab. This is only an approximate
  // candidate radius; it is not a conservative first-hit certificate.
  let tolerance = length(vec2f(dx, dy)) * 0.75 + 1.0e-6 * max(length(p), 1.0);
  if distance(hit, p) > tolerance { return screen_unknown(); }
  return WorldDistanceHit(vec4f(p, t), vec4f(normal, scale), vec4u(1u, key, pixel.y * dims.x + pixel.x));
}
// The actual current depth pyramid can support a finite camera-visible
// prefix for a raster-origin low-frequency ray. This is the same finite
// screen-footprint approximation as the validated SSSR hit, never a world
// escape or a proof for hidden/high-frequency geometry. Preserve metric t.
fn screen_prefix(ray:GiSceneRay,co:vec4f,cd:vec4f,t:vec2f,lambda:f32)->WorldDistanceHit{
  if (ray.rules.y&0x20000000u)==0u||!(lambda>0.0){return screen_unknown();}
  let wa=(co+cd*t.x).w;let wb=(co+cd*t.y).w;
  let v=clamp(lambda,0.0,1.0);let den=(1.0-v)/wa+v/wb;
  if !(wa>0.0&&wb>0.0&&den>0.0){return screen_unknown();}
  let stop=((1.0-v)*t.x/wa+v*t.y/wb)/den;
  if !(stop>ray.originNear.w+1e-5&&stop<ray.directionFar.w){return screen_unknown();}
  return WorldDistanceHit(vec4f(ray.originNear.xyz+ray.directionFar.xyz*stop,stop),vec4f(0.0),vec4u(3u,0u,0u,0u));
}
fn screen_trace(ray: GiSceneRay, dims: vec2u) -> WorldDistanceHit {
  let o = ray.originNear.xyz;
  let d = ray.directionFar.xyz;
  if !screen_finite(o) || !screen_finite(d) || !(dot(d,d) > 1.0e-20) || !(ray.directionFar.w > max(0.0, ray.originNear.w)) {
    return screen_unknown();
  }
  let co = settings.viewProjection * vec4f(o,1.0);
  let cd = settings.viewProjection * vec4f(d,0.0);
  let t = screen_clip(co, cd, vec2f(max(0.0, ray.originNear.w), ray.directionFar.w));
  if !(t.y > t.x) { return screen_unknown(); }
  let a = screen_project(co + cd * t.x);
  let b = screen_project(co + cd * t.y);
  if !screen_finite(a) || !screen_finite(b) { return screen_unknown(); }
  // Projective lines are straight in NDC; parameter is only a screen-space
  // interpolation fraction, never confused with physical world-ray t.
  let origin = clamp(a, vec3f(0.0), vec3f(1.0));
  let direction = b - a;
  let enters = t.x <= max(0.0, ray.originNear.w) && screen_inside(a.xy);
  let signXY = select(vec2f(-1.0), vec2f(1.0), direction.xy >= vec2f(0.0));
  let uvOffset = signXY * 0.005 / vec2f(dims);
  var parameter = 0.0;
  // InitialAdvanceRay: only skip the current full-resolution cell if the ray
  // actually begins in the frustum. The entering boundary is itself a valid
  // search interval for world rays which originate outside screen coverage.
  if enters {
    parameter = screen_xy_exit(origin, direction, origin, dims, uvOffset);
  } else {
    // Nudge inside a clipped edge in normalized ray parameter, not depth.
    parameter = min(1.0, 1.0e-5);
  }
  let maxMip = min(SCREEN_MAX_MIP, i32(textureNumLevels(currentHzb)));
  // A camera-visible outgoing prefix must begin on the actual current
  // visible sample and move toward the eye, in front of nearest reverse-Z.
  // A hidden/offscreen origin or a ray heading behind the visible layer
  // cannot claim such a prefix merely because its projection is on-screen.
  var prefix=0.0;
  let rasterOrigin=enters&&(ray.rules.y&0x20000000u)!=0u&&direction.z>=0.0;
  if rasterOrigin {
    let cell=vec2i(min(vec2u(origin.xy*vec2f(dims)),dims-1u));
    let z=screen_load_depth(cell,0);
    if z>0.0&&origin.z>=z-2e-6&&parameter>0.0&&parameter<=1.0{prefix=parameter;}
  }
  var mip = 0;
  for (var step = 0u; step < SCREEN_MAX_STEPS; step++) {
    if !(parameter >= 0.0 && parameter <= 1.0) { return screen_prefix(ray,co,cd,t,prefix); }
    let position = origin + direction * parameter;
    if !screen_inside(position.xy) || !(position.z >= 0.0 && position.z <= 1.0) { return screen_prefix(ray,co,cd,t,prefix); }
    let resolution = screen_mip_resolution(mip);
    let cell = vec2i(min(vec2u(position.xy * vec2f(resolution)), resolution - 1u));
    let z = screen_load_depth(cell, mip);
    let advance = screen_advance(origin, direction, parameter, resolution, uvOffset, z);
    if !advance.skipped {
      if mip == 0 {
        if !(advance.parameter <= 1.0) { return screen_prefix(ray,co,cd,t,prefix); }
        let hit=screen_validate(ray, origin + direction * advance.parameter, a.xy, enters, dims);
        if hit.identity.x==1u{return hit;}
        return screen_prefix(ray,co,cd,t,prefix);
      }
      parameter = advance.parameter;
      mip -= 1;
    } else {
      // Only continuously camera-visible intervals can extend the prefix.
      // The HZB stores the nearest depth of every visited cell. Never infer
      // world escape, even if all traversed cells are camera-visible.
      if !(advance.parameter > parameter) { return screen_prefix(ray,co,cd,t,prefix); }
      if rasterOrigin&&prefix>0.0&&parameter<=prefix+1e-6&&(z==0.0||min(position.z,(origin+direction*min(1.0,advance.parameter)).z)>=z-2e-6){
        prefix=min(1.0,advance.parameter);
      }
      parameter = advance.parameter;
      mip = min(mip + 1, maxMip);
    }
  }
  return screen_prefix(ray,co,cd,t,prefix);
}
@compute @workgroup_size(${INCIDENT_SCREEN_WORKGROUP})
fn main(@builtin(global_invocation_id) id: vec3u) {
  let lane = id.x;
  var n = settings.control.x;
  if settings.control.z < arrayLength(&actualDispatch) {
    n = min(n, actualDispatch[settings.control.z]);
  }
  if lane >= min(n, min(arrayLength(&rays), arrayLength(&hits))) { return; }
  let dims = textureDimensions(currentDepth);
  if any(dims != textureDimensions(currentVisibility)) || any(dims != textureDimensions(currentRT2)) || any(dims == vec2u(0u)) {
    hits[lane] = screen_unknown(); return;
  }
  hits[lane] = screen_trace(rays[lane], dims);
}
`;
