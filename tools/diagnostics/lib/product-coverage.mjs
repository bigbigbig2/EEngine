import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { summarize } from "./evidence-set.mjs";
import { combine, DECISION_PROTOCOL, STATES } from "../verdict.mjs";

const read = (file) => JSON.parse(readFileSync(file, "utf8"));
const dynamics = read(new URL("../dynamic-coverage.json", import.meta.url));
export const COVERAGE_PROTOCOL = "eengine-product-coverage-v1";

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

export function coverageDecision(plan, receipt, identity) {
  const invalid = (reason) => ({ protocol: DECISION_PROTOCOL, status: "INVALID", issues: [{ status: "INVALID", reason }] });
  if (!identity?.head || !identity.dirtyHash || !isDeepStrictEqual(receipt?.identity, identity) ||
      receipt.protocol !== COVERAGE_PROTOCOL || !Array.isArray(receipt.items)) return invalid("coverage schema or source identity mismatch");
  if (receipt.items.some((item) => typeof item?.id !== "string" || ![...STATES, "ERROR"].includes(item.status) ||
      typeof item.evidenceId !== "string" || !item.evidenceId.trim() || item.decision?.protocol !== DECISION_PROTOCOL)) return invalid("missing evidence identity or decision");
  const { decision } = summarize(receipt.items, plan.required);
  if (plan.review.length) return { ...decision, status: combine([decision.status, "UNCOVERED"]), issues: [...decision.issues, ...plan.review.map((id) => ({ id, status: "UNCOVERED", reason: "owner review required" }))] };
  return decision;
}
