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
  assert.match(shader, /result\.visibility = vec4f\(NATIVE_GI_UNRESOLVED_SKY, 1\.0, 0\.0, 0\.0\);/);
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
  assert.match(prefilter, /for \(var dy = -2; dy <= 2; dy\+\+\)/);
  assert.match(prefilter, /let lumCap = max\(meanLum \* 4\.5, 1e-3\);/);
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
