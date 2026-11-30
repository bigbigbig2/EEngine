import { readFileSync } from "node:fs";
import test from "node:test";
import assert from "node:assert/strict";
import "../webgpu-test-globals.mjs";
import { AppearanceGraphBuilder } from "../../.test-dist/material/AppearanceGraph.js";
import { compileAppearanceGraph } from "../../.test-dist/material/AppearanceGraphCompiler.js";
import { lowerNativeMaterial } from "../../.test-dist/shaders/native/native_material.js";
import { nativeSurfaceDescriptor } from "../../.test-dist/shaders/native/native_surface.js";
import {
  giScreenProbePlaceWgsl,
  giScreenProbePrefilterWgsl,
  giScreenProbeProjectTemporalWgsl,
  giScreenProbeSpatialFilterWgsl
} from "../../.test-dist/shaders/gi/gi_screen_probe.js";
import { physicalGroundSunIrradiance } from "../../.test-dist/render/environment/PhysicalEnvironmentState.js";

test("physicalGroundSunIrradiance converts TOA spectral sun irradiance to warm ground-level linear RGB", () => {
  const toa = [1.474 * 2.2, 1.8504 * 2.2, 1.91198 * 2.2];
  assert.ok(toa[0] < toa[2], "raw TOA irradiance is blue-heavy before spectral conversion");

  const ground38 = physicalGroundSunIrradiance(toa, Math.sin((38 * Math.PI) / 180));
  assert.ok(ground38[0] > ground38[1] && ground38[1] > ground38[2], `expected warm ground sunlight R>G>B, got ${ground38}`);
  assert.ok(ground38[0] / ground38[2] > 1.4 && ground38[0] / ground38[2] < 2.2, `unexpected R/B ratio ${ground38[0] / ground38[2]}`);

  const sunset = physicalGroundSunIrradiance(toa, Math.sin((3 * Math.PI) / 180));
  assert.ok(sunset[0] > sunset[2] * 3.0, `expected reddened low-sun transmittance, got ${sunset}`);

  const night = physicalGroundSunIrradiance(toa, -0.05);
  assert.deepEqual(night, [0, 0, 0]);
});

test("native_gi_sample requires resolved probes and one geometry gate for bilinear and eight-neighbour sampling", () => {
  const graph = new AppearanceGraphBuilder();
  graph.output("baseColor", graph.constant([0.5, 0.5, 0.5]));
  const program = lowerNativeMaterial(compileAppearanceGraph(graph.build()));
  const shader = nativeSurfaceDescriptor(program, [], {
    compact: true,
    unlit: false,
    reactive: true,
    physicalSun: true,
    finalPixel: true,
    globalIllumination: true
  }).source;

  assert.match(shader, /let gi_weight = gi\.a;/);
  assert.match(shader, /result\.visibility = vec4f\(NATIVE_GI_UNRESOLVED_SKY, 0\.25, 0\.0, 0\.0\);/);
  assert.match(shader, /if !\(probe_meta\.a > 0\.0 && probe_meta\.b > 0\.0\)/);
  assert.match(shader, /if relative > 0\.15/);
  assert.match(shader, /if normal_dot < 0\.65/);
  assert.equal((shader.match(/native_gi_geometry_weight\(textureLoad\(native_gi_meta/g) ?? []).length, 2);
  assert.doesNotMatch(shader, /relax_score/);
  assert.match(shader, /let is_tile16 = abs\(f32\(size\.x\) \* 16\.0 - dim\.x\) <= 16\.0/);
  assert.match(shader, /\(vec2f\(pixel\) - vec2f\(8\.0\)\) \* \(1\.0 \/ 16\.0\)/);
  assert.match(shader, /let ring8 = array<vec2i, 8>/);
  assert.match(shader, /let gi_probe = native_gi_sample\(pixel, view_depth, geometry_normal\);/);
  assert.match(shader, /native_gi_eval_sh_l1\(gi_probe, normal\)/);
  assert.match(shader, /native_gi_reactive\(pixel, resolved_position, native_face_normal\(resolved\.world_plane\.xyz, resolved_position\)\)/);
  assert.match(shader, /let visibility = smoothstep\(0\.06, 0\.30, raw_vis\) \* raw_vis;/);
});

test("gi_screen_probe shaders include jitter-stable placement, scale-invariant firefly clamping, stride-1 bootstrap, and à-trous occluder check", () => {
  const place = giScreenProbePlaceWgsl();
  assert.match(place, /fn gi_probe_surface_smooth\(/);
  assert.match(place, /!gi_probe_surface_smooth\(primary, ext, receiver\)/);

  const prefilter = giScreenProbePrefilterWgsl();
  assert.match(prefilter, /for \(var dy = -1; dy <= 1; dy\+\+\)/);
  assert.match(prefilter, /let lumCap = max\(meanLum \* 6\.0, 1e-3\);/);
  assert.match(prefilter, /let clampSky = useClamp && meanSky < 0\.08;/);

  const temporal = giScreenProbeProjectTemporalWgsl();
  assert.match(temporal, /if all\(abs\(pGridF - vec2f\(id\.xy\)\) < vec2f\(0\.04\)\)/);
  assert.match(temporal, /let stride = select\(2, 1, passIdx == 0\);/);
  assert.match(temporal, /if prevLum > 1e-4 && curLum > prevLum \* 4\.0/);
  assert.match(temporal, /else if hasPrev && lightingResponseStage != 1u/);
  assert.match(temporal, /let remainingHistory = prevHist \* 0\.75 - 1\.0;/);

  const spatial = giScreenProbeSpatialFilterWgsl(2, false);
  assert.match(spatial, /if isNeighbor && GI_ATROUS_STEP >= 2/);
  assert.match(spatial, /midMeta\.b < min\(cDepth, m\.b\) \* 0\.90/);
  assert.match(spatial, /textureStore\(gi_out_meta, center, vec4f\(cMeta\.xyz, 0\.0\)\);/);
});

test("VSM receiver plane gradient clamps grazing slopes to [-8, 8] while preserving [8, 4] oracle and edge-on=0", () => {
  const vsmSrc = readFileSync(new URL("../../src/shaders/vsm/vsm_sampling.ts", import.meta.url), "utf8");
  assert.match(vsmSrc, /clamp\(light_normal\.xy \/ light_normal\.z, vec2f\(-8\.0\), vec2f\(8\.0\)\)/);
  const calcGrad = (nx, ny, nz, dpt) => {
    if (!(Math.abs(nz) >= 1e-4)) return [0, 0];
    const sx = Math.max(-8, Math.min(8, nx / nz));
    const sy = Math.max(-8, Math.min(8, ny / nz));
    return [sx * dpt, sy * dpt];
  };
  assert.deepEqual(calcGrad(0, 1, 0, 0.01), [0, 0], "edge-on returns 0");
  assert.deepEqual(calcGrad(8, 4, 1, 0.01), [0.08, 0.04], "oracle slope [8, 4] preserved exactly");
  const grazing = calcGrad(0.9999, 0, 0.001, 0.01);
  assert.ok(Math.abs(grazing[0]) <= 0.0801, `grazing bevel bounded: ${grazing[0]}`);
});

test("G4a bilateral rough specular, SDF overflow UNKNOWN, relaxed same-depth crease fallback & trimmed prefilter", () => {
  const rsSrc = readFileSync(new URL("../../src/shaders/gi/gi_rough_specular.ts", import.meta.url), "utf8");
  assert.match(rsSrc, /let isTile16 =/, "G4a Tier 3 must use 16-px bilateral probe gather");
  assert.match(rsSrc, /let checker = \(\(id\.x \+ id\.y \+ gi_rs_params\.budget\.w\) & 1u\) == 0u;/);
  assert.match(rsSrc, /let indoorOccluded = probeValid && bSkyVis < 0\.06;/);

  const wsSrc = readFileSync(new URL("../../src/shaders/gi/gi_world_sdf.ts", import.meta.url), "utf8");
  const wtSrc = readFileSync(new URL("../../src/shaders/gi/gi_world_trace.ts", import.meta.url), "utf8");
  assert.match(wsSrc, /export const GI_WORLD_SDF_K_COMPOSE = 128;/);
  assert.match(wsSrc, /packed = 0xfffffffeu;/);
  assert.match(wtSrc, /if raw == 0xfffffffeu \{ return 2u; \}/);

  const nsSrc = readFileSync(new URL("../../src/shaders/native/native_surface.ts", import.meta.url), "utf8");
  assert.match(nsSrc, /var best_crease_w = 0\.0;/, "8-ring must keep depth-guarded crease fallback");

  const spSrc = readFileSync(new URL("../../src/shaders/gi/gi_screen_probe.ts", import.meta.url), "utf8");
  assert.match(spSrc, /\(lumSum - maxLum\)/, "prefilter must exclude single brightest outlier");
  assert.match(spSrc, /let maxRel = select\(0\.15, 0\.22, nDot >= 0\.85\);/, "temporal reprojection must preserve grazing coplanar walls");
});

test("GI pipeline motion fixes: Surface Cache cross-LOD fallback, Pass 3C bootstrap cap=4, Pass 3A partial-ray attenuation", () => {
  const scSrc = readFileSync(new URL("../../src/shaders/gi/gi_surface_cache.ts", import.meta.url), "utf8");
  assert.match(scSrc, /fn gi_surface_cache_find_ready_at_lod\(/, "Surface Cache must support read-only adjacent LOD fallback");
  assert.match(scSrc, /gi_surface_cache_find_ready_at_lod\(p, axis, lod \+ 1u\)/);
  assert.match(scSrc, /gi_surface_cache_find_ready_at_lod\(p, axis, lod - 1u\)/);

  const spSrc = readFileSync(new URL("../../src/shaders/gi/gi_screen_probe.ts", import.meta.url), "utf8");
  assert.match(spSrc, /prevHist = min\(bMaxHist, 4\.0\);/, "disocclusion bootstrap must cap history to 4 frames to avoid pillar smearing");
  assert.match(spSrc, /let validFrac = rawValidFrac \* rawValidFrac;/, "partial-ray probes must downweight confidence in prefilter");
});

test("GI vacuum-bar fix: Pass 1 uses majority coplanar vote (no 1-sample foreground hijack) and NativeSurface bridges 2-tile thin occluders", () => {
  const spSrc = readFileSync(new URL("../../src/shaders/gi/gi_screen_probe.ts", import.meta.url), "utf8");
  assert.doesNotMatch(spSrc, /if di > fgDepthLimit/, "Pass 1 must not discard 6-7 background samples when 1-2 touch a foreground pillar");
  assert.match(spSrc, /centerMatchesWinner/, "Pass 1 should preserve exact tile-center anchor when center already matches majority cluster");

  const nsSrc = readFileSync(new URL("../../src/shaders/native/native_surface.ts", import.meta.url), "utf8");
  assert.doesNotMatch(nsSrc, /let at2 = nearest \+ ring8\[k\] \* 2;/, "G5 pixel-level denoiser + gi_world_irradiance supersedes legacy 2-tile outer-ring hack");
});
