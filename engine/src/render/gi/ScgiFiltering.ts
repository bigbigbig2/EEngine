export const SCGI_FILTER_COUNT = 32;
export const SCGI_SEED_COUNT = 16;

/** Independent expression of source variance-guided temporal mathematics.
 * Stored variance is relative to max(abs(shortMean), smallest normal)^2;
 * normalization precedes products so scene-linear HDR does not overflow. */
export const SCGI_FILTERING_WGSL = /* wgsl */ `
const SCGI_FILTER_COUNT: u32 = ${SCGI_FILTER_COUNT}u;
const SCGI_SEED_COUNT: u32 = ${SCGI_SEED_COUNT}u;
fn scgi_lerp(a: f32, b: f32, weight: f32) -> f32 {
  return a * (1.0 - weight) + b * weight;
}
fn scgi_short_moments(sample: f32, oldMean: f32, oldRelativeVariance: f32,
    oldCount: u32, shortHysteresis: f32) -> vec2f {
  var weight = 0.0;
  if (oldCount > 0u) {
    weight = min(1.0 - 1.0 / f32(oldCount), shortHysteresis);
  }
  let mean = scgi_lerp(sample, oldMean, weight);
  let magnitude = max(max(abs(sample), abs(oldMean)), 1.17549435e-38);
  let oldScale = max(abs(oldMean), 1.17549435e-38);
  let meanScale = max(abs(mean), 1.17549435e-38);
  let oldRatio = oldScale / magnitude;
  let oldVariance = oldRelativeVariance * oldRatio * oldRatio;
  let varianceSample = (sample / magnitude - mean / magnitude) *
    (sample / magnitude - oldMean / magnitude);
  let variance = max(0.0, scgi_lerp(varianceSample, oldVariance, shortHysteresis));
  if (variance == 0.0) {
    return vec2f(mean, 0.0);
  }
  let nextRatio = magnitude / meanScale;
  return vec2f(mean, variance * nextRatio * nextRatio);
}
fn scgi_temporal_weight(count: u32, shortMean: f32, relativeVariance: f32,
    longMean: f32, shortHysteresis: f32, longHysteresis: f32, driftScale: f32) -> f32 {
  if (count == 0u) {
    return 1.0;
  }
  if (count < SCGI_FILTER_COUNT) {
    return 1.0 - 1.0 / f32(count);
  }
  let magnitude = max(max(abs(shortMean), abs(longMean)), 1.17549435e-38);
  let deviation = sqrt(max(relativeVariance, 0.0)) *
    (max(abs(shortMean), 1.17549435e-38) / magnitude);
  let drift = abs(shortMean / magnitude - longMean / magnitude);
  // The continuous zero-variance limit is defined at both equal and changed
  // means, rather than permitting 0/0 or a fixed absolute-HDR epsilon.
  var response = select(0.0, 1.0, drift > 0.0);
  if (deviation > 0.0) {
    let t = clamp(drift / deviation * driftScale, 0.0, 1.0);
    response = t * t * (3.0 - 2.0 * t);
  }
  return scgi_lerp(longHysteresis, shortHysteresis, response);
}

// Output filtering compares means, not raw cohorts. A0 keeps source statistics;
// this covariance correction does not feed back into transport.
fn scgi_post_temporal_weight(count: u32, shortMean: f32, relativeVariance: f32,
    longMean: f32, shortHysteresis: f32, longHysteresis: f32, driftScale: f32) -> f32 {
  let short_noise = (1.0 - shortHysteresis) / (1.0 + shortHysteresis);
  let long_noise = (1.0 - longHysteresis) / (1.0 + longHysteresis);
  let covariance = (1.0 - shortHysteresis) * (1.0 - longHysteresis) /
    (1.0 - shortHysteresis * longHysteresis);
  let mean_difference_variance = max(0.0, short_noise + long_noise - 2.0 * covariance);
  return scgi_temporal_weight(count, shortMean, relativeVariance * mean_difference_variance,
    longMean, shortHysteresis, longHysteresis, driftScale);
}
`;
