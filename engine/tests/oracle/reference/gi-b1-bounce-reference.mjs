// Independent CPU one-bounce reference for the GI B1 image gates (gi.md quality row:
// off-screen colour error, small-window open/close increment). Shares no code with the engine
// or its WGSL; it only mirrors the lighting definitions:
//   D = E / pi of the light arriving at an opaque receiver, the receiver's own direct sun excluded.
// Geometry is a list of closed axis-aligned boxes { min, max, albedo, emission } (Lambertian).
// Strict one bounce ("single"), per stratified cosine-sampled primary ray:
//   miss            -> sky radiance
//   hit (front)     -> Le + albedo / pi * Esun * cos * Vsun + albedo * Lsky * Vsky
// Primary rays are stratified (jittered grid) to keep per-tile noise of small emitters and
// sky openings low. Vsun is an exact shadow ray, Vsky one cosine-sampled escape ray at the hit.
// The escape ray is continued as a path ("multi", up to MULTI_BOUNCES hits, sun NEE and
// emission at every later hit), so multi - single is the energy of second and later bounces on
// the same primary samples: the bracket a cached multi-bounce field (production World field)
// may legitimately add on top of one bounce.

const EPSILON = 1e-4;
const MULTI_BOUNCES = 8;

export const luminance = (c) => 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];

export function giB1Random(seed) {
  let state = (seed >>> 0) || 1;
  return () => {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    return (state >>> 0) / 4294967296;
  };
}

/** Box from the oracle's slab form: size, centre, material. */
export function giB1Box(size, center, albedo, emission = [0, 0, 0]) {
  return {
    min: [0, 1, 2].map((axis) => center[axis] - size[axis] / 2),
    max: [0, 1, 2].map((axis) => center[axis] + size[axis] / 2),
    albedo,
    emission,
  };
}

/** Entry hit of a ray from outside the box: { t, axis, sign } or null. */
function enter(box, origin, direction) {
  let near = -Infinity;
  let far = Infinity;
  let axis = -1;
  for (let a = 0; a < 3; a++) {
    if (Math.abs(direction[a]) < 1e-12) {
      if (origin[a] < box.min[a] || origin[a] > box.max[a]) {
        return null;
      }
      continue;
    }
    const t0 = (box.min[a] - origin[a]) / direction[a];
    const t1 = (box.max[a] - origin[a]) / direction[a];
    const low = Math.min(t0, t1);
    if (low > near) {
      near = low;
      axis = a;
    }
    far = Math.min(far, Math.max(t0, t1));
  }
  if (axis < 0 || near > far || near <= EPSILON) {
    return null;
  }
  return { t: near, axis, sign: direction[axis] > 0 ? -1 : 1 };
}

/** Nearest box entered before `limit`. */
function closest(boxes, origin, direction, limit = Infinity) {
  let best = null;
  for (const box of boxes) {
    const hit = enter(box, origin, direction);
    if (hit !== null && hit.t < limit && (best === null || hit.t < best.hit.t)) {
      best = { box, hit };
    }
  }
  return best;
}

/** Cosine-weighted direction around `normal` from two uniforms (u, v) in [0, 1). */
function cosineDirection(normal, u, v) {
  const helper = Math.abs(normal[0]) > 0.9 ? [0, 1, 0] : [1, 0, 0];
  const t = [
    helper[1] * normal[2] - helper[2] * normal[1],
    helper[2] * normal[0] - helper[0] * normal[2],
    helper[0] * normal[1] - helper[1] * normal[0],
  ];
  const length = Math.hypot(t[0], t[1], t[2]);
  const tangent = t.map((value) => value / length);
  const bitangent = [
    normal[1] * tangent[2] - normal[2] * tangent[1],
    normal[2] * tangent[0] - normal[0] * tangent[2],
    normal[0] * tangent[1] - normal[1] * tangent[0],
  ];
  const radial = Math.sqrt(u);
  const phi = 2 * Math.PI * v;
  const x = radial * Math.cos(phi);
  const y = radial * Math.sin(phi);
  const z = Math.sqrt(Math.max(0, 1 - u));
  return [0, 1, 2].map((a) => tangent[a] * x + bitangent[a] * y + normal[a] * z);
}

/** Point, normal and material of a hit; the point is lifted off the surface. */
function surfaceOf(origin, direction, best) {
  const normal = [0, 0, 0];
  normal[best.hit.axis] = best.hit.sign;
  const point = [0, 1, 2].map((a) => origin[a] + direction[a] * best.hit.t + normal[a] * EPSILON);
  return { point, normal, albedo: best.box.albedo, emission: best.box.emission };
}

/** Sun radiance reflected by a Lambertian hit: albedo / pi * Esun * cos * V (exact shadow ray). */
function sunAt(boxes, surface, light) {
  if (!light.sun) {
    return [0, 0, 0];
  }
  const l = light.sun.direction;
  const cosine = dot(surface.normal, l);
  if (cosine <= 0 || closest(boxes, surface.point, l) !== null) {
    return [0, 0, 0];
  }
  return [0, 1, 2].map((c) => (surface.albedo[c] / Math.PI) * light.sun.irradiance[c] * cosine);
}

/** Radiance arriving along (origin, direction) with every bounce (sun NEE + emission per hit). */
function pathRadiance(boxes, origin, direction, light, random) {
  const out = [0, 0, 0];
  let throughput = [1, 1, 1];
  for (let bounce = 0; bounce < MULTI_BOUNCES; bounce++) {
    const best = closest(boxes, origin, direction);
    if (best === null) {
      for (let c = 0; c < 3; c++) {
        out[c] += throughput[c] * light.sky[c];
      }
      return out;
    }
    const surface = surfaceOf(origin, direction, best);
    const sun = sunAt(boxes, surface, light);
    for (let c = 0; c < 3; c++) {
      out[c] += throughput[c] * (surface.emission[c] + sun[c]);
    }
    throughput = throughput.map((value, c) => value * surface.albedo[c]);
    if (Math.max(throughput[0], throughput[1], throughput[2]) < 1e-4) {
      return out;
    }
    origin = surface.point;
    direction = cosineDirection(surface.normal, random(), random());
  }
  return out;
}

/**
 * Per receiver { position, normal } (opaque, facing the camera): D = E / pi split by path.
 * light = { sky: rgb radiance, sun: { direction, irradiance } | null }. Primary rays are
 * stratified on a side x side jittered grid (side = ceil(sqrt(samples))).
 * Returns per receiver { single, multi, paths: { sky, sunBounce, skyBounce, emission },
 * standardError } (rgb; standardError of the single luminance, unstratified bound).
 * The receiver's own direct sun is never included (production applies it in the direct pass).
 */
export function giB1BounceReference(boxes, receivers, light, samplesPerReceiver, seed) {
  const random = giB1Random(seed);
  const side = Math.ceil(Math.sqrt(samplesPerReceiver));
  const count = side * side;
  const out = [];
  for (const receiver of receivers) {
    const origin = receiver.position.map((value, a) => value + receiver.normal[a] * EPSILON);
    const paths = { sky: [0, 0, 0], sunBounce: [0, 0, 0], skyBounce: [0, 0, 0], emission: [0, 0, 0] };
    const multi = [0, 0, 0];
    let squares = 0;
    for (let sample = 0; sample < count; sample++) {
      const u = ((sample % side) + random()) / side;
      const v = (Math.floor(sample / side) + random()) / side;
      const direction = cosineDirection(receiver.normal, u, v);
      const best = closest(boxes, origin, direction);
      if (best === null) {
        for (let c = 0; c < 3; c++) {
          paths.sky[c] += light.sky[c];
          multi[c] += light.sky[c];
        }
        squares += luminance(light.sky) ** 2;
        continue;
      }
      const surface = surfaceOf(origin, direction, best);
      const sun = sunAt(boxes, surface, light);
      const escape = cosineDirection(surface.normal, random(), random());
      const skyVisible = closest(boxes, surface.point, escape) === null ? 1 : 0;
      const continued = pathRadiance(boxes, surface.point, escape, light, random);
      const value = [0, 0, 0];
      for (let c = 0; c < 3; c++) {
        paths.sunBounce[c] += sun[c];
        paths.skyBounce[c] += surface.albedo[c] * light.sky[c] * skyVisible;
        paths.emission[c] += surface.emission[c];
        multi[c] += surface.emission[c] + sun[c] + surface.albedo[c] * continued[c];
        value[c] = surface.emission[c] + sun[c] + surface.albedo[c] * light.sky[c] * skyVisible;
      }
      squares += luminance(value) ** 2;
    }
    const scale = 1 / count;
    for (const name of Object.keys(paths)) {
      paths[name] = paths[name].map((value) => value * scale);
    }
    const single = [0, 1, 2].map((c) => paths.sky[c] + paths.sunBounce[c] + paths.skyBounce[c] + paths.emission[c]);
    const mean = luminance(single);
    const standardError = Math.sqrt(Math.max(squares * scale - mean * mean, 0) * scale);
    out.push({ single, multi: multi.map((value) => value * scale), paths, standardError });
  }
  return out;
}
