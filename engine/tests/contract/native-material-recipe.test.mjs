import assert from "node:assert/strict";
import test from "node:test";
import {
  AppearanceGraphBuilder,
  snapshotAppearanceTexture
} from "../../.test-dist/material/AppearanceGraph.js";
import { compileAppearanceGraph } from "../../.test-dist/material/AppearanceGraphCompiler.js";
import { NATIVE_MATERIAL_RECIPE_FEATURE as F, nativeUniformUnlitEligible } from "../../.test-dist/material/NativeMaterialRecipe.js";
import { lowerNativeMaterial } from "../../.test-dist/shaders/native_material.js";
import { Texture } from "../../.test-dist/texture/Texture.js";
globalThis.GPUShaderStage = { VERTEX: 1, FRAGMENT: 2, COMPUTE: 4 };
const { nativeSurfaceWgsl } = await import("../../.test-dist/shaders/native_surface.js");

test("recipe distinguishes uniform material from dynamic and sampled dependencies", () => {
  const uniform = new AppearanceGraphBuilder();
  uniform.output("baseColor", uniform.parameter("color", [0.2, 0.4, 0.8], { low: 0, high: 1 }));
  const a = lowerNativeMaterial(compileAppearanceGraph(uniform.build()));
  assert.ok(a.recipe.features & F.UniformMaterial);
  assert.equal(a.recipe.geometryNeeds, 0);

  const sampled = new AppearanceGraphBuilder();
  const uv = sampled.input("uv0", 2, "surface", { low: -100, high: 100 }, "uv0");
  const image = sampled.texture(snapshotAppearanceTexture(new Texture(), "linear-rgb"), uv);
  sampled.output("baseColor", sampled.swizzle(image, [0, 1, 2]));
  const b = lowerNativeMaterial(compileAppearanceGraph(sampled.build()));
  assert.ok(b.recipe.features & F.Texture);
  assert.equal(b.recipe.features & F.UniformMaterial, 0);
  assert.equal(b.recipe.geometryNeeds, 1 << 1);
  assert.equal(b.recipe.gradientNeeds, 1 << 1);

  const dynamic = new AppearanceGraphBuilder();
  dynamic.output("baseColor", dynamic.input("timeColor", 3, "dynamic"));
  const c = lowerNativeMaterial(compileAppearanceGraph(dynamic.build()));
  assert.ok(c.recipe.features & F.Dynamic);
  assert.equal(c.recipe.features & F.UniformMaterial, 0);
});

test("normal consumers retain tangents while exact plain material omits their recovery", () => {
  const graph = new AppearanceGraphBuilder();
  graph.output("baseColor", graph.constant([0.2, 0.4, 0.8]));
  const plain = lowerNativeMaterial(compileAppearanceGraph(graph.build()));
  const profile = { compact: true, unlit: false, reactive: true, finalPixel: true };
  const plainShader = nativeSurfaceWgsl(plain, profile);
  assert.doesNotMatch(plainShader, /let authored0 = surface_source_vertex_tangent/);
  assert.doesNotMatch(plainShader, /let basis = mat3x3f/);

  graph.output("normalTS", graph.constant([0.3, 0, 1]));
  const normalMapped = lowerNativeMaterial(compileAppearanceGraph(graph.build()));
  assert.ok(normalMapped.recipe.features & F.NormalMap);
  const mappedShader = nativeSurfaceWgsl(normalMapped, profile);
  assert.match(mappedShader, /let authored0 = surface_source_vertex_tangent/);
  assert.match(mappedShader, /let basis = mat3x3f/);

  const unlitShader = nativeSurfaceWgsl(plain, { ...profile, unlit: true });
  assert.match(unlitShader, /struct NativeSurfaceCenter \{\s+unused: u32,/);
});

test("program identity includes neutral-normal proof while live parameters remain instance data", () => {
  const lower = (value, range) => {
    const graph = new AppearanceGraphBuilder();
    const x = graph.parameter("normalX", value, range);
    graph.output("normalTS", graph.combine(x, graph.constant(0), graph.constant(1)));
    return lowerNativeMaterial(compileAppearanceGraph(graph.build()));
  };
  const fixed = lower(0, { low: 0, high: 0 });
  const liveZero = lower(0, { low: -1, high: 1 });
  const liveEdited = lower(0.2, { low: -1, high: 1 });
  assert.equal(fixed.recipe.normalIsGeometric, true);
  assert.equal(liveZero.recipe.normalIsGeometric, false);
  assert.notEqual(fixed.key, liveZero.key);
  assert.equal(liveZero.key, liveEdited.key);
});


test("uniform Unlit sharing rejects varying and lit recipes", () => {
  const graph = new AppearanceGraphBuilder();
  graph.output("baseColor", graph.constant([0.2, 0.4, 0.8]));
  const program = lowerNativeMaterial(compileAppearanceGraph(graph.build()));
  assert.equal(nativeUniformUnlitEligible(program.recipe, true), true);
  assert.equal(nativeUniformUnlitEligible(program.recipe, false), false);
  for (const bit of [F.Texture, F.Dynamic, F.View, F.Nonlocal, F.Mask, F.Hashed, F.VirtualTexture]) {
    assert.equal(nativeUniformUnlitEligible({ ...program.recipe, features: program.recipe.features | bit }, true), false);
  }
  assert.equal(nativeUniformUnlitEligible({ ...program.recipe, geometryNeeds: 2 }, true), false);
});
