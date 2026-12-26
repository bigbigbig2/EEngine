// A3 reference identity, cost attribution and dynamic coverage (refactoring plan V2 §2.2 steps 5–7). CPU only.
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { abbaNetWin, buildViewportContext, computeScopeRoofline, evaluateAbba, resolveGpuProfile } from "../diagnostics/lib/roofline-model.mjs";
import { renderT1, verifyT1Cache } from "../diagnostics/oracles/t1-cycles/index.mjs";
import { CACHE_PROTOCOL, canonicalKey, checkT2Manifest, displayKey, flagshipLiveMeta, flagshipRequest, frameFile, readT2Frame, renderingKeys, sourceKey,
  verifyFlagshipInput, verifyFlagshipManifest, verifyFlagshipSeed, referenceFile } from "../diagnostics/lib/reference-cache.mjs";
import { heroReplaySpool } from "../diagnostics/lib/hero-baseline.mjs";
import { flagshipFixture } from "./helpers/flagship-fixture.mjs";
import { engineDisplayTransform } from "../diagnostics/lib/engine-display.mjs";
import { encodePng } from "../diagnostics/lib/png.mjs";
import { buildFlagshipReferences } from "../diagnostics/build-flagship-references.mjs";
import { auditSceneIdentity } from "../diagnostics/lib/scene-identity.mjs";
import { compareScaleInputs, frameIdentity, referenceIdentity, rendererInput, scaleRequest, verifyInput } from "../diagnostics/lib/capture-identity.mjs";
import { precisionGate, withBudget } from "../diagnostics/lib/l1-budget.mjs";
import { parseComparisonArgs, runComparison } from "../diagnostics/compare-renderers.mjs";
import { compareSeedPair } from "../diagnostics/t1-seed-noise.mjs";
import { compareSingleVariableVariant } from "../diagnostics/t1-variant-delta.mjs";
import { lightingParityAdapter } from "../diagnostics/browser/adapters.mjs";

const ROOT = resolve(import.meta.dirname, "../..");

test("R0.22: native seed and manifest consumers reject same-length mutations and invalidate only affected dependencies", () => {
  const directory = mkdtempSync(join(tmpdir(), "ee-r022-reference-"));
  try {
    const fixture = flagshipFixture(directory);
    const request = mode => flagshipRequest({ root: ROOT, ...fixture.paths, sceneId: fixture.sceneId, mode, blender: "5.3.0", samples: 128, maxBounces: 8 });
    const seed = prefix => verifyFlagshipSeed(directory, prefix, 0, request(prefix));
    verifyFlagshipManifest(directory, fixture.manifest);
    seed("source"); seed("canonical");
    const mutate = (file, change, check) => {
      const before = readFileSync(file);
      try { writeFileSync(file, change(before)); check(); } finally { writeFileSync(file, before); }
    };
    mutate(join(directory, "source_s0.f32"), bytes => { const changed = Buffer.from(bytes); changed[0] ^= 1; return changed; }, () => {
      assert.throws(() => seed("source"), /content changed/);
      assert.throws(() => verifyFlagshipManifest(directory, fixture.manifest), /content changed/);
      seed("canonical");
    });
    mutate(fixture.texture, () => "texture-b", () => {
      assert.throws(() => seed("source"), /dependency content changed/);
      seed("canonical");
    });
    mutate(fixture.environment, () => "environment-b", () => {
      assert.throws(() => seed("canonical"), /dependency content changed/);
      seed("source");
    });
    mutate(join(directory, "canonical_s0.f32"), bytes => { const changed = Buffer.from(bytes); changed[0] ^= 1; return changed; }, () => {
      assert.throws(() => seed("canonical"), /content changed/);
      seed("source");
    });
    mutate(fixture.paths.blendPath, bytes => Buffer.from(bytes.toString().replace("input", "inpuX")), () => {
      assert.throws(() => seed("source"), /snapshot/);
      seed("canonical");
    });
    mutate(fixture.paths.glbPath, bytes => Buffer.from(bytes.toString().replace("input", "inpuX")), () => {
      assert.throws(() => seed("canonical"), /GLB/);
      assert.throws(() => verifyFlagshipManifest(directory,fixture.manifest), /dependency content changed/);
      verifyFlagshipManifest(directory,fixture.manifest,{domains:["source"]}); // never qualifies B
      assert.throws(()=>verifyFlagshipManifest(directory,fixture.manifest,{domains:["unknown"]}), /Invalid explicitly selected/);
      seed("source");
    });
    mutate(fixture.paths.infoPath, bytes => { const info = JSON.parse(bytes); info.lights[0].intensity++; return JSON.stringify(info); }, () => {
      assert.throws(() => seed("canonical"), /request changed/);
      seed("source");
    });
    mutate(fixture.paths.infoPath, bytes => { const info = JSON.parse(bytes); info.directionalPortalProfiles = [{kind:"backface-reflection-hosek-sky-v1",strength:20,instances:[{nodeName:"windows.001",rayVisibility:{visible_camera:false}}]}]; return JSON.stringify(info); }, () => {
      assert.throws(() => seed("canonical"), /request changed/);
      assert.equal(request("canonical").sceneInfo.linear.directionalPortalProfiles[0].strength,20);
      seed("source");
    });
    mutate(fixture.paths.calibrationPath, () => '{"scale":{"point":2}}', () => {
      assert.throws(() => seed("canonical"), /request changed/);
      seed("source");
    });
    const canonicalBefore = request("canonical");
    mutate(fixture.paths.infoPath, bytes => { const info = JSON.parse(bytes); info.viewSettings.exposure = 2; return JSON.stringify(info); }, () => {
      assert.deepEqual(request("canonical"), canonicalBefore, "display does not invalidate B linear input");
      seed("canonical"); seed("source");
    });
    for (const change of [{ seed: 1 }, { quality: { ...fixture.requests.source.quality, samplesPerSeed: 256 } },
      { quality: { ...fixture.requests.source.quality, maxBounces: 9 } }, { blender: "5.4" }, { resolution: [8, 8] }]) {
      assert.throws(() => verifyFlagshipInput({ ...fixture.inputs.source, request: { ...fixture.requests.source, seed: 0 } },
        { ...fixture.requests.source, seed: 0, ...change }), /request changed/);
    }
    mutate(join(directory, "source_s0_meta.json"), bytes => { const meta = JSON.parse(bytes); meta.seed = 1; return JSON.stringify(meta); }, () => {
      assert.throws(() => seed("source"), /identity/);
    });
    mutate(join(directory, "source_s0_meta.json"), bytes => { const meta = JSON.parse(bytes); meta.settings.use_denoising = true; return JSON.stringify(meta); }, () => {
      assert.throws(() => seed("source"), /actual Cycles settings/);
    });
    const legacy = structuredClone(fixture.manifest); delete legacy.bindingProtocol;
    assert.throws(() => verifyFlagshipManifest(directory, legacy), /UNVERIFIED/);
    verifyFlagshipManifest(directory, fixture.manifest);
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

function auditPython() {
  const manifest = JSON.parse(readFileSync(join(ROOT, ".local/tools/toolchain-manifest.json"), "utf8")).pythonAudit;
  return { exe: process.env.EENGINE_PYTHON ?? manifest.exe, env: { ...process.env, PYTHONPATH: manifest.sitePackages, CUDA_VISIBLE_DEVICES: "", PYTHONIOENCODING: "utf-8" } };
}

test("R0.22: actual A/B/C CLI validates content, frame, camera and display before scoring, with no resize", () => {
  const directory = join(ROOT, ".local/validation/R0.22/cpu-abc");
  const fixture = flagshipFixture(directory);
  const python = auditPython();
  const outcomes = [];
  const check = (name, expected, change = () => {}) => {
    const before = new Map([fixture.liveMeta, fixture.liveF32, fixture.livePng, join(directory, "manifest.json"), join(directory, "source_s1_meta.json")].map(file => [file, readFileSync(file)]));
    try {
      change();
      const run = spawnSync(python.exe, [join(ROOT, "tools/diagnostics/compare-flagship-abc.py"), "--scene", fixture.sceneId,
        "--ref-dir", directory, "--live-f32", fixture.liveF32, "--live-png", fixture.livePng, "--out-dir", join(directory, "report"), "--cpu-metrics", "--validate-only"],
      { cwd: ROOT, env: python.env, encoding: "utf8", timeout: 10000 });
      assert.equal(run.error, undefined, name);
      const result = JSON.parse(run.stdout);
      outcomes.push({ name, expected, status: result.status, reason: result.reason ?? null, exitCode: run.status });
      writeFileSync(join(directory, name + "-live-meta.json"), readFileSync(fixture.liveMeta));
      assert.equal(result.status, expected, `${name}: ${run.stdout} ${run.stderr}`);
      assert.equal(run.status, expected === "VALID" ? 0 : expected === "UNCOVERED" ? 4 : 2, name);
    } finally { for (const [file, bytes] of before) writeFileSync(file, bytes); }
  };
  check("positive", "VALID");
  check("wrong-c-frame", "INVALID", () => { const meta = fixture.readMeta(); meta.viewFrame++; writeFileSync(fixture.liveMeta, JSON.stringify(meta)); });
  check("wrong-implementation", "INVALID", () => { const meta = fixture.readMeta(); meta.implementation.head = "unknown"; fixture.resealLive(meta); });
  check("wrong-reference", "INVALID", () => { const meta = fixture.readMeta(); meta.referenceKeys.linearKey = "0".repeat(64); fixture.resealLive(meta); });
  check("wrong-display", "INVALID", () => { const meta = fixture.readMeta(); meta.displayTransform.exposure = 2; fixture.resealLive(meta); });
  check("wrong-camera", "INVALID", () => { const meta = fixture.readMeta(); meta.camera.id = "other"; fixture.resealLive(meta); });
  check("same-length-live-content", "INVALID", () => { const bytes = readFileSync(fixture.liveF32); bytes[0] ^= 1; writeFileSync(fixture.liveF32, bytes); });
  check("wrong-display-size", "INVALID", () => {
    writeFileSync(fixture.livePng, encodePng(8, 8, new Uint8Array(8 * 8 * 4).fill(255)));
    const meta = fixture.readMeta(); meta.outputs["live_engine_display.png"] = referenceFile(fixture.livePng); fixture.resealLive(meta);
  });
  check("legacy-reference", "UNCOVERED", () => { const meta = structuredClone(fixture.manifest); delete meta.bindingProtocol; writeFileSync(join(directory, "manifest.json"), JSON.stringify(meta)); });
  check("mixed-seed-dependencies", "INVALID", () => {
    const file = join(directory, "source_s1_meta.json"); const meta = JSON.parse(readFileSync(file, "utf8"));
    meta.input.dependencies = []; writeFileSync(file, JSON.stringify(meta));
  });
  writeFileSync(join(directory, "controls.json"), JSON.stringify({ protocol: "eengine-r022-cpu-controls-v1", gpuRuns: 0, outcomes }, null, 2));
});


test("R0.30: live A/B/C reader checks every bound capture artifact, not only scored pixels", () => {
  const directory = mkdtempSync(join(tmpdir(), "ee-r030-live-artifacts-"));
  try {
    const fixture = flagshipFixture(directory);
    const canvas = join(directory, "live_canvas.png");
    const state = join(directory, "live_display_state.json");
    writeFileSync(canvas, encodePng(16, 16, new Uint8Array(16 * 16 * 4).fill(128)));
    writeFileSync(state, JSON.stringify({ viewFrame: fixture.meta.viewFrame }));
    const meta = fixture.readMeta();
    meta.outputs["live_canvas.png"] = referenceFile(canvas);
    meta.outputs["live_display_state.json"] = referenceFile(state);
    fixture.resealLive(meta);
    const python = auditPython();
    const verify = (expected) => {
      const run = spawnSync(python.exe, [join(ROOT, "tools/diagnostics/compare-flagship-abc.py"), "--scene", fixture.sceneId,
        "--ref-dir", directory, "--live-f32", fixture.liveF32, "--live-png", fixture.livePng, "--out-dir", join(directory, "report"), "--cpu-metrics", "--validate-only"],
      { cwd: ROOT, env: python.env, encoding: "utf8", timeout: 10000 });
      assert.equal(run.error, undefined);
      assert.equal(JSON.parse(run.stdout).status, expected, run.stdout + run.stderr);
      assert.equal(run.status, expected === "VALID" ? 0 : 2);
    };
    verify("VALID");
    for (const file of [state, canvas]) {
      const original = readFileSync(file);
      const mutated = Buffer.from(original);
      mutated[mutated.length - 1] ^= 1;
      try {
        writeFileSync(file, mutated);
        verify("INVALID");
      } finally { writeFileSync(file, original); }
    }
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test("R0.22: installed CPU FLIP returns scalar zero for identical images and correct known distributions", () => {
  const python = auditPython();
  const code = [
    "import sys, importlib.util, numpy as np, json, math",
    "sys.path.insert(0, sys.argv[1])",
    "spec=importlib.util.spec_from_file_location('flagship_abc',sys.argv[2]); m=importlib.util.module_from_spec(spec); spec.loader.exec_module(m)",
    "a=np.zeros((16,16,3),dtype=np.uint8); same=m.compute_flip(a,a)",
    "assert all(same[k]==0 for k in ['mean','median','p95','p99']); assert same['pixelsBelow0_1']==1 and same['channels']==1 and same['pixels']==256",
    "b=a.copy(); b[8,8,:]=255; pixel=m.compute_flip(a,b); assert 0<pixel['mean']<=1 and pixel['channels']==1",
    "known=m.scalar_error_stats(np.array([[0,.25],[.5,1]])); assert known['mean']==.4375 and known['median']==.375 and math.isclose(known['p95'],.925) and math.isclose(known['p99'],.985) and known['pixelsBelow0_1']==.25",
    "try: m.scalar_error_stats(np.zeros((2,2,3)))",
    "except ValueError: pass",
    "else: raise AssertionError('pseudocolor accepted')",
    "assert m.linear_stats(np.zeros((1,1,3)),np.zeros((1,1,3)))['meanAbsRgb']==0",
    "print(json.dumps({'same':same,'singlePixel':pixel,'known':known,'pseudocolorRejected':True,'gpuRuns':0}))"
  ].join("\n");
  const run = spawnSync(python.exe, ["-c", code, join(ROOT, "tools/diagnostics"), join(ROOT, "tools/diagnostics/compare-flagship-abc.py")],
    { env: python.env, encoding: "utf8", timeout: 15000 });
  assert.equal(run.status, 0, run.stderr);
  mkdirSync(join(ROOT, ".local/validation/R0.22"), { recursive: true });
  writeFileSync(join(ROOT, ".local/validation/R0.22/flip-scalar.json"), run.stdout);
});

test("R0.22: actual grading LUT content changes only the display key", async () => {
  const source = sourceKey({ sourceHash: "source", externalFiles: [], camera: "camera", lighting: "light", time: 0, quality: {}, blender: "5.3" });
  const first = await engineDisplayTransform(ROOT, { fixedExposure: 1, post: { colorGrading: { saturation: 1 } } });
  const changed = await engineDisplayTransform(ROOT, { fixedExposure: 1, post: { colorGrading: { saturation: 0 } } });
  assert.notEqual(first.info.lutHash, changed.info.lutHash);
  assert.notEqual(displayKey(source, first.info), displayKey(source, changed.info));
  assert.equal(sourceKey({ sourceHash: "source", externalFiles: [], camera: "camera", lighting: "light", time: 0, quality: {}, blender: "5.3" }), source);
});

test("R0.22: actual display-only producer reuses verified A/B linear files and refuses to re-sign corrupt seeds", async () => {
  const directory = mkdtempSync(join(tmpdir(), "ee-r022-display-"));
  const savedLog = console.log;
  try {
    const references = join(directory, "references");
    const fixture = flagshipFixture(join(references, "classroom/original"));
    const values = { scenes: "classroom", samples: "128", seeds: "0,1", "max-bounces": "8", "timeout-ms": "2000", "skip-render": true };
    const options = { referenceRoot: references, calibrationPath: fixture.paths.calibrationPath,
      sceneRegistry: { classroom: { blend: fixture.paths.blendPath, glb: fixture.paths.glbPath, sourceRoot: fixture.directory, assetDir: fixture.directory } } };
    const files = ["source_s0.f32", "source_s1.f32", "source_linear.f32", "canonical_s0.f32", "canonical_s1.f32", "canonical_linear.f32"];
    const before = files.map(name => ({ name, bytes: readFileSync(join(fixture.directory, name)), modified: statSync(join(fixture.directory, name)).mtimeMs }));
    console.log = () => {};
    await buildFlagshipReferences(values, options);
    const first = JSON.parse(readFileSync(join(fixture.directory, "manifest.json"), "utf8"));
    const displayState = join(directory, "display-state.json");
    writeFileSync(displayState, JSON.stringify({ fixedExposure: 1, post: { colorGrading: { saturation: 0 } } }));
    await buildFlagshipReferences({ ...values, "display-state": displayState }, options);
    const second = JSON.parse(readFileSync(join(fixture.directory, "manifest.json"), "utf8"));
    assert.equal(first.linearKey, second.linearKey);
    assert.equal(first.canonicalKey, second.canonicalKey);
    assert.notEqual(first.displayKeys.sourceEngine, second.displayKeys.sourceEngine);
    for (const prior of before) {
      assert.deepEqual(readFileSync(join(fixture.directory, prior.name)), prior.bytes);
      assert.equal(statSync(join(fixture.directory, prior.name)).mtimeMs, prior.modified, "linear file must not even be rewritten");
    }
    const bad = Buffer.from(before[0].bytes); bad[0] ^= 1;
    writeFileSync(join(fixture.directory, before[0].name), bad);
    await assert.rejects(buildFlagshipReferences(values, options), /content changed/);
    assert.deepEqual(JSON.parse(readFileSync(join(fixture.directory, "manifest.json"), "utf8")), second, "bad inputs must not replace the last valid manifest");
  } finally { console.log = savedLog; rmSync(directory, { recursive: true, force: true }); }
});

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
  const portal = compare((input) => { input.directionalPortalProfiles = [{kind:"backface-reflection-hosek-sky-v1",strength:20}]; input.exportStats.materialsNormalized={"legacy-face-dependent-emission":1,principled:2}; });
  assert.equal(portal.status,"FAIL"); assert.ok(portal.issues.some(i=>i.field==="lightHash"));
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

test("cost models: SSSR Trace and Denoise get different floors; screen probes without measured dispatches never get a fabricated floor", () => {
  const gpu = resolveGpuProfile("GTX 1650 Ti");
  const ctx = buildViewportContext({});
  const floor = (name) => computeScopeRoofline({ owner: "x", name, p50Ms: 1 }, gpu, ctx);
  const trace = floor("SssrRuntime/Refl/Trace"), denoise = floor("SssrRuntime/Refl/Denoise");
  assert.ok(trace.modeled && denoise.modeled && trace.tFloorMs > 0 && denoise.tFloorMs > 0);
  // Both move 36 B / quarter-px (same bandwidth floor); the stage models differ in ALU and texture work.
  assert.notEqual(trace.gflops, denoise.gflops);
  assert.ok(trace.tAluMs > denoise.tAluMs, "trace (360 flop/px) costs more ALU than denoise (140)");
  const fused = floor("GI/screen probes fused");
  assert.equal(fused.modeled, false);
  assert.equal(fused.eta, null);
  assert.equal(fused.tFloorMs, null);
  assert.equal(buildViewportContext({ renderScale: 0.67 }).pixelDenoiseCount, 640 * 360);
  assert.equal(buildViewportContext({ renderScale: 1 }).pixelDenoiseCount, 480 * 270);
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
  assert.equal(byId[389], undefined);
  assert.equal(byId[396], "HybridReflectionsRuntime/Refl/HitLightOverflow");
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
  assert.doesNotMatch(refl, /beginNativeComputePass\(encoder, 389,/);
  assert.match(refl, /beginNativeComputePass\(encoder, 396, \{ label: "Refl\/HitLightOverflow" \}\)/);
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

test("R0.30: flagshipLiveMeta rejects camera orientation, shift, and aspect drift; heroReplaySpool destroy is idempotent", () => {
  const dir = mkdtempSync(join(tmpdir(), "ee-r030-cam-"));
  try {
    const fixture = flagshipFixture(dir);
    const baseArgs = {
      sceneId: fixture.sceneId,
      reference: fixture.manifest,
      camera: fixture.info.cameras[0],
      actual: {
        viewFrame: 5,
        camera: {
          position: [0, 1, 3],
          view: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, -1, -3, 1],
          fov: 50,
          shift: [0, 0],
          aspect: 1,
          near: 0.1,
          far: 100
        },
        lighting: { source: "authored" },
        photography: { auto: false, fixed: 1 },
        event: 5
      },
      signal: { name: "physical_composite", grid: [16, 16], view: 5, frame: 8, ownerFrame: 4, stage: "physical.composite", serial: 9, units: "linear-rec709-cdm2" },
      displayTransform: fixture.manifest.displayTransform,
      implementation: { head: "1".repeat(40), dirtyHash: "2".repeat(64) },
      sampling: { settleFrames: 16, dt: 1 / 60 },
      outputs: { "live_linear.f32": referenceFile(fixture.liveF32), "live_engine_display.png": referenceFile(fixture.livePng) }
    };
    assert.ok(flagshipLiveMeta(baseArgs).captureKey);
    // Flipped camera forward (-Z -> +Z)
    assert.throws(() => flagshipLiveMeta({
      ...baseArgs,
      actual: { ...baseArgs.actual, camera: { ...baseArgs.actual.camera, view: [-1, 0, 0, 0, 0, 1, 0, 0, 0, 0, -1, 0, 0, -1, 3, 1] } }
    }), /differs from reference pose/);
    // Wrong lens shift
    assert.throws(() => flagshipLiveMeta({
      ...baseArgs,
      actual: { ...baseArgs.actual, camera: { ...baseArgs.actual.camera, shift: [0, 0.1] } }
    }), /differs from reference pose/);
    // Wrong aspect ratio
    assert.throws(() => flagshipLiveMeta({
      ...baseArgs,
      actual: { ...baseArgs.actual, camera: { ...baseArgs.actual.camera, aspect: 16 / 9 } }
    }), /differs from reference pose/);


    // The real hero pans by 0.25 output pixels per frame. A dot-product epsilon
    // that accepts a stationary camera misses the entire short trajectory.
    const width = 1920, height = 1080;
    const focal = height / (2 * Math.tan(50 * Math.PI / 360));
    const yaw = Math.atan(0.25 / focal);
    const c = Math.cos(yaw), s = Math.sin(yaw);
    const largeArgs = {
      ...baseArgs,
      signal: { ...baseArgs.signal, grid: [width, height] },
      actual: { ...baseArgs.actual, camera: { ...baseArgs.actual.camera, aspect: width / height } }
    };
    assert.ok(flagshipLiveMeta(largeArgs).captureKey);
    assert.throws(() => flagshipLiveMeta({
      ...largeArgs,
      actual: { ...largeArgs.actual, camera: {
        ...largeArgs.actual.camera, view: [c, 0, s, 0, 0, 1, 0, 0, -s, 0, c, 0, 3 * s, -1, -3 * c, 1]
      } }
    }), /differs from reference pose/, "a quarter-pixel yaw must not count as the original pose");
    const roll = Math.atan(0.25 / Math.hypot(width / 2, height / 2));
    const cr = Math.cos(roll), sr = Math.sin(roll);
    assert.throws(() => flagshipLiveMeta({
      ...largeArgs,
      actual: { ...largeArgs.actual, camera: {
        ...largeArgs.actual.camera, view: [cr, -sr, 0, 0, sr, cr, 0, 0, 0, 0, 1, 0, -sr, -cr, -3, 1]
      } }
    }), /differs from reference pose/, "roll shifts the corner even when forward is unchanged");

    // Spool cleanup is idempotent even when called twice after a failure
    const spool = heroReplaySpool(dir, 4, 4);
    spool.push({
      frame: 0,
      view: 1,
      hdr: new Float32Array(4 * 4 * 3),
      velocity: new Float32Array(4 * 4 * 2),
      instanceId: new Uint32Array(4 * 4),
      velocityValid: new Uint8Array(4 * 4)
    });
    spool.destroy();
    spool.destroy();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
