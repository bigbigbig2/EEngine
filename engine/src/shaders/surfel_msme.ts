/** PORT: jure/webgiya 0cd7f96859adc34e181f34a5d804e53fa94799cb (MIT).
 * Copyright (c) 2026 Jure Triglav. See render/assets/surfel-gi/LICENSE.webgiya.txt.
 * Mathematics and branch ordering are retained; TSL wrappers are removed. */
export const SURFEL_MSME_WGSL = /* wgsl */ `
struct MSMEData {
  mean: vec3f,
  shortMean: vec3f,
  vbbr: f32,
  variance: vec3f,
  inconsistency: f32,
};

fn runMSME(y: vec3f, dataIn: MSMEData, shortWindowBlend: f32) -> MSMEData {
  var data = dataIn;

  // 1) Firefly suppression (per-channel "high threshold")
  let dev = sqrt(max(vec3f(1e-5), data.variance));
  let highThreshold = vec3f(0.1) + data.shortMean + dev * 8.0;
  // let highThreshold = max(vec3f(1.0), data.shortMean * 2.0) + dev * 6.0;
  let yClamped = min(y, highThreshold);

  // 2) Short mean
  let delta = yClamped - data.shortMean;
  data.shortMean = mix(data.shortMean, yClamped, shortWindowBlend);
  let delta2 = yClamped - data.shortMean;

  // 3) Variance (slower blend than short mean)
  let varianceBlend = shortWindowBlend * 0.5;
  data.variance = mix(data.variance, delta * delta2, varianceBlend);
  data.variance = max(data.variance, vec3f(0.0));

  // 4) Inconsistency (short vs long, normalized by deviation)
  let devNew = sqrt(max(vec3f(1e-5), data.variance));
  let shortDiff = data.mean - data.shortMean;
  let relativeDiff = dot(vec3f(0.299, 0.587, 0.114), abs(shortDiff) / max(vec3f(1e-5), devNew));
  data.inconsistency = mix(data.inconsistency, relativeDiff, 0.08);

  // 5) VBBR (reduce blending in high variance situations)
  let term = (0.5 * data.shortMean) / max(vec3f(1e-5), devNew);
  let varianceBasedBlendReduction = clamp(dot(vec3f(0.299, 0.587, 0.114), term), 1.0 / 32.0, 1.0);

  // 6) Catch-up logic (react quickly when inconsistent)
  let catchUpFactor = smoothstep(0.0, 1.0, relativeDiff * max(0.02, data.inconsistency - 0.2));
  var catchUpBlend = clamp(catchUpFactor, 1.0 / 256.0, 1.0);

  // IMPORTANT: match original ordering — scale by previous vbbr, then update vbbr.
  catchUpBlend *= data.vbbr;
  data.vbbr = mix(data.vbbr, varianceBasedBlendReduction, 0.1);

  data.mean = mix(data.mean, yClamped, clamp(catchUpBlend, 0.0, 1.0));
  return data;
}

fn surfel_msme_finite3(value: vec3f) -> bool {
  return all((bitcast<vec3u>(value) & vec3u(0x7f800000u)) != vec3u(0x7f800000u));
}
fn surfel_msme_valid(data: MSMEData) -> bool {
  return surfel_msme_finite3(data.mean) && surfel_msme_finite3(data.shortMean) &&
         surfel_msme_finite3(data.variance) && all(data.variance >= vec3f(0.0)) &&
         surfel_msme_finite3(vec3f(data.vbbr, data.inconsistency, 0.0));
}
// ADAPT: caller rejects a nonfinite/failed cohort before publishing any state.
fn surfel_msme_update(y: vec3f, previous: MSMEData, count: f32, samples: f32) -> MSMEData {
  var data = previous;
  data.vbbr = clamp(data.vbbr, 1.0 / 32.0, 1.0);
  data.inconsistency = clamp(data.inconsistency, 0.0, 10.0);
  data.variance = max(data.variance, vec3f(0.0));
  if (samples <= 0.0) {
    return data;
  }
  if (count < 32.0) {
    let blend = 1.0 / (1.0 + count);
    data.mean = mix(data.mean, y, blend);
    data.shortMean = mix(data.shortMean, y, blend);
    data.variance = mix(data.variance, vec3f(1.0), blend);
    data.vbbr = max(data.vbbr, 1.0);
    data.inconsistency = max(data.inconsistency, 1.0);
    return data;
  }
  let blend = clamp(1.0 - exp(-samples / 12.5), 0.01, 0.10);
  return runMSME(y, data, blend);
}
`;
