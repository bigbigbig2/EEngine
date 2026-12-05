import assert from "node:assert/strict";
import test from "node:test";
import {
  AppearanceGraphBuilder,
  snapshotAppearanceTexture,
} from "../../.test-dist/material/AppearanceGraph.js";
import { compileAppearanceGraph } from "../../.test-dist/material/AppearanceGraphCompiler.js";
import { lowerNativeMaterial } from "../../.test-dist/shaders/native/native_material.js";
import { Texture } from "../../.test-dist/texture/Texture.js";
import { StandardMaterial } from "../../.test-dist/material/StandardMaterial.js";
import { compileCanonicalMaterial } from "../../.test-dist/material/CanonicalMaterial.js";

function program(factor, binding, literal = false) {
  const g = new AppearanceGraphBuilder();
  const uv = g.input("uv", 2, "surface", undefined, "uv0");
  const sample = g.texture(binding, uv);
  const multiplier = literal ? g.constant(factor) : g.parameter("factor", factor);
  g.output("value", g.operation("multiply", g.swizzle(sample, [1, 2]), multiplier));
  g.output("alpha", g.swizzle(sample, [3]));
  return lowerNativeMaterial(compileAppearanceGraph(g.build()));
}

test("straight-line WGSL uses one decoded fetch, parameter data, and exact output slots", () => {
  const binding = snapshotAppearanceTexture(new Texture(), "linear-rgb");
  const p = program(0.4, binding);
  assert.deepEqual({ ...p.outputs }, { value: [0, 1], alpha: [2] });
  assert.equal(p.outputCount, 3);
  assert.equal((p.source.match(/native_material_sample_0\(/g) ?? []).length, 1);
  assert.ok(!/\b(for|loop|switch|atomic)\b/.test(p.source));
  assert.ok(p.source.includes("array<f32, 3>"));
  assert.ok(p.constants.includes(Math.fround(0.4)));
});

test("the same optimized profile reuses shader topology across instance factor/texture changes", () => {
  const p = program(0.4, snapshotAppearanceTexture(new Texture(), "linear-rgb"));
  const q = program(0.7, snapshotAppearanceTexture(new Texture(), "linear-rgb", [0.2, 0.3]));
  assert.equal(p.key, q.key);
  assert.notDeepEqual(p.constants, q.constants);
  assert.deepEqual(p.parameterSlots, q.parameterSlots);
  assert.equal(p.constants[p.parameterSlots.factor[0].slot], Math.fround(0.4));
  assert.equal(q.constants[q.parameterSlots.factor[0].slot], Math.fround(0.7));
  assert.notEqual(
    p.key,
    program(0.4, snapshotAppearanceTexture(new Texture(), "srgb-rgb")).key,
  );
});

test("immutable graph literals specialize native code instead of becoming instance parameters", () => {
  const binding = snapshotAppearanceTexture(new Texture(), "linear-rgb");
  const p = program(0.4, binding, true);
  const q = program(0.7, binding, true);
  assert.notEqual(p.key, q.key);
  assert.notEqual(p.source, q.source);
  assert.deepEqual(p.parameterSlots, {});
  assert.ok(p.constants.includes(Math.fround(0.4)));
  assert.ok(q.constants.includes(Math.fround(0.7)));
});

test("zero demanded outputs produce a legal non-dispatched WGSL shape", () => {
  const g = new AppearanceGraphBuilder();
  g.output("value", g.constant(1));
  const p = lowerNativeMaterial(compileAppearanceGraph(g.build(), {}));
  assert.equal(p.outputCount, 0);
  assert.deepEqual({ ...p.outputs }, {});
  assert.ok(p.source.includes("array<f32, 1>(0.0)"));
});

test("material data provenance prevents numeric coincidences from creating per-instance shader shapes", () => {
  const a = new StandardMaterial(),
    b = new StandardMaterial();
  a.diffuse_color.set(0.5, 0.5, 0.5, 0.5);
  a.specular_color_factor.set(0.5, 0.5, 0.5);
  b.diffuse_color.set(0.2, 0.3, 0.4, 0.8);
  b.specular_color_factor.set(0.6, 0.7, 0.9);
  const p = lowerNativeMaterial(compileCanonicalMaterial(a).appearance);
  const q = lowerNativeMaterial(compileCanonicalMaterial(b).appearance);
  assert.equal(p.key, q.key);
  assert.notDeepEqual(p.constants, q.constants);
  assert.deepEqual(p.parameterSlots, q.parameterSlots);
  assert.ok(p.parameterSlots["base color 0"]);
  assert.ok(p.parameterSlots["specular color 0"]);
});

test("physically stored constant channels on multi-channel BC7 textures do not shatter ExecutionBins", () => {
  const makeOrm = (constants) => {
    const tex = Texture.fromImageSource({
      identity: `orm-${constants.join(",")}`,
      directory: {
        width: 512,
        height: 512,
        logicalSemantic: "data-rgb",
        channelMask: 7,
        channelMap: [0, 1, 2, 3],
        planes: [
          {
            semantic: "data-rgb",
            target: "bc7-rgb",
            mode: "virtual",
            addressU: "repeat",
            addressV: "repeat",
            constants,
          },
        ],
      },
    });
    const mat = new StandardMaterial();
    mat.texture_orm = tex;
    return lowerNativeMaterial(compileCanonicalMaterial(mat).appearance);
  };
  const allDynamic = makeOrm([null, null, null, 255]);
  const constAoMetal = makeOrm([255, null, 0, 255]);
  const constMetalDiffByte = makeOrm([204, null, 0, 255]);
  assert.equal(allDynamic.key, constAoMetal.key, "ORM with constant R/B must share shader topology with full ORM");
  assert.equal(allDynamic.key, constMetalDiffByte.key, "Different constant byte values must not create new ExecutionBins");

  // Whole-plane constant RGB images also share one dataConstant topology regardless of color value.
  const makeSolidAlbedo = (constants) => {
    const tex = Texture.fromImageSource({
      identity: `solid-${constants.join(",")}`,
      directory: {
        width: 64,
        height: 64,
        logicalSemantic: "color-rgb",
        channelMask: 15,
        channelMap: [0, 1, 2, 3],
        planes: [
          {
            semantic: "color-rgb",
            target: "bc7-rgb",
            mode: "resident",
            addressU: "repeat",
            addressV: "repeat",
            constants,
          },
        ],
      },
    });
    const mat = new StandardMaterial();
    mat.texture_albedo = tex;
    return lowerNativeMaterial(compileCanonicalMaterial(mat).appearance);
  };
  const solidA = makeSolidAlbedo([64, 128, 192, 255]);
  const solidB = makeSolidAlbedo([200, 100, 50, 255]);
  assert.equal(solidA.key, solidB.key, "Solid-color constant RGB textures must share one ExecutionBin via dataConstant");
  assert.notDeepEqual(solidA.constants, solidB.constants);
});
