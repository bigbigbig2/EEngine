import assert from "node:assert/strict";
import test from "node:test";
import { offlineMaterialInputs } from "../../tools/offline-material-usage.mjs";
import { compileCanonicalMaterial } from "../../.test-dist/material/CanonicalMaterial.js";
import { evaluateCompiledAppearance } from "../../.test-dist/material/AppearanceGraphEvaluation.js";
import { materialExactAlphaLeaves } from "../../.test-dist/assets/PcMaterialTextures.js";
import { TransparencyMode } from "../../.test-dist/material/enums.js";

function document() {
  const nodes = [], add = node => nodes.push(node) - 1;
  const constant = value => add({ kind: "constant", width: value.length, value });
  const zero = constant([0]), one = constant([1]), neutral = constant([0, 0, 1]);
  const uv = add({ kind: "input", name: "uv0", width: 2, domain: "surface", coordinateDomain: "uv0", range: { low: -100, high: 100 } });
  const alphaTexture = add({ kind: "texture", width: 4, uv,
    binding: { texture: 0, semantic: "data-rgba", decode: "linear-alpha", range: { low: 0, high: 1 } } });
  const alpha = add({ kind: "swizzle", width: 1, source: alphaTexture, channels: [3] });
  const shadeTexture = add({ kind: "texture", width: 4, uv,
    binding: { texture: 1, semantic: "color-rgb", decode: "srgb-rgb", range: { low: 0, high: 1 } } });
  const tint = add({ kind: "swizzle", width: 3, source: shadeTexture, channels: [0, 1, 2] });
  const graph = { version: 1, normalUvSet: 0, nodes, outputs: {
    baseColor: constant([1.6, .3, .2]), alpha, metallic: zero, roughness: constant([.7]),
    occlusion: one, emissive: constant([0, 0, 0]), normalTS: neutral,
    ior: constant([1.45]), specularWeight: constant([.2]), specularColor: constant([1, 1, 1]),
    coatWeight: zero, coatRoughness: zero, coatNormalTS: neutral,
    translucencyColor: tint, translucencyWeight: constant([.4]) } };
  return { images: [{ uri: "alpha.png" }, { uri: "tint.png" }], textures: [{ source: 0 }, { source: 1 }],
    materials: [{ name: "source graph fixture", alphaMode: "MASK", extras: { eengineAppearance: graph } }] };
}

test("offline numeric source retains graph alpha route and independent shading-only leaves", () => {
  const loaded = offlineMaterialInputs(document());
  const material = loaded.materials[0];
  assert.equal(material.transparency_mode, TransparencyMode.AlphaTested);
  assert.equal(loaded.textureBindings[0].length, 2);
  const [alpha, tint] = loaded.textureBindings[0];
  assert.deepEqual(materialExactAlphaLeaves(material), [alpha.texture]);
  assert(!materialExactAlphaLeaves(material).includes(tint.texture));
  assert.equal(loaded.usages[0].geometry.normalUvSet, 0);
  assert.equal(loaded.usages[0].geometry.attributeMask & 8, 8, "true UV0 demand must survive");
  // The existing production implicit tangent contract removes the explicit
  // stream whenever the material's exact UV0 basis is already available.
  // Old unconditional mask=12 only describes the explicit-tangent override.
  assert.equal(loaded.usages[0].geometry.attributeMask & 4, process.env.EENGINE_EXPLICIT_TANGENTS === "1" ? 4 : 0);
  const compiled = compileCanonicalMaterial(material).appearance;
  const evaluated = evaluateCompiledAppearance(compiled, { inputs: { uv0: [.3, .6] },
    sample: binding => binding.texture === alpha.texture ? [0, 0, 0, .375] : [.2, .5, .8, 1] });
  assert.equal(evaluated.alpha[0], .375);
  assert(Math.abs(evaluated.baseColor[0] - 1.6) < 1e-6, "Source gains above one must not clip");
  assert.deepEqual(evaluated.translucencyColor.map(v => +v.toFixed(5)), [.2, .5, .8]);
  assert.equal(loaded.textureIndices.get(tint.texture), 1);
});

test("offline source rejects unresolved texture identities, wrong semantics and unsupported versions", () => {
  const source = document();
  source.materials[0].extras.eengineAppearance.nodes.find(n => n.kind === "texture").binding.texture = 99;
  assert.throws(() => offlineMaterialInputs(source), /texture source/);
  const color = document();
  color.materials[0].extras.eengineAppearance.nodes.find(n => n.kind === "texture").binding.decode = "srgb-rgb";
  assert.throws(() => offlineMaterialInputs(color), /transfer\/semantic/);
  const version = document();
  version.materials[0].extras.eengineAppearance.version = 2;
  assert.throws(() => offlineMaterialInputs(version), /version\/extent/);
});

test("standard material ownership remains the existing single typed path", () => {
  const source = document();
  source.materials = [{ pbrMetallicRoughness: { baseColorTexture: { index: 0 } }, normalTexture: { index: 1 } }];
  const loaded = offlineMaterialInputs(source);
  assert.deepEqual(loaded.textureBindings[0].map(b => [b.key, b.semantic, b.decode]), [
    ["texture_albedo", "color-rgba", "srgb-rgb"], ["texture_normal", "normal-xy", "linear-rgb"]
  ]);
  assert.equal(loaded.materials[0].appearance_definition, undefined);
  assert.notEqual(loaded.materials[0].texture_albedo, loaded.textures[0]);
});

test("RGB-derived coverage keeps its primary image resident; alpha-only and shade-only leaves stay virtual eligible", () => {
  const alphaOnly = offlineMaterialInputs(document());
  assert.equal(alphaOnly.textureBindings[0][0].residentPrimary, false);
  assert.equal(alphaOnly.textureBindings[0][1].residentPrimary, false);
  const source = document();
  const graph = source.materials[0].extras.eengineAppearance;
  graph.nodes[graph.outputs.alpha].channels = [0];
  const rgb = offlineMaterialInputs(source);
  assert.equal(rgb.textureBindings[0][0].residentPrimary, true);
  assert.equal(rgb.textureBindings[0][1].residentPrimary, false);
});


test("authenticated authored source geometry keeps genuine extra UV/Col demand without affecting ordinary data", () => {
  const source={materials:[{name:"ordinary"}]}, plain=offlineMaterialInputs(source).usages[0].geometry;
  assert.equal(plain.attributeMask & 8,0, "ordinary material has no new source UV demand");
  const digest="a".repeat(64), proof="b".repeat(64);
  source.materials[0].extras={eengineSourceMaterialContract:digest,eengineAuthoredSourceGeometry:{contractDigest:digest,proofSha256:proof,attributeMask:8|32,uv0Weights:[2,3]}};
  const admitted=offlineMaterialInputs(source).usages[0].geometry;
  assert.equal(admitted.attributeMask & (8|32),8|32);
  assert.ok(admitted.uvWeights[0]>=2&&admitted.uvWeights[1]>=3);
  source.materials[0].extras.eengineAuthoredSourceGeometry.contractDigest="c".repeat(64);
  assert.throws(()=>offlineMaterialInputs(source),/Invalid authored source geometry demand identity/);
});
