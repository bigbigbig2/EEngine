// Display-effect guard for engine-vs-reference comparisons (refactoring plan V2 §2.9, R0 guard fix).
// Reads the EFFECTIVE renderer state captured by captureDisplayState(); falls back to the scene setting only for
// states captured before `effective` existed.
export function unsupportedDisplayEffects(state) {
  const post = state?.post ?? {};
  const cg = post.colorGrading ?? {};
  const eff = state?.effective ?? {};
  const on = (v, fallback) => (v === undefined ? fallback === true : v === true);
  const out = [];
  if ((post.filmFinish?.chromaticAberration ?? cg.chromaticAberration ?? 0) > 1e-4) out.push("chromatic aberration");
  if (post.localExposure?.enabled) out.push("local exposure");
  if (on(eff.bloom, post.bloom?.enabled)) out.push("bloom");
  if (on(eff.depthOfField, post.depthOfField?.enabled)) out.push("depth of field");
  if (on(eff.motionBlur, post.motionBlur?.enabled)) out.push("motion blur");
  if ((post.filmFinish?.vignetteIntensity ?? cg.vignetteIntensity ?? 0) > 1e-4) out.push("vignette");
  if ((post.filmFinish?.grainIntensity ?? cg.grainIntensity ?? 0) > 1e-4) out.push("film grain");
  return out;
}
