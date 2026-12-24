// Gate selection and merging (render diagnostics v3 D4 part C; refactoring plan V2 §2.6, A1).
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, execSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { caseResult, changedFiles, finish, requestedCases, ruleFor, rulesFor, selectCases } from "../diagnostics/gate.mjs";
import { buildReceipt, evidenceReference, sourceIdentity, summarize } from "../diagnostics/lib/evidence-set.mjs";
import { buildParityEvidence } from "../diagnostics/parity.mjs";
import { PHENOMENA_KEYS } from "../diagnostics/lib/phenomena.mjs";
import { DECISION_PROTOCOL, dualVerdict, evaluateMetrics } from "../diagnostics/verdict.mjs";
import { coverageDecision, EVIDENCE_PROTOCOL, productPlan } from "../diagnostics/lib/product-coverage.mjs";
import { core8PassEvidence } from "../diagnostics/m5-physical-gates.mjs";
import { benchPlan, inspectScene } from "../diagnostics/bench.mjs";
import { CACHE_PROTOCOL, canonicalKey, sourceKey } from "../diagnostics/lib/reference-cache.mjs";
import { canonicalJson, contentHash } from "../../engine/tools/asset-compiler-store.mjs";
import { writeReleaseLocators } from "../../engine/src/assets/ReleaseLocator.ts";

const ROOT = resolve(import.meta.dirname, "../..");
const map = JSON.parse(readFileSync(resolve(ROOT, "tools/diagnostics/source-map.json"), "utf8"));
const GATE = resolve(ROOT, "tools/diagnostics/gate.mjs");
const caseIds = (sel) => sel.cases.map((c) => c.id).sort();
const quiet = (fn) => {
  const log = console.log;
  console.log = () => {};
  try { return fn(); } finally { console.log = log; }
};

test("bench doctor separates file readiness, stale configuration, missing pages and independent references", () => {
  const repo = mkdtempSync(join(tmpdir(), "ee-bench-"));
  try {
    const dir = join(repo, ".local/assets/blender-classroom");
    const catalog = [{ id: "blender-classroom", href: "/demo.html?scene=classroom", command: "prepare" }];
    const inspect = (expected) => inspectScene("classroom", { repo, catalog, expected });
    assert.equal(inspect().files, "MISSING");
    mkdirSync(join(repo, "examples"));
    writeFileSync(join(repo, "examples/demo.html"), "ok");
    mkdirSync(join(dir, "locators"), { recursive: true });
    mkdirSync(join(dir, "shards"));
    writeFileSync(join(dir, "scene-info.json"), JSON.stringify({ sceneId: "classroom" }));
    const scene = contentHash("x");
    const uri = "shards/" + scene + ".oepack";
    const bytes = writeReleaseLocators([{ id: scene, bytes: 1, uri, offset: "0", objectBytes: "1", kind: "scene", kinds: ["scene"], decodedBytes: 1, priority: 0 }]);
    const page = { id: contentHash(bytes), bytes: bytes.length, uri: "locators/index.oelc" };
    const content = { schema: "eengine-asset-release-v2", scene, locatorPages: { [scene.slice(0, 2)]: page }, blobCount: 1 };
    writeFileSync(join(dir, "release.json"), JSON.stringify({ ...content, releaseId: contentHash(canonicalJson(content)) }));
    assert.equal(inspect().files, "MISSING");
    writeFileSync(join(dir, page.uri), bytes);
    assert.equal(inspect().files, "MISSING");
    writeFileSync(join(dir, uri), "x");
    const ready = inspect();
    assert.equal(ready.files, "READY");
    assert.equal(ready.runtime, "UNVERIFIED");
    assert.equal(ready.reference, "MISSING");
    const refDir = join(repo, ".local/validation/references/classroom/original");
    mkdirSync(refDir, { recursive: true });
    const srcId = { sourceHash: "a".repeat(64), externalFiles: [], camera: "renderCam", lighting: "l", time: 0, quality: { s: 128 }, blender: "5.3.0" };
    const canId = { sceneHash: "b".repeat(64), cameraHash: "c".repeat(64), blender: "5.3.0" };
    writeFileSync(join(refDir, "source_linear.f32"), Buffer.alloc(12));
    writeFileSync(join(refDir, "manifest.json"), JSON.stringify({
      protocol: CACHE_PROTOCOL,
      source: srcId,
      linearKey: sourceKey(srcId),
      canonical: canId,
      canonicalKey: canonicalKey(canId),
      outputs: { "source_linear.f32": { bytes: 12, sha256: "0".repeat(64) } },
      verified: true
    }));
    assert.equal(inspect().reference, "READY");
    writeFileSync(join(refDir, "source_linear.f32"), Buffer.alloc(4));
    assert.equal(inspect().reference, "INVALID");
    writeFileSync(join(refDir, "manifest.json"), JSON.stringify({
      protocol: CACHE_PROTOCOL,
      source: srcId,
      linearKey: "stale",
      canonical: canId,
      canonicalKey: canonicalKey(canId),
      outputs: { "source_linear.f32": { bytes: 4, sha256: "0".repeat(64) } },
      verified: true
    }));
    assert.equal(inspect().reference, "STALE");
    assert.equal(inspect({ inputHash: "wrong" }).files, "STALE");
    bytes[0] ^= 1;
    writeFileSync(join(dir, page.uri), bytes);
    assert.equal(inspect().files, "STALE");
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("bench affected does not start rendering or block documentation on unrelated missing assets", () => {
  const plan = benchPlan("affected", { files: ["docs/README.md"] });
  assert.equal(plan.status, "READY");
  assert.deepEqual(plan.scenes, []);
  assert.equal(plan.cost.gpuRuns, 0);
  assert.equal(plan.cost.writtenBytes, 0);
  assert.equal(benchPlan("affected", { files: ["unowned.txt"] }).status, "UNCOVERED");
});

test("each render domain adds its own probes and the integrated canary without dispatching a suite", () => {
  const affected = (...paths) => productPlan(ROOT, map, selectCases(paths.map((path) => "engine/src/" + path), map));
  for (const [path, domain] of Object.entries({
    "render/vsm/VsmSettings.ts": "direct-shadows",
    "shaders/ao/inline_vbao.ts": "gi-ao",
    "render/gi/GiScreenProbes.ts": "gi-ao",
    "shaders/sssr/sssr_intersect.ts": "reflections",
    "render/lighting/SolidGlassRefractionPass.ts": "weather-glass",
    "render/temporal/NativeTaaRuntime.ts": "temporal-tsr",
    "gpu/VirtualTextureAbi.ts": "surface-vt",
    "render/ViewGeometryExecution.ts": "surface-vt"
  })) {
    const plan = affected(path);
    assert.ok(plan.probes.some((item) => item.id === "pg-range-" + domain), path);
    assert.ok(plan.required.includes("scene:hello-standard"));
    assert.ok(plan.required.includes("scene:full-stack"));
    assert.ok(plan.required.includes("case:pg-range-m1-m4-showcase/atrium-overview"));
    assert.deepEqual(plan.review, []);
  }
  const mixed = affected("render/temporal/NativeTaaRuntime.ts", "render/gi/GiRenderer.ts");
  assert.ok(mixed.required.includes("event:light-toggle") && mixed.required.includes("event:camera-whip"));
  assert.equal(mixed.required.length, new Set(mixed.required).size);
  assert.equal(affected("render/unknown/New.ts").review.length, 1);
  assert.equal(affected("render/pipeline/RendererCore.ts").probes.length, map.productCases.length);
  const unregistered = { ...map, productCases: [...map.productCases, "missing-scene"] };
  assert.throws(() => productPlan(ROOT, unregistered));
});

test("R0.21: product replays native receipts; all negative controls stop PASS", () => {
  const directory = join(ROOT, ".local/validation/R0.21/controls");
  mkdirSync(directory, { recursive: true });
  const identity = sourceIdentity(ROOT);
  const fullPlan = productPlan(ROOT, map);
  const pass = { protocol: DECISION_PROTOCOL, status: "PASS", issues: [] };
  const caseId = "pg-range-weather-glass";
  const caseDir = join(ROOT, "validation/labs/proving-ground", caseId);
  const parity = JSON.parse(readFileSync(join(caseDir, "thresholds.json"), "utf8")).parity;
  const poses = ["glass-caustics-optical", "glass-thin-nested-interior"];
  const required = poses.map(pose => `case:${caseId}/${pose}`).concat("event:light-toggle", "event:sun-weather-step");
  const plan = { protocol: fullPlan.protocol, required, review: [] };
  const pose = id => ({ id, metrics: { engine: {
    jod: 10, flipMean: 0, flipMedian: 0, pixelsBelow0_1: 1, flipP95: 0,
    local: { flipP95: 0, worstRoiMean: 0, edgeBand: { mean: 0, p95: 0 } }
  }, displaySelfCheck: { pass: true } }, phenomena: {
    protocol: "eengine-phenomena-v1", poseId: id,
    items: Object.fromEntries(PHENOMENA_KEYS.map(key => [key, { s: "到位" }]))
  } });
  const captureReceipt = buildReceipt({ repoRoot: ROOT, caseDir, thresholdsFile: join(caseDir, "thresholds.json"), args: {
    caseId, poses, eventFrames: { "light-toggle": [0], "sun-weather-step": [1] }
  } });
  const original = buildParityEvidence({
    caseId, receipt: captureReceipt, parity, metrics: { requested: poses, poses: poses.map(pose) },
    contexts: ["light-toggle", "sun-weather-step"].map((event, index) => ({
      event, frame: index, scene: caseId, case: caseId, pose: poses[index], resultId: poses[index],
      producer: "tools/diagnostics/compare-renderers.mjs", consumer: "tools/diagnostics/parity.mjs"
    }))
  });
  const outcomes = [];
  const control = (name, expected, mutate = () => {}) => {
    const rawFile = join(directory, name + "-original.json");
    const indexFile = join(directory, name + "-index.json");
    const source = structuredClone(original);
    const index = { protocol: EVIDENCE_PROTOCOL, identity, records: required.map(id => ({ id })) };
    const receipt = { protocol: plan.protocol, identity, items: required.map(id => ({ id, status: "PASS", decision: pass })) };
    const actions = mutate({ source, index, receipt }) ?? {};
    source.inputs = {};
    for (const [role, data] of Object.entries({ metrics: source.metrics, report: source.report,
      summary: { receipt: source.receipt, requested: source.receipt.args.poses, contexts: source.contexts } })) {
      const file = join(directory, name + "-" + role + ".json");
      writeFileSync(file, JSON.stringify(data));
      source.inputs[role] = evidenceReference(ROOT, file);
    }
    writeFileSync(rawFile, JSON.stringify(source));
    const reference = evidenceReference(ROOT, rawFile);
    for (const row of index.records) row.original = reference;
    writeFileSync(indexFile, JSON.stringify(index));
    const locator = evidenceReference(ROOT, indexFile);
    for (const row of receipt.items) {
      row.evidenceId ??= locator.path;
      row.evidenceHash ??= locator.sha256;
    }
    actions.afterSeal?.(rawFile, indexFile, receipt);
    const result = coverageDecision(plan, receipt, identity, ROOT);
    outcomes.push({ name, expected, status: result.status });
    writeFileSync(join(directory, name + "-coverage.json"), JSON.stringify(receipt, null, 2));
    writeFileSync(join(directory, name + "-decision.json"), JSON.stringify(result, null, 2));
    assert.equal(result.status, expected, `${name}: ${JSON.stringify(result)}`);
  };
  control("positive-multiple-events-and-items", "PASS");
  control("missing-original", "UNCOVERED", ({ receipt }) => {
    for (const row of receipt.items) row.evidenceId = ".local/validation/R0.21/DOES_NOT_EXIST.json";
  });
  control("empty-evidence", "INVALID", ({ receipt }) => { receipt.items[0].evidenceId = ""; });
  control("missing-required", "UNCOVERED", ({ receipt }) => { receipt.items.pop(); });
  control("unexpected-item", "INVALID", ({ receipt }) => { receipt.items.push({ ...receipt.items[0], id: "event:unexpected" }); });
  control("wrong-scene", "INVALID", ({ source }) => { source.contexts[0].scene = "wrong-scene"; });
  control("wrong-event", "UNCOVERED", ({ source }) => { source.contexts[0].event = "sun-weather-step"; });
  control("wrong-pose", "INVALID", ({ source }) => { source.contexts[0].pose = "wrong-pose"; });
  control("wrong-frame", "UNCOVERED", ({ source }) => { source.contexts[0].frame = 2; });
  control("wrong-producer", "INVALID", ({ source }) => { source.contexts[0].producer = "invented"; });
  control("wrong-consumer", "INVALID", ({ source }) => { source.contexts[0].consumer = "invented"; });
  control("wrong-head", "INVALID", ({ source }) => { source.receipt.head = "wrong-head"; });
  control("wrong-dirtyHash", "INVALID", ({ source }) => { source.receipt.dirtyHash = "wrong-dirty"; });
  control("wrong-receipt-protocol", "INVALID", ({ source }) => { source.receipt.protocol = "wrong"; });
  control("wrong-index-protocol", "INVALID", ({ index }) => { index.protocol = "wrong"; });
  control("wrong-coverage-protocol", "INVALID", ({ receipt }) => { receipt.protocol = "wrong"; });
  control("raw-pass-content-fail", "FAIL", ({ source }) => { source.metrics.poses[0].metrics.engine.local.worstRoiMean = 1; });
  control("missing-required-subrecord", "UNCOVERED", ({ index }) => { index.records.pop(); });
  control("delete-subrecord", "INVALID", ({ source }) => { source.metrics.poses.pop(); });
  control("delete-failed-frame", "FAIL", ({ source }) => {
    source.metrics.poses[1].metrics.engine.local.worstRoiMean = 1;
    source.report = buildParityEvidence({ caseId, receipt: captureReceipt, parity, metrics: source.metrics }).report;
    source.metrics.poses.pop();
  });
  control("same-length-tamper", "INVALID", () => ({ afterSeal(file) {
    const bytes = readFileSync(file, "utf8");
    const changed = bytes.replace("light-toggle", "wrong-toggle");
    assert.equal(Buffer.byteLength(changed), Buffer.byteLength(bytes));
    writeFileSync(file, changed);
  } }));
  control("missing-attachment", "UNCOVERED", ({ source }) => { source.attachments = [{ path: ".local/validation/R0.21/absent-attachment.bin", sha256: "0".repeat(64) }]; });
  control("wrong-tools", "INVALID", ({ source }) => { source.receipt.tools = "wrong-tools"; });
  control("wrong-threshold-identity", "INVALID", ({ source }) => { source.receipt.thresholds = "wrong-threshold"; });
  control("wrong-result-binding", "INVALID", ({ source }) => { source.contexts[0].resultId = poses[1]; });
  control("duplicate-index-binding", "INVALID", ({ index }) => { index.records.push({ ...index.records[0] }); });
  control("unsupported-original-format", "UNCOVERED", ({ source }) => { source.protocol = "unknown-original-v99"; });
  control("embedded-metrics-disagree", "INVALID", () => ({ afterSeal(file, indexFile, receipt) {
    const document = JSON.parse(readFileSync(file, "utf8"));
    document.metrics.poses[0].metrics.engine.jod = 1;
    writeFileSync(file, JSON.stringify(document));
    const index = JSON.parse(readFileSync(indexFile, "utf8"));
    for (const record of index.records) record.original = evidenceReference(ROOT, file);
    writeFileSync(indexFile, JSON.stringify(index));
    for (const item of receipt.items) item.evidenceHash = evidenceReference(ROOT, indexFile).sha256;
  } }));
  control("missing-raw-original", "UNCOVERED", () => ({ afterSeal(_file, indexFile, receipt) {
    const index = JSON.parse(readFileSync(indexFile, "utf8"));
    for (const record of index.records) record.original.path = ".local/validation/R0.21/absent-raw-original.json";
    writeFileSync(indexFile, JSON.stringify(index));
    for (const item of receipt.items) item.evidenceHash = evidenceReference(ROOT, indexFile).sha256;
  } }));
  control("legacy-unsealed-id", "UNCOVERED", () => ({ afterSeal(_file, _index, receipt) { delete receipt.items[0].evidenceHash; } }));
  const missing = fullPlan.required.map(id => ({ id, evidenceId: ".local/validation/R0.21/DOES_NOT_EXIST.json", evidenceHash: "0".repeat(64), status: "PASS", decision: pass }));
  const full = coverageDecision(fullPlan, { protocol: fullPlan.protocol, identity, items: missing }, identity, ROOT);
  assert.equal(fullPlan.required.length, 158);
  assert.equal(full.status, "UNCOVERED");
  outcomes.push({ name: "full-158-same-missing-id", expected: "UNCOVERED", status: full.status });
  const singleReceipt = JSON.parse(readFileSync(join(directory, "positive-multiple-events-and-items-coverage.json"), "utf8"));
  singleReceipt.items = singleReceipt.items.slice(0, 1);
  const single = coverageDecision({ ...plan, required: [required[0]] }, singleReceipt, identity, ROOT);
  assert.equal(single.status, "PASS", "a native positive single item remains usable");
  outcomes.push({ name: "positive-single-item", expected: "PASS", status: single.status });
  writeFileSync(join(directory, "positive-single-item-coverage.json"), JSON.stringify(singleReceipt, null, 2));
  writeFileSync(join(directory, "positive-single-item-decision.json"), JSON.stringify(single, null, 2));
  writeFileSync(join(directory, "summary.json"), JSON.stringify({ protocol: "eengine-r021-cpu-controls-v1", identity, required: fullPlan.required.length, outcomes, gpuRuns: 0 }, null, 2));
  const command = spawnSync(process.execPath, [GATE, "product"], { cwd: ROOT, encoding: "utf8", timeout: 15000 });
  assert.equal(command.status, 4, command.stderr);
  assert.equal(JSON.parse(command.stdout).decision.status, "UNCOVERED");
  const partial = spawnSync(process.execPath, [GATE, "product", "--receipt", join(directory, "positive-multiple-events-and-items-coverage.json")], {
    cwd: ROOT, encoding: "utf8", timeout: 15000
  });
  assert.equal(partial.status, 4, partial.stderr);
  const partialReport = JSON.parse(partial.stdout);
  assert.equal(partialReport.decision.status, "UNCOVERED", "a valid subset cannot sign the full product plan");
  assert.equal(partialReport.decision.issues.some(row => ["INVALID", "FAIL"].includes(row.status)), false);
  writeFileSync(join(directory, "cli-partial-decision.json"), partial.stdout);
  const malformed = join(directory, "malformed-receipt.json");
  writeFileSync(malformed, "{");
  for (const [path, expectedStatus, exit] of [[malformed, "INVALID", 2], [malformed + ".absent", "UNCOVERED", 4]]) {
    const result = spawnSync(process.execPath, [GATE, "product", "--receipt", path], { cwd: ROOT, encoding: "utf8", timeout: 15000 });
    assert.equal(result.status, exit, result.stderr);
    assert.equal(JSON.parse(result.stdout).decision.status, expectedStatus);
  }
});

test("R0.21: existing ledger schema replays numerical checks and remains raw-only PENDING", () => {
  const directory = join(ROOT, ".local/validation/R0.21/legacy");
  mkdirSync(directory, { recursive: true });
  const identity = sourceIdentity(ROOT);
  const caseId = "pg-t3-white-furnace";
  const caseDir = join(ROOT, "validation/labs/proving-ground", caseId);
  const thresholds = JSON.parse(readFileSync(join(caseDir, "thresholds.json"), "utf8"));
  const metrics = { numeric: { nan: 0, inf: 0, negative: 0 }, furnace: { maxAbsError: 0, maxEnergyGain: 0, meanAbsErrorMax: 0 } };
  const evidence = summarize([{ id: "front", status: "PASS" }], ["front"]);
  const original = { protocol: "eengine-diagnostics-ledger-v1", case: { id: caseId },
    receipt: buildReceipt({ repoRoot: ROOT, caseDir, thresholdsFile: join(caseDir, "thresholds.json"), args: { caseId, poses: ["front"] } }),
    poses: [{ id: "front", metrics, invalidReasons: [], verdict: evaluateMetrics(metrics, thresholds) }], evidence, verdict: evidence.status };
  const file = join(directory, "ledger.json");
  writeFileSync(file, JSON.stringify(original));
  const id = `case:${caseId}/front`;
  const indexFile = join(directory, "index.json");
  const putIndex = () => writeFileSync(indexFile, JSON.stringify({ protocol: EVIDENCE_PROTOCOL, identity, records: [{ id, original: evidenceReference(ROOT, file) }] }));
  putIndex();
  const check = () => {
    const ref = evidenceReference(ROOT, indexFile);
    return coverageDecision({ protocol: "eengine-product-coverage-v1", required: [id], review: [] }, {
      protocol: "eengine-product-coverage-v1", identity,
      items: [{ id, evidenceId: ref.path, evidenceHash: ref.sha256, status: "PASS", decision: evidence.decision }]
    }, identity, ROOT);
  };
  assert.equal(check().status, "PENDING", "old raw PASS must not gain automatic product PASS");
  original.poses[0].metrics.furnace.maxAbsError = 1;
  writeFileSync(file, JSON.stringify(original));
  putIndex();
  assert.equal(check().status, "FAIL", "original PASS cannot mask numeric failure after replay");
});

test("Core8 requires actual production timings, not allocations or culled graph entries", () => {
  const audit = { available: true, passes: [{ owner: "RefractiveCaustics" }, { owner: "SolidGlassRefraction" }] };
  const ids = [384, 385, 386];
  const frame = { outcome: "submitted", finalization: "complete", timings: ids.map((scopeId) => ({ scopeId, durationMs: 1, status: "available" })) };
  const document = { catalogs: { scopes: ids.map((id) => ({ id, domain: "gpu", role: "production" })) }, frames: [frame, structuredClone(frame)] };
  assert.deepEqual(core8PassEvidence(audit, document), { hasGlassInCore8: true, hasCausticsInCore8: true, measuredFrames: 2 });
  assert.equal(core8PassEvidence(audit, null).hasGlassInCore8, false);
  document.frames[1].timings[1].status = "unavailable";
  assert.equal(core8PassEvidence(audit, document).hasCausticsInCore8, false);
  audit.passes[1].culled = true;
  assert.equal(core8PassEvidence(audit, document).hasGlassInCore8, false);
});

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

test("the parent fixes the requested live and settled frames independently of the runner", () => {
  const argv = ["pg-seed-gi-lab", "--poses", "m-fast-pan"];
  const plan = requestedCases(argv);
  const expected = plan.get(argv[0]);
  assert.deepEqual(expected, [20, 40, 60].flatMap((frame) => ["m-fast-pan@f" + frame, "m-fast-pan@f" + frame + "-settled"]));
  const items = expected.map((id) => ({ id, status: "PASS" }));
  const makeReport = (rows) => {
    const evidence = summarize(rows, rows.map((item) => item.id));
    return {
      cases: [{ caseId: argv[0], verdict: evidence.status, items: rows, ...evidence }],
      ...dualVerdict([{ id: argv[0], status: evidence.status, decision: evidence.decision }])
    };
  };
  const full = makeReport(items);
  assert.equal(caseResult(argv, 0, full, plan).decision.status, "PENDING");
  const abbreviated = makeReport(items.slice(0, -1));
  assert.equal(abbreviated.raw.status, "PASS");
  assert.equal(caseResult(argv, 0, abbreviated, plan).decision, null);
  const forged = structuredClone(full);
  forged.cases[0].decision.issues[0].id = "other-frame";
  forged.decision.issues[0].id = [argv[0], "other-frame"];
  assert.equal(caseResult(argv, 0, forged, plan).decision, null);
});

test("gate joins the requested cases with their decisions without changing the raw process exit", () => {
  const argv = ["room", "garden", "--smoke"];
  const plan = new Map([["room", ["motion@f7"]], ["garden", ["motion@f7"]]]);
  const joinReport = (code, report) => caseResult(argv, code, report, plan);
  const cases = ["room", "garden"].map((caseId) => {
    const pose = { id: "motion@f7", status: caseId === "room" ? "PASS" : "FAIL" };
    const evidence = summarize([pose], [pose.id]);
    return { caseId, verdict: evidence.status, items: [pose], ...evidence };
  });
  const report = { cases, ...dualVerdict(cases.map(({ caseId, verdict, decision }) => ({ id: caseId, status: verdict, decision }))) };
  const capture = (subrun) => {
    let output;
    const code = quiet(() => {
      console.log = (line) => { output = JSON.parse(line); };
      return finish([subrun]);
    });
    assert.equal(code, subrun.code);
    assert.equal(output.raw.exitCode, code);
    return output;
  };
  const done = capture(joinReport(1, report));
  assert.equal(done.decision.status, "FAIL");
  assert.deepEqual(done.decision.issues.find((issue) => issue.status === "FAIL").id, [0, "garden", "motion@f7"]);
  assert.equal(capture(joinReport(0, null)).decision.status, "INVALID");
  assert.equal(capture(joinReport(0, report)).decision.status, "INVALID");
  assert.equal(capture(joinReport(1, { ...report, cases: cases.slice(0, 1) })).decision.status, "INVALID");
  assert.equal(capture(joinReport(1, { ...report, decision: { protocol: "unknown" } })).decision.status, "INVALID");
  const lostPose = structuredClone(report);
  lostPose.cases[1].sets.FAIL = [];
  assert.equal(capture(joinReport(1, lostPose)).decision.status, "INVALID");
  const lostIssue = structuredClone(report);
  lostIssue.decision.issues.pop();
  assert.equal(capture(joinReport(1, lostIssue)).decision.status, "INVALID");
  assert.equal(capture(joinReport(3, null)).decision.status, "ERROR");
  const complete = { protocol: DECISION_PROTOCOL, status: "PASS", issues: [] };
  const items = [{ id: "hall", status: "PASS", decision: complete }];
  const good = { raw: { status: "PASS", exitCode: 0 }, decision: complete, cases: [{ caseId: "room", verdict: "PASS", items, ...summarize(items, ["hall"]) }] };
  assert.equal(capture(caseResult(["room", "--poses", "hall"], 0, good, new Map([["room", ["hall"]]]))).decision.status, "PASS");
  assert.equal(capture(joinReport(0, good)).decision.status, "INVALID");
  assert.equal(capture({ status: "PASS", code: 0 }).decision.status, "PENDING");
});

test("CLI: layer on an uncovered file exits 4 without running anything; plan lists the gap", () => {
  const layer = spawnSync(process.execPath, [GATE, "layer", "--files", "tools/x.mjs"], { cwd: ROOT, encoding: "utf8" });
  assert.equal(layer.status, 4, layer.stderr);
  assert.ok(!layer.stdout.includes("\"gate-run\""), "nothing was spawned");
  const done = layer.stdout.split(/\r?\n/).map((l) => { try { return JSON.parse(l); } catch { return null; } }).find((j) => j?.stage === "gate-done");
  assert.equal(done.verdict, "UNCOVERED");
  assert.deepEqual(done.raw, { status: "UNCOVERED", exitCode: 4 });
  assert.equal(done.decision.status, "UNCOVERED");
  const plan = spawnSync(process.execPath, [GATE, "plan", "--files", "tools/x.mjs,engine/src/shaders/sssr/sssr_temporal.ts"], { cwd: ROOT, encoding: "utf8" });
  assert.equal(plan.status, 0, plan.stderr);
  const p = JSON.parse(plan.stdout.split(/\r?\n/).find((l) => l.includes("\"gate-plan\"")));
  assert.equal(p.coverage, "gaps");
  assert.deepEqual(p.uncovered, ["tools/x.mjs"]);
  assert.deepEqual(p.cases.map((c) => c.id), ["pg-seed-gi-lab"]);
  assert.doesNotMatch(readFileSync(GATE, "utf8").split("\n").slice(0, 6).join("\n"), /120 s/, "header states the real smoke budget");
});

test("R0.09a: only a registered original view generates the matching stop track", async () => {
  const { heroEvents, originalPath } = await import("../diagnostics/lib/hero-baseline.mjs");
  const { shortOptions } = await import("../diagnostics/short-bench.mjs");
  for (const [id, recipe] of Object.entries(heroEvents)) {
    const options = shortOptions("quick", ["--scene", id]);
    assert.equal(options.pose, "original");
    assert.equal(options.event, "original-stop");
    const camera = { id: recipe.camera, active: true, position: [0, 0, 3], target: [0, 0, 0], fovDegrees: 60 };
    const poses = originalPath(id, camera, 360);
    assert.deepEqual(poses[0].target, camera.target);
    assert.notDeepEqual(poses[0], poses[4]);
    assert.deepEqual(poses[4], poses[7]);
    assert.throws(() => originalPath(id, { ...camera, id: "other" }, 360));
    assert.throws(() => shortOptions("quick", ["--scene", id, "--event", "rings"]));
  }
});
