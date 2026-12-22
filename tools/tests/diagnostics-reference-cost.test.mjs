// A3 reference identity, cost attribution and dynamic coverage (refactoring plan V2 §2.2 steps 5–7). CPU only.
import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { abbaNetWin, buildViewportContext, computeScopeRoofline, evaluateAbba, resolveGpuProfile } from "../diagnostics/lib/roofline-model.mjs";
import { renderT1, verifyT1Cache } from "../diagnostics/oracles/t1-cycles/index.mjs";
import { CACHE_PROTOCOL, canonicalKey, checkT2Manifest, displayKey, frameFile, readT2Frame, renderingKeys, sourceKey } from "../diagnostics/lib/reference-cache.mjs";
import { auditSceneIdentity } from "../diagnostics/lib/scene-identity.mjs";
import { compareScaleInputs, frameIdentity, referenceIdentity, rendererInput, scaleRequest, verifyInput } from "../diagnostics/lib/capture-identity.mjs";
import { precisionGate, withBudget } from "../diagnostics/lib/l1-budget.mjs";
import { parseComparisonArgs, runComparison } from "../diagnostics/compare-renderers.mjs";
import { compareSeedPair } from "../diagnostics/t1-seed-noise.mjs";
import { compareSingleVariableVariant } from "../diagnostics/t1-variant-delta.mjs";
import { lightingParityAdapter } from "../diagnostics/browser/adapters.mjs";

const ROOT = resolve(import.meta.dirname, "../..");

test("R0.04c: original, converted, live, frozen and display keys have separate invalidation boundaries", () => {
  const source = { sourceHash: "blend", externalFiles: ["albedo"], camera: [1, 2, 3], lighting: "day", time: 0, quality: [1, 2], blender: "5.3" };
  const converted = { sceneHash: "published", cameraHash: "camera", blender: "5.3" };
  const render = { scene: "published", implementation: "shader0", device: "device", sampling: { fps: 60 },
    trajectory: [0, 1], output: [1, 1], live: { scale: 0.67 }, reference: { samples: 16 }, display: "engine" };
  const original = sourceKey(source);
  const canonical = canonicalKey(converted);
  const first = renderingKeys(render);
  const shader = { implementation: "shader1" };
  assert.equal(sourceKey({ ...source, ...shader }), original);
  assert.equal(canonicalKey({ ...converted, ...shader }), canonical);
  assert.notEqual(sourceKey({ ...source, externalFiles: ["new"] }), original);
  assert.notEqual(sourceKey({ ...source, camera: [2, 3, 4] }), original);
  assert.notEqual(canonicalKey({ ...converted, cameraHash: "moved" }), canonical);
  assert.notEqual(canonicalKey({ ...converted, sceneHash: "other" }), canonical);
  for (const changes of [shader, { trajectory: [1, 0] }, { device: "other" }, { sampling: { fps: 30 } }]) {
    assert.notEqual(renderingKeys({ ...render, ...changes }).frozen, first.frozen);
  }
  const scale = renderingKeys({ ...render, live: { scale: 1 } });
  assert.equal(scale.frozen, first.frozen);
  assert.notEqual(scale.production, first.production);
  const look = renderingKeys({ ...render, display: "filmic" });
  assert.equal(look.production, first.production);
  assert.equal(look.frozen, first.frozen);
  assert.notEqual(look.display, first.display);
  assert.notEqual(displayKey(canonical, "a"), displayKey(canonical, "b"));
});

test("R0.04c: cache miss never spawns Blender; T2 validates frame order, length and content", () => {
  const dir = mkdtempSync(join(tmpdir(), "ee-cache-"));
  try {
    mkdirSync(join(dir, "tools/diagnostics/oracles/t1-cycles"), { recursive: true });
    writeFileSync(join(dir, "tools/diagnostics/oracles/t1-cycles/render.py"), "fixture");
    const input = { repoRoot: dir, width: 1, height: 1, camera: {}, geom: Buffer.from("mesh"),
      desc: { environment: { source: "authored", constantRadiance: [0, 0, 0] } } };
    const miss = renderT1(input);
    assert.equal(miss.status, "UNCOVERED");
    assert.equal(existsSync(miss.dir), false);
    assert.equal(renderT1({ ...input, options: { seed: 4 } }).sceneHash, miss.sceneHash);
    assert.notEqual(renderT1({ ...input, options: { seed: 4 } }).cameraHash, miss.cameraHash);
    const bytes = Buffer.from(new Float32Array([0.1, 0.3, 0.7]).buffer);
    const frame = { name: frameFile(0), hash: createHash("sha256").update(bytes).digest("hex") };
    const meta = { protocol: CACHE_PROTOCOL, frozen: "frozen", frames: 1, files: [frame] };
    writeFileSync(join(dir, frame.name), bytes);
    checkT2Manifest(meta, "frozen", 1);
    assert.deepEqual(readT2Frame(dir, frame, 12), bytes);
    assert.throws(() => checkT2Manifest(meta, "stale", 1), /identity/);
    assert.throws(() => checkT2Manifest(meta, "frozen", 2), /incomplete/);
    assert.throws(() => checkT2Manifest({ ...meta, files: [{ ...frame, name: frameFile(1) }] }, "frozen", 1), /identity/);
    assert.throws(() => readT2Frame(dir, frame, 24), /size/);
    bytes[0] ^= 1;
    writeFileSync(join(dir, frame.name), bytes);
    assert.throws(() => readT2Frame(dir, frame, 12), /content changed/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("R0.04: scale switch requires committed view, exact aligned products and invariant settings", () => {
  assert.throws(() => rendererInput({}), /resolutionEvidence/);
  const renderer = {
    frame_count: 100, resolutionEvidence: () => ({ renderScale: 1, output: [1920, 1080], internal: [1920, 1080] }),
    inspectAuditProducts: () => ({ frameIndex: 7, internalWidth: 1920, internalHeight: 1080, outputWidth: 1920, outputHeight: 1080 }),
    packed_visibility_sse_threshold: 1, packed_visibility_motion_sse_scale: 1.5, packed_visibility_periphery_sse_boost: 0,
    globalIlluminationSettings: { enabled: true }, screenSpaceReflectionsSettings: { enabled: true },
    ambientOcclusionSettings: { enabled: true }, shadowVisibilityEnabled: true, temporal_jitter_enabled: true,
    autoExposureEnabled: false, fixedExposure: 1, displayExposure: 1, displayToneMapping: "engine"
  };
  const original = verifyInput(rendererInput(renderer), 1);
  renderer.frame_count++;
  assert.throws(() => verifyInput(rendererInput(renderer), 1, original), /stale view/);
  assert.throws(() => verifyInput(rendererInput(renderer), 0.67), /scale/);
  for (const [scale, grid] of [[0.67, [1280, 720]], [0.8, [1536, 864]]]) {
    const input = { ...original, renderScale: scale, internal: grid, viewFrame: 8 };
    assert.throws(() => verifyInput(input, scale, original), /committed grid/);
    input.internalProduct = grid;
    assert.equal(verifyInput(input, scale, original).configHash, original.configHash);
    assert.throws(() => verifyInput({ ...input, sse: [2, 1.5, 0] }, scale, original), /configuration/);
    assert.throws(() => verifyInput({ ...input, photography: { ...input.photography, fixed: 2 } }, scale, original), /configuration/);
  }
  assert.notEqual(scaleRequest("0.8").tag, scaleRequest("1").tag);
  assert.throws(() => scaleRequest(NaN));
  const camera = { position: [0, 1, 0], near: 0.1, far: 100, fovDegrees: 55, viewMatrix: Array(16).fill(1), projectionMatrix: Array(16).fill(2) };
  const identity = frameIdentity(camera, { exposure: 1 }, original, "orbit", 0);
  const clip = { scene: "fixture", s0: [], trajectories: [{ entries: [{ identity }] }] };
  compareScaleInputs(clip, structuredClone(clip));
  const shifted = structuredClone(clip);
  shifted.trajectories[0].entries[0].identity.sample = 1;
  assert.throws(() => compareScaleInputs(clip, shifted), /camera or event/);
});

test("R0.04: fast or mismatched Cycles evidence cannot claim a judge reference", () => {
  const options = { judge: true, seed: 2, samples: 1024, sunSamples: 64, denoise: false, caustics: true, maxBounces: 8, filterGlossy: 0 };
  const metadata = { ...options, width: 16, height: 9, tier: "judge", settings: { use_adaptive_sampling: false } };
  const inspect = (changes) => referenceIdentity({ ...metadata, ...changes }, options, 16, 9);
  assert.equal(inspect({}).tier, "judge");
  for (const changes of [{ tier: "integrated-fast" }, { seed: 3 }, { maxBounces: 7 }, { width: 15 }, { denoise: true },
    { settings: { use_adaptive_sampling: true } }, { caustics: false }, { lobeBounces: { glossy: 4 } }]) {
    assert.throws(() => inspect(changes), /identity mismatch/);
  }
});

test("R0.02b: independent scene identity distinguishes cropping, fallback and missing source evidence", () => {
  const metadata = {
    schema: "eengine-blender-scene-meta-v1", sceneId: "fixture", blendFile: "fixture.blend", blenderVersion: "5.3",
    resolution: [1440, 1080], viewSettings: { viewTransform: "Filmic", exposure: -2 },
    sun: null, world: { kind: "background", strength: 0 }, lights: [],
    cameras: [{ id: "active", active: true, position: [0, 0, 0], target: [0, 0, -1], fovDegrees: 50, near: 1, far: 200 }],
    exportStats: { exportedInstances: 20000, exportedTriangles: 100000, uniqueMeshes: 2, emitterSampling: {
      pebbles_scatter: { total: 20000, kept: 20000 }
    }, materialsNormalized: { principled: 3 }, texturesMissing: 0, glbBytes: 12 },
    cook: { source: { sha256: "a".repeat(64), bytes: 12 }, published: { products: 2 } }
  };
  const release = { releaseId: "b".repeat(64), blobCount: 2 };
  const first = auditSceneIdentity(metadata, release);
  assert.equal(first.status, "UNVERIFIED");
  const snapshot = { protocol: "eengine-source-snapshot-v1", sourceHash: "c".repeat(64), exporterHash: "d".repeat(64), identity: structuredClone(first.identity) };
  const compare = (change) => {
    const input = structuredClone(metadata);
    change(input);
    return auditSceneIdentity(input, release, snapshot);
  };
  assert.equal(auditSceneIdentity(metadata, release, snapshot).status, "MATCH");
  const trimmed = compare((input) => { input.exportStats.emitterSampling.pebbles_scatter.kept = 4000; });
  assert.equal(trimmed.status, "FAIL");
  assert.equal(trimmed.omittedInstances, 16000);
  assert.equal(trimmed.issues[0].field, "emitter:pebbles_scatter");
  const fallback = compare((input) => { input.exportStats.materialsNormalized = { "legacy-fallback": 3 }; });
  assert.equal(fallback.status, "FAIL");
  assert.match(fallback.issues[0].reason, /3 unproven/);
  assert.equal(compare((input) => { input.cameras[0].active = false; }).status, "INVALID");
  assert.equal(compare((input) => { input.resolution = [1920, 1080]; }).status, "STALE");
  assert.equal(compare((input) => { input.cameras[0].fovDegrees = 52; }).status, "STALE");
  assert.equal(compare((input) => { input.world.strength = 1; }).status, "STALE");
  assert.equal(compare((input) => { input.viewSettings.exposure = 0; }).status, "STALE");
  assert.equal(auditSceneIdentity(metadata, release, { ...snapshot, sourceHash: null }).status, "INVALID");
});

test("R0b: failed startup and first-frame checks close the session and release the lock before rendering references", async (context) => {
  const dir = mkdtempSync(join(tmpdir(), "ee-parity-boot-"));
  const lock = join(dir, "test.lock");
  const previous = process.env.EENGINE_GPU_LOCK;
  process.env.EENGINE_GPU_LOCK = lock;
  try {
    for (const coldPoses of [false, true]) {
      let closes = 0;
      const open = async () => ({
        origin: "http://localhost",
        page: { async goto() {}, async evaluate() { return { failure: "fixture ready failure" }; } },
        async close() {
          assert.ok(existsSync(lock));
          closes++;
        }
      });
      const scene = { adapter: "lighting-parity", poses: [{ id: "hall" }] };
      await assert.rejects(runComparison(scene, { coldPoses }, ["hall"], dir, {}, open), /fixture ready failure/);
      assert.equal(closes, 1);
      assert.equal(existsSync(lock), false);
    }
    const args = parseComparisonArgs(["--case", "pg-lighting-parity", "--poses", "hall", "--ready-only"]);
    assert.throws(() => parseComparisonArgs(["--ready-only", "--poses", "hall,floor"]), /one --poses/);
    let closes = 0;
    const wait = context.mock.method(lightingParityAdapter, "waitForFrames", async () => ({ ready: true }));
    const open = async () => ({
      origin: "http://localhost", consoleErrors: [],
      page: {
        async goto() {},
        async evaluate() { return { ready: true, frame: 1 }; }
      },
      async close() { closes++; }
    });
    const scene = { adapter: "lighting-parity", poses: [{ id: "hall" }] };
    const output = join(dir, "unused");
    const result = await runComparison(scene, args, args.poses, output, {}, open);
    assert.equal(result.firstFrame, true);
    assert.equal(result.status, "PASS");
    assert.equal(wait.mock.callCount(), 2);
    assert.equal(closes, 1);
    wait.mock.mockImplementation(async () => new Promise(() => {}));
    const timeout = await runComparison(scene, args, args.poses, output, {}, open, 50);
    assert.equal(timeout.status, "UNCOVERED");
    assert.equal(timeout.timedOut, true);
    assert.equal(closes, 2);
    assert.equal(existsSync(output), false);
    assert.equal(existsSync(lock), false);
  } finally {
    if (previous === undefined) delete process.env.EENGINE_GPU_LOCK;
    else process.env.EENGINE_GPU_LOCK = previous;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("R0b: raising transmission also requires a sufficient total bounce cap", () => {
  const options = ["--reference", "--lobe-bounces", ",,10"];
  assert.throws(() => parseComparisonArgs(options), /exceeds/);
  assert.throws(() => parseComparisonArgs(["--max-bounces", "12"]), /reference/);
  assert.throws(() => parseComparisonArgs(["--reference", "--max-bounces", "NaN"]), /invalid bounce/);
  const args = parseComparisonArgs([...options, "--max-bounces", "12", "--no-glass"]);
  assert.equal(args.maxBounces, 12);
  assert.equal(args.noGlass, true);
  assert.deepEqual(args.lobeBounces, { diffuse: null, glossy: null, transmission: 10 });
  assert.throws(() => parseComparisonArgs(["--no-glass", "--glass", "Glass pane (alpha)"]), /cannot be combined/);
});

test("R0b: only the seed may vary in a seed-noise pair", () => {
  const root = mkdtempSync(join(tmpdir(), "ee-seed-pair-"));
  function fixture(seed, { samples = 1024, view = 0, value = 1, scene = "scene" } = {}) {
    const dir = join(root, scene, String(seed));
    mkdirSync(dir, { recursive: true });
    const file = "main.combined.f32";
    const bytes = Buffer.from(new Float32Array([value, value, value]).buffer);
    const camera = { width: 1, height: 1, viewMatrix: [view], projectionMatrix: [1] };
    const meta = { width: 1, height: 1, samples, seed, settings: { seed, samples },
      planes: { main: { combined: { file, components: 3 } } },
      outputs: { [file]: { bytes: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") } } };
    writeFileSync(join(dir, "scene.json"), JSON.stringify({ camera }));
    writeFileSync(join(dir, "meta.json"), JSON.stringify(meta));
    writeFileSync(join(dir, file), bytes);
    return { dir, options: { seed } };
  }
  try {
    const first = fixture(0);
    const pair = compareSeedPair(first, fixture(1, { value: 2 }));
    assert.equal(pair.status, "PASS");
    assert.equal(pair.lumRatio, 2);
    assert.equal(compareSeedPair(first, first).status, "INVALID");
    for (const mismatch of [{ samples: 128 }, { view: 2 }, { scene: "other" }, { value: NaN }]) {
      assert.equal(compareSeedPair(first, fixture(1, mismatch)).status, "INVALID");
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("viewport: 1080p screen probes are 120x68 = 8160 (tile 16), 8 or 32 rays, checkerboard halves the traced set", () => {
  const c = buildViewportContext({ outputWidth: 1920, outputHeight: 1080 });
  assert.equal(c.probeCount, 8160);
  assert.equal(c.tracedProbes * c.raysPerProbe, 65_280);
  assert.equal("halfPixels" in c, false, "the unused duplicate of quarterPixels is gone");
  const q = buildViewportContext({ outputWidth: 1920, outputHeight: 1080, raysPerProbe: 32, probeCheckerboard: true });
  assert.equal(q.tracedProbes * q.raysPerProbe, 130_560);
  assert.equal(buildViewportContext({ raysPerProbe: 32 }).tracedProbes * 32, 261_120);
});

test("cost models: SSSR Trace and Denoise get different floors; the fused screen-probe span sums its 13 stage floors", () => {
  const gpu = resolveGpuProfile("GTX 1650 Ti");
  const ctx = buildViewportContext({});
  const floor = (name) => computeScopeRoofline({ owner: "x", name, p50Ms: 1 }, gpu, ctx);
  const trace = floor("SssrRuntime/Refl/Trace"), denoise = floor("SssrRuntime/Refl/Denoise");
  assert.ok(trace.modeled && denoise.modeled && trace.tFloorMs > 0 && denoise.tFloorMs > 0);
  // Both move 36 B / quarter-px (same bandwidth floor); the stage models differ in ALU and texture work.
  assert.notEqual(trace.gflops, denoise.gflops);
  assert.ok(trace.tAluMs > denoise.tAluMs, "trace (360 flop/px) costs more ALU than denoise (140)");
  const fused = floor("GI/screen probes fused");
  const parts = [
    "GI/screen probe placement",
    "GI/screen march",
    "GI/screen miss sort",
    "GI/screen world resolve",
    "GI/screen hit resolve",
    "GI/screen oct temporal",
    "GI/screen oct spatial & SH",
    "GI/screen probe SH spatial s1",
    "GI/screen probe env SH spatial",
    "GI/screen probe SH spatial s2",
    "GI/screen probe SH spatial s4",
    "GI/screen probe SH spatial s8",
    "GI/screen edge stabilize"
  ].map(floor);
  assert.equal(parts.length, 13);
  assert.ok(fused.modeled && parts.every((p) => p.modeled));
  const sumMiB = parts.reduce((a, s) => a + s.dramMiB, 0);
  assert.ok(Math.abs(fused.dramMiB - sumMiB) <= 0.002 * parts.length, `fused ${fused.dramMiB} MiB vs stages ${sumMiB}`);
  assert.ok(fused.tFloorMs > floor("GI/screen march").tFloorMs, "never just one stage's model");
});

test("scope catalog: production GPU scopes have unique ids and unique owner/name keys (no silent summing)", async (t) => {
  const built = resolve(ROOT, "engine/.test-dist/devtools/NativeScopeCatalog.js");
  if (!existsSync(built)) { t.skip("engine/.test-dist missing (npm --prefix engine run build:test)"); return; }
  const { NATIVE_SCOPE_CATALOG } = await import(pathToFileURL(built).href);
  const ids = NATIVE_SCOPE_CATALOG.map((s) => s.id);
  assert.equal(new Set(ids).size, ids.length, "duplicate scope ids");
  const keys = NATIVE_SCOPE_CATALOG.filter((s) => s.domain === "gpu" && s.role === "production").map((s) => `${s.owner}/${s.name}`);
  const dup = keys.filter((k, i) => keys.indexOf(k) !== i);
  assert.deepEqual(dup, []);
  const byId = Object.fromEntries(NATIVE_SCOPE_CATALOG.map((s) => [s.id, s.name]));
  assert.equal(byId[184], "HybridReflectionsRuntime/Refl/TraceHiz");
  assert.equal(byId[185], "HybridReflectionsRuntime/Refl/Denoise");
  assert.equal(byId[388], "HybridReflectionsRuntime/Refl/ClassifyBinSort");
  assert.equal(byId[389], "HybridReflectionsRuntime/Refl/ShadeScreen");
  assert.equal(byId[390], "HybridReflectionsRuntime/Refl/TraceCwbvh8");
  assert.equal(byId[391], "HybridReflectionsRuntime/Refl/TraceSdf");
  assert.equal(byId[392], "HybridReflectionsRuntime/Refl/ShadeWorld");
  assert.equal(byId[393], "HybridReflectionsRuntime/Refl/HitLight");
  assert.equal(byId[394], "HybridReflectionsRuntime/Refl/SpatialPolish");
  assert.equal(byId[241], "GI/screen probes fused");
  assert.equal(byId[260], "Cloud/temporal resolve", "was a duplicate of retired 290 Cloud/reconstruction");
  const refl = readFileSync(resolve(ROOT, "engine/src/render/reflections/HybridReflectionsRuntime.ts"), "utf8");
  assert.match(refl, /beginNativeComputePass\(encoder, 388, \{ label: "Refl\/ClassifyBinSort" \}\)/);
  assert.match(refl, /beginNativeComputePass\(encoder, 184, \{ label: "Refl\/TraceHiz" \}\)/);
  assert.match(refl, /beginNativeComputePass\(encoder, 390, \{ label: "Refl\/TraceCwbvh8" \}\)/);
  assert.match(refl, /beginNativeComputePass\(encoder, 393, \{ label: "Refl\/HitLight" \}\)/);
  assert.match(refl, /beginNativeComputePass\(encoder, 389, \{ label: "Refl\/ShadeScreen" \}\)/);
  assert.match(refl, /beginNativeComputePass\(encoder, 392, \{ label: "Refl\/ShadeWorld" \}\)/);
  assert.match(refl, /beginNativeComputePass\(encoder, 185, \{ label: "Refl\/Denoise" \}\)/);
  assert.match(refl, /beginNativeComputePass\(encoder, 394, \{ label: "Refl\/SpatialPolish" \}\)/);
});

const leg = (p50, samples) => ({ hasTimestampQuery: true, timestampResolution: { samples: 64, gcdNs: "1", quantized: false }, clock: { before: { available: true, smMHz: 1500, memMHz: 5000 }, after: { available: true, smMHz: 1500, memMHz: 5000 } }, gpuProductionUnionMs: { p50 }, frameSamplesMs: samples, allScopes: [] });
function noisy(mean, n, seed) {
  let s = seed;
  const rnd = () => ((s = (s * 1103515245 + 12345) % 2 ** 31) / 2 ** 31) - 0.5;
  return Array.from({ length: n }, () => mean * (1 + 0.01 * rnd()));
}

test("ABBA: the regression screen and the net-win claim are separate; identical arms and 1 % slower never win", () => {
  const A = noisy(10, 96, 1), A2 = noisy(10, 96, 2);
  const same = evaluateAbba({ A1: leg(10, A), B1: leg(10, noisy(10, 96, 3)), B2: leg(10, noisy(10, 96, 4)), A2: leg(10, A2) });
  assert.equal(same.status, "PASS", "screen: no regression");
  assert.notEqual(same.netWin.status, "PASS", "identical arms are no speed-up");
  const slower = evaluateAbba({ A1: leg(10, A), B1: leg(10.1, noisy(10.1, 96, 5)), B2: leg(10.1, noisy(10.1, 96, 6)), A2: leg(10, A2) });
  assert.equal(slower.status, "PASS", "+1 % passes the +2 % regression screen ...");
  assert.notEqual(slower.netWin.status, "PASS", "... but is never a net win");
  const faster = evaluateAbba({ A1: leg(10, A), B1: leg(9.5, noisy(9.5, 96, 7)), B2: leg(9.5, noisy(9.5, 96, 8)), A2: leg(10, A2) }, { nullResidualMs: 0.1 });
  const uncal = evaluateAbba({ A1: leg(10, A), B1: leg(9.5, noisy(9.5, 96, 7)), B2: leg(9.5, noisy(9.5, 96, 8)), A2: leg(10, A2) });
  assert.equal(uncal.netWin.status, "UNCOVERED", "no identical-arms calibration, no claim");
  const slowerCal = evaluateAbba({ A1: leg(10, A), B1: leg(10.1, noisy(10.1, 96, 5)), B2: leg(10.1, noisy(10.1, 96, 6)), A2: leg(10, A2) }, { nullResidualMs: 0.1 });
  assert.notEqual(slowerCal.netWin.status, "PASS");
  assert.equal(faster.netWin.status, "PASS");
  assert.equal(faster.netWin.claim, "net win");
  assert.equal(abbaNetWin({ A1: leg(10), B1: leg(9), B2: leg(9), A2: leg(10) }).status, "UNCOVERED", "no raw samples, no claim");
  // Real identical-arms legs (GTX 1650 Ti, hall, 96 frames each): per-leg means 23.41 / 23.72 / 23.77 / 23.53 ms.
  // A frame-block interval called this a significant regression; the leg-unit interval must leave it unresolved.
  const at = (m) => noisy(m, 96, Math.round(m * 1000));
  const real = abbaNetWin({ A1: leg(0, at(23.42)), B1: leg(0, at(23.73)), B2: leg(0, at(23.77)), A2: leg(0, at(23.53)) });
  assert.equal(real.status, "UNCOVERED", "uncalibrated");
  // Calibrated with its own residual (0.27 ms), the identical-arms run stays inside the null band.
  const realCal = abbaNetWin({ A1: leg(0, at(23.42)), B1: leg(0, at(23.73)), B2: leg(0, at(23.77)), A2: leg(0, at(23.53)) }, { nullResidualMs: 0.275 });
  assert.equal(realCal.status, "UNCOVERED", JSON.stringify(realCal));
});

test("T1 cache: meta.json alone is not evidence; a deleted, edited or unlisted output makes the entry stale", () => {
  const dir = mkdtempSync(join(tmpdir(), "ee-t1-"));
  try {
    const put = (f, s) => writeFileSync(join(dir, f), s);
    put("combined.f32", "abcd");
    const h = createHash("sha256").update("abcd").digest("hex");
    put("meta.json", JSON.stringify({ blenderVersion: "5.3.0", outputs: { "combined.f32": { bytes: 4, sha256: h } } }));
    assert.equal(verifyT1Cache(dir, { blender: "5.3.0" }).ok, true);
    assert.match(verifyT1Cache(dir, { blender: "4.2.0" }).reason, /Blender/);
    put("combined.f32", "abce");
    assert.match(verifyT1Cache(dir).reason, /content changed/);
    unlinkSync(join(dir, "combined.f32"));
    assert.match(verifyT1Cache(dir).reason, /missing/);
    put("meta.json", JSON.stringify({ blenderVersion: "5.3.0" }));
    assert.match(verifyT1Cache(dir).reason, /no output manifest/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("dynamic coverage matrix: references exist, every open row has an owner, J and F events are all listed", () => {
  const m = JSON.parse(readFileSync(resolve(ROOT, "tools/diagnostics/dynamic-coverage.json"), "utf8"));
  const events = new Set(m.rows.map((r) => r.event));
  for (const [group, list] of Object.entries(m.requiredEvents)) for (const e of list) assert.ok(events.has(e), `${group}: ${e} has a row`);
  assert.equal(events.size, m.rows.length, "one row per event");
  const cases = {};
  for (const r of m.rows) {
    assert.ok(m.truthLevels.includes(r.truth) && m.truthLevels.includes(r.need), r.event);
    assert.ok(["PASS", "UNCOVERED", "PENDING"].includes(r.status), r.event);
    if (r.status !== "PASS") assert.ok(r.owner && r.gap, `${r.event}: open rows need owner and gap`);
    else assert.ok(r.evidence && m.truthLevels.indexOf(r.truth) >= m.truthLevels.indexOf(r.need), `${r.event}: PASS needs evidence at the required truth`);
    for (const u of r.uses) {
      cases[u.case] ??= JSON.parse(readFileSync(resolve(ROOT, "validation/labs/proving-ground", u.case, "pg.case.json"), "utf8"));
      assert.ok(cases[u.case].poses.some((p) => p.id === u.pose), `${r.event}: ${u.case}/${u.pose}`);
      if (u.tool) assert.ok(existsSync(resolve(ROOT, u.tool)), u.tool);
    }
  }
});

test("L1 budget: a deliberate timeout and an unresolvable difference are both UNDECIDED, never FAIL or PASS", async () => {
  const slow = new Promise((res) => setTimeout(() => res({ status: "PASS" }), 200));
  const r = await withBudget(slow, 20, "probe");
  assert.equal(r.status, "UNCOVERED");
  assert.equal(r.timedOut, true);
  assert.deepEqual(await withBudget(Promise.resolve({ status: "FAIL" }), 1000, "fast"), { status: "FAIL" }, "inside the budget the real verdict stands");
  assert.equal(precisionGate({ measured: 0.01, noise: 0.015 }).status, "UNCOVERED", "1 % gap under 2x a 1.5 % seed noise");
  assert.equal(precisionGate({ measured: 0.2, noise: 0.015 }), null, "20 % gap is resolvable");
  assert.equal(precisionGate({ measured: NaN, noise: 0.01 }).status, "UNCOVERED");
});

test("Q14 single-variable T1 variant comparator: enforces fixed seed & single axis and classifies against dual-seed noise floor", () => {
  const root = mkdtempSync(join(tmpdir(), "ee-t1-var-"));
  function makeVariant(tag, { seed = 0, caustics = true, maxBounces = 8, diffuse = 6, glossy = 6, transmission = 8, value = 1.0 } = {}) {
    const dir = join(root, "sceneA", tag);
    mkdirSync(dir, { recursive: true });
    const file = "main.combined.f32";
    const bytes = Buffer.from(new Float32Array([value, value, value]).buffer);
    const camera = { width: 1, height: 1, viewMatrix: [1], projectionMatrix: [1] };
    const meta = {
      width: 1,
      height: 1,
      samples: 1024,
      seed,
      caustics,
      maxBounces,
      lobeBounces: { diffuse, glossy, transmission },
      settings: {
        seed,
        samples: 1024,
        caustics_reflective: caustics,
        caustics_refractive: caustics,
        max_bounces: maxBounces,
        diffuse_bounces: diffuse,
        glossy_bounces: glossy,
        transmission_bounces: transmission
      },
      planes: { main: { combined: { file, components: 3 } } },
      outputs: { [file]: { bytes: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") } }
    };
    writeFileSync(join(dir, "scene.json"), JSON.stringify({ camera }));
    writeFileSync(join(dir, "meta.json"), JSON.stringify(meta));
    writeFileSync(join(dir, file), bytes);
    return { dir };
  }
  try {
    const base = makeVariant("base", { value: 1.0 });
    const noCaus = makeVariant("nocaus", { caustics: false, value: 0.98 });
    const diff8 = makeVariant("diff8", { maxBounces: 10, diffuse: 8, value: 1.002 });
    const wrongSeed = makeVariant("wrongseed", { seed: 1, caustics: false, value: 0.98 });
    const multiAxis = makeVariant("multiaxis", { maxBounces: 10, diffuse: 8, glossy: 8, value: 1.002 });

    const rCaus = compareSingleVariableVariant(base, noCaus, { axis: "caustics", dualSeedRelMad: [0.005, 0.005, 0.005] });
    assert.equal(rCaus.status, "PASS");
    assert.equal(rCaus.vsNoiseFloor.withinSeedNoiseFloor, false);

    const rDiff = compareSingleVariableVariant(base, diff8, { axis: "diffuse", dualSeedRelMad: [0.005, 0.005, 0.005] });
    assert.equal(rDiff.status, "PASS");
    assert.equal(rDiff.vsNoiseFloor.withinSeedNoiseFloor, true);

    const allUp = makeVariant("allup", { maxBounces: 10, diffuse: 8, glossy: 8, transmission: 10, value: 1.002 });
    const rAll = compareSingleVariableVariant(base, allUp, { axis: "all-lobes", dualSeedRelMad: [0.005, 0.005, 0.005] });
    assert.equal(rAll.status, "PASS");
    assert.equal(rAll.vsNoiseFloor.withinSeedNoiseFloor, true);

    assert.equal(compareSingleVariableVariant(base, wrongSeed, { axis: "caustics" }).status, "INVALID");
    assert.equal(compareSingleVariableVariant(base, multiAxis, { axis: "diffuse" }).status, "INVALID");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
