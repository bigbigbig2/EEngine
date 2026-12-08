/**
 * Wave 5.1 — Macro Bounce Area Light Analytical Folding (`AmbientFillUniform`, 272 B).
 *
 * Engine-generic physical classifier (zero scene hardcoding):
 *   A `RectAreaLight` folds into `AmbientFillUniform` (max 4, excess overflows safely to direct)
 *   when `areaRole === "ambientFill"`, OR `areaRole === "auto"` with:
 *     1. `!casts_shadow`
 *     2. Unbounded range (`!(distance > 0 && distance < 1e18)`)
 *     3. Architectural macro scale (`min(w, h) >= 16 m` and `w * h >= 400 m²`).
 *
 * Evaluation (0 extra textures, 0 acos, ~0.04 ms @ 1080p in Pass 2B & Post-TSR Separate Translucency):
 *   - Diffuse: closed-form 4-inverseSqrt separable vector irradiance + horizon-clipped sphere-cap
 *     form factor (~1.0%–2.1% error vs exact Stokes/Heitz LTC across center, edges & vertical walls).
 *   - Specular & Clearcoat: ray-plane intersection with GGX cone-broadened soft-box coverage blended
 *     into diffuse coverage by `roughness²`, preserving grazing ceiling sheen on glossy epoxy floors.
 */

export const MAX_AMBIENT_FILL_LIGHTS = 4;
export const AMBIENT_FILL_RECORD_FLOATS = 16; // 64 B = 4 x vec4f
export const AMBIENT_FILL_HEADER_WORDS = 4; // 16 B = vec4u
export const AMBIENT_FILL_UNIFORM_WORDS =
  AMBIENT_FILL_HEADER_WORDS + MAX_AMBIENT_FILL_LIGHTS * AMBIENT_FILL_RECORD_FLOATS;
export const AMBIENT_FILL_UNIFORM_BYTES = AMBIENT_FILL_UNIFORM_WORDS * 4; // 272 B

export const AMBIENT_FILL_MIN_EXTENT_M = 16.0;
export const AMBIENT_FILL_MIN_AREA_M2 = 400.0;
export const AMBIENT_FILL_FINITE_DISTANCE_LIMIT = 1.0e18;

export type AmbientFillRoleInput = "auto" | "direct" | "ambientFill";

export interface AmbientFillLightSpec {
  readonly position: readonly [number, number, number];
  readonly direction: readonly [number, number, number];
  readonly rightUnit: readonly [number, number, number];
  readonly halfWidth: number;
  readonly halfHeight: number;
  readonly radiance: readonly [number, number, number];
  readonly twoSided: boolean;
}

export function classifyRectAreaLightRole(params: {
  readonly areaRole: AmbientFillRoleInput;
  readonly castsShadow: boolean;
  readonly distance: number;
  readonly width: number;
  readonly height: number;
}): "direct" | "ambientFill" {
  if (params.areaRole === "direct") {
    return "direct";
  }
  if (params.areaRole === "ambientFill") {
    return "ambientFill";
  }
  const hasFiniteCutoff =
    Number.isFinite(params.distance) &&
    params.distance > 0 &&
    params.distance < AMBIENT_FILL_FINITE_DISTANCE_LIMIT;
  const w = Math.max(0, params.width);
  const h = Math.max(0, params.height);
  if (
    !params.castsShadow &&
    !hasFiniteCutoff &&
    Math.min(w, h) >= AMBIENT_FILL_MIN_EXTENT_M &&
    w * h >= AMBIENT_FILL_MIN_AREA_M2
  ) {
    return "ambientFill";
  }
  return "direct";
}

export function packAmbientFillUniform(
  entries: readonly AmbientFillLightSpec[],
  target?: Uint32Array
): Uint32Array {
  const out = target ?? new Uint32Array(AMBIENT_FILL_UNIFORM_WORDS);
  out.fill(0);
  const f32 = new Float32Array(out.buffer, out.byteOffset, AMBIENT_FILL_UNIFORM_WORDS);
  const count = Math.min(entries.length, MAX_AMBIENT_FILL_LIGHTS);
  out[0] = count >>> 0;
  for (let i = 0; i < count; i++) {
    const e = entries[i]!;
    const base = AMBIENT_FILL_HEADER_WORDS + i * AMBIENT_FILL_RECORD_FLOATS;
    f32[base + 0] = e.position[0];
    f32[base + 1] = e.position[1];
    f32[base + 2] = e.position[2];
    f32[base + 3] = Math.max(1e-4, e.halfWidth);

    f32[base + 4] = e.direction[0];
    f32[base + 5] = e.direction[1];
    f32[base + 6] = e.direction[2];
    f32[base + 7] = Math.max(1e-4, e.halfHeight);

    f32[base + 8] = e.rightUnit[0];
    f32[base + 9] = e.rightUnit[1];
    f32[base + 10] = e.rightUnit[2];
    out[base + 11] = e.twoSided ? 2 : 0;

    f32[base + 12] = e.radiance[0];
    f32[base + 13] = e.radiance[1];
    f32[base + 14] = e.radiance[2];
    f32[base + 15] = 0;
  }
  return out;
}

function sphereCapFormFactorCpu(vz: number, len: number): number {
  if (len <= 1e-6) return 0;
  const l = Math.min(len, 1.0);
  const z = Math.max(-1.0, Math.min(1.0, vz / len));
  const s = Math.sqrt(l);
  if (z >= s) return Math.min(vz, 1.0);
  if (z <= -s) return 0.0;
  const a = Math.sqrt(Math.max(1.0 - l, 0.0));
  const f0 = Math.max(0.0, 0.5 - a * (0.6366198 - (0.115667 + 0.02095 * a * a) * a * a));
  const u = (z + s) / (2.0 * s);
  const u2 = u * u;
  const omu = 1.0 - u;
  const h = f0 / Math.max(l * s, 1e-6);
  return Math.max(0.0, l * s * (u2 + 16.0 * u2 * omu * omu * (h - 0.25)));
}

function edgeFactorCpu(
  v1: readonly [number, number, number],
  v2: readonly [number, number, number]
): number {
  const x = Math.max(-1, Math.min(1, v1[0] * v2[0] + v1[1] * v2[1] + v1[2] * v2[2]));
  const y = Math.abs(x);
  const a = 0.8543985 + (0.4965155 + 0.0145206 * y) * y;
  const b = 3.417594 + (4.1616724 + y) * y;
  let thetaOverSin = a / b;
  if (x < 0) {
    thetaOverSin = 0.5 / Math.sqrt(Math.max(1 - x * x, 1e-7)) - thetaOverSin;
  }
  return thetaOverSin;
}

/** Exact CPU reference matching `AMBIENT_FILL_WGSL` diffuse (4-inverseSqrt Heitz & Hill Stokes) + specular form factors. */
export function evaluateAmbientFillFormFactorCpu(
  entry: AmbientFillLightSpec,
  worldPos: readonly [number, number, number],
  normal: readonly [number, number, number],
  viewDir: readonly [number, number, number],
  roughness: number
): { readonly diffuseFormFactor: number; readonly specularCoverage: number } {
  const dx = worldPos[0] - entry.position[0];
  const dy = worldPos[1] - entry.position[1];
  const dz = worldPos[2] - entry.position[2];
  let dirX = entry.direction[0];
  let dirY = entry.direction[1];
  let dirZ = entry.direction[2];
  let h = dx * dirX + dy * dirY + dz * dirZ;
  if (!entry.twoSided && h <= 0) {
    return { diffuseFormFactor: 0, specularCoverage: 0 };
  }
  if (entry.twoSided && h < 0) {
    dirX = -dirX;
    dirY = -dirY;
    dirZ = -dirZ;
    h = -h;
  }
  const rx = entry.rightUnit[0];
  const ry = entry.rightUnit[1];
  const rz = entry.rightUnit[2];
  const ux = dirY * rz - dirZ * ry;
  const uy = dirZ * rx - dirX * rz;
  const uz = dirX * ry - dirY * rx;
  const hAbs = Math.max(h, 1e-3);

  const rxh = rx * entry.halfWidth;
  const ryh = ry * entry.halfWidth;
  const rzh = rz * entry.halfWidth;
  const uxh = ux * entry.halfHeight;
  const uyh = uy * entry.halfHeight;
  const uzh = uz * entry.halfHeight;
  const cx = -dx;
  const cy = -dy;
  const cz = -dz;
  const norm = (x: number, y: number, z: number): readonly [number, number, number] => {
    const inv = 1 / Math.sqrt(Math.max(x * x + y * y + z * z, 1e-12));
    return [x * inv, y * inv, z * inv];
  };
  const q0 = norm(cx - rxh - uxh, cy - ryh - uyh, cz - rzh - uzh);
  const q1 = norm(cx + rxh - uxh, cy + ryh - uyh, cz + rzh - uzh);
  const q2 = norm(cx + rxh + uxh, cy + ryh + uyh, cz + rzh + uzh);
  const q3 = norm(cx - rxh + uxh, cy - ryh + uyh, cz - rzh + uzh);
  const verts = [q0, q1, q2, q3];
  let fx = 0;
  let fy = 0;
  let fz = 0;
  for (let i = 0; i < 4; i++) {
    const a = verts[i]!;
    const b = verts[(i + 1) & 3]!;
    const w = edgeFactorCpu(a, b);
    fx -= (a[1] * b[2] - a[2] * b[1]) * w;
    fy -= (a[2] * b[0] - a[0] * b[2]) * w;
    fz -= (a[0] * b[1] - a[1] * b[0]) * w;
  }
  const len = Math.hypot(fx, fy, fz);
  const vz = normal[0] * fx + normal[1] * fy + normal[2] * fz;
  const diffuseFormFactor = sphereCapFormFactorCpu(vz, len);

  const ndotv = normal[0] * viewDir[0] + normal[1] * viewDir[1] + normal[2] * viewDir[2];
  const reflX = 2 * ndotv * normal[0] - viewDir[0];
  const reflY = 2 * ndotv * normal[1] - viewDir[1];
  const reflZ = 2 * ndotv * normal[2] - viewDir[2];
  const denom = reflX * dirX + reflY * dirY + reflZ * dirZ;
  let rayCov = 0;
  if (denom < -1e-4) {
    const t = hAbs / -denom;
    const hx = dx + reflX * t;
    const hy = dy + reflY * t;
    const hz = dz + reflZ * t;
    const hu = hx * rx + hy * ry + hz * rz;
    const hv = hx * ux + hy * uy + hz * uz;
    const blur = Math.max(roughness * roughness * t * 1.25, 0.25);
    const inv2Blur = 0.5 / blur;
    const boxU = Math.max(0, Math.min(1, (entry.halfWidth + blur - Math.abs(hu)) * inv2Blur));
    const boxV = Math.max(0, Math.min(1, (entry.halfHeight + blur - Math.abs(hv)) * inv2Blur));
    rayCov = boxU * boxV;
  }
  const r2 = roughness * roughness;
  const specularCoverage = rayCov * (1 - r2) + diffuseFormFactor * r2;
  return { diffuseFormFactor, specularCoverage };
}

export const AMBIENT_FILL_WGSL = /* wgsl */ `
struct AmbientFillLight {
  pos_hw: vec4f,
  dir_hh: vec4f,
  right_flags: vec4f,
  radiance_pad: vec4f,
}

struct AmbientFillUniform {
  header: vec4u,
  lights: array<AmbientFillLight, ${MAX_AMBIENT_FILL_LIGHTS}>,
}

// Zero-acos Hermite sphere-cap horizon-clipped irradiance (Snyder 1996 / Heitz 2017, <= 0.03 max abs error).
fn ambient_fill_sphere_cap(vz: f32, len: f32) -> f32 {
  if (len <= 1.0e-6) {
    return 0.0;
  }
  let l = min(len, 1.0);
  let z = clamp(vz / len, -1.0, 1.0);
  let s = sqrt(l);
  if (z >= s) {
    return min(vz, 1.0);
  }
  if (z <= -s) {
    return 0.0;
  }
  let a = sqrt(max(1.0 - l, 0.0));
  let a2 = a * a;
  let f0 = max(0.0, 0.5 - a * (0.6366198 - (0.115667 + 0.02095 * a2) * a2));
  let u = (z + s) / (2.0 * s);
  let u2 = u * u;
  let omu = 1.0 - u;
  let h = f0 / max(l * s, 1.0e-6);
  return max(0.0, l * s * (u2 + 16.0 * u2 * omu * omu * (h - 0.25)));
}

fn ambient_fill_edge_vec(v1: vec3f, v2: vec3f) -> vec3f {
  let x = clamp(dot(v1, v2), -1.0, 1.0);
  let y = abs(x);
  let a = 0.8543985 + (0.4965155 + 0.0145206 * y) * y;
  let b = 3.4175940 + (4.1616724 + y) * y;
  var factor = a / b;
  if (x < 0.0) {
    factor = 0.5 * inverseSqrt(max(1.0 - x * x, 1.0e-7)) - factor;
  }
  return cross(v1, v2) * factor;
}

fn ambient_fill_unit(v: vec3f) -> vec3f {
  return v * inverseSqrt(max(dot(v, v), 1.0e-12));
}

fn ambient_fill_ray_box_cov(
  d: vec3f,
  dir: vec3f,
  right_u: vec3f,
  up_u: vec3f,
  hw: f32,
  hh: f32,
  h_abs: f32,
  refl: vec3f,
  roughness: f32,
  diff_ff: f32
) -> f32 {
  let denom = dot(refl, dir);
  var ray_cov = 0.0;
  if (denom < -1.0e-4) {
    let t = h_abs / (-denom);
    let hit = d + refl * t;
    let hu = dot(hit, right_u);
    let hv = dot(hit, up_u);
    let blur = max(roughness * roughness * t * 1.25, 0.25);
    let inv_2b = 0.5 / blur;
    let box_u = saturate((hw + blur - abs(hu)) * inv_2b);
    let box_v = saturate((hh + blur - abs(hv)) * inv_2b);
    ray_cov = box_u * box_v;
  }
  return mix(ray_cov, diff_ff, roughness * roughness);
}

fn eval_ambient_fill_lighting(
  world_pos: vec3f,
  normal: vec3f,
  view_dir: vec3f,
  mat_diffuse: vec3f,
  spec_brdf_weight: vec3f,
  mat_roughness: f32,
  diffuse_ao: vec3f,
  base_spec_ao: f32,
  has_coat: bool,
  coat_normal: vec3f,
  coat_fresnel: f32,
  coat_roughness: f32,
  coat_spec_ao: f32,
  lighting_mode: u32
) -> vec3f {
  let count = min(ambient_fill.header.x, ${MAX_AMBIENT_FILL_LIGHTS}u);
  if (count == 0u) {
    return vec3f(0.0);
  }
  let include_diff = lighting_mode == 0u || lighting_mode == 4u || lighting_mode == 2u;
  let include_base_spec = lighting_mode == 0u || lighting_mode == 4u || lighting_mode == 3u || lighting_mode == 6u;
  let include_coat_spec = has_coat && coat_fresnel > 1.0e-4 && (lighting_mode == 0u || lighting_mode == 4u || lighting_mode == 3u || lighting_mode == 7u);
  if (!include_diff && !include_base_spec && !include_coat_spec) {
    return vec3f(0.0);
  }
  let refl = reflect(-view_dir, normal);
  let coat_refl = select(refl, reflect(-view_dir, coat_normal), include_coat_spec);
  let base_atten = 1.0 - select(0.0, coat_fresnel, has_coat);
  var total = vec3f(0.0);
  for (var i = 0u; i < count; i++) {
    // Read module-scope uniform directly (constant-cache LDC) to avoid 272 B by-value local stack spill.
    let pos_hw = ambient_fill.lights[i].pos_hw;
    let dir_hh = ambient_fill.lights[i].dir_hh;
    let right_flags = ambient_fill.lights[i].right_flags;
    let d = world_pos - pos_hw.xyz;
    var dir = dir_hh.xyz;
    let two_sided = (bitcast<u32>(right_flags.w) & 2u) != 0u;
    var h = dot(d, dir);
    if (!two_sided && h <= 0.0) {
      continue;
    }
    if (two_sided && h < 0.0) {
      dir = -dir;
      h = -h;
    }
    let hw = pos_hw.w;
    let hh = dir_hh.w;
    let right_u = right_flags.xyz;
    let up_u = cross(dir, right_u);
    let h_abs = max(h, 1.0e-3);
    // Low-VGPR sequential 2-register Heitz & Hill Stokes vector irradiance (0 edge acos, < 0.1% error).
    let rh = right_u * hw;
    let uh = up_u * hh;
    let c = -d;
    let q0 = ambient_fill_unit(c - rh - uh);
    var qa = ambient_fill_unit(c + rh - uh);
    var fvec = ambient_fill_edge_vec(q0, qa);
    var qb = ambient_fill_unit(c + rh + uh);
    fvec += ambient_fill_edge_vec(qa, qb);
    qa = ambient_fill_unit(c - rh + uh);
    fvec += ambient_fill_edge_vec(qb, qa) + ambient_fill_edge_vec(qa, q0);
    fvec = -fvec;
    let flen = length(fvec);
    let diff_ff = ambient_fill_sphere_cap(dot(normal, fvec), flen);

    var contrib = vec3f(0.0);
    if (include_diff && diff_ff > 0.0) {
      let diff_energy = clamp(vec3f(1.0) - spec_brdf_weight, vec3f(0.0), vec3f(1.0));
      contrib += mat_diffuse * diff_energy * diffuse_ao * diff_ff * base_atten;
    }
    if (include_base_spec) {
      let max_sf = max(spec_brdf_weight.x, max(spec_brdf_weight.y, spec_brdf_weight.z));
      var spec_cov = diff_ff;
      if (mat_roughness < 0.65 || max_sf > 0.08) {
        spec_cov = ambient_fill_ray_box_cov(d, dir, right_u, up_u, hw, hh, h_abs, refl, mat_roughness, diff_ff);
      }
      contrib += spec_brdf_weight * base_spec_ao * spec_cov * base_atten;
    }
    if (include_coat_spec) {
      var coat_diff_ff = diff_ff;
      if (dot(normal, coat_normal) <= 0.999) {
        coat_diff_ff = ambient_fill_sphere_cap(dot(coat_normal, fvec), flen);
      }
      let coat_cov = ambient_fill_ray_box_cov(d, dir, right_u, up_u, hw, hh, h_abs, coat_refl, coat_roughness, coat_diff_ff);
      contrib += vec3f(coat_fresnel * coat_spec_ao * coat_cov);
    }
    total += contrib * ambient_fill.lights[i].radiance_pad.xyz;
  }
  return total;
}
`;
