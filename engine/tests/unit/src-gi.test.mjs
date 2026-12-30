import assert from "node:assert/strict";
import test from "node:test";
import {
  SRC_GI_OCT_SIZE,
  SRC_GI_PARAMS_BYTES,
  SRC_GI_PROBE_GEOMETRY_BYTES,
  SRC_GI_TILE_SIZE,
  SRC_GI_WORLD_OCT_SIZE,
  computeSrcGiGridDims,
  srcGiPlaceProbesWgsl,
  srcGiProbeAtrousShWgsl,
  srcGiSpatialProjectShWgsl,
  srcGiTraceC1Wgsl,
  srcGiTraceC2Wgsl,
  srcGiTraceC3Wgsl,
} from "../../.test-dist/shaders/gi/src_gi.js";

test("SRC-GI grid hierarchy scales 16px C1 -> 32px C2 -> 64px C3 conservatively on arbitrary viewports", () => {
  assert.equal(SRC_GI_TILE_SIZE, 16);
  assert.equal(SRC_GI_OCT_SIZE, 8);
  assert.equal(SRC_GI_WORLD_OCT_SIZE, 8);
  assert.equal(SRC_GI_PROBE_GEOMETRY_BYTES, 32);
  assert.equal(SRC_GI_PARAMS_BYTES, 160);

  const native1080 = computeSrcGiGridDims(1920, 1080);
  assert.deepEqual(native1080, {
    c1W: 120,
    c1H: 68,
    c1Count: 8160,
    c2W: 60,
    c2H: 34,
    c2Count: 2040,
    c3W: 30,
    c3H: 17,
    c3Count: 510,
  });

  const scaled067 = computeSrcGiGridDims(1286, 724);
  assert.equal(scaled067.c1W, 81);
  assert.equal(scaled067.c1H, 46);
  assert.equal(scaled067.c2W, 41);
  assert.equal(scaled067.c2H, 23);
  assert.equal(scaled067.c3W, 21);
  assert.equal(scaled067.c3H, 12);
});

test("SRC-GI WGSL kernels emit complete 4-cascade hierarchy, Solstice depth anti-inflation, and SH-L1 + octFiltered outputs", () => {
  const place = srcGiPlaceProbesWgsl();
  const c3 = srcGiTraceC3Wgsl();
  const c2 = srcGiTraceC2Wgsl();
  const c1 = srcGiTraceC1Wgsl();
  const shPhys = srcGiSpatialProjectShWgsl(true);
  const shAuth = srcGiSpatialProjectShWgsl(false);

  assert.match(place, /@compute\s+@workgroup_size\(8,\s*8,\s*1\)\s*fn\s+src_gi_place_probes/);
  assert.match(c3, /@compute\s+@workgroup_size\(8,\s*8,\s*1\)\s*fn\s+src_gi_trace_c3/);
  assert.match(c2, /@compute\s+@workgroup_size\(8,\s*8,\s*1\)\s*fn\s+src_gi_trace_c2/);
  assert.match(c1, /@compute\s+@workgroup_size\(8,\s*8,\s*1\)\s*fn\s+src_gi_trace_c1/);
  assert.match(shPhys, /@compute\s+@workgroup_size\(8,\s*8,\s*1\)\s*fn\s+src_gi_spatial_project_sh/);
  assert.match(shAuth, /@compute\s+@workgroup_size\(8,\s*8,\s*1\)\s*fn\s+src_gi_spatial_project_sh/);

  // Solstice camera-depth pass-through anti-inflation check in C2 and C1 + C0 HZB contact trace
  assert.match(c2, /src_c2_camera_sees_through/);
  assert.match(c1, /src_c1_camera_sees_through/);
  assert.match(c1, /gi_screen_trace/);
  // Spatial + SH projection writes unexposed linear diffuse SH-L1, pre-exposed env SH-L1, and 8x8 octFiltered cones
  assert.match(shPhys, /out_sh0/);
  assert.match(shPhys, /out_sh1/);
  assert.match(shPhys, /out_oct_filtered/);
  assert.match(shPhys, /invPreExp/);
  assert.match(shPhys, /myNearVisCos/);
  assert.doesNotMatch(shPhys, /SecondaryTransport|FgiPath|gi_forward_incident/);

  // Slim SHaRC lookup keeps every cascade shader compact (< 48 KB C2/C3, < 64 KB C1 vs 190-207 KB full lookup)
  assert.ok(c3.length < 49152, `expected slim C3 WGSL (< 48 KB), got ${c3.length} B`);
  assert.ok(c2.length < 49152, `expected slim C2 WGSL (< 48 KB), got ${c2.length} B`);
  assert.ok(c1.length < 65536, `expected slim C1 WGSL (< 64 KB), got ${c1.length} B`);

  // Exact Core8 CWBVH-8 variants & Probe-Space Coplanar A-Trous SH-L1 wavelet denoiser
  const c3Core8 = srcGiTraceC3Wgsl(true, false);
  const c2Core8 = srcGiTraceC2Wgsl(true, false);
  const c1Core8 = srcGiTraceC1Wgsl(true, false);
  const atrous = srcGiProbeAtrousShWgsl();
  assert.match(c3Core8, /rfr_trace_with_alpha_candidate/);
  assert.match(c2Core8, /rfr_trace_with_alpha_candidate/);
  assert.match(c1Core8, /rfr_trace_with_alpha_candidate/);
  assert.match(c1Core8, /gi_world_radiance_probe_cone/);
  assert.match(atrous, /@compute\s+@workgroup_size\(8,\s*8,\s*1\)\s*fn\s+src_gi_probe_atrous_sh/);
  assert.match(atrous, /planeDist/);
});
