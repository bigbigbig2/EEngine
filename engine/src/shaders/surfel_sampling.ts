/** PORT: jure/webgiya 0cd7f96859adc34e181f34a5d804e53fa94799cb (MIT).
 * Copyright (c) 2026 Jure Triglav. See render/assets/surfel-gi/LICENSE.webgiya.txt.
 * Mathematics and branch ordering are retained; TSL wrappers are removed. */
import { SURFEL_GI_ABI, SURFEL_GI_CONSTANTS } from "../render/gi/surfel/SurfelGiAbi.js";

export const SURFEL_SAMPLING_WGSL = /* wgsl */ `
const PI: f32 = 3.141592653589793;
const SLG_DIM: u32 = ${SURFEL_GI_ABI.guiding.dimension}u;
const SLG_LOBE_COUNT: u32 = ${SURFEL_GI_ABI.guiding.weights}u;
const SLG_TOTAL_FLOATS: u32 = ${SURFEL_GI_ABI.guiding.scalars}u;
const LEARNING_RATE: f32 = ${SURFEL_GI_CONSTANTS.guidingLearningRate};
alias SurfelGuiding = array<f32, ${SURFEL_GI_ABI.guiding.scalars}>;
struct SLGSample {
  dirLocal: vec3f,
  uv: vec2f,
} fn getTangentBasis(normal: vec3f) -> mat3x3f {
  let nNormal = normalize(normal);
  let up = select(vec3f(1, 0, 0), vec3f(0, 0, 1), abs(nNormal.z) < 0.999);
  let t = normalize(cross(up, nNormal));
  let b = cross(nNormal, t);
  return mat3x3f(t, b, nNormal);
}

fn sampleCosineHemisphereLocal(u: vec2f) -> vec3f {
  // TODO: Testing
  // let z = u.x;
  // let r = sqrt(max(0.0, 1.0 - z * z));
  // let theta = 2.0 * PI * u.y;
  // let x = r * cos(theta);
  // let y = r * sin(theta);
  // return vec3f(x, y, z);
  let r = sqrt(u.x);
  let theta = 2.0 * PI * u.y;
  let x = r * cos(theta);
  let y = r * sin(theta);
  let z = sqrt(max(0.0, 1.0 - u.x));
  return vec3f(x, y, z);
}

fn hemiOctSquareEncode(d: vec3f) -> vec2f {
  // Assumes d is normalized and d.z >= 0
  let invL1 = 1.0 / (abs(d.x) + abs(d.y) + d.z);
  let p = d.xy * invL1; // diamond: |px|+|py|<=1

  // rotate/scale diamond -> full square [-1,1]^2
  let q = vec2f(p.x + p.y, p.x - p.y);

  return q * 0.5 + 0.5; // [0,1]^2
}

fn hemiOctSquareDecode(uv: vec2f) -> vec3f {
  let q = uv * 2.0 - 1.0;                    // [-1,1]^2
  let p = vec2f(q.x + q.y, q.x - q.y) * 0.5; // diamond

  let z = max(0.0, 1.0 - abs(p.x) - abs(p.y));
  return normalize(vec3f(p.x, p.y, z)); // guaranteed hemi
}

fn slgSafeU01(x: f32) -> f32 {
  // Avoid exactly 0 or 1 (blue-noise textures often contain exact endpoints)
  return clamp(x, 1e-6, 1.0 - 1e-6);
}

fn hemiOctJacobian(uv: vec2f) -> f32 {
  // Maps uv in [0,1]^2 -> hemisphere direction n = normalize(v)
  // Returns J = dΩ / d(uv area)  (steradians per unit uv^2)

  let q = uv * 2.0 - 1.0;
  let p = vec2f(q.x + q.y, q.x - q.y) * 0.5;

  let z = 1.0 - abs(p.x) - abs(p.y);
  let v = vec3f(p.x, p.y, z);

  let r2 = dot(v, v);

  // J = 2 / |v|^3
  // |v|^3 = r2 * sqrt(r2)
  // Use inverseSqrt for speed; clamp to avoid INF if something goes weird numerically.
  let invR = inverseSqrt(max(1e-12, r2));
  return 2.0 * invR * invR * invR;
}

fn pdfSLG(guiding: ptr<function, SurfelGuiding>, uv: vec2f, slgMass: f32) -> f32 {
  if (slgMass <= 1e-6) {
    return 0.0;
  }

  let cx = min(u32(floor(uv.x * f32(SLG_DIM))), SLG_DIM - 1u);
  let cy = min(u32(floor(uv.y * f32(SLG_DIM))), SLG_DIM - 1u);
  let idx = cy * SLG_DIM + cx;

  let baseIdx = 0u;
  let w = max(0.0, (*guiding)[baseIdx + idx]);

  // P(cell) = w / slgMass
  // PDF = P(cell) * (1 / A_uv_cell) * (1 / J(uv))
  //     = P(cell) * 64 / J(uv)
  let J = hemiOctJacobian(uv);

  return (w / slgMass) * f32(SLG_LOBE_COUNT) / J;
}

fn slgSampleLobeIndex(guiding: ptr<function, SurfelGuiding>, u: f32, totalIn: f32) -> i32 {
  if (totalIn <= 1e-6) {
    return -1;
  }
  let baseIdx = 0u;
  let rowSumOffset = baseIdx + SLG_LOBE_COUNT;

  // Safety: Clamp target
  var targ = clamp(u * totalIn, 0.0, totalIn);

  // 1) Row select
  var row: u32 = 0u;
  for (var r: u32 = 0u; r < SLG_DIM; r = r + 1u) {
    let w = max(0.0, (*guiding)[rowSumOffset + r]);
    // STRICT FIX: Force selection if we are at the last element
    if (targ <= w || r == SLG_DIM - 1u) {
      row = r;
      break;
    }
    targ -= w;
  }

  // 2) Column select
  let rowStart = baseIdx + row * SLG_DIM;
  var col: u32 = 0u;
  for (var c: u32 = 0u; c < SLG_DIM; c = c + 1u) {
    let w = max(0.0, (*guiding)[rowStart + c]);
    // STRICT FIX: Force selection if we are at the last element
    if (targ <= w || c == SLG_DIM - 1u) {
      col = c;
      break;
    }
    targ -= w;
  }

  return i32(row * SLG_DIM + col);
}

fn slgUpdateFromSample(guiding: ptr<function, SurfelGuiding>, uv: vec2f, lum: f32) -> f32 {
  let gridPos = uv * f32(SLG_DIM) - 0.5;

  let basePos = floor(gridPos);
  let f = fract(gridPos);

  let baseIdx = 0u;
  let rowSumOffset = baseIdx + SLG_LOBE_COUNT;

  let eta = LEARNING_RATE; // Learning Rate (Exponential Moving Average)
  var massDiff = 0.0;
  for (var dy: i32 = 0; dy <= 1; dy = dy + 1) {
    for (var dx: i32 = 0; dx <= 1; dx = dx + 1) {
      let cx = i32(basePos.x) + dx;
      let cy = i32(basePos.y) + dy;

      if (cx >= 0 && cx < i32(SLG_DIM) && cy >= 0 && cy < i32(SLG_DIM)) {
        let wx = select(1.0 - f.x, f.x, dx == 1);
        let wy = select(1.0 - f.y, f.y, dy == 1);
        let w = wx * wy;
        let targ = lum * w;

        let idx = u32(cy) * SLG_DIM + u32(cx);
        let oldVal = (*guiding)[baseIdx + idx];

        // EMA Update: decays old value if targ is 0 (shadow)
        let newVal = mix(oldVal, targ, eta);

        (*guiding)[baseIdx + idx] = newVal;

        // Maintain row sum cache
        let diff = newVal - oldVal;
        (*guiding)[rowSumOffset + u32(cy)] += diff;
        massDiff += diff;
      }
    }
  }
  return massDiff;
}

fn sampleGuidedDirection(guiding: ptr<function, SurfelGuiding>, slgMass: f32, pGuide: f32,
                         // u.xy for within-cell UV, u.z for lobe selection, u.w for decision
                         u: vec4f, ) -> SLGSample {

  // Make sure we don't hit uv==0/1 exactly (z==0 boundary on hemi-oct-square)
  let ux = slgSafeU01(u.x);
  let uy = slgSafeU01(u.y);
  let uz = slgSafeU01(u.z);
  let uw = slgSafeU01(u.w);

  var out: SLGSample;

  // Guided: sample a UNIFORM UV within the chosen cell
  if (slgMass > 1e-6 && uw < pGuide) {
    let chosen = slgSampleLobeIndex(guiding, uz, slgMass);
    if (chosen >= 0) {
      let col = u32(chosen) % SLG_DIM;
      let row = u32(chosen) / SLG_DIM;

      // Uniform in UV within selected cell
      let cellUV = vec2f((f32(col) + ux) / f32(SLG_DIM), (f32(row) + uy) / f32(SLG_DIM));

      out.uv = cellUV;
      out.dirLocal = hemiOctSquareDecode(cellUV);
      return out;
    }
  }

  // Fallback: cosine hemisphere in LOCAL space, then encode to uv for pdf/update
  let dirLocal = sampleCosineHemisphereLocal(vec2f(ux, uy));
  out.dirLocal = dirLocal;
  out.uv = hemiOctSquareEncode(dirLocal);
  return out;
}

fn slgGetTotalMass(guiding: ptr<function, SurfelGuiding>) -> f32 {
  let baseIdx = 0u;
  let rowSumOffset = baseIdx + SLG_LOBE_COUNT;
  var total = 0.0;
  for (var r: u32 = 0u; r < SLG_DIM; r = r + 1u) {
    total += max(0.0, (*guiding)[rowSumOffset + r]);
  }
  return total;
}

fn surfel_noise_coord(surfel: u32, sample_index: u32, purpose: u32) -> vec2u {
  let combined = sample_index + purpose * 0x10000u;
  let sequence = (combined * 4099u + surfel * 7919u) & 1048575u;
  return vec2u(sequence & 1023u, sequence >> 10u);
}
fn surfel_sample_count(birth_age: u32, inconsistency: f32, base: u32) -> u32 {
  if (birth_age <= 4u) {
    return 32u;
  }
  return max(1u, base) + select(0u, 12u, inconsistency > 0.3);
}
fn surfel_guiding_probability(birth_age: u32, mass: f32) -> f32 {
  let available = select(0.0, 0.9, mass > 1e-5);
  return min(available * clamp(f32(birth_age) / 16.0, 0.0, 1.0), 0.9);
}
fn radius_based_epsilon(radius: f32) -> f32 {
  return clamp(radius * 0.01, 0.0005, 0.01);
}
`;
