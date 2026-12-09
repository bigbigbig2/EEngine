// Render diagnostics v3 D4 (merged card, part C): source map coverage and gate selection.
import test from "node:test";
import assert from "node:assert/strict";
import { execSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { ruleFor, selectCases } from "../diagnostics/gate.mjs";

const ROOT = resolve(import.meta.dirname, "../..");
const map = JSON.parse(readFileSync(resolve(ROOT, "tools/diagnostics/source-map.json"), "utf8"));

test("every tracked engine/src/render and engine/src/gpu file maps to a rule with existing cases", () => {
  const files = execSync("git ls-files engine/src/render engine/src/gpu", { cwd: ROOT, encoding: "utf8" }).split(/\r?\n/).filter(Boolean);
  assert.ok(files.length > 200, `found ${files.length} files`);
  const unmapped = files.filter((f) => !ruleFor(f, map));
  assert.deepEqual(unmapped, []);
  for (const r of map.rules) for (const c of r.cases) assert.ok(existsSync(resolve(ROOT, "validation/labs/proving-ground", c, "pg.case.json")), `${r.id}: case ${c} exists`);
});

test("rule poses exist in their cases", () => {
  for (const r of map.rules) {
    if (!r.poses) continue;
    for (const c of r.cases) {
      const ids = new Set(JSON.parse(readFileSync(resolve(ROOT, "validation/labs/proving-ground", c, "pg.case.json"), "utf8")).poses.map((p) => p.id));
      for (const p of r.poses) assert.ok(ids.has(p), `${r.id}: pose ${p} in ${c}`);
    }
  }
});

test("selection: specific owners pick pose subsets, frame-core picks whole cases, non-engine files pick nothing", () => {
  const refl = selectCases(["engine/src/render/reflections/SssrRuntime.ts"], map);
  assert.deepEqual(refl.cases.map((c) => c.id), ["pg-seed-gi-lab"]);
  assert.ok(refl.cases[0].poses.includes("t1-specular"));
  const mixed = selectCases(["engine/src/render/reflections/SssrRuntime.ts", "engine/src/render/pipeline/RendererCore.ts"], map);
  assert.equal(mixed.cases.find((c) => c.id === "pg-seed-gi-lab").poses, null, "a whole-case rule widens the subset");
  assert.deepEqual(selectCases(["docs/README.md", "tools/x.mjs"], map).cases, []);
  assert.deepEqual(selectCases(["engine/src/render/vsm/VsmSettings.ts"], map).cases.map((c) => c.id).sort(), ["pg-l3-sun-shadow-edge", "pg-seed-gi-lab"]);
});
