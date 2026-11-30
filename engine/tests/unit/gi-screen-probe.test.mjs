import assert from "node:assert/strict";
import test from "node:test";
import {
  GI_SCREEN_PROBE_TILE,
  giScreenProbeGrid,
  giScreenProbeOctDecode,
  giScreenProbeOctEncode,
  giScreenProbePlaceWgsl,
  giScreenProbePrefilterWgsl,
  giScreenProbePrepareWgsl,
  giScreenProbeProjectTemporalWgsl,
  giScreenProbeProjectWgsl,
  giScreenProbeRayBudget,
  giScreenProbeRaysPerProbe,
  giScreenProbeScreenResolveWgsl,
  giScreenProbeScreenTraceWgsl,
  giScreenProbeSpatialFilterWgsl,
  giScreenProbeWorldTraceWgsl,
} from "../../.test-dist/shaders/gi/gi_screen_probe.js";
import { GI_SCREEN_TRACE_WGSL } from "../../.test-dist/shaders/gi/gi_screen_trace.js";

test("giScreenProbeGrid and ray budgets match G5 8 px 1/2 checkerboard profiles", () => {
  assert.equal(GI_SCREEN_PROBE_TILE, 8);
  const g1080 = giScreenProbeGrid(1920, 1080);
  assert.deepEqual(g1080, { width: 240, height: 135, count: 32400 });
  assert.equal(giScreenProbeRaysPerProbe("performance"), 4);
  assert.equal(giScreenProbeRaysPerProbe("quality"), 8);
  assert.equal(giScreenProbeRayBudget(1920, 1080, "performance"), 64800);
  assert.equal(giScreenProbeRayBudget(1920, 1080, "quality"), 129600);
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

test("gi_screen_trace implements Strategy 2 toward-camera rejection and t_last_clear handoff", () => {
  assert.match(GI_SCREEN_TRACE_WGSL, /fn gi_screen_trace\(/);
  assert.match(GI_SCREEN_TRACE_WGSL, /let towardCamera = direction\.z > 0\.0;/);
  assert.match(GI_SCREEN_TRACE_WGSL, /lastClearScreenT/);
  assert.doesNotMatch(GI_SCREEN_TRACE_WGSL, /sssr_march/);
});

test("G2 screen probe WGSL passes preserve 3-stage Compact Indirect isolation and anchor A2", () => {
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
  assert.match(worldPhysical, /atmosphere_sky\(/);

  const hitResolve = giScreenProbeScreenResolveWgsl();
  assert.match(hitResolve, /gi_world_radiance\(/);
  assert.doesNotMatch(hitResolve, /gi_world_trace\(/);

  const project = giScreenProbeProjectWgsl();
  assert.match(project, /fn gi_screen_probe_project\(/);
  assert.match(project, /gi_probe_pack_sh0/);

  const prefilter = giScreenProbePrefilterWgsl();
  assert.match(prefilter, /fn gi_screen_probe_prefilter\(/);

  const temporal = giScreenProbeProjectTemporalWgsl();
  assert.match(temporal, /fn gi_screen_probe_project_temporal\(/);
  assert.match(temporal, /prevExpectedDepth = prevClip\.w/);
  assert.match(temporal, /gi_probe_pack_sh0/);
  assert.match(temporal, /gi_probe_pack_sh1/);

  const spatial = giScreenProbeSpatialFilterWgsl();
  assert.match(spatial, /fn gi_screen_probe_spatial_filter\(/);
});
