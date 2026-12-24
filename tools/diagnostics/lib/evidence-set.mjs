// Evidence sets and run receipts (refactoring plan V2 §2.6, A1).
//
// Expected set: built from the request BEFORE anything runs (case poses, explicit --poses, smoke subset), so a
// misspelt id, a dropped pose, a duplicated frame or an empty run can never shrink what is judged.
// Receipt: the identity a ledger is bound to. Resume and evidence reuse require every receipt field to match;
// a short HEAD alone does not identify the build (same HEAD, different dirty tree, thresholds or tools).
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { dualVerdict } from "../verdict.mjs";

/** Paths whose content changes what a diagnostics run measures (docs edits do not invalidate evidence). */
export const RECEIPT_PATHS = Object.freeze(["engine", "examples", "tools", "validation", "package.json", "package-lock.json"]);
export const RECEIPT_PROTOCOL = "eengine-diagnostics-receipt-v1";

/** Read the exact bytes named by an evidence locator. No parse error or hash failure has a PASS fallback. */
export function readEvidence(root, reference, cache = new Map()) {
  if (!reference || typeof reference.path !== "string" || !reference.path.trim()) {
    throw new Error("INVALID: empty evidence path");
  }
  const file = resolve(root, reference.path);
  const rel = relative(resolve(root), file);
  if (isAbsolute(rel) || rel === ".." || rel.startsWith("../") || rel.startsWith("..\\")) {
    throw new Error("INVALID: evidence path escapes root");
  }
  if (!existsSync(file)) throw new Error("UNCOVERED: evidence file does not exist: " + reference.path);
  const actualRelative = relative(realpathSync(root), realpathSync(file));
  if (isAbsolute(actualRelative) || actualRelative === ".." || actualRelative.startsWith("../") || actualRelative.startsWith("..\\")) {
    throw new Error("INVALID: evidence symlink escapes root");
  }
  if (!/^[0-9a-f]{64}$/.test(reference.sha256 ?? "")) throw new Error("INVALID: evidence requires a SHA-256 digest");
  let entry = cache.get(file);
  if (!entry) {
    const bytes = readFileSync(file);
    entry = { file, directory: dirname(file), bytes, sha256: sha(bytes) };
    cache.set(file, entry);
  }
  if (entry.sha256 !== reference.sha256) throw new Error("INVALID: evidence content digest mismatch: " + reference.path);
  return entry;
}

export function evidenceReference(root, file) {
  const path = relative(resolve(root), resolve(file)).replaceAll("\\", "/");
  return { path, sha256: sha(readFileSync(file)) };
}

/**
 * Resolve the requested pose ids of one case. Throws on unknown or duplicated requested ids and on an empty
 * selection, instead of silently judging the remainder.
 */
export function selectPoses(caseDef, { poses = null, smoke = false } = {}) {
  const known = caseDef.poses.map((p) => p.id);
  const dupDefs = known.filter((id, i) => known.indexOf(id) !== i);
  if (dupDefs.length) throw new Error(`${caseDef.id}: pg.case.json defines duplicate pose ids ${[...new Set(dupDefs)].join(",")}`);
  if (smoke && !poses && !caseDef.smoke) throw new Error(`${caseDef.id} declares no smoke pose subset`);
  const requested = poses ?? (smoke ? caseDef.smoke : null);
  if (requested) {
    const unknown = requested.filter((id) => !known.includes(id));
    if (unknown.length) throw new Error(`${caseDef.id}: unknown pose id(s) ${unknown.join(",")} (known: ${known.join(",")})`);
    const dup = requested.filter((id, i) => requested.indexOf(id) !== i);
    if (dup.length) throw new Error(`${caseDef.id}: pose id(s) requested twice: ${[...new Set(dup)].join(",")}`);
    if (!requested.length) throw new Error(`${caseDef.id}: empty pose selection`);
  }
  const selected = caseDef.poses.filter((p) => !requested || requested.includes(p.id));
  if (!selected.length) throw new Error(`${caseDef.id}: case defines no poses`);
  return selected;
}

/** Result ids a pose must produce (mirrors runPose in run.mjs: one capture per static pose, live + settled per motion capture). */
export function expectedResultIds(pose) {
  if (!pose.motion && !pose.sweep) return [pose.id];
  const captures = [...(pose.capture ?? [pose.frames ?? 30])].sort((a, b) => a - b);
  const ids = [];
  for (const at of captures) {
    ids.push(`${pose.id}@f${at}`);
    if (pose.settleCheck !== false) ids.push(`${pose.id}@f${at}-settled`);
  }
  return ids;
}

/**
 * Judge an item list against its expected id set. Missing ids are UNCOVERED, duplicated or unexpected ids are
 * INVALID. Every state keeps its own set; `complete` is true only when expected and actual sets are equal.
 * @param {Array<{id: string, status: string, decision?: object}>} items
 * @param {string[] | null} expected
 */
export function summarize(items, expected) {
  const missingRequest = !Array.isArray(expected);
  if (missingRequest) expected = items.map((item) => item.id);
  const sets = { PASS: [], FAIL: [], INVALID: [], ERROR: [], UNCOVERED: [], PENDING: [] };
  const seen = new Map();
  for (const it of items) seen.set(it.id, (seen.get(it.id) ?? 0) + 1);
  const expectedSet = new Set(expected);
  const missing = expected.filter((id) => !seen.has(id));
  const duplicate = [...seen].filter(([, n]) => n > 1).map(([id]) => id);
  const unexpected = [...seen.keys()].filter((id) => !expectedSet.has(id));
  const reasons = {};
  const entries = [];
  for (const it of items) {
    if (it.status === "INFO") throw new Error(`item ${it.id}: INFO is a check state, not an item state`);
    let s = it.status;
    if (duplicate.includes(it.id)) { s = "INVALID"; reasons[it.id] = "duplicated in the actual set"; }
    else if (unexpected.includes(it.id)) { s = "INVALID"; reasons[it.id] = "not in the expected set"; }
    if (!Object.hasOwn(sets, s)) throw new Error(`item ${it.id}: unknown state ${JSON.stringify(s)}`);
    if (!sets[s].includes(it.id)) sets[s].push(it.id);
    entries.push({ id: it.id, status: s, decision: s === it.status ? it.decision : undefined });
  }
  for (const id of missing) {
    sets.UNCOVERED.push(id);
    reasons[id] = "expected but not produced";
    entries.push({ id, status: "UNCOVERED" });
  }
  if (missingRequest || expectedSet.size !== expected.length || expected.some((id) => typeof id !== "string" || !id.trim())) {
    reasons._request = missingRequest ? "no requested pose set recorded" : "invalid or duplicate requested id";
    entries.push({ id: "_request", status: "INVALID" });
  }
  const { raw, decision } = dualVerdict(entries);
  return {
    status: raw.status,
    raw,
    decision,
    complete: !reasons._request && missing.length === 0 && duplicate.length === 0 && unexpected.length === 0,
    expected: [...expected],
    actual: [...seen.keys()],
    missing,
    duplicate,
    unexpected,
    sets,
    reasons
  };
}

const sha = (...parts) => {
  const h = createHash("sha256");
  for (const p of parts) h.update(typeof p === "string" ? p : Buffer.from(p));
  return h.digest("hex");
};

function gitBuf(repoRoot, args) {
  return execFileSync("git", args, { cwd: repoRoot, maxBuffer: 512 * 1024 * 1024 });
}

/** Content hash of every file (tracked or untracked, not ignored) under the given repo-relative paths. */
export function treeContentHash(repoRoot, paths) {
  const list = gitBuf(repoRoot, ["ls-files", "-z", "--cached", "--others", "--exclude-standard", "--", ...paths]).toString("utf8").split("\0").filter(Boolean);
  const h = createHash("sha256");
  for (const f of [...new Set(list)].sort()) {
    const abs = join(repoRoot, f);
    h.update(f + "\0");
    h.update(existsSync(abs) ? readFileSync(abs) : Buffer.from("<deleted>"));
    h.update("\0");
  }
  return { hash: h.digest("hex"), files: list.length };
}

/** Full HEAD plus a hash of the working-tree delta (tracked diff + untracked file contents) under RECEIPT_PATHS. */
export function sourceIdentity(repoRoot, paths = RECEIPT_PATHS) {
  const head = gitBuf(repoRoot, ["rev-parse", "HEAD"]).toString("utf8").trim();
  const existing = paths.filter((p) => existsSync(join(repoRoot, p)));
  const diff = existing.length ? gitBuf(repoRoot, ["diff", "--binary", "HEAD", "--", ...existing]) : Buffer.alloc(0);
  const untracked = existing.length ? gitBuf(repoRoot, ["ls-files", "-z", "--others", "--exclude-standard", "--", ...existing]).toString("utf8").split("\0").filter(Boolean).sort() : [];
  const h = createHash("sha256");
  h.update(diff);
  for (const f of untracked) { h.update("\0" + f + "\0"); h.update(readFileSync(join(repoRoot, f))); }
  return { head, dirty: diff.length > 0 || untracked.length > 0, dirtyHash: h.digest("hex"), untrackedFiles: untracked.length, paths: existing };
}

const fileHash = (p) => (existsSync(p) ? sha(readFileSync(p)) : "missing");

/**
 * Receipt of one case run. `args` is the effective (normalised) argument set; `extra` carries fields that are
 * part of the identity but come from outside the repo (lock path, browser version, later: adapter and device).
 */
export function buildReceipt({ repoRoot, caseDir = null, thresholdsFile = null, args = {}, extra = {} }) {
  const src = sourceIdentity(repoRoot);
  return {
    protocol: RECEIPT_PROTOCOL,
    head: src.head,
    dirty: src.dirty,
    dirtyHash: src.dirtyHash,
    receiptPaths: src.paths,
    case: caseDir ? fileHash(join(caseDir, "pg.case.json")) : null,
    thresholds: thresholdsFile ? fileHash(thresholdsFile) : null,
    sourceMap: fileHash(resolve(repoRoot, "tools/diagnostics/source-map.json")),
    tools: treeContentHash(repoRoot, ["tools/diagnostics"]).hash,
    args: canonical(args),
    ...extra
  };
}

function canonical(v) {
  if (Array.isArray(v)) return v.map(canonical);
  if (v && typeof v === "object") return Object.fromEntries(Object.keys(v).sort().map((k) => [k, canonical(v[k])]));
  return v === undefined ? null : v;
}

/** Fields of `a` and `b` that differ (both must be receipts of the same protocol). */
export function receiptMismatch(a, b, ignore = []) {
  if (!a || a.protocol !== RECEIPT_PROTOCOL) return ["protocol (recorded ledger has no receipt or an older protocol)"];
  if (!b || b.protocol !== RECEIPT_PROTOCOL) return ["protocol"];
  const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
  return [...keys].filter((k) => !ignore.includes(k) && JSON.stringify(a[k] ?? null) !== JSON.stringify(b[k] ?? null)).sort();
}

export function renderingDependencyHash(repoRoot, scenePage) {
  const page = scenePage.split("?")[0].replace(/^[/]+/, "");
  const folder = page.slice(0, page.lastIndexOf("/"));
  if (!folder || folder.includes("..")) throw new Error("invalid scene page");
  return treeContentHash(repoRoot, ["engine/src", "examples/shared", "examples/lib", "examples/" + folder,
    "tools/diagnostics/browser/adapters.mjs", "tools/diagnostics/oracles/t2-reference.mjs", "tools/diagnostics/video-parity.mjs"]).hash;
}
