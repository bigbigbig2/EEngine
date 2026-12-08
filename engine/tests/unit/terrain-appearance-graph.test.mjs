import assert from "node:assert/strict";
import test from "node:test";
import { buildTerrainAppearanceGraph } from "../../.test-dist/material/TerrainAppearanceGraph.js";
import { compileAppearanceGraph } from "../../.test-dist/material/AppearanceGraphCompiler.js";
import { lowerNativeMaterial } from "../../.test-dist/shaders/native/native_material.js";
import { Texture } from "../../.test-dist/texture/Texture.js";

function makeDummyTexture(name) {
  const tex = new Texture();
  tex.appearance_content_version = name;
  return tex;
}

test("buildTerrainAppearanceGraph compiles 3-layer height-blended terrain with world-space anti-tiling", () => {
  const graph = buildTerrainAppearanceGraph({
    macroAlbedo: makeDummyTexture("macro"),
    splat: makeDummyTexture("splat"),
    meadow: { albedo: makeDummyTexture("m-alb"), normal: makeDummyTexture("m-nrm"), meanLinearRgb: [0.14, 0.17, 0.08] },
    forest: { albedo: makeDummyTexture("f-alb"), normal: makeDummyTexture("f-nrm"), meanLinearRgb: [0.12, 0.10, 0.07] },
    trail: { albedo: makeDummyTexture("t-alb"), normal: makeDummyTexture("t-nrm"), meanLinearRgb: [0.16, 0.16, 0.15] }
  });
  const compiled = compileAppearanceGraph(graph);
  const program = lowerNativeMaterial(compiled);

  assert.ok(program.inputs.some((inp) => inp.name === "uv0"));
  assert.ok(program.inputs.some((inp) => inp.name === "worldPosition"));
  assert.ok(!program.inputs.some((inp) => inp.name === "worldNormal"), "3-layer terrain should omit worldNormal");
  assert.ok(program.outputs.baseColor, "expected baseColor output");
  assert.ok(program.outputs.normalTS, "expected normalTS output");
  assert.ok(program.outputs.roughness, "expected roughness output");
  assert.ok(program.outputs.occlusion, "expected occlusion output");
});

test("buildTerrainAppearanceGraph compiles 4-layer world-space bi-planar cliff rock terrain cleanly", () => {
  const graph = buildTerrainAppearanceGraph({
    macroAlbedo: makeDummyTexture("macro"),
    splat: makeDummyTexture("splat"),
    meadow: { albedo: makeDummyTexture("m-alb"), normal: makeDummyTexture("m-nrm") },
    forest: { albedo: makeDummyTexture("f-alb"), normal: makeDummyTexture("f-nrm") },
    trail: { albedo: makeDummyTexture("t-alb"), normal: makeDummyTexture("t-nrm") },
    cliff: {
      albedo: makeDummyTexture("c-alb"),
      normal: makeDummyTexture("c-nrm"),
      metersPerTile: 7.5
    }
  });
  const compiled = compileAppearanceGraph(graph);
  const program = lowerNativeMaterial(compiled);

  assert.ok(program.inputs.some((inp) => inp.name === "uv0"));
  assert.ok(program.inputs.some((inp) => inp.name === "worldPosition"));
  assert.ok(program.inputs.some((inp) => inp.name === "worldNormal"));
  assert.equal(compiled.samples.length, 12, "8 planar + 4 biplanar (XY/ZY albedo+normal) samples");
  assert.match(program.source, /native_material_sample_/, "expected lowered native texture sample calls");
});
