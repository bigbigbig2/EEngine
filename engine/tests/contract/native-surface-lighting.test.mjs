import test from "node:test";
import assert from "node:assert/strict";
import "../webgpu-test-globals.mjs";
import {
  nativeSurfacePhysicalSunEntries,
  nativeSurfacePhysicalSunLayoutEntries
} from "../../.test-dist/shaders/native_surface_lighting.js";
import {
  nativeSurfacePublicationDescriptors,
  nativeSurfaceDescriptor
} from "../../.test-dist/shaders/native_surface.js";
import { AppearanceGraphBuilder } from "../../.test-dist/material/AppearanceGraph.js";
import { compileAppearanceGraph } from "../../.test-dist/material/AppearanceGraphCompiler.js";
import { lowerNativeMaterial } from "../../.test-dist/shaders/native_material.js";

test("directional AO is decoded once in material scope and shared by IBL and SSSR", () => {
  const graph = new AppearanceGraphBuilder();
  graph.output("baseColor", graph.constant([0.2, 0.3, 0.4]));
  const program = lowerNativeMaterial(compileAppearanceGraph(graph.build()));
  const descriptor = nativeSurfaceDescriptor(program, [], {
    compact: true,
    productGeometry: true,
    unlit: false,
    reactive: true,
    physicalSun: true,
    finalPixel: true,
    reflections: "base-coat"
  });
  const shader = descriptor.source;
  assert.equal(descriptor.groups[1].find((entry) => entry.binding === 11).texture.sampleType, "uint");
  assert.equal((shader.match(/textureLoad\(ambient_occlusion/g) ?? []).length, 1);
  assert.equal((shader.match(/let occlusion = native_surface_occlusion/g) ?? []).length, 1);
  for (const field of ["screen_visibility", "material_visibility", "effective_visibility", "bent_normal"]) {
    assert.match(shader, new RegExp(field + ":"));
  }
  assert.match(shader, /vec3f\(decoded\.xy, -decoded\.z\)/);
  assert.match(shader, /transpose\(rotation\) \* camera_bent/);
  assert.match(shader, /normal \+ occlusion\.bent_normal/);
  assert.match(shader, /reflection, occlusion\.bent_normal, ao, material\.roughness/);
  assert.match(
    shader,
    /reflect\(-direction, material\.coatNormal\), occlusion\.bent_normal, ao, material\.coatRoughness/
  );
  assert.match(shader, /base_attenuation \* base_specular_ao/);
  assert.match(shader, /coat_response \* coat_specular_ao/);
  assert.match(shader, /let roughness = perceptual \* perceptual/);
  assert.match(
    shader,
    /incident\.color \*= native_light_visibility\(1\.0, native_micro_visibility\(incident\.direction, occlusion\)\)/
  );
  assert.match(shader, /sun_micro_visibility = native_micro_visibility/);
  assert.match(shader, /native_light_visibility\(sun_visibility, sun_micro_visibility\)/);
  const late = shader.slice(shader.indexOf("// The resolved receiver is reused;"));
  assert.doesNotMatch(late, /native_surface_occlusion\(|textureLoad\(ambient_occlusion|material\./);
  const environment = shader.slice(shader.indexOf("fn native_environment"), shader.indexOf("fn main("));
  assert.doesNotMatch(environment, /eengine_specular_ao_lagarde\(/);
  assert.match(shader, /End attributes\/material\/local\/IBL|no second geometry or material load/);
});

test("SCGI requires transport visibility provenance, not confidence exemption", () => {
  const graph = new AppearanceGraphBuilder();
  graph.output("baseColor", graph.constant([0.2, 0.3, 0.4]));
  const program = lowerNativeMaterial(compileAppearanceGraph(graph.build()));
  const descriptor = nativeSurfaceDescriptor(program, [], {
    compact: true,
    productGeometry: true,
    unlit: false,
    reactive: true,
    physicalSun: true,
    finalPixel: true,
    surfaceCacheGi: true
  });
  assert.match(descriptor.source, /SCGI_TRANSPORT_VISIBILITY/);
  assert.match(descriptor.source, /flags & \(3u \| SCGI_TRANSPORT_VISIBILITY\)/);
  assert.match(descriptor.source, /if \(!scgi_has_transport_visibility\(flags\)\)/);
  assert.match(
    descriptor.source,
    /scgi_compose_diffuse_irradiance\(irradiance, diffuse_ao, gi\.xyz, occlusion.material_visibility, gi\.w > 0\.0\)/
  );
  assert.match(descriptor.source, /visibility_integrated_transport \* material_visibility/);
  assert.match(descriptor.source, /if \(transport_available\)/);
  assert.doesNotMatch(descriptor.source, /mix\(fallback, transport/);
  assert.match(
    descriptor.source,
    /scgi_native_source\(pixel, material.diffuse \* 0.3183098861837907, material.occlusion,/
  );
  assert.match(
    descriptor.source,
    /scgi_native_source_sun\(pixel, sun_visibility, vsm_visibility_qualified\)/
  );
});

test("native Surface consumes the graph compiler's base and coat Product direction validity outputs", () => {
  const graph = new AppearanceGraphBuilder();
  graph.output("normalTS", graph.constant([1, 0, 0]));
  graph.output("normalTSValidity", graph.constant(0));
  graph.output("coatNormalTS", graph.constant([0, 1, 0]));
  graph.output("coatNormalTSValidity", graph.constant(0));
  const program = lowerNativeMaterial(compileAppearanceGraph(graph.build()));
  const shader = nativeSurfaceDescriptor(program, [], {
    compact: false,
    productGeometry: false,
    unlit: false,
    reactive: false
  }).source;
  for (const output of ["normalTSValidity", "coatNormalTSValidity"]) {
    assert.ok(shader.includes(`values[${program.outputs[output][0]}u] > 0.5`));
  }
});

test("full ten-material-texture profile retains all providers in one legal Native invocation", () => {
  const graph = new AppearanceGraphBuilder();
  graph.output("baseColor", graph.constant([0.2, 0.3, 0.4]));
  const program = lowerNativeMaterial(compileAppearanceGraph(graph.build()));
  const material = Array.from({ length: 10 }, (_, binding) => ({
    binding,
    visibility: 4,
    texture: { sampleType: "float", viewDimension: "2d-array" }
  }));
  const profile = { compact: true, productGeometry: true, unlit: false, reactive: true, physicalSun: true };
  const plan = nativeSurfacePublicationDescriptors(program, material, profile, {
    maxSampledTexturesPerShaderStage: 16
  });
  const count = (descriptor) => descriptor.groups.flat().filter((entry) => entry.texture).length;
  assert.equal(count(plan.descriptor), 16);
  assert.equal(plan.continuation, undefined);
  assert.equal(plan.descriptor.groups[3].length, 10);
  assert.doesNotMatch(plan.descriptor.source, /prior_native_hdr/);
  const fused = nativeSurfacePublicationDescriptors(program, material.slice(0, 9), profile, {
    maxSampledTexturesPerShaderStage: 16
  });
  assert.equal(fused.continuation, undefined);
});

test("native physical sun binds its parameters and consumes the published half LUT", () => {
  const parameters = {},
    transmittance = {},
    sampler = {};
  assert.deepEqual(nativeSurfacePhysicalSunEntries({ parameters, transmittance, sampler }), [
    { binding: 12, resource: { buffer: parameters } }
  ]);
  const layout = nativeSurfacePhysicalSunLayoutEntries();
  assert.equal(layout[0].buffer.type, "uniform");
  assert.equal(layout[0].buffer.minBindingSize, 48);
  assert.equal(layout.length, 1);
});

test("Physical Sun consumes VSM within Native and retains material normals for BRDF", () => {
  const graph = new AppearanceGraphBuilder();
  graph.output("baseColor", graph.constant([0.2, 0.3, 0.4]));
  graph.output("normalTS", graph.constant([0.7, 0.1, 0.7]));
  const program = lowerNativeMaterial(compileAppearanceGraph(graph.build()));
  const descriptor = nativeSurfaceDescriptor(program, [], {
    compact: true,
    productGeometry: true,
    unlit: false,
    reactive: true,
    physicalSun: true
  });
  assert.match(descriptor.source, /vsm_sample_directional\(resolved_position/);
  assert.match(descriptor.source, /incident_color \*= sun_visibility/);
  assert.match(descriptor.source, /SurfaceGeometry\(mapped_normal/);
  assert.equal(
    descriptor.groups[1].some((entry) => entry.binding === 9),
    true
  );
  assert.equal(descriptor.groups[1].find((entry) => entry.binding === 10).texture.sampleType, "depth");
});

test("authored and physical lobe diagnostics share the view word and retain no-local-light emission", () => {
  const graph = new AppearanceGraphBuilder();
  graph.output("baseColor", graph.constant([0.2, 0.3, 0.4]));
  graph.output("emissive", graph.constant([1, 0.5, 0.25]));
  const program = lowerNativeMaterial(compileAppearanceGraph(graph.build()));
  for (const physicalSun of [false, true]) {
    const descriptor = nativeSurfaceDescriptor(program, [], {
      compact: true,
      productGeometry: true,
      unlit: false,
      reactive: true,
      physicalSun,
      localLights: false,
      reflections: "base-coat"
    });
    assert.match(descriptor.source, /lighting_mode: u32/);
    assert.match(descriptor.source, /lighting_mode != 7u/);
    assert.match(descriptor.source, /lighting_mode != 6u/);
    assert.match(
      descriptor.source,
      /select\(material\.emissive, vec3f\(0\.0\), shading_view\.lighting_mode == 4u\)/
    );
    assert.doesNotMatch(descriptor.source, /native_physical_sun\.diagnostic_mode/);
  }
});
