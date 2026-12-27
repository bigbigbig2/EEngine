import assert from "node:assert/strict";
import test from "node:test";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import {
  ROOT, MANIFEST, STAGES, FREEZE, DOC_LIMITS, assertSafeRepoPath, repoFile,
  checkDocumentContent, validatePlanStructure, validateManifest, validateExecutionPlan, validateHistoricalLedgers, verifyFreeze, checkPreparation, checkCoreGovernance, commandFor, main,
} from "../core-reset.mjs";
import { findOracle } from "../gpu-oracle/registry.mjs";

const actualPlan = () => JSON.parse(readFileSync(resolve(ROOT, MANIFEST), "utf8"));
// Synthetic preparation declaration for contract unit tests; never promotes
// or rewrites the active campaign. The actual current mode is checked separately.
const readPlan = () => {
  const p=actualPlan();
  p.kind="core-architecture-reset-preparation"; p.mode="PREPARATION_ONLY"; p.activeStage="BASELINE";
  p.authority.renderValidationAuthorized=p.authority.sourceImplementationAuthorized=false;
  for (const [index,s] of p.stages.entries()) {
    s.state=index===0?"PREPARATION_ONLY":"AWAITING_APPROVAL"; s.approved=false; delete s.authorization;
    for(const g of [...s.physicalContracts,...s.candidateAlgorithms,s.performance]) {
      g.status=g===s.performance?"NOT_MEASURED":"NOT_RUN";g.evidence=[];
    }
    if (!s.verification.some(e => e.kind === "FIXTURE_REQUIRED")) {
      s.verification.push({
        id: `${s.id.toLowerCase().replaceAll("_", "-")}-synthetic-prep-fixture`,
        kind: "FIXTURE_REQUIRED",
        availability: "NOT_IMPLEMENTED",
        authorization: "STAGE_APPROVAL_REQUIRED",
        requirement: "Synthetic preparation-only fixture placeholder for completed/active stages."
      });
    }
    s.acceptance={state:"NOT_EVALUATED",evidence:[]};
  }
  return p;
};
const readLedgers = () => {
  const plan = readPlan();
  return [plan.historical.issues, plan.historical.priorEvidence].map(path => JSON.parse(readFileSync(resolve(ROOT, path), "utf8")));
};

function reject(change, message) {
  const plan = readPlan();
  change(plan);
  assert.throws(() => validateManifest(plan), message);
}

function tempRoot(t) {
  const root = mkdtempSync(join(tmpdir(), "eengine-core-reset-test-"));
  // This is an isolated test-owned mkdtemp directory, never a repository path.
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}
function put(root, path, value = "fixture only") {
  const file = resolve(root, path);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, value, "utf8");
}

test("actual five products, source paths and registered point entry points validate without running them", () => {
  const plan = validateManifest(readPlan());
  assert.deepEqual(plan.stages.map(s => s.id), STAGES);
  assert.equal(plan.activeStage, "BASELINE");
  assert.equal(plan.stages[0].state, "PREPARATION_ONLY");
  assert.ok(plan.stages.slice(1).every(s => s.state === "AWAITING_APPROVAL"));
  for (const stage of plan.stages) {
    assert.equal(stage.acceptance.state, "NOT_EVALUATED");
    assert.ok(stage.physicalContracts.every(g => g.status === "NOT_RUN" && g.evidence.length === 0));
    assert.equal(stage.performance.status, "NOT_MEASURED");
    for (const entry of stage.verification) {
      const argv = commandFor(entry, stage.id);
      assert.equal(entry.authorization, "STAGE_APPROVAL_REQUIRED");
      if (entry.kind === "FIXTURE_REQUIRED") {
        assert.equal(entry.availability, "NOT_IMPLEMENTED");
        assert.equal(argv, null);
      } else {
        assert.equal(argv[0], "node");
        assert.ok(["tools/test-node.mjs", "tools/gpu-oracle-locked.mjs", "tools/diagnostics/bench.mjs"].includes(argv[1]));
        assert.ok(!argv.some(arg => /[*?]/.test(arg)));
        if (entry.kind === "NATURAL_PROBE") assert.equal(argv.at(-1), "CORE-RESET-" + stage.id);
      }
    }
  }
});

test("rejects duplicate/missing stages, active ambiguity and illegal dependency graph", () => {
  reject(p => p.stages.push(p.stages[0]), /five unique ordered/);
  reject(p => p.stages.splice(2, 1), /five unique ordered/);
  reject(p => p.stages[2].state = "PREPARATION_ONLY", /Exactly one active/);
  reject(p => p.activeStage = "TRANSPORT", /Exactly one active/);
  reject(p => p.stages[1].dependsOn = ["TRANSPORT"], /DAG dependency/);
  reject(p => p.stages[2].dependsOn = ["TRANSPORT"], /DAG dependency/);
  reject(p => p.stages[3].dependsOn = ["BASELINE"], /DAG dependency/);
});

test("no stage or correctness/performance gate signs in preparation without fresh authorized actual evidence", () => {
  reject(p => p.stages[0].approved = true, /not authorized/);
  reject(p => p.stages[0].state = "COMPLETE", /Exactly one active/);
  reject(p => p.stages[1].state = "COMPLETE", /ordered dependency DAG|not authorized/);
  reject(p => p.stages[1].acceptance.state = "PASS", /not rendering acceptance/);
  reject(p => p.stages[2].physicalContracts[0].status = "PASS", /no C\/P\/X passage/);
  reject(p => p.stages[2].performance.status = "PASS", /no C\/P\/X passage/);
  reject(p => p.stages[2].performance.evidence.push("some-fresh-report.json"), /cannot promote any receipt/);
  reject(p => p.stages[2].physicalContracts.pop(), /essential C gate/);
  reject(p => p.constraints[0] = "Allow quality reduction", /cannot be removed or relaxed/);
  reject(p => p.authority.allowPublicAbiChange = true, /Unauthorized policy/);
});

test("historical evidence never qualifies fresh product or integrated whole-renderer acceptance", () => {
  reject(p => p.authority.historicalEvidenceIsAcceptance = true, /Unauthorized policy/);
  reject(p => p.historical.disposition = "Historical pass proves whole engine passes", /Historical paths and disposition/);
  reject(p => p.stages[4].acceptance.evidence.push(p.historical.priorEvidence), /not rendering acceptance/);
  reject(p => p.stages[4].physicalContracts[0].evidence.push(".local/validation/old-physical-PASS.json"), /cannot promote any receipt/);
  reject(p => p.stages[4].owners = ["docs/core-reset/prior-evidence.json"], /source\/product path/);
});

test("rejects unimplemented passing fixtures, non-exact CPU tests and unauthorized execution fields", () => {
  reject(p => p.stages[1].verification.find(e => e.kind === "FIXTURE_REQUIRED").availability = "EXISTS", /availability/);
  reject(p => p.stages[1].verification.find(e => e.kind === "FIXTURE_REQUIRED").command = "node tools/gpu-oracle-locked.mjs t3-closed-cavity-furnace", /unauthorized fields/);
  reject(p => p.stages[0].verification[0].files = ["engine/tests/**/*.test.mjs"], /Unsafe or non-exact/);
  reject(p => p.stages[0].verification[0].files = ["engine/tests"], /only exact named CPU/);
  reject(p => p.stages[0].verification[0].files = ["tools/tests/does-not-exist.test.mjs"], /Missing file/);
  reject(p => p.stages[1].verification.find(e => e.kind === "GPU_ORACLE").authorization = "AUTO", /product\/stage authorization/);
  reject(p => p.stages[1].verification.find(e => e.kind === "GPU_ORACLE").name = "self-test-wrong-kernel", /negative-only/);
  reject(p => p.stages[1].verification.find(e => e.kind === "GPU_ORACLE").name = "not-an-oracle", /unknown/);
  reject(p => p.stages[0].verification[2].command = "npm test", /unauthorized fields/);
  reject(p => p.stages[0].verification[2].size = "640x360", /reduced\/unsupported/);
  reject(p => p.authority.automaticGpuExecution = true, /Unauthorized policy/);
  reject(p => p.authority.allowWholeRepositoryTests = true, /Unauthorized policy/);
});

test("file path validation excludes drive, traversal, shell, glob and directory inputs", () => {
  for (const path of ["../foo", "a/../b", "/absolute", "C:/outside", "a\\b", "a/*.mjs", "a?b", "a[0]", "a;echo", "a|b", "%2e%2e/escape", "a//b", "a/./b", "a/"]) {
    assert.throws(() => assertSafeRepoPath(path), /Unsafe/);
  }
  assert.ok(repoFile(ROOT, "tools/core-reset.mjs"));
  assert.throws(() => repoFile(ROOT, "tools/tests"), /Expected file/);
  reject(p => p.stages[0].owners[0] = "engine/src/../bad", /Unsafe/);
  reject(p => p.stages[0].productPaths[0] = "engine/src/does-not-exist.ts", /Missing file/);
});

test("frozen source record is not rendering acceptance; missing portable originals and tamper are distinguished", t => {
  const root = tempRoot(t);
  assert.equal(verifyFreeze(root).state, "LOCAL_EVIDENCE_UNAVAILABLE");
  put(root, FREEZE.path, "{}");
  assert.throws(() => verifyFreeze(root), /SHA256 mismatch/);
  const actual = verifyFreeze(ROOT);
  if (existsSync(resolve(ROOT, FREEZE.path))) {
    assert.equal(actual.state, "PRESERVED_SOURCE_VERIFIED");
    assert.equal(actual.sha256, FREEZE.sha256);
    assert.equal(actual.renderingAcceptance, "NOT_EVALUATED");
  } else {
    assert.equal(actual.state, "LOCAL_EVIDENCE_UNAVAILABLE");
  }
  reject(p => p.freeze.sha256 = "0".repeat(64), /anchor changed/);
  reject(p => p.freeze.path = "docs/core-reset/prior-evidence.json", /anchor changed/);
});

test("structure validation is reusable but never authorizes a future stage or attests evidence", () => {
  const plan = readPlan();
  plan.mode = "FUTURE_CAMPAIGN_DECLARATION";
  plan.activeStage = "GEOMETRY_VISIBILITY";
  plan.stages[0].state = "COMPLETE";
  plan.stages[1].state = "ACTIVE";
  assert.equal(validatePlanStructure(plan), plan); // declaration only
  assert.throws(() => validateManifest(plan), /not a rendering campaign/);
});

test("history index binds snapshot and issue identities, refuses new qualification and checks actual artifact/sidecar bytes", t => {
  const [issues, prior] = readLedgers();
  const actual = validateHistoricalLedgers(issues, prior);
  assert.equal(actual.qualification, "NOT_REVALIDATED");
  assert.equal(actual.records, prior.records.length);
  let bad = structuredClone(prior);
  bad.records[0].currentQualification = "PASS";
  assert.throws(() => validateHistoricalLedgers(issues, bad), /cannot claim new/);
  bad = structuredClone(prior);
  bad.records[0].issueIds = ["QQ-999"];
  assert.throws(() => validateHistoricalLedgers(issues, bad), /unknown\/duplicate root issue/);
  bad = structuredClone(prior);
  bad.records[0].path = "../outside.json";
  assert.throws(() => validateHistoricalLedgers(issues, bad), /Unsafe/);
  bad = structuredClone(prior);
  bad.records.push(bad.records[0]);
  assert.throws(() => validateHistoricalLedgers(issues, bad), /duplicate prior receipt/);
  let badIssues = structuredClone(issues);
  badIssues.issues[0].status = "PASS";
  assert.throws(() => validateHistoricalLedgers(badIssues, prior), /new issue PASS/);
  badIssues = structuredClone(issues);
  badIssues.snapshotSha256 = "0".repeat(64);
  assert.throws(() => validateHistoricalLedgers(badIssues, prior), /wrong snapshot/);
  const root = tempRoot(t);
  for (const issue of issues.issues) for (const source of issue.sources) put(root, source.path);
  const unavailable = validateHistoricalLedgers(issues, prior, root);
  assert.equal(unavailable.verified, 0);
  assert.ok(unavailable.unverified.every(message => message.includes("LOCAL_EVIDENCE_UNAVAILABLE")));
  put(root, prior.records[0].path, "tamper");
  assert.throws(() => validateHistoricalLedgers(issues, prior, root), /Prior artifact SHA256\/bytes mismatch/);
  const sidecar = prior.records.find(record => record.sourceIdentity?.sourceReceipt);
  assert.ok(sidecar);
  const root2 = tempRoot(t);
  for (const issue of issues.issues) for (const source of issue.sources) put(root2, source.path);
  put(root2, sidecar.sourceIdentity.sourceReceipt, "tamper sidecar");
  assert.throws(() => validateHistoricalLedgers(issues, prior, root2), /Prior artifact SHA256\/bytes mismatch/);
});

test("core document limits, manifest authority and history-only context", () => {
  assert.equal(checkDocumentContent("AGENTS.md", "Current: docs/core-reset/plan.json\n").errors.length, 0);
  assert.match(checkDocumentContent("AGENTS.md", "No manifest.\n").errors.join(" "), /current Core Reset/);
  assert.match(checkDocumentContent("docs/PRODUCT.md", "x\n".repeat(DOC_LIMITS["docs/PRODUCT.md"][0] + 1)).errors.join(" "), /exceeds/);
  assert.match(checkDocumentContent("docs/ARCHITECTURE.md", "文".repeat(501)).errors.join(" "), /500 Unicode/);
  assert.match(checkDocumentContent("docs/VALIDATION.md", "follow docs/performance/README.md").errors.join(" "), /historical-only/);
  assert.equal(checkDocumentContent("docs/VALIDATION.md", "历史原件仅参考 docs/performance/README.md").errors.length, 0);
});

test("portable checkout can pass structural governance but explicitly cannot claim rendering evidence", t => {
  const root = tempRoot(t);
  const plan = readPlan();
  put(root, MANIFEST, JSON.stringify(plan));
  const files = new Set(["tools/test-node.mjs", "tools/gpu-oracle-locked.mjs", "tools/diagnostics/bench.mjs", "tools/diagnostics/short-bench.mjs",
    "examples/modules/hello-standard/index.html", "examples/blender-scenes/index.html", "examples/integrated/bistro-texture-compression/index.html"]);
  for (const stage of plan.stages) {
    for (const file of [...stage.owners, ...stage.productPaths]) files.add(file);
    for (const entry of stage.verification) {
      if (entry.kind === "CPU_POINT_TEST") for (const file of entry.files) files.add(file);
    }
  }
  for (const file of files) put(root, file);
  const oracleEntriesByFile = new Map();
  for (const stage of plan.stages) for (const entry of stage.verification) {
    if (entry.kind === "GPU_ORACLE") {
      const oracle = findOracle(entry.name);
      const list = oracleEntriesByFile.get(oracle.file) ?? [];
      list.push(oracle.entry);
      oracleEntriesByFile.set(oracle.file, list);
    }
  }
  for (const [file, entries] of oracleEntriesByFile) put(root, file, entries.join("\n"));
  for (const path of Object.keys(DOC_LIMITS)) put(root, path, "Current authority: docs/core-reset/plan.json\n");
  for (const file of plan.historical.migrationStubs) put(root, file, "---\nstate: history\n---\n");
  put(root, plan.historical.protectedOriginal);
  const [issues, prior] = readLedgers();
  for (const issue of issues.issues) for (const source of issue.sources) put(root, source.path);
  put(root, plan.historical.issues, JSON.stringify(issues));
  put(root, plan.historical.priorEvidence, JSON.stringify(prior));
  mkdirSync(resolve(root, plan.historical.archive), { recursive: true });
  const result = checkPreparation(root);
  assert.deepEqual(result.errors, []);
  assert.equal(result.state, "LOCAL_EVIDENCE_UNAVAILABLE");
  assert.ok(result.unverified.length);
  assert.equal(result.renderingAcceptance, "NOT_EVALUATED");
  // The check is safe for ordinary documentation CI on other checkouts.
  const output = [];
  t.mock.method(console, "log", (...parts) => output.push(parts.join(" ")));
  t.mock.method(console, "error", (...parts) => output.push(parts.join(" ")));
  assert.equal(main(["check"], root), 0);
  assert.ok(output.join("\n").includes("NOT_EVALUATED"));
});

test("only check/status/plan commands exist: plan prints declarations, not execution", t => {
  const logs = [];
  t.mock.method(console, "log", (...parts) => logs.push(parts.join(" ")));
  t.mock.method(console, "error", (...parts) => logs.push(parts.join(" ")));
  assert.equal(main(["run", "BASELINE"]), 2);
  assert.equal(main(["plan", "missing"]), 2);
  assert.equal(main(["check", "BASELINE"]), 2);
  assert.equal(main(["plan", "EXECUTION_TEMPORAL"]), 0);
  const text = logs.join("\n");
  assert.match(text, /No command is executed/);
  assert.match(text, /AUTHORIZATION REQUIRED/);
  assert.match(text, /FIXTURE REQUIRED/);
  assert.match(text, /NOT_EVALUATED/);
  assert.doesNotMatch(text, /rendering.*PASS/i);
});

test("ongoing product declarations retain authorization, C/P and evidence constraints without changing governance code", () => {
  // Synthetic declaration only; creates no authorization or actual receipt.
  const p=readPlan(), stage=p.stages[0];
  p.kind="core-architecture-reset"; p.mode="PRODUCT_EXECUTION";
  stage.state="ACTIVE"; stage.approved=true;
  stage.authorization={reference:"test fixture only",scope:"baseline",approvedAt:"2026-12-25T00:00:00Z"};
  p.authority.renderValidationAuthorized=true;
  assert.equal(validateExecutionPlan(p),p);
  const bad=structuredClone(p); delete bad.stages[0].authorization;
  assert.throws(()=>validateExecutionPlan(bad),/approval declaration/);
  const noEvidence=structuredClone(p); noEvidence.stages[0].physicalContracts[0].status="PASS";
  assert.throws(()=>validateExecutionPlan(noEvidence),/actual evidence/);
  const old=structuredClone(p); const prior=readLedgers()[1].records[0];
  old.stages[0].physicalContracts[0].status="PASS";
  old.stages[0].physicalContracts[0].evidence=[{path:prior.path,sha256:prior.sha256,head:FREEZE.head,dirtyHash:"0".repeat(64)}];
  assert.throws(()=>validateExecutionPlan(old),/historical or incomplete/);
  const removed=structuredClone(p); removed.stages[0].physicalContracts.pop();
  assert.throws(()=>validateExecutionPlan(removed),/mandatory original/);
  const unsafe=structuredClone(p); unsafe.authority.automaticGpuExecution=true;
  assert.throws(()=>validateExecutionPlan(unsafe),/Unauthorized policy/);
});

test("live governance mode remains valid without treating declaration as actual render acceptance",()=>{
  const result=checkCoreGovernance(ROOT);
  assert.deepEqual(result.errors,[]);
  assert.equal(result.renderingAcceptance,"NOT_EVALUATED");
});
