#!/usr/bin/env node
// Core Reset preparation ledger. This CLI never executes a listed command,
// modifies a manifest, launches GPU work, or attests a rendering result.
import { createHash } from "node:crypto";
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { dirname, isAbsolute, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { findOracle } from "./gpu-oracle/registry.mjs";

export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
export const MANIFEST = "docs/core-reset/plan.json";
export const STAGES = Object.freeze(["BASELINE", "GEOMETRY_VISIBILITY", "TRANSPORT", "EXECUTION_TEMPORAL", "INTEGRATION"]);
export const FREEZE = Object.freeze({
  path: ".local/validation/core-reset-preparation-2026-12-25T15-57-52-897Z/snapshot.json",
  sha256: "8e97a2fe4dc29ab3f5d942e39df88fd1659616c82cb899d768ae665ce3597052",
  head: "cbed51b0dbc2a70d2b577206519b96a085c5d9d8",
});
export const DOC_LIMITS = Object.freeze({
  "AGENTS.md": [80, 10 * 1024],
  "docs/PRODUCT.md": [90, 10 * 1024],
  "docs/ARCHITECTURE.md": [200, 25 * 1024],
  "docs/MASTER.md": [65, 8 * 1024],
  "docs/VALIDATION.md": [120, 14 * 1024],
});
const MAX_DOC_BYTES = 67 * 1024;
const INITIAL_INDEX_HASHES = Object.freeze({
  issues: "88e461c25d6546c9cfa139cb73ff48172c685a7dfc964ed56eb2a123a87f070d",
  priorEvidence: "ed649207e0b9b60fedb71a947267008c00dab0a368293bbf76e3c5a285581a26",
});
const MIGRATION = ["docs/design/eengine-universal-runbook.md", "docs/design/eengine-universal-rendering-2026-12-22.md"];
const OLD_PERFORMANCE = "docs/performance/README.md";
const AUTHORITIES = Object.freeze({
  renderValidationAuthorized: false,
  sourceImplementationAuthorized: false,
  automaticGpuExecution: false,
  automaticStageSignoff: false,
  historicalEvidenceIsAcceptance: false,
  preserveOtherOwners: true,
  allowWholeRepositoryTests: false,
  allowPublicAbiChange: false,
  allowPush: false,
});
const REQUIRED_CONSTRAINTS = Object.freeze([
  "No quality reduction, hidden scale or SSE relaxation, disabled contribution, stale or synthetic history, incomplete physical input or fabricated reference.",
  "Preserve exact source/geometry/material/light identity, bounded queues and overflow completion, true black versus unknown, actual same-frame demand and consumers.",
  "Only physical equations and supported domains may authorize approximation; disclose and pre-register error, fallback, stop rule and physical reference.",
  "No same-frame GPU-to-CPU-to-GPU control, no private submission, no duplicate ownership; GPU strictly serial after explicit authorization.",
  "Historical receipts including failed original C/P/X gates remain immutable; no reclassification, replacement or stage/whole-engine acceptance. Any boundary change requires separately approved decision.",
  "All new evidence must bind source, fixture, actual device, resolution, phase, products, and raw receipts. Same-quality net win uses real A/A noise and conservative confidence bound; no summed overlapping local wins.",
  "Correctness repair cost separated from optional algorithm effects; no reduction of physical quality in baseline or candidate. Independent product and ordinary whole-frame costs required.",
  "Only exact named tests, no globs/full repo test; no public ABI expansion or push."
]);
const EXPECTED_GATES = [
  [["B-C1", "B-C2", "B-C3"], ["B-X1"], "B-P1"],
  [["G-C1", "G-C2", "G-C3"], ["G-X1", "G-X2"], "G-P1"],
  [["T-C1", "T-C2", "T-C3", "T-C4"], ["T-X1", "T-X2", "T-X3"], "T-P1"],
  [["E-C1", "E-C2", "E-C3", "E-C4"], ["E-X1", "E-X2"], "E-P1"],
  [["I-C1", "I-C2", "I-C3"], ["I-X1"], "I-P1"],
];
const SCENE_PAGES = Object.freeze({
  "hello-standard": "examples/modules/hello-standard/index.html",
  classroom: "examples/blender-scenes/index.html",
  barcelona: "examples/blender-scenes/index.html",
  "lone-monk": "examples/blender-scenes/index.html",
  bistro: "examples/integrated/bistro-texture-compression/index.html",
});
const hash = bytes => createHash("sha256").update(bytes).digest("hex");
const requireThat = (condition, message) => { if (!condition) throw new Error(message); };
const nonEmpty = text => typeof text === "string" && !!text.trim();
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

function exactKeys(value, names, label) {
  requireThat(value && typeof value === "object" && !Array.isArray(value), label + ": expected object");
  requireThat(same(Object.keys(value).sort(), [...names].sort()), label + ": missing or unauthorized fields");
}

function textList(values, label) {
  requireThat(Array.isArray(values) && values.length > 0 && values.every(nonEmpty), label + ": expected nonempty list");
  requireThat(new Set(values).size === values.length, label + ": duplicate entry");
}

export function assertSafeRepoPath(path) {
  // Exact portable file names only. No shell syntax, glob, URI, drive,
  // traversal, alternative separators or paths rooted outside the repository.
  requireThat(typeof path === "string" && /^[A-Za-z0-9._/-]+$/.test(path) &&
    !isAbsolute(path) && path.split("/").every(part => part && part !== "." && part !== ".."),
    "Unsafe or non-exact repository path: " + String(path));
  return path;
}

function repoPath(root, path, directory = false) {
  assertSafeRepoPath(path);
  const base = realpathSync(root);
  const requested = resolve(base, path);
  requireThat(existsSync(requested), "Missing " + (directory ? "directory" : "file") + ": " + path);
  const physical = realpathSync(requested);
  const rel = relative(base, physical);
  requireThat(rel && !isAbsolute(rel) && !/^\.\.(?:[\\/]|$)/.test(rel), "Repository path escapes through link: " + path);
  requireThat(directory ? statSync(physical).isDirectory() : statSync(physical).isFile(), "Expected " + (directory ? "directory" : "file") + ": " + path);
  return physical;
}
export function repoFile(root, path) { return repoPath(root, path); }
function jsonFile(root, path) { return JSON.parse(readFileSync(repoFile(root, path), "utf8").replace(/^\uFEFF/, "")); }

function gate(item, id, status, label) {
  exactKeys(item, ["id", "status", "requirement", "evidence"], label);
  requireThat(item.id === id && nonEmpty(item.requirement), label + ": required gate missing or changed");
  requireThat(item.status === status, label + ": no C/P/X passage or signoff is allowed in preparation");
  requireThat(Array.isArray(item.evidence) && item.evidence.length === 0, label + ": preparation cannot promote any receipt, historical or otherwise");
}

function validateEntry(entry, root) {
  const base = ["id", "kind", "availability", "authorization"];
  requireThat(entry && /^[a-z0-9-]+$/.test(entry.id), "Invalid verification entry id");
  requireThat(entry.authorization === "STAGE_APPROVAL_REQUIRED", entry.id + ": verification requires product/stage authorization; no per-command prompt");
  requireThat(entry.availability === (entry.kind === "FIXTURE_REQUIRED" ? "NOT_IMPLEMENTED" : "EXISTS"), entry.id + ": availability cannot claim an executed result");
  switch (entry.kind) {
    case "CPU_POINT_TEST":
      exactKeys(entry, [...base, "files"], entry.id);
      textList(entry.files, entry.id + " test files");
      repoFile(root, "tools/test-node.mjs");
      for (const path of entry.files) {
        assertSafeRepoPath(path);
        requireThat(/^(?:engine\/tests\/(?:unit|contract)|tools\/tests)\/[A-Za-z0-9._-]+\.test\.mjs$/.test(path), entry.id + ": only exact named CPU point tests; no whole repository or glob");
        repoFile(root, path);
      }
      break;
    case "GPU_ORACLE": {
      exactKeys(entry, [...base, "name"], entry.id);
      requireThat(/^[a-z0-9-]+$/.test(entry.name), entry.id + ": invalid oracle selector");
      const oracle = findOracle(entry.name);
      requireThat(oracle && !oracle.negativeControl, entry.id + ": unknown or negative-only production oracle: " + entry.name);
      const source = readFileSync(repoFile(root, oracle.file), "utf8");
      requireThat(nonEmpty(oracle.entry) && source.includes(oracle.entry), entry.id + ": registered oracle entry missing from source");
      repoFile(root, "tools/gpu-oracle-locked.mjs");
      break;
    }
    case "NATURAL_PROBE": {
      exactKeys(entry, [...base, "scene", "event", "size", "scale", "frames", "scope"], entry.id);
      const hero = ["classroom", "barcelona", "lone-monk"].includes(entry.scene);
      requireThat((entry.scene === "hello-standard" && ["rings","core-baseline","core-gv","core-transport"].includes(entry.event)) || (hero && entry.event === "original-stop"), entry.id + ": no matching existing natural probe command");
      requireThat(entry.size === "1920x1080" && [1, 0.67].includes(entry.scale) &&
        Number.isInteger(entry.frames) && entry.frames >= 1 && entry.frames <= 48 &&
        [241, 378, 379, 390, 393, 396].includes(entry.scope), entry.id + ": invalid or reduced/unsupported probe input");
      if(["core-baseline","core-gv","core-transport"].includes(entry.event))requireThat(entry.frames===32,entry.id+": actual fixed Core Reset trajectory uses 32 frames");
      repoFile(root, SCENE_PAGES[entry.scene]);
      repoFile(root, "tools/diagnostics/bench.mjs");
      repoFile(root, "tools/diagnostics/short-bench.mjs");
      break;
    }
    case "FIXTURE_REQUIRED":
      exactKeys(entry, [...base, "requirement"], entry.id);
      requireThat(nonEmpty(entry.requirement), entry.id + ": missing fixture description");
      break;
    default:
      throw new Error(entry.id + ": unknown verification kind; no free-form or automated commands");
  }
}

export function commandFor(entry, stageId = "BASELINE") {
  requireThat(STAGES.includes(stageId), "Unknown stage for verification command");
  switch (entry.kind) {
    case "CPU_POINT_TEST": return ["node", "tools/test-node.mjs", "--strict", ...entry.files];
    case "GPU_ORACLE": return ["node", "tools/gpu-oracle-locked.mjs", entry.name, "--json"];
    case "NATURAL_PROBE": return ["node", "tools/diagnostics/bench.mjs", "quick",
      "--scene", entry.scene, "--pose", entry.scene === "hello-standard" ? "atrium" : "original",
      "--event", entry.event, "--size", entry.size, "--scale", String(entry.scale),
      "--frames", String(entry.frames), "--scope", String(entry.scope), ...(entry.event==="core-gv"?["--gv-product","1","--gv-local","1"]:[]), ...(entry.event==="core-transport"?["--timeout","300000"]:[]), "--card", "CORE-RESET-" + stageId];
    case "FIXTURE_REQUIRED": return null;
    default: throw new Error("Unknown verification entry kind");
  }
}

// Reusable, read-only declaration validation for the ordered five-product plan.
// It validates identities, structure, dependencies and exact named entry points.
// It deliberately does NOT certify execution, a PASS field, or user approval.
export function validatePlanStructure(plan, root = ROOT) {
  exactKeys(plan, ["schemaVersion", "kind", "mode", "activeStage", "authority", "freeze", "constraints", "historical", "stages"], "manifest");
  requireThat(plan.schemaVersion === 1 && nonEmpty(plan.kind) && nonEmpty(plan.mode), "Expected versioned Core Reset plan");
  exactKeys(plan.authority, Object.keys(AUTHORITIES), "authority");
  requireThat(Object.values(plan.authority).every(v => typeof v === "boolean"), "Authority declarations must be booleans; a declaration is not authorization");
  exactKeys(plan.freeze, ["path", "sha256", "head", "purpose"], "freeze");
  assertSafeRepoPath(plan.freeze.path);
  requireThat(/^[a-f0-9]{64}$/.test(plan.freeze.sha256) && /^[a-f0-9]{40}$/.test(plan.freeze.head) && nonEmpty(plan.freeze.purpose), "Invalid initial source preservation identity");
  textList(plan.constraints, "hard constraints");
  exactKeys(plan.historical, ["migrationStubs", "protectedOriginal", "archive", "issues", "priorEvidence", "disposition", "indexHashes"], "historical");
  textList(plan.historical.migrationStubs, "historical migration stubs");
  for (const path of [...plan.historical.migrationStubs, plan.historical.protectedOriginal, plan.historical.archive, plan.historical.issues, plan.historical.priorEvidence]) assertSafeRepoPath(path);
  requireThat(nonEmpty(plan.historical.disposition), "Historical disposition required");
  requireThat(Array.isArray(plan.stages) && same(plan.stages.map(s => s?.id), STAGES), "Expected exactly five unique ordered Core Reset stages");
  requireThat(STAGES.includes(plan.activeStage) || (plan.activeStage === null && plan.stages.every(s => s.state === "COMPLETE")), "Unknown active stage");
  const active = plan.stages.filter(s => ["PREPARATION_ONLY", "ACTIVE", "BLOCKED"].includes(s.state));
  if (plan.activeStage !== null) {
    const awaiting = plan.mode === "PRODUCT_EXECUTION" && active.length === 0 &&
      plan.stages.find(s => s.state === "AWAITING_APPROVAL")?.id === plan.activeStage;
    requireThat(awaiting || active.length === 1 && active[0].id === plan.activeStage, "Exactly one active stage declaration must match activeStage");
    const index = STAGES.indexOf(plan.activeStage);
    requireThat(plan.stages.slice(0, index).every(s => s.state === "COMPLETE") &&
      plan.stages.slice(index + 1).every(s => s.state === "AWAITING_APPROVAL"),
      "Stage declaration bypasses the ordered dependency DAG");
  }
  const entryIds = new Set(), gateIds = new Set();
  plan.stages.forEach((s, index) => {
    exactKeys(s, ["id", "state", "dependsOn", "approved", "product", "owners", "productPaths", "physicalContracts", "candidateAlgorithms", "performance", "verification", "natural", "acceptance", ...(Object.hasOwn(s, "authorization") ? ["authorization"] : [])], s.id);
    requireThat(nonEmpty(s.state) && typeof s.approved === "boolean", s.id + ": invalid stage declaration");
    requireThat(same(s.dependsOn, index === 0 ? [] : [STAGES[index - 1]]), s.id + ": DAG dependency absent, cyclic, forward or bypasses prior stage");
    requireThat(nonEmpty(s.product), s.id + ": one named production product required");
    for (const field of ["owners", "productPaths"]) {
      textList(s[field], s.id + " " + field);
      for (const path of s[field]) {
        requireThat(path.startsWith("engine/src/") || path.startsWith("tools/"), s.id + ": source/product path must point to actual implementation, never historical results");
        repoFile(root, path);
      }
    }
    for (const field of ["physicalContracts", "candidateAlgorithms"]) requireThat(Array.isArray(s[field]) && s[field].length, s.id + ": essential C gate or X candidate missing");
    for (const g of [...s.physicalContracts, ...s.candidateAlgorithms, s.performance]) {
      exactKeys(g, ["id", "status", "requirement", "evidence"], s.id + " gate");
      requireThat(/^[A-Z0-9-]+$/.test(g.id) && !gateIds.has(g.id) && nonEmpty(g.status) && nonEmpty(g.requirement) && Array.isArray(g.evidence), s.id + ": invalid or duplicate gate");
      gateIds.add(g.id);
    }
    requireThat(Array.isArray(s.verification) && s.verification.length > 0, s.id + ": no point verification entries");
    s.verification.forEach(entry => {
      validateEntry(entry, root);
      requireThat(!entryIds.has(entry.id), "Duplicate verification id: " + entry.id);
      entryIds.add(entry.id);
    });
    requireThat(s.verification.some(e => e.kind === "CPU_POINT_TEST"), s.id + ": missing executable point verification");
    textList(s.natural, s.id + " natural scenes");
    exactKeys(s.acceptance, ["state", "evidence"], s.id + " acceptance");
    requireThat(nonEmpty(s.acceptance.state) && Array.isArray(s.acceptance.evidence), s.id + ": invalid acceptance declaration");
  });
  for (const path of new Set(Object.values(SCENE_PAGES))) repoFile(root, path);
  return plan;
}

// Initial preparation contract only, not a permanent state machine. A separate
// user-approved future campaign changes the plan and enables its own actual
// source/receipt verification. It uses validatePlanStructure without treating
// the original preservation snapshot as that campaign's fresh source identity.
function checkImmutableContracts(plan) {
  for (const [name, value] of Object.entries(FREEZE)) requireThat(plan.freeze[name] === value, "Frozen source preservation anchor changed: " + name);
  requireThat(plan.freeze.purpose === "Preserve exact dirty source and owner work; not a production rendering or acceptance result.", "Source-preservation purpose must not imply rendering acceptance");
  requireThat(same(plan.constraints, REQUIRED_CONSTRAINTS), "Hard physical, approval, evidence and execution constraints cannot be removed or relaxed in preparation");
  requireThat(same(plan.historical.migrationStubs, MIGRATION) && plan.historical.protectedOriginal === OLD_PERFORMANCE &&
    plan.historical.archive === "docs/history/core-reset-2026-12-25" &&
    plan.historical.issues === "docs/core-reset/issues.json" && plan.historical.priorEvidence === "docs/core-reset/prior-evidence.json" &&
    plan.historical.disposition === "Historical references only. Retain original results and open/failed gates; never qualify this reset's acceptance.", "Historical paths and disposition must remain separate from current acceptance");
  requireThat(same(plan.historical.indexHashes, INITIAL_INDEX_HASHES), "Original source/evidence indexes are immutable");
}
export function validateManifest(plan, root = ROOT) {
  validatePlanStructure(plan, root);
  requireThat(plan.kind === "core-architecture-reset-preparation" && plan.mode === "PREPARATION_ONLY",
    "Expected current Core Reset preparation contract, not a rendering campaign");
  for (const [name, value] of Object.entries(AUTHORITIES)) requireThat(plan.authority[name] === value, "Unauthorized policy change: " + name);
  checkImmutableContracts(plan);
  const active = plan.stages.filter(s => s.state === "PREPARATION_ONLY");
  requireThat(active.length === 1 && active[0].id === plan.activeStage && plan.activeStage === "BASELINE",
    "Exactly one active preparation stage, BASELINE; later stages need separate approval");
  plan.stages.forEach((s, index) => {
    requireThat(s.state === (index === 0 ? "PREPARATION_ONLY" : "AWAITING_APPROVAL") && s.approved === false && !Object.hasOwn(s, "authorization"),
      s.id + ": rendering/implementation/closure is not authorized; no fresh C/P acceptance evidence");
    const [c, x, p] = EXPECTED_GATES[index];
    requireThat(same(s.physicalContracts.map(g => g.id), c), s.id + ": missing, duplicate or changed essential C gate");
    requireThat(same(s.candidateAlgorithms.map(g => g.id), x), s.id + ": missing, duplicate or changed X candidate");
    s.physicalContracts.forEach((g, i) => gate(g, c[i], "NOT_RUN", s.id + "/" + c[i]));
    s.candidateAlgorithms.forEach((g, i) => gate(g, x[i], "NOT_RUN", s.id + "/" + x[i]));
    gate(s.performance, p, "NOT_MEASURED", s.id + "/" + p);
    requireThat(s.verification.some(e => e.kind === "FIXTURE_REQUIRED"), s.id + ": preparation must identify explicitly not-yet-implemented acceptance fixture");
    requireThat(s.acceptance.state === "NOT_EVALUATED" && s.acceptance.evidence.length === 0,
      s.id + ": source preparation and historical receipts are not rendering acceptance");
  });
  return plan;
}

// Ongoing governance verifies declarations and the existence/identity of cited
// receipts, not their physical result or the authenticity of user approval.
// A human/agent must still evaluate actual C/P/X and obtain the stated approval.
export function validateExecutionPlan(plan, root = ROOT) {
  validatePlanStructure(plan, root);
  requireThat(plan.kind === "core-architecture-reset" && plan.mode === "PRODUCT_EXECUTION", "Unknown governance lifecycle");
  checkImmutableContracts(plan);
  for (const [name, value] of Object.entries(AUTHORITIES)) {
    if (!["renderValidationAuthorized", "sourceImplementationAuthorized"].includes(name))
      requireThat(plan.authority[name] === value, "Unauthorized policy change: " + name);
  }
  const active = plan.stages.find(s => ["ACTIVE","BLOCKED"].includes(s.state));
  if (!active) requireThat(!plan.authority.renderValidationAuthorized && !plan.authority.sourceImplementationAuthorized, "No executing product has been declared");
  const prior = jsonFile(root, plan.historical.priorEvidence);
  const historicalPaths = new Set(prior.records.flatMap(r => [r.path, r.sourceIdentity?.sourceReceipt]).filter(Boolean));
  historicalPaths.add(FREEZE.path);
  for (const [index,s] of plan.stages.entries()) {
    const approved = ["ACTIVE","BLOCKED","COMPLETE"].includes(s.state);
    requireThat(approved || s.state === "AWAITING_APPROVAL", s.id + ": invalid product execution state");
    requireThat(s.approved === approved && (approved === Object.hasOwn(s, "authorization")), s.id + ": approval declaration missing or unauthorized");
    if (approved) {
      exactKeys(s.authorization, ["reference","scope","approvedAt"], s.id + " authorization");
      requireThat(nonEmpty(s.authorization.reference) && nonEmpty(s.authorization.scope) && Number.isFinite(Date.parse(s.authorization.approvedAt)), s.id + ": approval record incomplete");
    }
    const [c,,p]=EXPECTED_GATES[index];
    requireThat(c.every(id => s.physicalContracts.some(g => g.id===id)) && s.performance.id===p, s.id + ": mandatory original C/P gate removed");
    function receipts(items,label) {
      for (const r of items) {
        exactKeys(r, ["path","sha256","head","dirtyHash"], label + " receipt identity");
        assertSafeRepoPath(r.path);
        requireThat(r.path.startsWith(".local/validation/") && !historicalPaths.has(r.path) && /^[a-f0-9]{64}$/.test(r.sha256) &&
          /^[a-f0-9]{40}$/.test(r.head) && /^[a-f0-9]{64}$/.test(r.dirtyHash), label + ": historical or incomplete current receipt");
      }
    }
    function checkGate(g, allowed, initial) {
      requireThat(allowed.includes(g.status), g.id + ": unknown status");
      if (!approved) requireThat(g.status===initial && !g.evidence.length, g.id + ": unapproved product cannot claim evidence");
      if (["PASS","MEASURED","ACCEPTED","REJECTED","NOT_APPLICABLE"].includes(g.status)) requireThat(g.evidence.length>0,g.id + ": terminal declaration requires actual evidence");
      receipts(g.evidence,g.id);
    }
    for (const g of s.physicalContracts) checkGate(g, ["NOT_RUN","PASS","FAIL","UNCOVERED","BLOCKED"], "NOT_RUN");
    for (const g of s.candidateAlgorithms) checkGate(g, ["NOT_RUN","ACCEPTED","REJECTED","NOT_APPLICABLE","UNCOVERED","BLOCKED"], "NOT_RUN");
    checkGate(s.performance, ["NOT_MEASURED","MEASURED","PASS","FAIL","UNCOVERED","BLOCKED"], "NOT_MEASURED");
    if (s.state === "COMPLETE") {
      requireThat(s.physicalContracts.every(g=>g.status==="PASS") &&
        s.performance.status === (index===0?"MEASURED":"PASS") &&
        s.candidateAlgorithms.every(g=>["ACCEPTED","REJECTED","NOT_APPLICABLE"].includes(g.status)) &&
        s.acceptance.state==="SIGNED" && s.acceptance.evidence.length>0, s.id + ": cannot declare completion without all mandatory product contracts and final receipt");
    } else requireThat(s.acceptance.state==="NOT_EVALUATED" && s.acceptance.evidence.length===0,s.id + ": premature signoff declaration");
    receipts(s.acceptance.evidence,s.id + " final");
  }
  return plan;
}

export function verifyFreeze(root = ROOT) {
  if (!existsSync(resolve(root, FREEZE.path))) return { state: "LOCAL_EVIDENCE_UNAVAILABLE", reason: "Local freeze snapshot absent (for example, a portable checkout). No source-freeze or render acceptance claim." };
  const bytes = readFileSync(repoFile(root, FREEZE.path));
  requireThat(hash(bytes) === FREEZE.sha256, "Frozen snapshot SHA256 mismatch; do not overwrite or regenerate");
  const data = JSON.parse(bytes.toString("utf8"));
  requireThat(data.schemaVersion === 1 && data.kind === "source-preservation-not-render-acceptance" && data.head === FREEZE.head &&
    data.sourceIdentity?.head === FREEZE.head && /^[a-f0-9]{64}$/.test(data.sourceIdentity?.dirtyHash) && data.lock?.locked === false,
    "Freeze snapshot has invalid source or lock identity");
  const dir = FREEZE.path.slice(0, FREEZE.path.lastIndexOf("/"));
  for (const name of ["trackedPatch", "stagedPatch", "status"]) {
    const item = data[name];
    requireThat(item && /^[A-Za-z0-9._-]+$/.test(item.name) && ![".", ".."].includes(item.name) &&
      /^[a-f0-9]{64}$/.test(item.sha256), "Invalid frozen companion artifact: " + name);
    const path = dir + "/" + item.name;
    if (!existsSync(resolve(root, path))) return { state: "LOCAL_EVIDENCE_UNAVAILABLE", reason: "Frozen companion artifact missing: " + path };
    const raw = readFileSync(repoFile(root, path));
    requireThat(hash(raw) === item.sha256 && (item.bytes === undefined || item.bytes === raw.length), "Frozen companion artifact integrity mismatch: " + path);
  }
  // The recorded dirty state is intentional. Do not compare against the live
  // working tree: other owner's changes and later governance edits may exist.
  return { state: "PRESERVED_SOURCE_VERIFIED", head: data.head, dirty: data.sourceIdentity.dirty, path: FREEZE.path,
    sha256: FREEZE.sha256, renderingAcceptance: "NOT_EVALUATED" };
}

export function checkDocumentContent(path, text) {
  const [maxLines, maxBytes] = DOC_LIMITS[path] ?? [];
  requireThat(maxLines, "Not a core document: " + path);
  const lines = text.replace(/\r\n/g, "\n").replace(/\n$/, "").split("\n");
  const bytes = Buffer.byteLength(text, "utf8");
  const errors = [];
  if (lines.length > maxLines || bytes > maxBytes) errors.push(path + ": exceeds " + maxLines + " lines/" + maxBytes + " bytes (" + lines.length + "/" + bytes + ")");
  if (lines.some(line => Array.from(line).length > 500)) errors.push(path + ": ordinary text line exceeds 500 Unicode characters");
  if (["AGENTS.md", "docs/MASTER.md"].includes(path) && !text.includes("core-reset/plan.json")) errors.push(path + ": must identify the current Core Reset manifest");
  for (const line of lines) {
    if ([...MIGRATION, OLD_PERFORMANCE].some(file => line.includes(file) || line.includes(file.replace(/^docs\//, ""))) &&
      !/(?:历史|归档|旧|原件|不再|不得|history|historical|archive|legacy)/i.test(line)) {
      errors.push(path + ": obsolete design/ledger referenced without historical-only context");
      break;
    }
  }
  return { errors, bytes };
}

// Prior artifact checks verify the indexed local receipt bytes, not the
// historical renderer verdict. No external raw artifact or new run is inferred.
export function validateHistoricalLedgers(issues, prior, root = ROOT, freeze = FREEZE, requireCurrentIssuePaths = true) {
  const unverified = [];
  const verified = new Set();
  const checked = new Map();
  const issueIds = new Set();
  const recordIds = new Set();
  function anchor(ledger, kind, qualification) {
    requireThat(ledger && ledger.schemaVersion === 1 && ledger.kind === kind &&
      ledger.qualification === qualification && ledger.head === freeze.head &&
      ledger.snapshot === freeze.path && ledger.snapshotSha256 === freeze.sha256,
      kind + ": wrong snapshot/head/qualification");
  }
  function artifact(path, sha256, bytes) {
    assertSafeRepoPath(path);
    requireThat(path.startsWith(".local/validation/") && /^[a-f0-9]{64}$/.test(sha256) &&
      (bytes === undefined || Number.isSafeInteger(bytes) && bytes >= 0), "Invalid prior relative artifact identity: " + path);
    if (checked.has(path)) {
      const previous = checked.get(path);
      requireThat(previous.sha256 === sha256 && (bytes === undefined || previous.bytes === undefined || previous.bytes === bytes), "Conflicting prior artifact claims: " + path);
      if (bytes !== undefined && previous.bytes === undefined) {
        if (existsSync(resolve(root, path))) requireThat(statSync(repoFile(root, path)).size === bytes, "Prior artifact bytes mismatch: " + path);
        checked.set(path, { sha256, bytes });
      }
      return;
    }
    checked.set(path, { sha256, bytes });
    if (!existsSync(resolve(root, path))) {
      unverified.push("Prior evidence LOCAL_EVIDENCE_UNAVAILABLE: " + path);
      return;
    }
    const raw = readFileSync(repoFile(root, path));
    requireThat(hash(raw) === sha256 && (bytes === undefined || raw.length === bytes), "Prior artifact SHA256/bytes mismatch: " + path);
    verified.add(path);
  }
  anchor(issues, "CORE_RESET_ISSUE_REGISTER", "SOURCE_AUDIT_AND_PRIOR_RECEIPTS_ONLY");
  anchor(prior, "CORE_RESET_PRIOR_EVIDENCE", "NOT_REVALIDATED");
  requireThat(Array.isArray(issues.issues) && issues.issues.length > 0, "Issue register missing root issues");
  for (const issue of issues.issues) {
    requireThat(issue && /^[A-Z]{2}-[0-9]{3}$/.test(issue.id) && !issueIds.has(issue.id), "Invalid/duplicate root issue id: " + issue?.id);
    issueIds.add(issue.id);
    requireThat(STAGES.includes(issue.product) && ["OPEN", "REJECTED_CANDIDATE"].includes(issue.status), issue.id + ": invalid product or new issue PASS");
    requireThat(Array.isArray(issue.sources) && issue.sources.length > 0, issue.id + ": missing source paths");
    for (const source of issue.sources) {
      requireThat(nonEmpty(source?.path) && (source.path.startsWith("engine/src/") || source.path.startsWith("tools/")), issue.id + ": invalid issue source path");
      assertSafeRepoPath(source.path);
      if (requireCurrentIssuePaths) repoFile(root, source.path);
    }
  }
  requireThat(Array.isArray(prior.records) && prior.records.length > 0, "Prior evidence register missing original receipts");
  for (const record of prior.records) {
    requireThat(record && /^[A-Z0-9-]+$/.test(record.id) && !recordIds.has(record.id), "Invalid/duplicate prior receipt id: " + record?.id);
    recordIds.add(record.id);
    requireThat(record.currentQualification === "NOT_REVALIDATED" && nonEmpty(record.result) && Object.hasOwn(record, "originalStatus") && nonEmpty(record.scope),
      record.id + ": prior result cannot claim new C/P/whole-renderer qualification");
    const sourceFreezeOnly = record.result === "SOURCE_FREEZE_ONLY" && record.path === freeze.path && record.sha256 === freeze.sha256;
    requireThat(Array.isArray(record.issueIds) && (record.issueIds.length > 0 || sourceFreezeOnly) &&
      new Set(record.issueIds).size === record.issueIds.length && record.issueIds.every(id => issueIds.has(id)), record.id + ": unknown/duplicate root issue reference");
    requireThat(Number.isSafeInteger(record.bytes) && record.bytes >= 0, record.id + ": missing original byte count");
    artifact(record.path, record.sha256, record.bytes);
    const source = record.sourceIdentity;
    requireThat(source && (/^[a-f0-9]{40}$/.test(source.head) || nonEmpty(source.qualification)) &&
      (source.head === undefined || /^[a-f0-9]{40}$/.test(source.head)) &&
      (source.dirtyHash === undefined || /^[a-f0-9]{64}$/.test(source.dirtyHash)) &&
      (source.snapshotSha256 === undefined || /^[a-f0-9]{64}$/.test(source.snapshotSha256)),
      record.id + ": invalid original source identity or missing explicit qualification gap");
    if (source.sourceReceipt !== undefined || source.sourceReceiptSha256 !== undefined)
      artifact(source.sourceReceipt, source.sourceReceiptSha256, source.sourceReceiptBytes);
  }
  return { issues: issueIds.size, records: recordIds.size, verified: verified.size, unverified, qualification: "NOT_REVALIDATED" };
}

export function checkPreparation(root = ROOT) { return checkCoreGovernance(root, true); }
export function checkCoreGovernance(root = ROOT, preparationOnly = false) {
  const errors = [], unverified = [];
  const collect = (label, check) => { try { return check(); } catch (error) { errors.push(label + ": " + error.message); return null; } };
  const plan = collect("manifest", () => {
    const raw = jsonFile(root, MANIFEST);
    return preparationOnly || raw.mode === "PREPARATION_ONLY" ? validateManifest(raw,root) : validateExecutionPlan(raw,root);
  });
  const freeze = collect("source freeze", () => verifyFreeze(root));
  if (freeze?.state === "LOCAL_EVIDENCE_UNAVAILABLE") unverified.push(freeze.reason);
  let bytes = 0;
  for (const path of Object.keys(DOC_LIMITS)) {
    const result = collect("core document", () => checkDocumentContent(path, readFileSync(repoFile(root, path), "utf8")));
    if (result) { errors.push(...result.errors); bytes += result.bytes; }
  }
  if (bytes > MAX_DOC_BYTES) errors.push("Five core documents exceed aggregate 67 KiB");
  for (const path of MIGRATION) collect("history", () => {
    const s = readFileSync(repoFile(root, path), "utf8");
    const header = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(s);
    requireThat(header && /^state:\s*history\s*$/m.test(header[1]), "Old design must be a history migration entry: " + path);
  });
  collect("historical original", () => repoFile(root, OLD_PERFORMANCE));
  collect("history archive", () => repoPath(root, "docs/history/core-reset-2026-12-25", true));
  const prior = collect("historical ledgers", () => {
    const issues=jsonFile(root,"docs/core-reset/issues.json"), prior=jsonFile(root,"docs/core-reset/prior-evidence.json");
    requireThat(hash(JSON.stringify(issues))===INITIAL_INDEX_HASHES.issues && hash(JSON.stringify(prior))===INITIAL_INDEX_HASHES.priorEvidence, "Original source/evidence indexes changed; add current receipts separately, never erase old RED");
    if (plan) for(const issue of issues.issues) {
      const gates = plan.stages.find(s=>s.id===issue.product)?.physicalContracts.map(g=>g.id) ?? [];
      textList(issue.acceptanceContracts,issue.id+" product C contracts");
      requireThat(issue.acceptanceContracts.every(id=>gates.includes(id)),issue.id+": root issue is not carried by a product C contract");
    }
    return validateHistoricalLedgers(issues,prior,root,plan?.freeze ?? FREEZE,plan?.mode!=="PRODUCT_EXECUTION");
  });
  if (plan?.mode === "PRODUCT_EXECUTION") {
    const verified = new Map();
    for (const stage of plan.stages) for (const group of [...stage.physicalContracts,...stage.candidateAlgorithms,stage.performance,stage.acceptance]) {
      for (const receipt of group.evidence) collect("declared current evidence",()=>{
        if (verified.has(receipt.path)) {
          requireThat(verified.get(receipt.path)===receipt.sha256,"Conflicting current receipt identities");
          return;
        }
        verified.set(receipt.path,receipt.sha256);
        if (!existsSync(resolve(root,receipt.path))) { unverified.push("Current receipt LOCAL_EVIDENCE_UNAVAILABLE: "+receipt.path); return; }
        requireThat(hash(readFileSync(repoFile(root,receipt.path)))===receipt.sha256,"Current receipt SHA256 mismatch: "+receipt.path);
      });
    }
  }
  if (prior) unverified.push(...prior.unverified);
  return { state: errors.length ? "GOVERNANCE_INVALID" : unverified.length ? "LOCAL_EVIDENCE_UNAVAILABLE" : plan?.mode === "PRODUCT_EXECUTION" ? "DECLARATIONS_CHECKED" : "PREPARATION_READY",
    renderingAcceptance: "NOT_EVALUATED", plan, freeze, prior, errors, unverified, coreDocumentBytes: bytes };
}

function printReport(result) {
  console.log(result.state + " — governance checks only; rendering acceptance: NOT_EVALUATED.");
  console.log("Frozen source: " + (result.freeze?.state ?? "INVALID"));
  if (result.prior) console.log("Prior evidence: " + result.prior.records + " receipt records / " + result.prior.verified + " locally hash-verified artifacts incl. sidecars; NOT_REVALIDATED.");
  console.log("Core documents: " + result.coreDocumentBytes + " bytes (cap " + MAX_DOC_BYTES + ").");
  for (const reason of result.errors) console.error("ERROR: " + reason);
  for (const reason of result.unverified) console.error("UNVERIFIED: " + reason);
}

export function main(args = process.argv.slice(2), root = ROOT) {
  const [action, stageId] = args;
  if (!["check", "status", "plan"].includes(action) || args.length > 2 || (action !== "plan" && args.length !== 1) ||
    (action === "plan" && stageId !== undefined && !STAGES.includes(stageId))) {
    console.error("Usage: node tools/core-reset.mjs check|status|plan [stage]");
    return 2;
  }
  if (action === "check" || action === "status") {
    const result = checkCoreGovernance(root);
    printReport(result);
    if (action === "status" && result.plan) {
      console.log("Active: " + (result.plan.activeStage ?? "none") + " [" + result.plan.mode + "]; declaration only");
      for (const stage of result.plan.stages) console.log(stage.id + ": " + stage.state + "; declared " + stage.acceptance.state + "; actual rendering NOT EVALUATED by CLI");
    }
    return result.errors.length ? 1 : 0; // Portable structural check; missing local evidence is never rendering acceptance.
  }
  const raw = jsonFile(root, MANIFEST);
  const plan = raw.mode === "PREPARATION_ONLY" ? validateManifest(raw,root) : validateExecutionPlan(raw,root);
  console.log("READ-ONLY PLAN; one explicit product/stage approval authorizes necessary in-scope verification (no per-command prompt). " + (plan.mode==="PREPARATION_ONLY"?"This preparation has no such approval. ":"Approval declarations are not independently authenticated. ") + "No command is executed. Render acceptance: NOT_EVALUATED.");
  for (const stage of plan.stages.filter(item => stageId === undefined || item.id === stageId)) {
    console.log("\n" + stage.id + " [" + stage.state + "] deps=" + (stage.dependsOn.join(",") || "none"));
    console.log("Product: " + stage.product);
    console.log("Owners: " + stage.owners.join(", "));
    console.log("Product paths: " + stage.productPaths.join(", "));
    for (const g of stage.physicalContracts) console.log("C " + g.id + ": " + g.requirement);
    for (const g of stage.candidateAlgorithms) console.log("X " + g.id + ": " + g.requirement);
    console.log("P " + stage.performance.id + ": " + stage.performance.requirement);
    for (const item of stage.verification) {
      const argv = commandFor(item, stage.id);
      console.log("  " + item.id + " [STAGE AUTHORIZATION REQUIRED]: " + (argv ? argv.join(" ") : "FIXTURE REQUIRED — " + item.requirement));
    }
    console.log("Natural scenes: " + stage.natural.join(" | "));
  }
  console.log("\nHistory only: " + plan.historical.priorEvidence + "; old RED and original gates preserved. This CLI never authorizes implementation, validation or stage closure.");
  return 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { process.exitCode = main(); }
  catch (error) { console.error("GOVERNANCE_INVALID: " + error.message); process.exitCode = 1; }
}
