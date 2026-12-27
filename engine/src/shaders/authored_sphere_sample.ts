/**
 * Private authored finite spherical emitter proposal. Uniform in solid angle,
 * not emitter volume or a planar disk. The physical receiver is unoffset.
 * Only call for an authored profile that requires a true source sample.
 * Delta samples have pdf_omega=0 by convention (discrete mass 1).
 */
export const AUTHORED_SPHERE_SAMPLE_WGSL = /* wgsl */ `
struct EeAuthoredSphereSample {
  position: vec3f,
  direction: vec3f,
  distance_sq: f32,
  pdf_omega: f32,
  valid: bool,
  delta: bool,
};
fn ee_sample_authored_sphere(receiver: vec3f, center: vec3f, radius: f32, xi: vec2f) -> EeAuthoredSphereSample {
  let invalid = EeAuthoredSphereSample(receiver, vec3f(0.0), 0.0, 0.0, false, false);
  if (!(radius >= 0.0) || !all(xi >= vec2f(0.0)) || !all(xi <= vec2f(1.0))) { return invalid; }
  let offset = center - receiver;
  let d2 = dot(offset, offset);
  if (radius == 0.0) {
    if (!(d2 > 0.0)) { return invalid; }
    return EeAuthoredSphereSample(center, offset / sqrt(d2), d2, 0.0, true, true);
  }
  let r2 = radius * radius;
  if (!(r2 > 0.0)) { return invalid; }
  let d = sqrt(d2);
  var n = vec3f(0.0, 0.0, 1.0);
  if (d2 > 0.0) { n = offset / d; }
  // Same orthonormal basis as the MegaLights production sampler.
  let sz = select(-1.0, 1.0, n.z >= 0.0);
  let a = -1.0 / (sz + n.z);
  let b = n.x * n.y * a;
  let t = vec3f(1.0 + sz * n.x * n.x * a, sz * b, -sz * n.x);
  let bt = vec3f(b, sz + n.y * n.y * a, -n.y);
  let inside = d < radius;
  let on_surface = d == radius;
  var one_minus_cos_max = 2.0;
  if (!inside) {
    let ratio2 = min(1.0, r2 / d2);
    one_minus_cos_max = ratio2 / (1.0 + sqrt(max(0.0, 1.0 - ratio2)));
  }
  if (!(one_minus_cos_max > 0.0)) { return invalid; }
  let one_minus_cos = xi.x * one_minus_cos_max;
  let cos_theta = 1.0 - one_minus_cos;
  // Stable when a distant emitter subtends a narrow cone.
  let sin2 = max(0.0, one_minus_cos * (2.0 - one_minus_cos));
  let phi = 6.283185307179586 * xi.y;
  let direction = normalize(n * cos_theta + sqrt(sin2) * (t * cos(phi) + bt * sin(phi)));
  let projection = d * cos_theta;
  let root = sqrt(max(0.0, r2 - d2 * sin2));
  var dist = projection + root;
  if (inside && projection < 0.0) {
    dist = (r2 - d2) / (root - projection);
  } else if (!inside && !on_surface) {
    // Cancellation-free first hit. At the exact surface choose positive far hit.
    dist = (d2 - r2) / (projection + root);
  }
  if (!(dist > 0.0)) { return invalid; }
  return EeAuthoredSphereSample(receiver + direction * dist, direction, dist * dist,
    1.0 / (6.283185307179586 * one_minus_cos_max), true, false);
}
`;

type Vec3 = readonly [number, number, number];
type Vec2 = readonly [number, number];
export interface AuthoredSphereSample {
  readonly position: Vec3;
  readonly direction: Vec3;
  readonly distanceSq: number;
  readonly pdfOmega: number;
  readonly valid: boolean;
  readonly delta: boolean;
}

/** CPU contract mirror of ee_sample_authored_sphere; no public export barrel. */
export function sampleAuthoredSphere(receiver: Vec3, center: Vec3, radius: number, xi: Vec2): AuthoredSphereSample {
  const invalid: AuthoredSphereSample = {
    position: receiver, direction: [0, 0, 0], distanceSq: 0, pdfOmega: 0, valid: false, delta: false,
  };
  if (![...receiver, ...center, radius, ...xi].every(Number.isFinite) || radius < 0 || xi.some(x => x < 0 || x > 1)) return invalid;
  const o: Vec3 = [center[0] - receiver[0], center[1] - receiver[1], center[2] - receiver[2]];
  const d2 = o[0] ** 2 + o[1] ** 2 + o[2] ** 2;
  const d = Math.sqrt(d2);
  if (radius === 0) {
    if (!(d2 > 0)) return invalid;
    return {position: center, direction: [o[0]/d,o[1]/d,o[2]/d], distanceSq: d2, pdfOmega: 0, valid: true, delta: true};
  }
  const r2 = radius * radius;
  if (!(r2 > 0)) return invalid;
  const n: Vec3 = d2 > 0 ? [o[0]/d,o[1]/d,o[2]/d] : [0,0,1];
  const sz = n[2] >= 0 ? 1 : -1, a = -1 / (sz + n[2]), b = n[0] * n[1] * a;
  const t: Vec3 = [1 + sz*n[0]*n[0]*a, sz*b, -sz*n[0]];
  const bt: Vec3 = [b, sz + n[1]*n[1]*a, -n[1]];
  const inside = d < radius, onSurface = d === radius;
  const ratio2 = inside ? 0 : Math.min(1,r2/d2);
  const cap = inside ? 2 : ratio2/(1+Math.sqrt(Math.max(0,1-ratio2)));
  if (!(cap > 0)) return invalid;
  const omc = xi[0]*cap, c = 1-omc, sin2 = Math.max(0,omc*(2-omc)), s = Math.sqrt(sin2), phi = 2*Math.PI*xi[1];
  const v = n.map((x,i)=>x*c+s*(t[i]!*Math.cos(phi)+bt[i]!*Math.sin(phi)));
  const len = Math.hypot(...v);
  const direction: Vec3 = [v[0]!/len,v[1]!/len,v[2]!/len];
  const projection = d*c, root = Math.sqrt(Math.max(0,r2-d2*sin2));
  let dist = projection+root;
  if (inside && projection<0) dist=(r2-d2)/(root-projection);
  else if (!inside && !onSurface) dist=(d2-r2)/(projection+root);
  if (!(dist > 0)) return invalid;
  return {
    position: [receiver[0]+direction[0]*dist, receiver[1]+direction[1]*dist, receiver[2]+direction[2]*dist],
    direction, distanceSq:dist*dist, pdfOmega:1/(2*Math.PI*cap), valid:true, delta:false,
  };
}

/** CPU contract mirror of light_finite_sphere_surface_window (outward sphere range law, smooth <= 0). */
export function finiteSphereSurfaceWindow(
  centerDistance: number,
  radius: number,
  cutoff: number
): number {
  if (!(cutoff > 0 && cutoff < 1e18)) {
    return 1.0;
  }
  const surfaceDistance = Math.max(0.0, centerDistance - Math.max(radius, 0.0));
  const ratio = surfaceDistance / cutoff;
  const ratio2 = ratio * ratio;
  const w = Math.max(0.0, 1.0 - ratio2 * ratio2);
  return w * w;
}

/** CPU contract mirror of light_sample_distance_window (Cycles quadratic-smooth range law, smooth > 0). */
export function sampleDistanceWindow(
  sampleDistanceSq: number,
  cutoff: number
): number {
  if (!(cutoff > 0 && cutoff < 1e18)) {
    return 1.0;
  }
  const ratio2 = sampleDistanceSq / (cutoff * cutoff);
  const w = Math.max(0.0, 1.0 - ratio2 * ratio2);
  return w * w;
}

/** CPU contract mirror of light_quadratic_smooth_factor. */
export function quadraticSmoothFactor(
  sampleDistanceSq: number,
  smoothM2: number
): number {
  if (smoothM2 <= 0.0) {
    return 1.0;
  }
  return sampleDistanceSq / (sampleDistanceSq + smoothM2);
}

/** CPU contract mirror of light_get_spot_attenuation. */
export function spotConeAttenuation(
  coneCos: number,
  penumbraCos: number,
  angleCos: number
): number {
  if (coneCos === penumbraCos) {
    return angleCos >= coneCos ? 1.0 : 0.0;
  }
  const t = Math.max(0.0, Math.min(1.0, (angleCos - coneCos) / (penumbraCos - coneCos)));
  return t * t * (3.0 - 2.0 * t);
}

/** CPU contract mirror of light_finite_sphere_sample_incident (continuous solid-angle proposal weight Le / pdfOmega). */
export function evaluateFiniteSphereSampleIncident(
  sample: AuthoredSphereSample,
  centerDistance: number,
  intensity: Vec3,
  radius: number,
  cutoff: number,
  smoothM2: number
): Vec3 {
  if (!sample.valid) {
    return [0, 0, 0];
  }
  const r = Math.max(radius, 0.0);
  if (smoothM2 > 0.0) {
    const factor = quadraticSmoothFactor(sample.distanceSq, smoothM2) * sampleDistanceWindow(sample.distanceSq, cutoff);
    if (!(factor > 0.0)) {
      return [0, 0, 0];
    }
    const scale = sample.delta
      ? factor / sample.distanceSq
      : factor / (Math.PI * r * r * sample.pdfOmega);
    return [intensity[0] * scale, intensity[1] * scale, intensity[2] * scale];
  }
  if (r > 0.0 && centerDistance <= r) {
    return [0, 0, 0];
  }
  const window = finiteSphereSurfaceWindow(centerDistance, r, cutoff);
  if (!(window > 0.0)) {
    return [0, 0, 0];
  }
  if (sample.delta) {
    const distEff = Math.max(Math.sqrt(sample.distanceSq), 1.0e-2);
    const scale = window / (distEff * distEff);
    return [intensity[0] * scale, intensity[1] * scale, intensity[2] * scale];
  }
  const scale = window / (Math.PI * r * r * sample.pdfOmega);
  return [intensity[0] * scale, intensity[1] * scale, intensity[2] * scale];
}

/** CPU contract mirror of light_finite_sphere_ray_hit_t (Dirac delta ray-sphere distance t > 0, or -1 on miss). */
export function intersectFiniteSphereDeltaRay(
  origin: Vec3,
  direction: Vec3,
  center: Vec3,
  radius: number,
  smoothM2: number
): number {
  if (!(radius > 0.0)) {
    return -1.0;
  }
  const ox = center[0] - origin[0];
  const oy = center[1] - origin[1];
  const oz = center[2] - origin[2];
  const centerDistSq = ox * ox + oy * oy + oz * oz;
  const r2 = radius * radius;
  if (smoothM2 <= 0.0 && centerDistSq <= r2) {
    return -1.0;
  }
  const tProj = ox * direction[0] + oy * direction[1] + oz * direction[2];
  const px = ox - direction[0] * tProj;
  const py = oy - direction[1] * tProj;
  const pz = oz - direction[2] * tProj;
  const perpSq = px * px + py * py + pz * pz;
  if (perpSq > r2) {
    return -1.0;
  }
  const halfChord = Math.sqrt(Math.max(0.0, r2 - perpSq));
  let tHit = -1.0;
  if (centerDistSq > r2) {
    if (tProj > 0.0) {
      tHit = (centerDistSq - r2) / (tProj + halfChord);
    }
  } else if (centerDistSq < r2 && tProj < 0.0) {
    tHit = (r2 - centerDistSq) / (halfChord - tProj);
  } else {
    tHit = tProj + halfChord;
  }
  return tHit > 0.0 ? tHit : -1.0;
}

/** CPU contract mirror of light_finite_sphere_delta_le (Dirac delta ray surface radiance Le). */
export function evaluateFiniteSphereDeltaRayLe(
  centerDistance: number,
  tHit: number,
  intensity: Vec3,
  radius: number,
  cutoff: number,
  smoothM2: number
): Vec3 {
  if (!(radius > 0.0) || !(tHit > 0.0)) {
    return [0, 0, 0];
  }
  const t2 = tHit * tHit;
  let factor = 1.0;
  if (smoothM2 > 0.0) {
    factor = quadraticSmoothFactor(t2, smoothM2) * sampleDistanceWindow(t2, cutoff);
  } else {
    if (centerDistance <= radius) {
      return [0, 0, 0];
    }
    factor = finiteSphereSurfaceWindow(centerDistance, radius, cutoff);
  }
  if (!(factor > 0.0)) {
    return [0, 0, 0];
  }
  const scale = factor / (Math.PI * radius * radius);
  return [intensity[0] * scale, intensity[1] * scale, intensity[2] * scale];
}
