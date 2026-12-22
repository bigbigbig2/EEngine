import { existsSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { EXAMPLE_CATALOG } from "../../examples/catalog.ts";
import { localAssetPaths, localAssetScenes } from "../../examples/lib/local-asset-paths.mjs";
import { readReleaseLocators } from "../../engine/src/assets/ReleaseLocator.ts";
import { canonicalJson, contentHash } from "../../engine/tools/asset-compiler-store.mjs";
import { changedFiles, selectCases } from "./gate.mjs";
import { productPlan } from "./lib/product-coverage.mjs";
import { auditSceneIdentity } from "./lib/scene-identity.mjs";
import { CACHE_PROTOCOL, canonicalKey, sourceKey } from "./lib/reference-cache.mjs";

const root = resolve(import.meta.dirname, "../..");
const readJson = (file) => JSON.parse(readFileSync(file, "utf8"));
const map = readJson(join(import.meta.dirname, "source-map.json"));
const heroes = ["classroom", "barcelona", "lone-monk"];

function check(status, message) {
  throw Object.assign(new Error(message), { status });
}

function entryBytes(directory, entry, limit) {
  if (!/^(locators|startup)[/][a-zA-Z0-9_-]+[.](oelc|json)$/.test(entry.uri) && !/^[a-zA-Z0-9_-]+[.]json$/.test(entry.uri)) {
    check("INVALID", "unexpected metadata URI");
  }
  const file = join(directory, entry.uri);
  if (!Number.isSafeInteger(entry.bytes) || entry.bytes < 1 || entry.bytes > limit) check("INVALID", entry.uri);
  if (statSync(file).size !== entry.bytes) check("STALE", entry.uri);
  const bytes = readFileSync(file);
  if (contentHash(bytes) !== entry.id) check("STALE", entry.uri);
  return bytes;
}

export function inspectRelease(directory) {
  const { releaseId, ...content } = readJson(join(directory, "release.json"));
  if (content.schema !== "eengine-asset-release-v2") check("INVALID", "release schema");
  if (contentHash(canonicalJson(content)) !== releaseId) check("STALE", "release hash mismatch");
  const shards = new Map();
  const ids = new Set();
  let metadataBytes = 0;
  if (content.startup) {
    const bytes = entryBytes(directory, content.startup, 8 * 1024 ** 2);
    metadataBytes += bytes.length;
    const index = JSON.parse(bytes);
    if (index.scene !== content.scene || index.schema !== "eengine-release-startup-v1") check("STALE", "startup scene");
  }
  for (const [prefix, page] of Object.entries(content.locatorPages)) {
    const bytes = entryBytes(directory, page, 512 * 1024);
    metadataBytes += bytes.length;
    for (const row of readReleaseLocators(bytes, prefix)) {
      const size = Number(row.objectBytes);
      if (!Number.isSafeInteger(size) || ids.has(row.id) || (shards.has(row.uri) && shards.get(row.uri) !== size)) {
        check("INVALID", "conflicting locator: " + row.id);
      }
      ids.add(row.id);
      shards.set(row.uri, size);
    }
  }
  if (!ids.has(content.scene) || ids.size !== content.blobCount) check("INVALID", "missing scene or blob count mismatch");
  let payloadBytes = 0;
  for (const [uri, size] of shards) {
    const stats = statSync(join(directory, uri));
    if (!stats.isFile() || stats.size !== size) check("STALE", uri);
    payloadBytes += size;
  }
  return { releaseId, metadataBytes, payloadBytes, shardCount: shards.size, payloadHashes: "UNVERIFIED" };
}

export function inspectScene(id, { repo = root, catalog = EXAMPLE_CATALOG, expected = {} } = {}) {
  const hero = heroes.includes(id);
  const key = hero ? "blender-" + id : id;
  const item = catalog.find((entry) => entry.id === key);
  const assets = localAssetScenes[key];
  const result = { id, files: "UNVERIFIED", runtime: "UNVERIFIED", reference: "UNVERIFIED", action: null };
  try {
    if (!item) check("MISSING", "catalog entry: " + key);
    const page = new URL(item.href, "https://example.invalid");
    if (hero && page.searchParams.get("scene") !== id) check("STALE", "scene route mismatch");
    const path = join(repo, "examples", page.pathname);
    if (!statSync(path).isFile()) check("MISSING", item.href);
    result.page = item.href;
    if (hero || assets || id === "procedural-frontier") {
      const directory = id === "procedural-frontier"
        ? resolve(process.env.PROCEDURAL_FRONTIER_COOKED_DIR || join(repo, ".local/assets/procedural-frontier-cooked"))
        : localAssetPaths(repo, key).root;
      Object.assign(result, inspectRelease(directory));
      if (hero || assets?.metadataRoute) {
        const metadata = readJson(join(directory, "scene-info.json"));
        if (hero && metadata.sceneId !== id) check("STALE", "scene metadata mismatch");
        result.metadataHash = contentHash(canonicalJson(metadata));
        if (hero) {
          const snapshot = join(repo, ".local/validation/references", id, "original", "source-snapshot.json");
          result.snapshot = existsSync(snapshot) ? readJson(snapshot) : null;
          result.conversion = auditSceneIdentity(metadata, readJson(join(directory, "release.json")), result.snapshot);
          result.glbHash = metadata.cook?.source?.sha256 ?? null;
        }
      }
      if (id === "procedural-frontier") readJson(join(directory, "frontier-offline-meta.json"));
    }
    result.inputHash = contentHash(canonicalJson({ page: item.href, release: result.releaseId ?? null, metadata: result.metadataHash ?? null }));
    if (expected.inputHash && expected.inputHash !== result.inputHash) check("STALE", "configuration drift");
    result.files = "READY";
    if (hero) {
      const refDir = join(repo, ".local/validation/references", id, "original");
      const reference = join(refDir, "manifest.json");
      result.reference = "MISSING";
      if (existsSync(reference)) {
        const manifest = readJson(reference);
        if (manifest.protocol !== CACHE_PROTOCOL || !manifest.source) {
          result.reference = "INVALID";
        } else {
          result.sourceKey = sourceKey(manifest.source);
          const linearOk = manifest.linearKey === result.sourceKey;
          const snapshotOk = !result.snapshot || manifest.source.sourceHash === result.snapshot.sourceHash;
          const hasCanonical = Boolean(manifest.canonical && manifest.canonicalKey);
          const canonicalOk = !hasCanonical || (
            manifest.canonicalKey === canonicalKey(manifest.canonical) &&
            (!result.glbHash || manifest.canonical.sceneHash === result.glbHash)
          );
          if (!linearOk || !snapshotOk || !canonicalOk) {
            result.reference = "STALE";
          } else if (manifest.verified === true && manifest.outputs && Object.keys(manifest.outputs).length > 0 && hasCanonical) {
            const outputsOk = Object.entries(manifest.outputs).every(([file, rec]) => {
              const fp = join(refDir, file);
              return existsSync(fp) && statSync(fp).isFile() && statSync(fp).size === rec?.bytes;
            });
            result.reference = outputsOk ? "READY" : "INVALID";
          } else {
            result.reference = "UNVERIFIED";
          }
        }
      }
      delete result.snapshot;
      delete result.glbHash;
      result.action = result.reference === "READY" ? "ready for A/B/C comparison" : "verify original pose and independent reference identity";
    }
  } catch (error) {
    result.files = error.code === "ENOENT" ? "MISSING" : error.status ?? "INVALID";
    result.reason = error.message;
    result.action = item?.command ?? "register scene and page before capture";
  }
  return result;
}

export function benchPlan(command, options = {}) {
  const start = performance.now();
  const selection = command === "affected" ? selectCases(changedFiles(options).files) : null;
  const plan = productPlan(root, map, selection);
  const scenes = command === "doctor" ? [...heroes, "hello-standard", "bistro", "sponza", "procedural-frontier"] : [];
  if (selection && plan.probes.length) {
    scenes.push("hello-standard");
    const domains = new Set(plan.probes.map((probe) => probe.id));
    if (domains.has("pg-range-gi-ao") || domains.has("pg-range-direct-shadows")) scenes.push("classroom");
    if (domains.has("pg-range-reflections") || domains.has("pg-range-weather-glass")) scenes.push("barcelona");
    if (domains.has("pg-range-temporal-tsr")) scenes.push("lone-monk");
  }
  const rows = [...new Set(scenes)].map((id) => inspectScene(id));
  const probes = plan.probes.map((probe) => {
    const definition = readJson(join(root, "validation/labs/proving-ground", probe.id, "pg.case.json"));
    return { ...probe, files: existsSync(join(root, "examples", definition.page.split("?")[0])) ? "READY" : "MISSING" };
  });
  const gaps = [...plan.review, ...rows.filter((row) => row.files !== "READY").map((row) => row.id),
    ...probes.filter((probe) => probe.files !== "READY").map((probe) => probe.id)];
  const references = rows.filter((row) => heroes.includes(row.id)).map((row) => ({ scene: row.id, status: row.reference }));
  const unresolved = plan.required.filter((item) => item.startsWith("scene:") && !rows.some((row) => item === "scene:" + row.id));
  const comparisonGaps = [...gaps, ...unresolved, ...references.filter((row) => row.status !== "READY").map((row) => "reference:" + row.scene)];
  for (const row of rows) {
    if (row.conversion && row.conversion.status !== "MATCH") comparisonGaps.push("conversion:" + row.id);
  }
  const probe = probes.find((item) => item.id !== "pg-range-m1-m4-showcase");
  const pose = probe?.poses[0];
  const grid = probe && readJson(join(root, "validation/labs/proving-ground", probe.id, "pg.case.json")).viewport;
  const pixels = Number(grid?.width ?? grid?.[0]) * Number(grid?.height ?? grid?.[1]);
  return {
    protocol: "eengine-bench-plan-v1", command, scope: "metadata-only", status: gaps.length ? "UNCOVERED" : "READY",
    gaps, scenes: rows, probes, required: plan.required, review: plan.review,
    references, unresolved, runtime: "UNVERIFIED", comparison: comparisonGaps.length ? "UNCOVERED" : "UNVERIFIED", comparisonGaps,
    next: { checks: selection?.checks.map(({ kind, tests }) => ({ kind, tests })) ?? [],
      candidate: probe ? { id: probe.id, pose, runner: probe.runner, canary: "hello-standard" } : null,
      action: gaps.length ? "resolve listed file or owner gaps" : "verify runtime and required references before comparison" },
    cost: { elapsedMs: Math.round(performance.now() - start), writtenBytes: 0, gpuRuns: 0,
      metadataBytes: rows.reduce((sum, row) => sum + (row.metadataBytes ?? 0), 0),
      nextProbeLimitMs: probe ? 120000 : null, oneLinearRgbF32FrameBytes: pixels > 0 ? pixels * 12 : null }
  };
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(import.meta.filename)) {
  const [command, ...args] = process.argv.slice(2);
  if (["quick", "compare", "abba"].includes(command)) {
    const { shortBench } = await import("./short-bench.mjs");
    await shortBench(command, args, inspectScene);
  } else {
    const options = {};
    if (!["doctor", "affected"].includes(command)) throw new Error("usage: bench quick | compare | abba | doctor | affected [--files a,b | --base rev]");
    for (let index = 0; index < args.length; index++) {
      const flag = args[index];
      if (command !== "affected" || !args[index + 1]) throw new Error("unexpected option: " + flag);
      if (flag === "--files") options.files = args[++index].split(",").filter(Boolean);
      else if (flag === "--base") options.base = args[++index];
      else throw new Error("unknown option: " + flag);
    }
    const result = benchPlan(command, options);
    console.log(JSON.stringify(result, null, 2));
    process.exitCode = result.status === "READY" ? 0 : 4;
  }
}
