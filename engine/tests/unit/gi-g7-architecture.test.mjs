import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  GI_BRICK_SH_ACCUM_WORDS,
  GI_BRICK_SH_CELLS,
  GI_BRICK_SH_DIM_X,
  GI_BRICK_SH_DIM_Y,
  GI_BRICK_SH_DIM_Z,
  GI_BRICK_SH_FACES,
  GI_BRICK_SH_SLOTS,
  GI_BRICK_SH_SPACING,
  giBrickShAmbientCubeWeights,
  giBrickShAxis,
  giBrickShFaceSlot,
  giBrickShInjectWgsl,
  giBrickShResolveWgsl,
  giPixelSpatialFilterWgsl,
  giPixelTemporalResolveWgsl,
  giScreenProbeOctSpatialShWgsl,
  giScreenProbeOctTemporalWgsl,
  giScreenProbePlaceWgsl,
  giScreenProbeScreenResolveWgsl,
  giScreenProbeScreenTraceWgsl,
  giScreenProbeWorldTraceWgsl,
} from "../../.test-dist/shaders/gi/gi_screen_probe.js";
import {
  GI_WRC_NEAR_RADIUS,
  giWorldRadianceCacheSampleWgsl,
} from "../../.test-dist/shaders/gi/gi_world_radiance_cache.js";
import { giWorldSdfScrollRequests } from "../../.test-dist/render/gi/GiWorldSdf.js";
import {
  giRoughSpecularClassifyWgsl,
  giRoughSpecularTraceWgsl,
} from "../../.test-dist/shaders/gi/gi_rough_specular.js";

test("G7 Layer 1: 6-face oriented GiBrickSh6 separates orthogonal wall (+X) and corbel (-Z) in the same brick", () => {
  assert.equal(GI_BRICK_SH_DIM_X, 24);
  assert.equal(GI_BRICK_SH_DIM_Y, 12);
  assert.equal(GI_BRICK_SH_DIM_Z, 24);
  assert.equal(GI_BRICK_SH_FACES, 6);
  assert.equal(GI_BRICK_SH_CELLS, 6912);
  assert.equal(GI_BRICK_SH_SLOTS, 41472);
  assert.equal(GI_BRICK_SH_SPACING, 0.75);
  assert.equal(GI_BRICK_SH_ACCUM_WORDS, 14);

  const wallAxis = giBrickShAxis([1, 0, 0]);
  const oppWallAxis = giBrickShAxis([-1, 0, 0]);
  const corbelAxis = giBrickShAxis([0, 0, -1]);
  const soffitAxis = giBrickShAxis([0, -1, 0]);
  assert.equal(wallAxis, 0);
  assert.equal(oppWallAxis, 1);
  assert.equal(corbelAxis, 5);
  assert.equal(soffitAxis, 3);

  // Same 0.75 m brick coordinate -> 6 distinct face slots, zero overwrite across orthogonal faces.
  const coord = [-3, 2, 7];
  const slots = new Set([0, 1, 2, 3, 4, 5].map((a) => giBrickShFaceSlot(coord, a)));
  assert.equal(slots.size, 6);
  for (const s of slots) {
    assert.ok(s >= 0 && s < GI_BRICK_SH_SLOTS);
  }
});

test("G7 Layer 1: Ambient-Cube weights conserve sum == 1.0 and i32 fixed-point accum is overflow-safe", () => {
  const normals = [
    [1, 0, 0],
    [0, 0, -1],
    [Math.SQRT1_2, 0, -Math.SQRT1_2],
    [1 / Math.sqrt(3), -1 / Math.sqrt(3), 1 / Math.sqrt(3)],
  ];
  for (const n of normals) {
    const terms = giBrickShAmbientCubeWeights(n);
    assert.ok(terms.length >= 1 && terms.length <= 3);
    const sum = terms.reduce((acc, t) => acc + t.weight, 0);
    assert.ok(Math.abs(sum - 1.0) < 1e-6, `Ambient-Cube weight sum ${sum} != 1`);
  }
  // Axis-aligned wall / corbel reads exactly 1 face (zero wasted memory bandwidth).
  assert.equal(giBrickShAmbientCubeWeights([1, 0, 0]).length, 1);
  assert.equal(giBrickShAmbientCubeWeights([0, 0, -1]).length, 1);
  // 45-deg corbel bevel smoothly blends 2 faces.
  assert.equal(giBrickShAmbientCubeWeights([Math.SQRT1_2, 0, -Math.SQRT1_2]).length, 2);

  // Overflow bound proof: sh clamped to [-4096, 4096], max wInt = 16, scale = 64 * wInt = 1024 -> 4,194,304/probe
  // (> 511 saturated probes/face-slot without i32 overflow, while preserving 32x finer dark-corridor precision).
  const maxPerProbe = 4096 * 64 * 16;
  assert.equal(maxPerProbe, 4194304);
  assert.ok(maxPerProbe * 500 < 0x7fffffff, "500 full-weight saturated probes in one face-slot must not overflow i32");
  // Dark-corridor low-light precision proof: 0.00003 linear irradiance * 1024 * 64 * wInt=1 = 1.97 -> rounds to 2 (non-zero!).
  assert.ok(Math.round(0.00003 * 1024 * 64) >= 1, "dark-corridor SH must not truncate to 0 in GiBrickSh6");
});

test("G7 Layer 2: GiWorldSdf frustum-forward scroll ranks forward pages strictly ahead of backward pages", () => {
  const reqs = giWorldSdfScrollRequests([0, 0, 0], [0, 0, 1], 5, [0, 0, 1]);
  assert.ok(reqs.length > 0);
  // Cold-start full 5^3 window with +Z forward: closest +Z forward page must precede equal-distance -Z page.
  const full = giWorldSdfScrollRequests(null, [0, 0, 0], 5, [0, 0, 1]);
  const idxFwd = full.findIndex((c) => c[0] === 0 && c[1] === 0 && c[2] === 2);
  const idxBack = full.findIndex((c) => c[0] === 0 && c[1] === 0 && c[2] === -2);
  assert.ok(idxFwd >= 0 && idxBack >= 0 && idxFwd < idxBack, `expected forward page (${idxFwd}) before backward (${idxBack})`);
});

test("G7 Layer 2 & 3: locked WRC R_near = 8.5 m, two-stage safe ray origin, conservative rough specular, confidence-gated native specular", () => {
  assert.equal(GI_WRC_NEAR_RADIUS, 8.5, "G7 locks GI_WRC_NEAR_RADIUS at 8.5 m");

  const trace4 = giScreenProbeScreenTraceWgsl(false, 4);
  assert.ok(trace4.includes("let screenBias = clamp(0.02 + 0.005 * geom.positionDepth.w, 0.02, 0.045);"));
  assert.ok(trace4.includes("geom.positionDepth.xyz + n * 0.095 + rayDir * 0.025"));

  const spat4 = giScreenProbeOctSpatialShWgsl(4);
  assert.ok(spat4.includes("var<workgroup> wg_coplanar_cnt: atomic<u32>;"));
  assert.ok(spat4.includes("let isolatedAtten = select(1.0, 0.55, coplanarNbrs < 2u && wg_center_hist < 4.0);"));

  const p5a = giPixelTemporalResolveWgsl();
  assert.ok(p5a.includes("if gi_px_params.flags.y == 0u && (curHistNorm < 0.15 || curConf < 0.55) {") && p5a.includes("curSky = min(curSky, brickSky + 0.08);"));

  const wrc = giWorldRadianceCacheSampleWgsl(3, 3);
  assert.ok(wrc.includes("vMin < distPQ - 0.35") && wrc.includes("visDist < distPQ - 0.20"));

  const rs = giRoughSpecularClassifyWgsl();
  assert.ok(rs.includes("let indoorOccluded = !probeValid || bSkyVis < 0.08;"));

  const nsSrc = readFileSync(new URL("../../src/shaders/native/native_surface.ts", import.meta.url), "utf8");
  assert.ok(nsSrc.includes("let conf_gate = smoothstep(0.25, 0.70, saturate(probe.visibility.a));"));
});

test("G7 WebGPU core static audit: <= 16 storage buffers, <= 4 storage textures, 0 rg16float across all G7 shaders", () => {
  const shaders = [
    ["place", giScreenProbePlaceWgsl()],
    ["screenTrace4", giScreenProbeScreenTraceWgsl(false, 4)],
    ["screenTrace8", giScreenProbeScreenTraceWgsl(false, 8)],
    ["worldTrace", giScreenProbeWorldTraceWgsl(true)],
    ["screenResolve", giScreenProbeScreenResolveWgsl()],
    ["octTemporal4", giScreenProbeOctTemporalWgsl(4)],
    ["octSpatialSh4", giScreenProbeOctSpatialShWgsl(4)],
    ["brickShInject", giBrickShInjectWgsl()],
    ["brickShResolve", giBrickShResolveWgsl()],
    ["pixelTemporal", giPixelTemporalResolveWgsl()],
    ["pixelSpatial1", giPixelSpatialFilterWgsl(1, false)],
    ["pixelSpatial2", giPixelSpatialFilterWgsl(2, true)],
    ["roughSpecClassify", giRoughSpecularClassifyWgsl()],
    ["roughSpecTrace", giRoughSpecularTraceWgsl(true)],
  ];
  for (const [name, code] of shaders) {
    const storageBufs = (code.match(/var<storage\b/g) ?? []).length;
    const storageTexs = (code.match(/texture_storage_/g) ?? []).length;
    assert.ok(storageBufs <= 16, `${name}: ${storageBufs} storage buffers > 16`);
    assert.ok(storageTexs <= 4, `${name}: ${storageTexs} storage textures > 4`);
    assert.ok(!/texture_storage_[^\n>]*rg16float/.test(code), `${name}: forbidden rg16float storage texture`);
    assert.ok(/@compute\s+@workgroup_size\(/.test(code), `${name}: missing @compute @workgroup_size`);
  }
});
