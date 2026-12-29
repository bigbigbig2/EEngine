import {giScreenProbeWorldTraceWgsl} from "../oracle/reference/gi-screen-legacy-sdf.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import "../webgpu-test-globals.mjs";
import {
  giEdgeStabilizeWgsl,
  giScreenProbeOctSpatialShWgsl,
  giScreenProbeOctTemporalWgsl,
  giScreenProbePlaceWgsl,
  giScreenProbeScreenResolveWgsl,
  giScreenProbeScreenTraceWgsl,
} from "../../.test-dist/shaders/gi/gi_screen_probe.js";
import { giWorldSdfScrollRequests } from "../../.test-dist/render/gi/GiWorldSdf.js";
import { reflBinScatterWgsl, reflClassifyBinHistWgsl, reflPrefix64Wgsl, reflPrepareWorldArgsWgsl, reflTraceHizGeomWgsl } from "../../.test-dist/shaders/sssr/sssr_intersect.js";
import { reflShadeHitsWgsl, reflTraceWorldCwbvh8Wgsl, reflTraceWorldSdfWgsl } from "../oracle/reference/reflection-legacy-world.mjs";
import { SSSR_TEMPORAL_WGSL } from "../../.test-dist/shaders/sssr/sssr_temporal.js";

test("Wave 3 GiWorldSdf frustum-forward scroll ranks forward pages strictly ahead of backward pages", () => {
  const reqs = giWorldSdfScrollRequests([0, 0, 0], [0, 0, 1], 5, [0, 0, 1]);
  assert.ok(reqs.length > 0);
  const full = giWorldSdfScrollRequests(null, [0, 0, 0], 5, [0, 0, 1]);
  const idxFwd = full.findIndex((c) => c[0] === 0 && c[1] === 0 && c[2] === 2);
  const idxBack = full.findIndex((c) => c[0] === 0 && c[1] === 0 && c[2] === -2);
  assert.ok(idxFwd >= 0 && idxBack >= 0 && idxFwd < idxBack, `expected forward page (${idxFwd}) before backward (${idxBack})`);
});

test("Wave 3 two-stage safe ray origin, coplanar probe attenuation, and confidence-gated native specular", () => {
  const trace4 = giScreenProbeScreenTraceWgsl(false, 4);
  assert.ok(trace4.includes("let screenBias = clamp(0.010 + 0.002 * geom.positionDepth.w, 0.010, 0.030);"));
  assert.ok(trace4.includes("let minBias = select(0.095, 0.21, outsideFine);"));

  const spat4 = giScreenProbeOctSpatialShWgsl(4);
  assert.ok(spat4.includes("var<workgroup> wg_coplanar_cnt: array<atomic<u32>, 4>;"));
  assert.ok(spat4.includes("let hasProbeData = wg_center_hist[pSlot] > 0.0 || coplanarNbrs > 0u;"));
  assert.ok(spat4.includes("let isolatedAtten = select(1.0, 0.55, coplanarNbrs < 2u && effHist < 4.0);"));

  const nsSrc = readFileSync(new URL("../../src/shaders/native/native_surface.ts", import.meta.url), "utf8");
  assert.ok(nsSrc.includes("let conf_gate = smoothstep(0.25, 0.70, saturate(probe.visibility.a));"));
});

test("Wave 3 WebGPU core static audit: <= 16 storage buffers, <= 4 storage textures, 0 rg16float across GI + Reflections", () => {
  const shaders = [
    ["place", giScreenProbePlaceWgsl()],
    ["screenTrace4", giScreenProbeScreenTraceWgsl(false, 4)],
    ["screenTrace8", giScreenProbeScreenTraceWgsl(false, 8)],
    ["worldTrace", giScreenProbeWorldTraceWgsl(true)],
    ["screenResolve", giScreenProbeScreenResolveWgsl()],
    ["octTemporal4", giScreenProbeOctTemporalWgsl(4)],
    ["octSpatialSh4", giScreenProbeOctSpatialShWgsl(4)],
    ["edgeStabilize", giEdgeStabilizeWgsl()],
    ["reflClassifyBinHist", reflClassifyBinHistWgsl()],
    ["reflPrefix64", reflPrefix64Wgsl()],
    ["reflBinScatter", reflBinScatterWgsl()],
    ["reflTraceHizGeom", reflTraceHizGeomWgsl()],
    ["reflPrepareWorldArgs", reflPrepareWorldArgsWgsl()],
    ["reflTraceWorldCwbvh8", reflTraceWorldCwbvh8Wgsl()],
    ["reflTraceWorldSdf", reflTraceWorldSdfWgsl()],
    ["reflShadeHitsAirFogCache", reflShadeHitsWgsl(true, true, true)],
    ["reflDenoise", SSSR_TEMPORAL_WGSL],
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
