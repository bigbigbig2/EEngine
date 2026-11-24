import assert from "node:assert/strict";
import test from "node:test";
import { StandardMaterial } from "../../.test-dist/material/StandardMaterial.js";
import { compileCanonicalMaterial } from "../../.test-dist/material/CanonicalMaterial.js";
import { AppearanceMaterialDefinition } from "../../.test-dist/material/AppearanceMaterialDefinition.js";
import { lowerStandardAppearanceGraph } from "../../.test-dist/material/StandardAppearanceGraph.js";
import { lowerNativeMaterial } from "../../.test-dist/shaders/native/native_material.js";
import { compileMaterialProduct, instantiateMaterialProduct } from "../../.test-dist/assets/MaterialProduct.js";
import { materialExactAlphaLeaves } from "../../.test-dist/assets/PcMaterialTextures.js";
import { compileMaterialUsage } from "../../.test-dist/assets/MaterialUsage.js";
import { Texture } from "../../.test-dist/texture/Texture.js";
import { TransparencyMode } from "../../.test-dist/material/enums.js";
import { attachPineNeedleTransmission } from "../../../tools/pine-forest-pipeline/needle-material.mjs";
import { standardAppearanceParameters } from "../../.test-dist/material/AppearanceRuntimeInputs.js";
import { evaluateCompiledAppearance } from "../../.test-dist/material/AppearanceGraphEvaluation.js";

globalThis.GPUShaderStage = { COMPUTE: 4, FRAGMENT: 2, VERTEX: 1 };
const { nativeSurfaceMaterialGraph } = await import("../../.test-dist/shaders/native/native_surface.js");

test("Standard thin transmission survives Canonical demand, product roundtrip and NativeSurface DCE", () => {
  const material = new StandardMaterial();
  material.translucency_color.set(.2, .6, .1);
  material.translucency_weight = .4;
  const product = compileMaterialProduct([material], () => assert.fail("Unexpected image"));
  const [restored] = instantiateMaterialProduct(JSON.parse(JSON.stringify(product)), new Map());
  const graph = compileCanonicalMaterial(restored).appearance;
  assert.equal(graph.outputs.translucencyColor.length, 3);
  assert.equal(graph.outputs.translucencyWeight.length, 1);
  const program = lowerNativeMaterial(nativeSurfaceMaterialGraph(graph, false));
  assert.equal(program.outputs.translucencyColor.length, 3);
  assert.equal(program.outputs.translucencyWeight.length, 1);
  assert.equal(program.constants[program.parameterSlots["translucency weight"][0].slot], Math.fround(.4));
  restored.translucency_weight = .7;
  assert.notEqual(compileCanonicalMaterial(restored).appearance, graph);
});

test("independent pine mask is shading-only; exact alpha and material usage retain their own source", () => {
  const material = new StandardMaterial();
  material.transparency_mode = TransparencyMode.AlphaTested;
  const base = material.texture_albedo = new Texture(), mask = new Texture();
  attachPineNeedleTransmission(material, mask);
  const graph = compileCanonicalMaterial(material).appearance;
  assert.deepEqual(materialExactAlphaLeaves(material), [base]);
  const usage = compileMaterialUsage([material], texture => texture === base ? 0 : texture === mask ? 1 : -1);
  const transmission = usage.textures.find(t => t.texture === 1);
  assert.equal(transmission.transferFunction, "srgb-rgb");
  assert.equal(transmission.channelMask, 1);
  assert.equal(transmission.exactAlphaRequired, false);
  assert.equal(transmission.normalSemantic, false);
  const surface = nativeSurfaceMaterialGraph(graph, false);
  assert(surface.samples.some(s => s.binding.texture === mask));
  assert.equal(surface.outputs.alpha, undefined);
});

test("custom graphs may omit thin transmission; wrong-width outputs fail before publication", () => {
  const material = new StandardMaterial();
  const graph = lowerStandardAppearanceGraph(material, []);
  const outputs = { ...graph.outputs };
  delete outputs.translucencyColor;
  delete outputs.translucencyWeight;
  material.appearance_definition = new AppearanceMaterialDefinition({ ...graph, outputs });
  assert.equal(compileCanonicalMaterial(material).appearance.outputs.translucencyWeight, undefined);
  material.appearance_definition = new AppearanceMaterialDefinition({ ...graph,
    outputs: { ...outputs, translucencyWeight: graph.outputs.baseColor } });
  assert.throws(() => compileCanonicalMaterial(material), /translucencyWeight width 1/);
});

test("restored explicit graph defaults are not overwritten by same-named Standard fields", () => {
  const material = new StandardMaterial();
  material.translucency_color.set(1, 1, 1);
  material.translucency_weight = .4;
  material.ior_factor = 1.45;
  assert.equal(standardAppearanceParameters(material).get("translucency weight"), .4);
  material.appearance_definition = new AppearanceMaterialDefinition(lowerStandardAppearanceGraph(material, []));
  const product = compileMaterialProduct([material], () => assert.fail("Unexpected image"));
  const [restored] = instantiateMaterialProduct(JSON.parse(JSON.stringify(product)), new Map());
  assert.equal(restored.translucency_weight, 0, "explicit products carry graph parameters, independently of Standard fields");
  assert.equal(standardAppearanceParameters(restored).size, 0);
  const program = lowerNativeMaterial(compileCanonicalMaterial(restored).appearance);
  const slot = program.parameterSlots["translucency weight"][0].slot;
  assert.equal(program.constants[slot], Math.fround(.4));
  assert.equal(program.constants[program.parameterSlots.IOR[0].slot], Math.fround(1.45));
  restored.appearance_inputs.set("translucency weight", [.2]);
  assert.equal(restored.appearance_inputs.get("translucency weight")[0], Math.fround(.2));
});

test("coverage compensation keeps alpha unchanged and bounds the zero-alpha division", () => {
  const material = new StandardMaterial();
  material.transparency_mode = TransparencyMode.AlphaTested;
  const base = material.texture_albedo = new Texture(), mask = new Texture();
  attachPineNeedleTransmission(material, mask, { compensateCoverage: true });
  const graph = compileCanonicalMaterial(material).appearance;
  for (const alpha of [0, 1 / 510, .1, .5, 1]) {
    const result = evaluateCompiledAppearance(graph, {
      inputs: { uv0: [0, 0], vertexColor: [1, 1, 1] },
      sample: binding => binding.texture === base ? [.2, .3, .4, alpha] : [.5, .5, .5, 1]
    });
    assert.equal(result.alpha[0], Math.fround(alpha));
    assert(Number.isFinite(result.translucencyWeight[0]));
    const expected = Math.fround(Math.fround(.4) * .5) / Math.max(Math.fround(alpha), Math.fround(1 / 255));
    assert(Math.abs(result.translucencyWeight[0] - expected) < 2e-6);
  }
  assert.deepEqual(materialExactAlphaLeaves(material), [base]);
});
