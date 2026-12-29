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

  assert.match(shader, /let gi_weight = select\(gi\.a \* \(1\.0 - gi_far_fade\), select\(0\.0, 1\.0, gi_active && gi\.a > 1\.0e-4\), single_diff\);/);
  assert.match(shader, /result\.visibility = vec4f\(NATIVE_GI_UNRESOLVED_SKY, 0\.0, 0\.0, 0\.0\);/);
  assert.match(shader, /if !\(probe_meta\.a > 0\.0 && probe_meta\.b > 0\.0\)/);
  assert.match(shader, /if relative > max\(0\.22, coplanar_max_rel\)/);
  assert.match(shader, /if normal_dot < 0\.70/);
  assert.equal((shader.match(/native_gi_geometry_weight\(/g) ?? []).length, 2);
  assert.doesNotMatch(shader, /relax_score/);
  assert.match(shader, /let is_tile16 = abs\(f32\(size\.x\) \* 16\.0 - dim\.x\) <= 16\.0/);
  assert.match(shader, /\(vec2f\(pixel\) - vec2f\(8\.0\)\) \* \(1\.0 \/ 16\.0\)/);
  assert.match(shader, /for \(var k = 0u; k < 9u; k\+\+\)/);
  assert.match(shader, /let gi_probe = native_gi_sample\(pixel, view_depth, geometry_normal\);/);
  assert.match(shader, /native_gi_eval_sh_l1\(gi_probe, normal\)/);
  assert.match(shader, /native_gi_reactive\(pixel, resolved_position, native_face_normal\(resolved\.world_plane\.xyz, resolved_position\)\)/);
  assert.match(shader, /let visibility = smoothstep\(0\.20, 0\.55, raw_vis\) \* raw_vis;/);
});

test("gi_screen_probe shaders include jitter-stable placement, octahedral history retirement, and parallax back-projection leak guard", () => {
  const place = giScreenProbePlaceWgsl();
  assert.match(place, /fn gi_probe_surface_smooth\(/);
  assert.match(place, /gi_probe_surface_smooth\(primary, ext, receiver\)/);

  const octTemp = giScreenProbeOctTemporalWgsl();
  assert.match(octTemp, /all\(abs\(prevPx - curPxF\) < vec2f\(0\.75\)\);/);
  assert.match(octTemp, /else if hasPrev \{/);
  assert.match(octTemp, /let decayRate = select\(0\.75, 0\.50, lightingResponseStage == 1u\);/);
  assert.match(octTemp, /let maxLum = 24\.0 \* curScale;/);

  const octSpatial = giScreenProbeOctSpatialShWgsl();
  assert.match(octSpatial, /let planeDist = abs\(dot\(nPos - cPos, cN\)\);/);
  assert.match(octSpatial, /if fcLen <= 0\.03 \|\| dot\(fromCenter, cN\) <= 0\.0/);
  assert.match(octSpatial, /textureStore\(gi_out_meta, probeCoord, select\(vec4f\(wg_center_meta\[pSlot\]\.xyz, 0\.0\), wg_center_meta\[pSlot\], probeValid\)\);/);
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

test("Wave 3 Unified Reflections inline GI oct, HW-trilinear r8unorm SDF EMPTY/UNKNOWN, and relaxed crease fallback", () => {
  const reflSrc = readFileSync(new URL("../../src/shaders/sssr/sssr_intersect.ts", import.meta.url), "utf8");
  assert.match(reflSrc, /fn refl_sample_gi_oct\(/, "HybridReflections must sample GI octFiltered as fallback for unresolved misses");
  // The old refl_world_miss_offset helper was retired with the exact
  // split front/tail queue. Assert admission AND both consumer routes.
  assert.match(reflSrc, /if \(!shaded_inline\) \{[\s\S]*?if \(cwbvh_eligible\) \{[\s\S]*?atomicAdd\(&counts\[1\], 1u\)[\s\S]*?hit_work_unsorted\[slot\] = entry;[\s\S]*?queued_world = true;[\s\S]*?else if \(has_sdf\) \{[\s\S]*?atomicAdd\(&counts\[2\], 1u\)[\s\S]*?hit_work_unsorted\[cap - 1u - back_idx\] = entry;[\s\S]*?queued_world = true;/,
    "Unresolved ray must publish its exact original entry to the admitted CWBVH front or SDF tail");
  assert.match(reflSrc, /args\.cwbvh_args = vec4u\(cx, cy, [^;]+cwbvh_cnt\);/);
  assert.match(reflSrc, /args\.sdf_args = vec4u\(sx, sy, [^;]+sdf_cnt\);/);
  assert.match(reflSrc, /ray_miss_buf\[dst\] = entry;/, "CWBVH compaction must preserve the original ray entry");
  assert.match(reflSrc, /ray_miss_buf\[tail_pos\] = hit_work_unsorted\[tail_pos\];/, "SDF consumer must preserve the exact back-queue entry");

  const wsSrc = readFileSync(new URL("../../src/shaders/gi/gi_world_sdf.ts", import.meta.url), "utf8");
  const wtSrc = readFileSync(new URL("../oracle/reference/gi-world-sdf-legacy-trace.mjs", import.meta.url), "utf8");
  assert.match(wsSrc, /export const GI_WORLD_SDF_K_COMPOSE = 256;/);
  assert.match(wsSrc, /GI_WORLD_SDF_PAGE_EMPTY = 0xfffffffe/);
  assert.match(wsSrc, /GI_WORLD_SDF_PAGE_UNKNOWN = 0xffffffff/);
  assert.match(wtSrc, /GI_WORLD_TRACE_PAGE_EMPTY/);
  assert.match(wtSrc, /GI_WORLD_TRACE_PAGE_UNKNOWN/);

  const nsSrc = readFileSync(new URL("../../src/shaders/native/native_surface.ts", import.meta.url), "utf8");
  assert.match(nsSrc, /let is_crease = rel <= 0\.24 && raw_nd >= 0\.20;/, "8-ring must keep depth-and-normal guarded crease fallback without 90-deg cross-bleed");

  const spSrc = readFileSync(new URL("../../src/shaders/gi/gi_screen_probe.ts", import.meta.url), "utf8");
  assert.match(spSrc, /let maxRel = select\(0\.06, coplanarMaxRel, nd >= 0\.92\);/, "oct temporal reprojection must preserve grazing coplanar walls while blocking foreground pillar history theft");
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
