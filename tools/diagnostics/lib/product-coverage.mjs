import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { evidenceReference, expectedResultIds, readEvidence, RECEIPT_PROTOCOL, selectPoses, summarize, treeContentHash } from "./evidence-set.mjs";
import { gate as parityGate } from "../parity.mjs";
import { combine, DECISION_PROTOCOL, evaluateMetrics, exitCodeFor, STATES } from "../verdict.mjs";

const read = (file) => JSON.parse(readFileSync(file, "utf8"));
const dynamics = read(new URL("../dynamic-coverage.json", import.meta.url));
export const COVERAGE_PROTOCOL = "eengine-product-coverage-v1";
export const EVIDENCE_PROTOCOL = "eengine-product-evidence-v1";
export const PARITY_EVIDENCE_PROTOCOL = "eengine-diagnostics-parity-evidence-v1";

export function productRegistry(root, map) {
  if (map.protocol !== "eengine-diagnostics-source-map-v3") throw new Error("unsupported source map");
  const registry = new Map();
  for (const id of map.productCases) {
    const directory = resolve(root, "validation/labs/proving-ground", id);
    const definition = read(resolve(directory, "pg.case.json"));
    const thresholds = read(resolve(directory, definition.thresholds));
    const { domain, probe, runner } = definition.coverage;
    if (id !== definition.id || registry.has(domain) || !definition.poses.some((pose) => pose.id === probe) ||
        thresholds.policy?.protocol !== "eengine-check-policy-v1" || thresholds.policy.domain !== domain ||
        thresholds.policy.thresholds !== "raw" || thresholds.policy.missing !== "block" ||
        !["run", "parity"].includes(runner) || !(runner === "run" ? thresholds.metrics : thresholds.parity)) throw new Error("invalid product case: " + id);
    registry.set(domain, { id, domain, probe, runner, definition, thresholds });
  }
  return registry;
}

export function productPlan(root, map, selection = null, matrix = dynamics) {
  if (matrix.protocol !== "eengine-dynamic-coverage-v2" || !matrix.requiredCapabilities?.length || !matrix.requiredScenes?.length) {
    throw new Error("invalid coverage contract");
  }
  const registry = productRegistry(root, map);
  const requested = new Set();
  const gaps = [...(selection?.uncovered ?? [])];
  const all = () => { for (const domain of registry.keys()) requested.add(domain); };
  if (!selection) all();
  for (const [file, rules] of Object.entries(selection?.byFile ?? {})) {
    for (const rule of rules) {
      for (const domain of map.productDomains[rule] ?? []) {
        if (domain === "*") all();
        else requested.add(domain);
      }
      if (rule.endsWith("-fallback")) gaps.push(file);
    }
    if (rules.includes("proving-ground")) {
      const caseId = file.split("/")[3];
      const hit = [...registry.values()].find((item) => item.id === caseId);
      if (hit) requested.add(hit.domain);
      else if (map.tiers.full.cases.includes(caseId)) all();
      else gaps.push(file);
    }
  }
  const events = new Set();
  const required = new Set();
  if (requested.size) {
    requested.add("integrated");
    required.add("scene:hello-standard");
    required.add("scene:full-stack");
    for (const capability of matrix.requiredCapabilities) required.add("capability:" + capability);
  }
  if (!selection) {
    for (const id of map.tiers.full.cases) {
      const definition = read(resolve(root, "validation/labs/proving-ground", id, "pg.case.json"));
      for (const pose of definition.poses) required.add("case:" + id + "/" + pose.id);
    }
    for (const event of Object.values(matrix.requiredEvents).flat()) events.add(event);
    for (const scene of matrix.requiredScenes) required.add("scene:" + scene);
  }
  const probes = [];
  for (const domain of requested) {
    const item = registry.get(domain);
    if (!item || !Array.isArray(matrix.domainEvents[domain])) throw new Error("unregistered domain: " + domain);
    const { id, runner, probe, definition } = item;
    const poses = selection ? [probe] : definition.poses.map((pose) => pose.id);
    probes.push({ id, runner, poses });
    for (const pose of poses) required.add("case:" + id + "/" + pose);
    for (const event of matrix.domainEvents[domain]) events.add(event);
  }
  for (const event of events) {
    if (matrix.rows.filter((row) => row.event === event).length !== 1) throw new Error("unregistered event: " + event);
    required.add("event:" + event);
  }
  return { protocol: COVERAGE_PROTOCOL, probes, required: [...required].sort(), review: [...new Set(gaps)].sort() };
}

function issue(id, status, reason) {
  return { id, status, reason };
}

function decision(issues) {
  return { protocol: DECISION_PROTOCOL, status: issues.length ? combine(issues.map(row => row.status)) : "PASS", issues };
}

function parseOriginal(root, reference, state) {
  const entry = readEvidence(root, reference, state.files);
  if (!state.documents.has(entry.file)) state.documents.set(entry.file, JSON.parse(entry.bytes.toString("utf8")));
  return state.documents.get(entry.file);
}

function validateOriginalReceipt(root, original, caseId, identity, state) {
  const receipt = original.receipt;
  if (receipt?.protocol !== RECEIPT_PROTOCOL || receipt.head !== identity.head || receipt.dirtyHash !== identity.dirtyHash) {
    throw new Error("INVALID: original receipt protocol or source identity mismatch");
  }
  if (!/^[a-z0-9-]+$/.test(caseId ?? "")) throw new Error("INVALID: original case identity missing");
  const caseFile = resolve(root, "validation/labs/proving-ground", caseId, "pg.case.json");
  const definition = read(caseFile);
  if (definition.id !== caseId || receipt.args?.caseId !== caseId) throw new Error("INVALID: original case identity mismatch");
  if (!Array.isArray(receipt.args.poses)) throw new Error("INVALID: original has no requested pose set");
  const thresholdFile = resolve(root, "validation/labs/proving-ground", caseId, definition.thresholds ?? "thresholds.json");
  state.toolsHash ??= treeContentHash(root, ["tools/diagnostics"]).hash;
  if (receipt.case !== evidenceReference(root, caseFile).sha256 ||
      receipt.thresholds !== evidenceReference(root, thresholdFile).sha256 ||
      receipt.sourceMap !== evidenceReference(root, resolve(root, "tools/diagnostics/source-map.json")).sha256 ||
      receipt.tools !== state.toolsHash) throw new Error("INVALID: original input, threshold or tool identity mismatch");
  const poses = selectPoses(definition, { poses: receipt.args.poses });
  return { definition, thresholds: read(thresholdFile), poses };
}

function replayOriginal(root, reference, identity, state) {
  const cacheKey = JSON.stringify(reference);
  if (state.replays.has(cacheKey)) return state.replays.get(cacheKey);
  const original = parseOriginal(root, reference, state);
  const caseId = original.case?.id ?? original.caseId;
  const { definition, thresholds, poses } = validateOriginalReceipt(root, original, caseId, identity, state);
  const issues = [];
  let rows;
  let aggregate;
  if (original.protocol === PARITY_EVIDENCE_PROTOCOL) {
    if (original.scene !== caseId || original.producer !== "tools/diagnostics/compare-renderers.mjs" || original.consumer !== "tools/diagnostics/parity.mjs") {
      throw new Error("INVALID: original scene/producer/consumer identity mismatch");
    }
    if (!thresholds.parity || !original.metrics || !original.report) throw new Error("INVALID: missing parity metrics or original report");
    if (!original.inputs?.summary || !original.inputs.metrics || !original.inputs.report) throw new Error("UNCOVERED: missing original summary/metrics/report locators");
    const measured = parseOriginal(root, original.inputs.metrics, state);
    const recorded = parseOriginal(root, original.inputs.report, state);
    const summary = parseOriginal(root, original.inputs.summary, state);
    if (!isDeepStrictEqual(summary.receipt, original.receipt) || !isDeepStrictEqual(summary.requested, original.receipt.args.poses) ||
        !isDeepStrictEqual(summary.contexts ?? [], original.contexts ?? []) ||
        !isDeepStrictEqual(measured, original.metrics) || !isDeepStrictEqual(recorded, original.report)) {
      throw new Error("INVALID: embedded parity data disagrees with original summary/metrics/report");
    }
    const expected = poses.map(pose => pose.id);
    if (!isDeepStrictEqual(original.metrics.requested, expected)) throw new Error("INVALID: original parity request mismatch");
    if (original.options?.minSeedCount != null && original.options.minSeedCount < (thresholds.parity.minSeedCount ?? 8)) {
      throw new Error("INVALID: original parity options weaken the registered seed requirement");
    }
    const report = parityGate(measured, thresholds.parity, original.scorecard ?? null, { ...original.options, expected });
    if (!isDeepStrictEqual(report, original.report)) {
      issues.push({ ...issue("original-report", report.raw.status === "FAIL" || original.report.raw?.status === "FAIL" ? "FAIL" : "INVALID", "original parity verdict disagrees with recomputed metrics"),
        recordedRaw: original.report.raw, recomputedRaw: report.raw });
    }
    aggregate = { raw: report.raw, decision: report.decision };
    rows = report.poses;
  } else if (original.protocol === "eengine-diagnostics-ledger-v1") {
    const expected = poses.flatMap(expectedResultIds);
    rows = (original.poses ?? []).map(pose => {
      const malformedMetric = Object.keys(thresholds.metrics ?? {}).some(key => {
        const [detector, metric] = key.split(".");
        const value = pose.metrics?.[detector]?.[metric];
        return pose.metrics?.[detector] !== undefined && value !== undefined && (typeof value !== "number" || !Number.isFinite(value));
      });
      const evaluated = pose.invalidReasons?.length || malformedMetric ? { status: "INVALID", checks: [] } : evaluateMetrics(pose.metrics ?? {}, thresholds);
      if (!isDeepStrictEqual(evaluated, pose.verdict)) {
        issues.push(issue(pose.id, evaluated.status === "FAIL" ? "FAIL" : "INVALID", "original verdict disagrees with recomputed metrics"));
      }
      return { id: pose.id, status: evaluated.status };
    });
    aggregate = summarize(rows, expected);
    if (!isDeepStrictEqual(original.evidence, aggregate) || original.verdict !== aggregate.raw.status) {
      issues.push(issue("original-set", aggregate.raw.status === "FAIL" || original.verdict === "FAIL" ? "FAIL" : "INVALID", "original requested frame set or aggregate was changed"));
    }
    // Legacy raw-only ledgers stay PENDING. Replaying thresholds does not invent missing product evidence.
  } else {
    throw new Error("UNCOVERED: unsupported original receipt protocol");
  }
  for (const attachment of original.attachments ?? []) readEvidence(root, attachment, state.files);
  const result = { original, caseId, definition, poses, rows, aggregate, issues };
  state.replays.set(cacheKey, result);
  return result;
}

function coverItem(id, binding, replay) {
  const { original, caseId, poses, rows } = replay;
  const caseMatch = /^case:([^/]+)\/(.+)$/.exec(id);
  let selected;
  if (caseMatch) {
    if (caseMatch[1] !== caseId) throw new Error("UNCOVERED: original has wrong case/scene");
    const pose = poses.find(row => row.id === caseMatch[2]);
    if (!pose) throw new Error("UNCOVERED: original has wrong pose");
    const expected = original.protocol === PARITY_EVIDENCE_PROTOCOL ? [pose.id] : expectedResultIds(pose);
    selected = rows.filter(row => expected.includes(row.id));
    if (expected.some(expectedId => !selected.some(row => row.id === expectedId))) throw new Error("UNCOVERED: missing required pose/frame sub-record");
  } else if (id.startsWith("event:")) {
    const event = id.slice(6);
    const declared = original.receipt.args.eventFrames?.[event];
    if (!Array.isArray(declared) || !declared.length || declared.some(frame => !Number.isSafeInteger(frame) || frame < 0) ||
        new Set(declared).size !== declared.length) throw new Error("UNCOVERED: missing original event/frame request");
    const contexts = (original.contexts ?? []).filter(context => context.event === event);
    if (contexts.length !== declared.length || declared.some(frame => !contexts.some(context => context.frame === frame))) {
      throw new Error("UNCOVERED: missing required event/frame sub-record");
    }
    const registered = dynamics.rows.find(row => row.event === event);
    for (const context of contexts) {
      const knownEvent = registered?.uses.some(use => use.case === caseId && use.pose === context.pose) ||
        dynamics.domainEvents[replay.definition.coverage?.domain]?.includes(event);
      const producer = original.protocol === PARITY_EVIDENCE_PROTOCOL ? "tools/diagnostics/compare-renderers.mjs" : "tools/diagnostics/run.mjs";
      const consumer = original.protocol === PARITY_EVIDENCE_PROTOCOL ? "tools/diagnostics/parity.mjs" : "tools/diagnostics/verdict.mjs";
      if (context.case !== caseId || context.scene !== caseId || context.producer !== producer || context.consumer !== consumer ||
          !knownEvent ||
          !poses.some(pose => pose.id === context.pose && (original.protocol === PARITY_EVIDENCE_PROTOCOL ? [pose.id] : expectedResultIds(pose)).includes(context.resultId)) ||
          !rows.some(row => row.id === context.resultId)) {
        throw new Error("INVALID: event scene/pose/producer/consumer binding mismatch");
      }
    }
    selected = rows.filter(row => contexts.some(context => context.resultId === row.id));
  } else {
    throw new Error("UNCOVERED: no supported raw evaluator for " + id);
  }
  // Optional selectors are assertions, never a way to hide failing frames from the original request.
  if (binding.results !== undefined && !isDeepStrictEqual(binding.results, selected.map(row => row.id))) {
    throw new Error("INVALID: item sub-record selector mismatch");
  }
  return summarize(selected, selected.map(row => row.id));
}

export function coverageDecision(plan, receipt, identity, root = process.cwd()) {
  if (!identity?.head || !identity.dirtyHash || !isDeepStrictEqual(receipt?.identity, identity) ||
      receipt?.protocol !== COVERAGE_PROTOCOL || !Array.isArray(receipt.items)) {
    return decision([issue("receipt", "INVALID", "coverage schema or source identity mismatch")]);
  }
  const state = { files: new Map(), documents: new Map(), replays: new Map() };
  const issues = [];
  const rows = receipt.items.map(item => {
    let rawStatus = "INVALID";
    let product;
    try {
      if (typeof item?.id !== "string" || ![...STATES, "ERROR"].includes(item.status) ||
          typeof item.evidenceId !== "string" || !item.evidenceId.trim()) throw new Error("INVALID: missing item identity or evidenceId");
      if (!item.evidenceHash) throw new Error("UNCOVERED: legacy unsealed evidenceId requires original content digest");
      const index = parseOriginal(root, { path: item.evidenceId, sha256: item.evidenceHash }, state);
      if (index?.protocol !== EVIDENCE_PROTOCOL || !isDeepStrictEqual(index.identity, identity) || !Array.isArray(index.records)) {
        throw new Error("INVALID: evidence index protocol or source identity mismatch");
      }
      const bindings = index.records.filter(record => record?.id === item.id);
      if (!bindings.length) throw new Error("UNCOVERED: missing item binding in evidence index");
      if (bindings.length !== 1) throw new Error("INVALID: duplicate item binding in evidence index");
      const binding = bindings[0];
      const replay = replayOriginal(root, binding.original, identity, state);
      const covered = coverItem(item.id, binding, replay);
      rawStatus = covered.raw.status;
      const inherited = [...replay.aggregate.decision.issues, ...replay.issues];
      product = decision(inherited);
      if (item.status !== rawStatus || !isDeepStrictEqual(item.decision, product)) {
        issues.push(issue(item.id, rawStatus === "FAIL" ? "FAIL" : "INVALID", "self-reported raw verdict or decision disagrees with original replay"));
      }
    } catch (error) {
      rawStatus = error.message.startsWith("UNCOVERED:") ? "UNCOVERED" : "INVALID";
      issues.push(issue(item?.id, rawStatus, error.message));
    }
    return { id: item?.id, status: rawStatus, decision: product };
  });
  const sets = summarize(rows, plan.required);
  issues.push(...sets.decision.issues, ...plan.review.map(id => issue(id, "UNCOVERED", "owner review required")));
  return decision(issues);
}
