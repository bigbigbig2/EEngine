import assert from "node:assert/strict";
import test from "node:test";

globalThis.GPUShaderStage ??= { VERTEX: 1, FRAGMENT: 2, COMPUTE: 4 };
globalThis.GPUBufferUsage ??= { MAP_READ: 1, MAP_WRITE: 2, COPY_SRC: 4, COPY_DST: 8, INDEX: 16, VERTEX: 32, UNIFORM: 64, STORAGE: 128, INDIRECT: 256 };
globalThis.GPUTextureUsage ??= { COPY_SRC: 1, COPY_DST: 2, TEXTURE_BINDING: 4, STORAGE_BINDING: 8, RENDER_ATTACHMENT: 16 };

const { StandardMaterial, isMaterialWindAnimated } = await import("../../.test-dist/material/StandardMaterial.js");
const { compileCanonicalMaterial } = await import("../../.test-dist/material/CanonicalMaterial.js");
const { lowerNativeMaterial } = await import("../../.test-dist/shaders/native/native_material.js");
const { nativeSurfaceMaterialGraph } = await import("../../.test-dist/shaders/native/native_surface.js");
const { LIGHTING_BRDF_MATH_WGSL } = await import("../../.test-dist/shaders/lighting_brdf.js");

const RECIPROCAL_PI = 1 / Math.PI;

/** Independent f64 reference of Filament 41f996de8f subsurface direct shading. */
function filamentSubsurfaceDirectRef({
  diffuse,
  subsurfaceColor,
  translucencyWeight,
  power,
  thickness,
  noL,
  voNegL,
  visibility,
  irradiance
}) {
  const vis = Math.min(Math.max(visibility, 0), 1);
  const directDiffuse = diffuse.map((c) => c * RECIPROCAL_PI);
  let diffuseTerm = directDiffuse.map((c) => c * Math.max(noL, 0) * vis);
  let transmitted = [0, 0, 0];
  const translucency = subsurfaceColor.map((c) => c * translucencyWeight);
  const hasSss = translucencyWeight > 0 && translucency.some((c) => c > 0);
  if (hasSss && vis > 0) {
    const t = Math.min(Math.max(thickness, 0), 1);
    const p = Math.max(power, 0.5);
    const scatterVoH = Math.min(Math.max(voNegL, 0), 1);
    const forwardScatter = Math.pow(2, scatterVoH * p - p);
    const backScatter = Math.min(Math.max(noL * t + (1 - t), 0), 1) * 0.5;
    const subsurface = (backScatter + (1 - backScatter) * forwardScatter) * (1 - t);
    const scattered = translucency.map((c) => c * subsurface * RECIPROCAL_PI);
    const vis4 = vis * vis * vis * vis;
    const penumbraFd = directDiffuse.map((d, i) => scattered[i] + (d - scattered[i]) * vis4);
    diffuseTerm = penumbraFd.map((c) => c * Math.max(noL, 0) * vis);
    const transVis = vis + (1 - vis) * (0.15 * (1 - t));
    transmitted = scattered.map((c, i) => irradiance[i] * c * transVis);
  }
  return diffuseTerm.map((d, i) => irradiance[i] * d + transmitted[i]);
}

test("Filament 41f996de8f subsurface reference satisfies backlit gain, colored penumbra, and zero cave glow", () => {
  const base = {
    diffuse: [0.15, 0.35, 0.08],
    subsurfaceColor: [0.45, 0.85, 0.12],
    translucencyWeight: 0.7,
    power: 12.0,
    thickness: 0.25,
    irradiance: [3.0, 3.0, 3.0]
  };

  const backlit = filamentSubsurfaceDirectRef({ ...base, noL: -0.8, voNegL: 0.98, visibility: 1.0 });
  const sidelit = filamentSubsurfaceDirectRef({ ...base, noL: -0.8, voNegL: 0.0, visibility: 1.0 });
  assert.ok(backlit[1] / sidelit[1] > 2.0, `Expected strong forward-scatter peak; got ${backlit[1] / sidelit[1]}`);
  assert.ok(backlit[1] > backlit[0] && backlit[1] > backlit[2], "Backlit leaf must shift toward green subsurface tint");

  const deepShadow = filamentSubsurfaceDirectRef({ ...base, noL: -0.8, voNegL: 1.0, visibility: 0.0 });
  assert.deepEqual(deepShadow, [0, 0, 0]);

  const penumbraSss = filamentSubsurfaceDirectRef({ ...base, noL: 0.8, voNegL: 0.0, visibility: 0.5 });
  const penumbraPlain = filamentSubsurfaceDirectRef({
    ...base,
    translucencyWeight: 0,
    noL: 0.8,
    voNegL: 0.0,
    visibility: 0.5
  });
  assert.ok(penumbraSss[1] > penumbraPlain[1], "Penumbra with subsurface must retain warm/green scattered energy");

  const zeroWeight = filamentSubsurfaceDirectRef({
    ...base,
    translucencyWeight: 0,
    noL: 0.6,
    voNegL: 0.9,
    visibility: 0.75
  });
  const expectedLambert = base.diffuse.map((c, i) => base.irradiance[i] * c * RECIPROCAL_PI * 0.6 * 0.75);
  for (let c = 0; c < 3; c++) {
    assert.ok(Math.abs(zeroWeight[c] - expectedLambert[c]) < 1e-12);
  }
});

test("StandardMaterial subsurface and wind fields lower cleanly into NativeSurface graph and signals", () => {
  const material = new StandardMaterial();
  assert.equal(material.subsurface_power, 12);
  assert.equal(material.subsurface_thickness, 0.35);
  assert.equal(material.wind_strength, 0);
  assert.equal(material.wind_flutter, 0);
  assert.equal(isMaterialWindAnimated(material), false);

  let structureChanges = 0;
  material.onStructureChanged.add(() => {
    structureChanges++;
  });
  material.wind_strength = 0.8;
  assert.equal(isMaterialWindAnimated(material), true);
  assert.ok(structureChanges >= 1);

  material.translucency_color.set(0.5, 0.9, 0.15, 1);
  material.translucency_weight = 0.65;
  material.subsurface_power = 16;
  material.subsurface_thickness = 0.2;

  const canonical = compileCanonicalMaterial(material);
  const surfaceGraph = nativeSurfaceMaterialGraph(canonical.appearance, false, false);
  const program = lowerNativeMaterial(surfaceGraph);
  assert.equal(program.outputs.translucencyColor?.length, 3);
  assert.equal(program.outputs.translucencyWeight?.length, 1);
  assert.equal(program.outputs.subsurfacePower?.length, 1);
  assert.equal(program.outputs.subsurfaceThickness?.length, 1);
  assert.ok(LIGHTING_BRDF_MATH_WGSL.includes("apply_direct_physical_visible"));
  assert.ok(LIGHTING_BRDF_MATH_WGSL.includes("exp2(scatter_vo_h * power - power)"));
});
