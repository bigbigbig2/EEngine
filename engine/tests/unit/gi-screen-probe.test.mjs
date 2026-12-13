import assert from "node:assert/strict";
import test from "node:test";
import {
  GI_SCREEN_PROBE_OCT_CELLS,
  GI_SCREEN_PROBE_OCT_SIZE,
  GI_SCREEN_PROBE_TILE,
  giScreenProbeGrid,
  giScreenProbeHemiOctCellSolidAngle,
  giScreenProbeHemiOctDecode,
  giScreenProbeHemiOctEncode,
  giScreenProbeOctDecode,
  giScreenProbeOctEncode,
  giScreenProbeOctSpatialShWgsl,
  giScreenProbeOctTemporalWgsl,
  giScreenProbePlaceWgsl,
  giScreenProbePrepareWgsl,
  giScreenProbeRayBudget,
  giScreenProbeRaysPerProbe,
  giScreenProbeScreenResolveWgsl,
  giScreenProbeScreenTraceWgsl,
  giScreenProbeWorldTraceWgsl,
} from "../../.test-dist/shaders/gi/gi_screen_probe.js";
import { GI_SCREEN_TRACE_WGSL } from "../../.test-dist/shaders/gi/gi_screen_trace.js";

test("giScreenProbeGrid and ray budgets match G6-P 16 px octahedral profiles", () => {
  assert.equal(GI_SCREEN_PROBE_TILE, 16);
  assert.equal(GI_SCREEN_PROBE_OCT_SIZE, 8);
  assert.equal(GI_SCREEN_PROBE_OCT_CELLS, 64);
  const g1080 = giScreenProbeGrid(1920, 1080);
  assert.deepEqual(g1080, { width: 120, height: 68, count: 8160 });
  assert.equal(giScreenProbeRaysPerProbe("performance"), 8);
  assert.equal(giScreenProbeRaysPerProbe("quality"), 32);
  assert.equal(giScreenProbeRayBudget(1920, 1080, "performance"), 65280);
  assert.equal(giScreenProbeRayBudget(1920, 1080, "quality"), 261120);
  assert.deepEqual(giScreenProbeGrid(1, 1), { width: 1, height: 1, count: 1 });
});

test("giScreenProbeOctEncode / Decode round-trips unit normals across all octants", () => {
  const normals = [
    [1, 0, 0],
    [-1, 0, 0],
    [0, 1, 0],
    [0, -1, 0],
    [0, 0, 1],
    [0, 0, -1],
    [0.57735027, 0.57735027, 0.57735027],
    [-0.57735027, 0.57735027, -0.57735027],
    [0.3, -0.4, -0.8660254],
  ];
  for (const n of normals) {
    const enc = giScreenProbeOctEncode(n);
    assert.ok(enc[0] >= -1.0001 && enc[0] <= 1.0001 && enc[1] >= -1.0001 && enc[1] <= 1.0001);
    const dec = giScreenProbeOctDecode(enc);
    const dot = n[0] * dec[0] + n[1] * dec[1] + n[2] * dec[2];
    assert.ok(dot > 0.9999, `oct roundtrip dot=${dot} for ${JSON.stringify(n)}`);
  }
});

test("giScreenProbeHemiOctEncode / Decode bijection and exact 2*pi solid-angle sum", () => {
  const dirs = [
    [0, 0, 1],
    [1, 0, 0],
    [-1, 0, 0],
    [0, 1, 0],
    [0, -1, 0],
    [0.57735027, 0.57735027, 0.57735027],
    [-0.4, 0.3, 0.8660254],
    [0.7, -0.6, 0.38729833],
  ];
  for (const d of dirs) {
    const enc = giScreenProbeHemiOctEncode(d);
    assert.ok(enc[0] >= -1.0001 && enc[0] <= 1.0001 && enc[1] >= -1.0001 && enc[1] <= 1.0001);
    const dec = giScreenProbeHemiOctDecode(enc);
    assert.ok(dec[2] >= -1e-6, `decoded hemisphere z must be >= 0, got ${dec[2]}`);
    const dot = d[0] * dec[0] + d[1] * dec[1] + d[2] * dec[2];
    assert.ok(dot > 0.9999, `hemi oct roundtrip dot=${dot} for ${JSON.stringify(d)}`);
  }

  let omegaSum = 0;
  let zOmegaSum = 0;
  for (let oy = 0; oy < GI_SCREEN_PROBE_OCT_SIZE; oy++) {
    for (let ox = 0; ox < GI_SCREEN_PROBE_OCT_SIZE; ox++) {
      const ex = ((ox + 0.5) / GI_SCREEN_PROBE_OCT_SIZE) * 2 - 1;
      const ey = ((oy + 0.5) / GI_SCREEN_PROBE_OCT_SIZE) * 2 - 1;
      const d = giScreenProbeHemiOctDecode([ex, ey]);
      const dOmega = giScreenProbeHemiOctCellSolidAngle([ex, ey]);
      assert.ok(dOmega > 0);
      omegaSum += dOmega;
      zOmegaSum += d[2] * dOmega;
    }
  }
  // Exact hemisphere integral: int dOmega = 2*pi, int cos(theta) dOmega = pi
  assert.ok(Math.abs(omegaSum - Math.PI * 2) < 0.08, `hemisphere solid angle sum ${omegaSum} should approximate 2*pi`);
  assert.ok(Math.abs(zOmegaSum / omegaSum - 0.5) < 0.02, `mean hemisphere cosine ${zOmegaSum / omegaSum} should approximate 0.5`);
});

test("gi_screen_trace implements Strategy 2 toward-camera rejection and t_last_clear handoff", () => {
  assert.match(GI_SCREEN_TRACE_WGSL, /fn gi_screen_trace\(/);
  assert.match(GI_SCREEN_TRACE_WGSL, /let towardCamera = direction\.z > 0\.0;/);
  assert.match(GI_SCREEN_TRACE_WGSL, /lastClearScreenT/);
  assert.doesNotMatch(GI_SCREEN_TRACE_WGSL, /sssr_march/);
});

test("G6-P screen probe WGSL passes preserve 3-stage Compact Indirect isolation, 8x8 oct reuse, and anchor A2", () => {
  const place = giScreenProbePlaceWgsl();
  assert.match(place, /fn gi_screen_probe_place\(/);
  assert.match(place, /gi_view_read_winner\(/);

  const traceSub = giScreenProbeScreenTraceWgsl(true);
  assert.match(traceSub, /enable subgroups;/);
  assert.match(traceSub, /subgroupExclusiveAdd/);
  assert.doesNotMatch(traceSub, /gi_world_trace\(|gi_world_radiance\(/);

  const traceNoSub = giScreenProbeScreenTraceWgsl(false);
  assert.doesNotMatch(traceNoSub, /enable subgroups;/);
  assert.match(traceNoSub, /atomicAdd\(&gi_probe_counters\[0\]/);

  const prep = giScreenProbePrepareWgsl();
  assert.match(prep, /fn gi_screen_probe_prepare\(/);

  const worldAuthored = giScreenProbeWorldTraceWgsl(false);
  const worldPhysical = giScreenProbeWorldTraceWgsl(true);
  assert.match(worldAuthored, /gi_world_trace\(/);
  assert.match(worldAuthored, /gi_world_radiance\(/);
  // USGRF Pillar 2: Pass 2B1 packs pure finite-distance L_local (0.0 on ESCAPE); 0-frame sky is evaluated in Pass 3B!
  assert.match(worldPhysical, /GI_OCT_DIST_SKY_VALUE/);
  const octSpatialPhys = giScreenProbeOctSpatialShWgsl(8, false, true);
  assert.match(octSpatialPhys, /atmosphere_sky_radiance_lut\(|gi_world_sky_cloud_field/);

  const hitResolve = giScreenProbeScreenResolveWgsl();
  assert.match(hitResolve, /gi_world_radiance\(/);
  assert.doesNotMatch(hitResolve, /gi_world_trace\(/);

  const octTemp = giScreenProbeOctTemporalWgsl();
  assert.match(octTemp, /fn gi_screen_probe_oct_temporal\(/);
  assert.match(octTemp, /prevExpectedDepth = prevClip\.w/);
  assert.match(octTemp, /GI_OCT_DIST_UNKNOWN/);

  const octSpatial = giScreenProbeOctSpatialShWgsl();
  assert.match(octSpatial, /fn gi_screen_probe_oct_spatial_sh\(/);
  assert.match(octSpatial, /gi_hemi_oct_cell_solid_angle\(/);
  assert.match(octSpatial, /gi_probe_pack_sh0/);
  assert.match(octSpatial, /gi_probe_pack_sh1/);
});
