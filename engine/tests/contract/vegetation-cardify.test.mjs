import assert from "node:assert/strict";
import test from "node:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { CLIPPER2_COMPAT_FLAGS, compilerProbe } from "../../tools/native-compiler.mjs";
import { encodeEcov, evaluateCoverage } from "../../tools/vegetation/coverage-descriptor.mjs";
import { AppearanceGraphBuilder, snapshotAppearanceTexture } from "../../.test-dist/material/AppearanceGraph.js";
import { compileAppearanceGraph, selectAppearanceProductProgram } from "../../.test-dist/material/AppearanceGraphCompiler.js";
import { Texture } from "../../.test-dist/texture/Texture.js";

const root = fileURLToPath(new URL("../../../", import.meta.url));
const out = join(root, ".local/vegetation-cardify-oracle");
const SIZE = 512;

/** Synthetic coverage: disc, ring with a hole, thin diagonal bar, speckles, an opaque corner block. */
function syntheticCoverage() {
  const texels = new Uint8Array(SIZE * SIZE);
  const soft = (d) => Math.round(255 * Math.min(1, Math.max(0, 0.5 - d / 1.5)));
  for (let y = 0; y < SIZE; ++y)
    for (let x = 0; x < SIZE; ++x) {
      const px = x + 0.5, py = y + 0.5;
      const disc = Math.hypot(px - 140, py - 140) - 90;
      const r = Math.hypot(px - 380, py - 140);
      const ring = Math.max(r - 80, 40 - r);
      // Bar from (40, 300) to (470, 470), 6 px wide.
      const dx = 430, dy = 170, len = Math.hypot(dx, dy);
      const t = Math.min(1, Math.max(0, ((px - 40) * dx + (py - 300) * dy) / (len * len)));
      const bar = Math.hypot(px - (40 + t * dx), py - (300 + t * dy)) - 3;
      const block = x < 128 && y >= 448 ? -10 : 10;
      texels[y * SIZE + x] = Math.max(soft(disc), soft(ring), soft(bar), soft(block));
    }
  for (const [x, y] of [[260, 40], [300, 260], [200, 420]]) texels[y * SIZE + x] = 255; // dropped: < 2 texel²
  return texels;
}

function buildOracle() {
  const probe = compilerProbe();
  if (!probe.usable) return { skip: probe.reason };
  mkdirSync(out, { recursive: true });
  const core = join(root, "engine/tools/asset-core");
  const exe = join(out, process.platform === "win32" ? "cardify-oracle.exe" : "cardify-oracle");
  const args = [
    "-std=c++20", "-O2", "-DNOMINMAX", "-Wall", "-Wextra",
    ...CLIPPER2_COMPAT_FLAGS,
    `-I${join(core, "include")}`, `-I${join(core, "vendor/clipper2/include")}`, `-I${join(core, "vendor/earcut/include")}`,
    join(core, "tests/CardifyTest.cpp"), join(core, "src/vegetation/Cardify.cpp"),
    join(core, "src/geometry/CanonicalGeometry.cpp"), join(core, "src/Hash.cpp"),
    ...["clipper.engine.cpp", "clipper.offset.cpp", "clipper.rectclip.cpp"].map((f) => join(core, "vendor/clipper2/src", f)),
    "-o", exe
  ];
  const built = spawnSync(probe.compiler, args, { encoding: "utf8", windowsHide: true, timeout: 300_000 });
  assert.equal(built.status, 0, built.error?.message ?? built.stdout + built.stderr);
  return { exe };
}

const runOracle = (exe, file, grid, threads, tolerance) => {
  const r = spawnSync(exe, [file, String(grid), String(threads), String(tolerance)], { encoding: "utf8", windowsHide: true, timeout: 120_000 });
  return { status: r.status, stderr: r.stderr, result: r.stdout.trim() ? JSON.parse(r.stdout.trim()) : null };
};

test("synthetic card: IoU >= 0.97, exact area, opaque passthrough, specks dropped, thread-independent", (t) => {
  const oracle = buildOracle();
  if (oracle.skip) return t.skip(`原生编译器不可用：${oracle.skip}`);
  const texels = syntheticCoverage();
  const file = join(out, "synthetic.ecov");
  writeFileSync(file, encodeEcov({ width: SIZE, height: SIZE, uvSet: 0, wrapU: 1, wrapV: 1, cutoff: 0.5, affine: [1, 0, 0, 1, 0, 0], texels }));
  const fine = runOracle(oracle.exe, file, 8, 1, 0.5);
  assert.equal(fine.status, 0, fine.stderr);
  const r = fine.result.report;
  assert.equal(fine.result.failures, 0);
  assert.ok(r.iou >= 0.97, `IoU ${r.iou}`);
  // Expected area: texels at or above the cutoff (bilinear contour ~ texel-count area), minus specks.
  const covered = texels.reduce((n, v) => n + (v >= 128 ? 1 : 0), 0) - 3;
  const expected = covered / (SIZE * SIZE);
  assert.ok(Math.abs(fine.result.area - expected) / expected < 0.02, `area ${fine.result.area} vs ${expected}`);
  assert.equal(r.sourceTriangles, 128);
  assert.ok(r.opaqueTriangles >= 2, "the opaque corner block keeps its two source triangles");
  assert.ok(r.emptyTriangles > 0, "empty cells are removed");
  assert.ok(fine.result.cornerVertices >= 4, "unchanged triangles reuse their corner vertices");
  const parallel = runOracle(oracle.exe, file, 8, 8, 0.5);
  assert.equal(parallel.result.hash, fine.result.hash, "output must not depend on the thread count");
  const coarse = runOracle(oracle.exe, file, 8, 4, 2);
  assert.equal(coarse.result.failures, 0);
  assert.ok(coarse.result.report.outputTriangles < r.outputTriangles, "a larger tolerance yields fewer triangles");
  assert.ok(coarse.result.report.iou >= 0.95);
  // A 1×1 grid (one quad) with the same image is still valid.
  assert.equal(runOracle(oracle.exe, file, 1, 2, 0.5).result.failures, 0);
});

test("coverage images are validated before use", (t) => {
  const oracle = buildOracle();
  if (oracle.skip) return t.skip(`原生编译器不可用：${oracle.skip}`);
  const good = encodeEcov({ width: 4, height: 4, uvSet: 0, wrapU: 0, wrapV: 0, cutoff: 0.5, affine: [1, 0, 0, 1, 0, 0], texels: new Uint8Array(16) });
  const cases = {
    magic: (b) => (b[0] = 0x58),
    truncated: (b) => b.subarray(0, b.length - 1),
    cutoff: (b) => new DataView(b.buffer).setFloat32(28, 0, true),
    uvSet: (b) => new DataView(b.buffer).setUint32(16, 2, true),
    wrap: (b) => new DataView(b.buffer).setUint32(20, 9, true),
    affine: (b) => new DataView(b.buffer).setFloat32(32, Number.NaN, true)
  };
  for (const [name, mutate] of Object.entries(cases)) {
    const bytes = good.slice();
    const result = mutate(bytes);
    const file = join(out, `bad-${name}.ecov`);
    writeFileSync(file, result instanceof Uint8Array ? result : bytes);
    const r = runOracle(oracle.exe, file, 1, 1, 0.5);
    assert.equal(r.status, 3, `${name} must be rejected`);
  }
});

const texture = (decode) => snapshotAppearanceTexture(new Texture(), decode);
const image = (width, height, fill) => {
  const rgba = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; ++y) for (let x = 0; x < width; ++x) rgba.set(fill(x, y), (y * width + x) * 4);
  return { width, height, rgba, wrapS: 0, wrapT: 0 };
};

test("coverage evaluation runs the material's own alpha program (texel table and multi-texture)", () => {
  // alpha = 1 - texA.a, sampled at uv * 2 + 0.25: texel-table path, affine recovered.
  const a = texture("linear-alpha");
  const g = new AppearanceGraphBuilder();
  const uv = g.input("uv", 2, "surface", undefined, "uv0");
  const st = g.operation("add", g.operation("multiply", uv, g.constant([2, 2])), g.constant([0.25, 0.25]));
  g.output("alpha", g.operation("subtract", g.constant(1), g.swizzle(g.texture(a, st), [3])));
  const program = compileAppearanceGraph(g.build());
  const coverage = selectAppearanceProductProgram(program, { alpha: program.outputs.alpha });
  const imgA = image(8, 4, (x, y) => [0, 0, 0, (x * 32 + y) & 0xff]);
  const r = evaluateCoverage({ coverage, textureIndexOf: () => 0, images: new Map([[0, imgA]]), cutoff: 0.5 });
  assert.equal(r.reducible, true);
  assert.equal(r.exactness, "texel-table");
  assert.deepEqual(r.affine.map((v) => Number(v.toFixed(6))), [2, 0, 0, 2, 0.25, 0.25]);
  assert.equal(r.uvSet, 0);
  for (let i = 0; i < 32; ++i) assert.equal(r.texels[i], 255 - imgA.rgba[i * 4 + 3]);

  // alpha = texA.a * texB.r with B at half resolution: per-texel evaluation, B bilinear.
  const b = texture("linear-rgb");
  const h = new AppearanceGraphBuilder();
  const uv2 = h.input("uv", 2, "surface", undefined, "uv0");
  h.output("alpha", h.operation("multiply", h.swizzle(h.texture(a, uv2), [3]), h.swizzle(h.texture(b, uv2), [0])));
  const program2 = compileAppearanceGraph(h.build());
  const coverage2 = selectAppearanceProductProgram(program2, { alpha: program2.outputs.alpha });
  const imgB = image(4, 2, () => [255, 0, 0, 255]);
  const textures = new Map([[a.texture, 0], [b.texture, 1]]);
  const r2 = evaluateCoverage({ coverage: coverage2, textureIndexOf: (t) => textures.get(t), images: new Map([[0, imgA], [1, imgB]]), cutoff: 0.5 });
  assert.equal(r2.reducible, true, r2.reason);
  assert.equal(r2.exactness, "texel-centre");
  assert.equal(r2.width, 8);
  for (let i = 0; i < 32; ++i) assert.equal(r2.texels[i], imgA.rgba[i * 4 + 3]);

  // Non-UV inputs keep MASK.
  const k = new AppearanceGraphBuilder();
  k.output("alpha", k.swizzle(k.input("time", 1, "dynamic"), [0]));
  const program3 = compileAppearanceGraph(k.build());
  const r3 = evaluateCoverage({ coverage: selectAppearanceProductProgram(program3, { alpha: program3.outputs.alpha }), textureIndexOf: () => 0, images: new Map(), cutoff: 0.5 });
  assert.equal(r3.reducible, false);
});
