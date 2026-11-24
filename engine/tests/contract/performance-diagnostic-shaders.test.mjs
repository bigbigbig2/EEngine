import assert from "node:assert/strict";
import test from "node:test";
import "../webgpu-test-globals.mjs";
import { AppearanceGraphBuilder } from "../../.test-dist/material/AppearanceGraph.js";
import { compileAppearanceGraph } from "../../.test-dist/material/AppearanceGraphCompiler.js";
import { lowerNativeMaterial } from "../../.test-dist/shaders/native/native_material.js";
import { nativeSurfaceWgsl, nativeSurfaceVtProbeWgsl } from "../../.test-dist/shaders/native/native_surface.js";
import { virtualTextureSampleWgsl } from "../../.test-dist/shaders/virtual_texture.js";
import { nativeExecutionClassifyWgsl } from "../../.test-dist/shaders/native/native_execution_bins.js";
import { vsmShadowResolveWgsl } from "../oracle/reference/s3/vsm_shadow_resolve.mjs";
import {
  VSM_RECEIVER_DEMAND_WGSL,
  VSM_RECEIVER_AGGREGATION_WGSL,
  vsmReceiverDemandDiagnosticWgsl,
} from "../../.test-dist/shaders/vsm/vsm_receiver_demand.js";

test("Native diagnostic specializations retain winner predicates and G is the sole default", () => {
  const graph = new AppearanceGraphBuilder();
  graph.output("baseColor", graph.input("vertexColor", 3, "geometry"));
  const program = lowerNativeMaterial(compileAppearanceGraph(graph.build()));
  const profile = { compact: true, productGeometry: true, unlit: false, reactive: true, physicalSun: true };
  const generated = Object.fromEntries(
    ["A", "B0", "B", "C", "D", "E", "F", "G", "K"].map((costSlice) => [
      costSlice,
      nativeSurfaceWgsl(program, { ...profile, costSlice }),
    ]),
  );
  assert.equal(generated.G, nativeSurfaceWgsl(program, profile));
  const main = (source) => source.slice(source.lastIndexOf("@compute @workgroup_size("));
  for (const source of Object.values(generated)) {
    const body = main(source);
    assert.equal((body.match(/let raster_flags =/g) ?? []).length, 1,
      "Every specialization must declare the shared raster flags exactly once");
    assert.match(body, /mask & \(1u << \(lane % 32u\)\)/);
    const recover = source.slice(
      source.indexOf("fn native_recover_winner("), source.lastIndexOf("@compute @workgroup_size("));
    assert.match(recover, /frame_instances\[work.instance_slot\].generation != settings.dimensions.w/);
    assert.match(recover, /entry.execution_bin != route.x/);
    assert.match(body, /winner = native_recover_winner\(/);
    assert.match(body, /WINNER_VALUE_VALID/);
    assert.match(body, /textureStore\(hdr/);
    assert.match(body, /native_response_write/);
    assert.match(body, /workgroupUniformLoad\(&wg_tile_broadcast\)/);
    assert.match(body, /wg_cache_corners\[0\] = winner.corners;/);
    assert.match(body, /if \(cache_hit\) \{[\s\S]*corners = wg_cache_corners\[0\];/);
    const barrier = body.indexOf("workgroupBarrier();");
    assert.ok(barrier >= 0 && barrier < body.indexOf("if (!lane_active)"));
    assert.ok(recover.indexOf("entry.execution_bin != route.x") < recover.indexOf("geometry_complete_resolved("));
  }
  const denseSource = nativeSurfaceWgsl(program, { ...profile, compact: false });
  assert.match(main(denseSource), /workgroupUniformLoad\(&wg_tile_broadcast\)/);
  assert.match(nativeExecutionClassifyWgsl(true), /bin_uniform_primitive/);
  assert.doesNotMatch(main(generated.A), /native_material_evaluate\(/);
  assert.match(main(generated.A), /corners.position.p0/);
  assert.match(main(generated.B0), /inputs.center\[/);
  assert.doesNotMatch(main(generated.B0), /inputs\.[xy]\[|interpolation\.(dx|dy)|native_material_evaluate\(/);
  for (const point of ["center", "x", "y"]) {
    assert.match(main(generated.B), new RegExp(`inputs\\.${point}\\[`));
  }
  assert.match(main(generated.B), /interpolation.dx/);
  assert.doesNotMatch(main(generated.B), /native_material_evaluate\(/);
  assert.match(main(generated.C), /native_material_evaluate\(/);
  assert.match(main(generated.D), /re_direct_physical\(diagnostic_incident/);
  assert.doesNotMatch(main(generated.D), /native_environment\(/);
  assert.match(main(generated.E), /native_environment\(/);
  const sun = (source) =>
    source.slice(
      source.indexOf("fn native_surface_physical_sun("),
      source.indexOf("struct NativeShadingView"),
    );
  assert.match(sun(generated.F), /atmosphere_sun_irradiance/);
  assert.doesNotMatch(sun(generated.F), /vsm_sample_directional\(/);
  assert.match(sun(generated.G), /incident_color \*= sun_visibility/);
  assert.throws(() => nativeSurfaceWgsl(program, { ...profile, costSlice: "Q0" }), /retired/);
  assert.doesNotMatch(generated.G, /native_query_keys|native_vsm_query_diagnostic/);
  assert.match(generated.K, /vsm_sample_directional\(resolved_position/);
  assert.doesNotMatch(generated.K, /native_query_keys/);
  const diagnostic = vsmShadowResolveWgsl(true, true);
  assert.match(diagnostic, /bitcast<vec2u>\(fine_world\)/);
  assert.match(diagnostic, /textureStore\(shadow_query_keys/);
  assert.match(diagnostic, /meshlet_work.header.generation/);
  assert.doesNotMatch(vsmShadowResolveWgsl(true), /shadow_query_keys/);
  assert.throws(() => nativeSurfaceWgsl(program, { ...profile, costSlice: "unknown" }), /A through G/);
  assert.doesNotMatch(generated.G, /prior_native_hdr|directional_shadow_visibility_at/);
});

test("VSM aggregation keeps barriers uniform and diagnostics count actual publications", () => {
  const source = vsmReceiverDemandDiagnosticWgsl();
  const start = source.indexOf("fn main(");
  const main = source.slice(start, source.indexOf("\n@compute", start));
  assert.doesNotMatch(main, /return;/);
  assert.equal(main.match(/workgroupBarrier\(\)/g).length, 2);
  assert.match(main, /publish_receiver_pages\(pair, lane\)/);
  assert.match(main, /diagnostic_workgroups\[index \+ 1u\]/);
  assert.doesNotMatch(VSM_RECEIVER_DEMAND_WGSL, /diagnostic_/);
  assert.equal(VSM_RECEIVER_DEMAND_WGSL.match(/workgroupBarrier\(\)/g).length, 1);
  // Both exhausted probes and normal slots now call one shared publication helper.
  assert.equal(VSM_RECEIVER_AGGREGATION_WGSL.match(/mark_requested_page\(page\);/g).length, 2);
  assert.equal(source.match(/atomicAdd\(&diagnostic_totals\[3\]/g).length, 1);
  assert.match(VSM_RECEIVER_DEMAND_WGSL, /attempt < 128u/);
  assert.match(VSM_RECEIVER_DEMAND_WGSL, /atomicAdd\(&receiver_priority\[page\], weight\)/);
  assert.doesNotMatch(VSM_RECEIVER_DEMAND_WGSL, /wg_tile_corner_pages/);
  assert.match(VSM_RECEIVER_DEMAND_WGSL, /instances\[instance_slot\]\.flags/);
});

test("Native diagnostic slices B0/B/C declare the geometry samples their inputs read", () => {
  // A geometry input (texcoord) makes the evaluation read geometry_center / _x / _y.
  const graph = new AppearanceGraphBuilder();
  graph.output("baseColor", graph.input("uv0", 2, "geometry"));
  const program = lowerNativeMaterial(compileAppearanceGraph(graph.build()));
  const profile = { compact: true, productGeometry: true, unlit: false, reactive: true, physicalSun: true };
  const main = (source) => source.slice(source.lastIndexOf("@compute @workgroup_size("));
  for (const costSlice of ["B0", "B", "C"]) {
    const body = main(nativeSurfaceWgsl(program, { ...profile, costSlice }));
    for (const name of ["geometry_center", "geometry_x", "geometry_y"]) {
      if (new RegExp(`\\(${name}\\)`).test(body)) {
        assert.match(body, new RegExp(`let ${name} =`), `${costSlice} reads ${name} without declaring it`);
      }
    }
  }
  assert.doesNotMatch(main(nativeSurfaceWgsl(program, { ...profile, costSlice: "B0" })), /geometry_[xy]/);
});

test("Native diagnostic slices D/E use the production local term when local lights are off", () => {
  const graph = new AppearanceGraphBuilder();
  graph.output("baseColor", graph.input("vertexColor", 3, "geometry"));
  const program = lowerNativeMaterial(compileAppearanceGraph(graph.build()));
  const profile = { compact: true, productGeometry: true, unlit: false, reactive: true, physicalSun: true, localLights: false };
  for (const costSlice of ["D", "E"]) {
    const source = nativeSurfaceWgsl(program, { ...profile, costSlice });
    assert.doesNotMatch(source, /shade_standard_material_direct\(/, `${costSlice} calls a function that is not emitted`);
  }
});

test("Native VT probes rewrite the fast-surface helpers and leave the default source untouched", () => {
  const helpers = virtualTextureSampleWgsl(false, true, false);
  const source = `${helpers}
fn native_material_sample_0(material_base: u32, footprint: NativeVtCoord) -> vec4f {
  return native_vt_sample_color_coord(t, a, s, material_base, 1u, 2u, 3u,
        true, 8.0, footprint);
}
@compute @workgroup_size(64) fn main() {
  native_vt_feedback_active = ((pixel.x ^ settings.dimensions.z) & 1u) == 0u && ((pixel.y ^ (settings.dimensions.z >> 1u)) & 1u) == 0u;
}`;
  assert.match(source, /two_levels = true;/);
  assert.equal(nativeSurfaceVtProbeWgsl(source, undefined), source);
  const v0 = nativeSurfaceVtProbeWgsl(source, "V0");
  assert.match(v0, /return native_vt_probe_constant\(/);
  assert.match(v0, /fn native_vt_sample_color_coord\(/, "definitions stay");
  assert.match(nativeSurfaceVtProbeWgsl(source, "V1"), /& 7u\) == 0u/);
  assert.doesNotMatch(nativeSurfaceVtProbeWgsl(source, "V2"), /two_levels = true;/);
  assert.match(nativeSurfaceVtProbeWgsl(source, "V3"), /true, 1\.0, footprint\)/);
  const all = nativeSurfaceVtProbeWgsl(source, "V123");
  assert.match(all, /& 7u\) == 0u/);
  assert.doesNotMatch(all, /two_levels = true;|8\.0, footprint/);
  const v45 = nativeSurfaceVtProbeWgsl(source, "V45");
  assert.doesNotMatch(v45, /(?<!fn )\bnative_vt_record(_hit)?\(/);
  assert.doesNotMatch(v45, /level \+= 1u;/);
});

test("Final Pixel with GI compiles for unlit and bootstrap profiles (no dangling GI reactivity call)", () => {
  const graph = new AppearanceGraphBuilder();
  graph.output("baseColor", graph.input("vertexColor", 3, "geometry"));
  const program = lowerNativeMaterial(compileAppearanceGraph(graph.build()));
  for (const unlit of [false, true]) for (const bootstrap of [false, true]) for (const forward of [false, true]) {
    if (bootstrap && forward) continue; // rejected profile
    const source = nativeSurfaceWgsl(program, {
      compact: true, unlit, bootstrap, forward, reactive: true, finalPixel: true, globalIllumination: true, physicalSun: true
    });
    if (/native_gi_reactive\(pixel\)/.test(source)) {
      assert.match(source, /fn native_gi_reactive\(/, JSON.stringify({ unlit, bootstrap, forward }));
    }
  }
});
