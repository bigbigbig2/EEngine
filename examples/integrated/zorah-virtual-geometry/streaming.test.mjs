import assert from "node:assert/strict";
import test from "node:test";
import { readFile } from "node:fs/promises";
import ts from "../../node_modules/typescript/lib/typescript.js";

// The planner has only type imports. Exercise its actual example source without
// starting a browser, touching a release, or substituting a renderer.
const source = await readFile(new URL("./streaming.ts", import.meta.url), "utf8");
const compiled = ts.transpileModule(source, {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext }
}).outputText;
const { planWorkingSet } = await import(`data:text/javascript;base64,${Buffer.from(compiled).toString("base64")}`);
const camera = {
  position: { x: 0, y: 0, z: 0 },
  frustum: new Float32Array([
    1, 0, 0, 0, -1, 0, 0, 100,
    0, 1, 0, 100, 0, -1, 0, 100,
    0, 0, 1, 100, 0, 0, -1, 100
  ])
};
function indexAt(xs, metadataBytes = 1024) {
  return {
    models: xs.map((_, i) => ({ geometry: String(i), metadataBytes })),
    parts: xs.map((x, model) => ({ model, bounds: [x, 0, 0, x + 1, 1, 1] }))
  };
}

test("visible content precedes nearby prefetch and distant behind-camera content is not activated", () => {
  const plan = planWorkingSet(indexAt([-10, 50, -200]), camera, new Set(), new Map(), 0);
  assert.deepEqual([...plan.desired], [1, 0]);
  assert.deepEqual([...plan.visibleIds], [1]);
  assert.equal(plan.deferredBlocks, 1);
});

test("recent content survives a turn briefly, then retires without permanently scanning the full scene", () => {
  const index = indexAt([-60, -200]);
  const active = new Set([0, 1]);
  const needed = new Map([[0, 0], [1, 0]]);
  assert.deepEqual([...planWorkingSet(index, camera, active, needed, 5000).desired], [0]);
  assert.equal(planWorkingSet(index, camera, active, needed, 15000).desired.size, 0);
});

test("prefetch yields to capacity while visible content is never silently truncated by a model count", () => {
  const index = indexAt([20, 40, -10], 1024 ** 3);
  const plan = planWorkingSet(index, camera, new Set(), new Map(), 0);
  assert.deepEqual([...plan.desired].sort(), [0, 1]);
  assert.equal(plan.visibleBlocks, 2);
  assert.equal(plan.metadataBytes, 12 * 1024 ** 3);
  index.models[1].geometry = index.models[0].geometry;
  assert.equal(planWorkingSet(index, camera, new Set(), new Map(), 0).metadataBytes, 6 * 1024 ** 3);
});
