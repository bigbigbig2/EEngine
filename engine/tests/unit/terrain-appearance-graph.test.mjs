import assert from "node:assert/strict";
import test from "node:test";
import {
  applyTerrainAppearanceMaterial,
  buildTerrainAppearanceGraph
} from "../../.test-dist/material/TerrainAppearanceGraph.js";
import { DrawSide } from "../../.test-dist/material/enums.js";
import { StandardMaterial } from "../../.test-dist/material/StandardMaterial.js";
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
  assert.equal(
    compiled.samples.length,
    13,
    "8 planar + 4 warped biplanar (XY/ZY albedo+normal) + 1 oblique macro strata cliff sample"
  );
  assert.match(program.source, /native_material_sample_/, "expected lowered native texture sample calls");
});

test("applyTerrainAppearanceMaterial defaults open terrain to DrawSide.Double for VSM ridge occlusion", () => {
  const baseOpts = {
    macroAlbedo: makeDummyTexture("macro"),
    splat: makeDummyTexture("splat"),
    meadow: { albedo: makeDummyTexture("m-alb"), normal: makeDummyTexture("m-nrm") },
    forest: { albedo: makeDummyTexture("f-alb"), normal: makeDummyTexture("f-nrm") },
    trail: { albedo: makeDummyTexture("t-alb"), normal: makeDummyTexture("t-nrm") }
  };

  const matDefault = new StandardMaterial();
  assert.equal(matDefault.draw_side, DrawSide.Front);
  applyTerrainAppearanceMaterial(matDefault, baseOpts);
  assert.equal(matDefault.draw_side, DrawSide.Double);

  const matOptOut = new StandardMaterial();
  applyTerrainAppearanceMaterial(matOptOut, { ...baseOpts, twoSidedShadows: false });
  assert.equal(matOptOut.draw_side, DrawSide.Front);
});
