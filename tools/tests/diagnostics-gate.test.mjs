// Gate selection and merging (render diagnostics v3 D4 part C; refactoring plan V2 §2.6, A1).
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, execSync, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { changedFiles, finish, ruleFor, rulesFor, selectCases } from "../diagnostics/gate.mjs";

const ROOT = resolve(import.meta.dirname, "../..");
const map = JSON.parse(readFileSync(resolve(ROOT, "tools/diagnostics/source-map.json"), "utf8"));
const GATE = resolve(ROOT, "tools/diagnostics/gate.mjs");
const caseIds = (sel) => sel.cases.map((c) => c.id).sort();
const quiet = (fn) => {
  const log = console.log;
  console.log = () => {};
  try { return fn(); } finally { console.log = log; }
};

test("every tracked engine/src/render and engine/src/gpu file maps to a rule with existing cases", () => {
  const files = execSync("git ls-files engine/src/render engine/src/gpu", { cwd: ROOT, encoding: "utf8" }).split(/\r?\n/).filter(Boolean);
  assert.ok(files.length > 200, `found ${files.length} files`);
  const unmapped = files.filter((f) => !ruleFor(f, map));
  assert.deepEqual(unmapped, []);
  for (const r of map.rules) for (const c of r.cases) assert.ok(existsSync(resolve(ROOT, "validation/labs/proving-ground", c, "pg.case.json")), `${r.id}: case ${c} exists`);
  for (const r of map.rules) for (const ch of r.checks ?? []) for (const t of ch.tests ?? []) assert.ok(existsSync(resolve(ROOT, t)), `${r.id}: test ${t} exists`);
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

test("selection: specific owners pick pose subsets, frame-core picks whole cases", () => {
  const refl = selectCases(["engine/src/render/reflections/HybridReflectionsRuntime.ts"], map);
  assert.deepEqual(caseIds(refl), ["pg-seed-gi-lab"]);
  assert.ok(refl.cases[0].poses.includes("t1-specular"));
  const mixed = selectCases(["engine/src/render/reflections/HybridReflectionsRuntime.ts", "engine/src/render/pipeline/RendererCore.ts"], map);
  assert.equal(mixed.cases.find((c) => c.id === "pg-seed-gi-lab").poses, null, "a whole-case rule widens the subset");
  assert.deepEqual(caseIds(selectCases(["engine/src/render/vsm/VsmSettings.ts"], map)), ["pg-l3-sun-shadow-edge", "pg-seed-gi-lab"]);
});

test("negative control: an SSSR shader selects the same reflection poses as its runtime, not the generic shader fallback", () => {
  const rt = selectCases(["engine/src/render/reflections/HybridReflectionsRuntime.ts"], map);
  const sh = selectCases(["engine/src/shaders/sssr/sssr_temporal.ts"], map);
  assert.deepEqual(sh.cases, rt.cases);
  assert.deepEqual(rulesFor("engine/src/shaders/sssr/sssr_temporal.ts", map).map((r) => r.id), ["reflections"]);
  // Shaders without a specific owner still fall back to the furnace + whole seed case.
  assert.deepEqual(caseIds(selectCases(["engine/src/shaders/lighting_brdf.ts"], map)), ["pg-seed-gi-lab", "pg-t3-white-furnace"]);
  assert.equal(selectCases(["engine/src/render/somewhere/New.ts"], map).cases.length, 4, "frame fallback = every whole case");
});

test("negative control: a diagnostics tool change is covered by named unit tests plus a metrics-only recompute, never by nothing", () => {
  const s = selectCases(["tools/diagnostics/physical-stage.mjs"], map);
  assert.deepEqual(s.cases, []);
  assert.deepEqual(s.uncovered, []);
  assert.deepEqual(s.checks.map((c) => c.kind).sort(), ["metrics-only", "unit-tests"]);
  const tests = s.checks.find((c) => c.kind === "unit-tests").tests;
  assert.ok(tests.includes("tools/tests/diagnostics-physical.test.mjs") && tests.every((t) => !/[*?]/.test(t)), "named test files only");
  assert.deepEqual(selectCases(["tools/ecp/gpu-lock.mjs"], map).checks.map((c) => c.tests), [["tools/tests/gpu-lock-machine.test.mjs"]]);
});

test("negative control: an unmapped file is UNCOVERED; docs are covered by the docs check only", () => {
  const s = selectCases(["tools/x.mjs", "docs/README.md", "tools/diagnostics/README.md"], map);
  assert.deepEqual(s.uncovered, ["tools/x.mjs"]);
  assert.deepEqual(s.cases, []);
  assert.deepEqual(s.checks.map((c) => c.kind), ["docs"], "a README under tools/diagnostics needs the docs check, not a recompute");
});

test("proving-ground case files select their own case; an unknown case directory is UNCOVERED", () => {
  const s = selectCases(["validation/labs/proving-ground/pg-seed-gi-lab/thresholds.json"], map);
  assert.deepEqual(s.cases, [{ id: "pg-seed-gi-lab", poses: null }]);
  assert.deepEqual(selectCases(["validation/labs/proving-ground/no-such-case/x.json"], map).uncovered, ["validation/labs/proving-ground/no-such-case/x.json"]);
});

test("matching rules are unioned and fallbacks only apply without a specific owner", () => {
  const m = {
    rules: [
      { id: "a", match: ["src/x/"], cases: ["A"], poses: ["p1"] },
      { id: "b", match: ["src/x/shared"], cases: ["B"] },
      { id: "c", match: ["src/x/shared"], cases: ["A"], poses: ["p2"] },
      { id: "fb", fallback: true, match: ["src/"], cases: ["Z"] }
    ]
  };
  const s = selectCases(["src/x/shared.ts"], m, { root: ROOT });
  assert.deepEqual(s.cases, [{ id: "A", poses: ["p1", "p2"] }, { id: "B", poses: null }]);
  assert.deepEqual(selectCases(["src/y.ts"], m, { root: ROOT }).cases, [{ id: "Z", poses: null }]);
});

test("empty change set: an error without --base/--files, UNCOVERED when named but empty", () => {
  const dir = mkdtempSync(join(tmpdir(), "ee-gate-"));
  try {
    const git = (...a) => execFileSync("git", a, { cwd: dir, encoding: "utf8" });
    git("init", "-q");
    writeFileSync(join(dir, "a.txt"), "a");
    git("add", ".");
    git("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "a");
    assert.throws(() => changedFiles({}, dir), /pass --base <rev> or --files/);
    assert.deepEqual(changedFiles({ base: "HEAD" }, dir).files, []);
    assert.equal(quiet(() => finish([])), 4, "explicit empty selection exits UNCOVERED");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("sub-run merging keeps a FAIL visible next to an INVALID and never turns errors into a pass", () => {
  assert.equal(quiet(() => finish([{ status: "FAIL" }, { status: "INVALID" }])), 1);
  assert.equal(quiet(() => finish([{ status: "INVALID" }, { status: "PASS" }])), 2);
  assert.equal(quiet(() => finish([{ status: "ERROR" }, { status: "UNCOVERED" }])), 3);
  assert.equal(quiet(() => finish([{ status: "PASS" }, { status: "UNCOVERED" }])), 4);
  assert.equal(quiet(() => finish([{ status: "PASS" }, { status: "PASS" }])), 0);
});

test("CLI: layer on an uncovered file exits 4 without running anything; plan lists the gap", () => {
  const layer = spawnSync(process.execPath, [GATE, "layer", "--files", "tools/x.mjs"], { cwd: ROOT, encoding: "utf8" });
  assert.equal(layer.status, 4, layer.stderr);
  assert.ok(!layer.stdout.includes("\"gate-run\""), "nothing was spawned");
  const done = layer.stdout.split(/\r?\n/).map((l) => { try { return JSON.parse(l); } catch { return null; } }).find((j) => j?.stage === "gate-done");
  assert.equal(done.verdict, "UNCOVERED");
  const plan = spawnSync(process.execPath, [GATE, "plan", "--files", "tools/x.mjs,engine/src/shaders/sssr/sssr_temporal.ts"], { cwd: ROOT, encoding: "utf8" });
  assert.equal(plan.status, 0, plan.stderr);
  const p = JSON.parse(plan.stdout.split(/\r?\n/).find((l) => l.includes("\"gate-plan\"")));
  assert.equal(p.coverage, "gaps");
  assert.deepEqual(p.uncovered, ["tools/x.mjs"]);
  assert.deepEqual(p.cases.map((c) => c.id), ["pg-seed-gi-lab"]);
  assert.doesNotMatch(readFileSync(GATE, "utf8").split("\n").slice(0, 6).join("\n"), /120 s/, "header states the real smoke budget");
});
