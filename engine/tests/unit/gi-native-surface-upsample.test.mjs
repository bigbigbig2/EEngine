import { readFileSync } from "node:fs";
import test from "node:test";
import assert from "node:assert/strict";
import "../webgpu-test-globals.mjs";
import { AppearanceGraphBuilder } from "../../.test-dist/material/AppearanceGraph.js";
import { compileAppearanceGraph } from "../../.test-dist/material/AppearanceGraphCompiler.js";
import { lowerNativeMaterial } from "../../.test-dist/shaders/native/native_material.js";
import { nativeSurfaceDescriptor } from "../../.test-dist/shaders/native/native_surface.js";
import {
  giScreenProbeOctSpatialShWgsl,
  giScreenProbeOctTemporalWgsl,
  giScreenProbePlaceWgsl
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
  assert.equal((shader.match(/native_gi_geometry_weight\(/g) ?? []).length, 3);
  assert.doesNotMatch(shader, /relax_score/);
  assert.match(shader, /let is_tile16 = abs\(f32\(size\.x\) \* 16\.0 - dim\.x\) <= 16\.0/);
  assert.match(shader, /\(vec2f\(pixel\) - vec2f\(8\.0\)\) \* \(1\.0 \/ 16\.0\)/);
  assert.match(shader, /let ring9 = array<vec2i, 9>/);
  assert.match(shader, /let gi_probe = native_gi_sample\(pixel, view_depth, geometry_normal\);/);
  assert.match(shader, /native_gi_eval_sh_l1\(gi_probe, normal\)/);
  assert.match(shader, /native_gi_reactive\(pixel, resolved_position, native_face_normal\(resolved\.world_plane\.xyz, resolved_position\)\)/);
  assert.match(shader, /let visibility = smoothstep\(0\.06, 0\.30, raw_vis\) \* raw_vis;/);
});

test("gi_screen_probe shaders include jitter-stable placement, octahedral history retirement, and parallax back-projection leak guard", () => {
  const place = giScreenProbePlaceWgsl();
  assert.match(place, /fn gi_probe_surface_smooth\(/);
  assert.match(place, /gi_probe_surface_smooth\(primary, ext, receiver\)/);

  const octTemp = giScreenProbeOctTemporalWgsl();
  assert.match(octTemp, /all\(abs\(prevPx - curPxF\) < vec2f\(0\.75\)\);/);
  assert.match(octTemp, /else if hasPrev && lightingResponseStage != 1u/);
  assert.match(octTemp, /let rem = wg_prev_hist \* 0\.75 - 1\.0;/);
  assert.match(octTemp, /let maxLum = 24\.0 \* GI_PROBE_INTERNAL_SCALE;/);

  const octSpatial = giScreenProbeOctSpatialShWgsl();
  assert.match(octSpatial, /let planeDist = abs\(dot\(nPos - cPos, cN\)\);/);
  assert.match(octSpatial, /if fcLen <= 0\.03 \|\| dot\(fromCenter, cN\) <= 0\.0/);
  assert.match(octSpatial, /textureStore\(gi_out_meta, probeCoord, vec4f\(wg_center_meta\.xyz, 0\.0\)\);/);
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
  assert.match(rsSrc, /let indoorOccluded = !probeValid \|\| bSkyVis < 0\.08;/);

  const wsSrc = readFileSync(new URL("../../src/shaders/gi/gi_world_sdf.ts", import.meta.url), "utf8");
  const wtSrc = readFileSync(new URL("../../src/shaders/gi/gi_world_trace.ts", import.meta.url), "utf8");
  assert.match(wsSrc, /export const GI_WORLD_SDF_K_COMPOSE = 128;/);
  assert.match(wsSrc, /packed = 0xfffffffeu;/);
  assert.match(wtSrc, /if raw == 0xfffffffeu \{ return 2u; \}/);

  const nsSrc = readFileSync(new URL("../../src/shaders/native/native_surface.ts", import.meta.url), "utf8");
  assert.match(nsSrc, /var best_crease_w = 0\.0;/, "8-ring must keep depth-guarded crease fallback");

  const spSrc = readFileSync(new URL("../../src/shaders/gi/gi_screen_probe.ts", import.meta.url), "utf8");
  assert.match(spSrc, /let maxRel = select\(0\.06, 0\.10, nd >= 0\.90\);/, "oct temporal reprojection must preserve grazing coplanar walls while blocking foreground pillar history theft");
});

test("GI pipeline motion fixes: Surface Cache cross-LOD fallback and G6-P octahedral coverage confidence", () => {
  const scSrc = readFileSync(new URL("../../src/shaders/gi/gi_surface_cache.ts", import.meta.url), "utf8");
  assert.match(scSrc, /fn gi_surface_cache_find_ready_at_lod\(/, "Surface Cache must support read-only adjacent LOD fallback");
  assert.match(scSrc, /gi_surface_cache_find_ready_at_lod\(p, baseAxis, baseLod \+ 1u\)/);
  assert.match(scSrc, /gi_surface_cache_find_ready_at_lod\(p, baseAxis, baseLod - 1u\)/);

  const spSrc = readFileSync(new URL("../../src/shaders/gi/gi_screen_probe.ts", import.meta.url), "utf8");
  assert.match(spSrc, /let coverage = saturate\(omegaSum \/ 6\.28318530718\);/, "oct spatial SH must weight confidence by hemisphere solid-angle coverage");
});

test("GI vacuum-bar fix: Pass 1 uses majority coplanar vote (no 1-sample foreground hijack) and NativeSurface bridges 2-tile thin occluders", () => {
  const spSrc = readFileSync(new URL("../../src/shaders/gi/gi_screen_probe.ts", import.meta.url), "utf8");
  assert.doesNotMatch(spSrc, /if di > fgDepthLimit/, "Pass 1 must not discard 6-7 background samples when 1-2 touch a foreground pillar");
  assert.match(spSrc, /centerMatchesWinner/, "Pass 1 should preserve exact tile-center anchor when center already matches majority cluster");

  const nsSrc = readFileSync(new URL("../../src/shaders/native/native_surface.ts", import.meta.url), "utf8");
  assert.doesNotMatch(nsSrc, /let at2 = nearest \+ ring8\[k\] \* 2;/, "G5 pixel-level denoiser + gi_world_irradiance supersedes legacy 2-tile outer-ring hack");
});
