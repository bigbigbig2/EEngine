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
