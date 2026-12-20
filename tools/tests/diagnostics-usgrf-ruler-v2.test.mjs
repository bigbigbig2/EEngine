// Self-calibration & negative-control tests for the USGRF Ruler-v2 verification upgrades:
// 1. Roofline: ContactAO half-res default floor (4x deflation fix), non-inflated GI/screen probes fused 13-stage floor,
//    expanded rules for ReSTIR DI / Cloud / CloudIBL / FogView / VSM / GI/rough specular / GI/LBVH,
//    and `minModeledTimeCoverage` anti-exemption check + `HybridReflectionsRuntime` P4 zero-when-off alias.
// 2. T1 Cycles multi-seed linear `.f32` ensemble (`combineT1SeedEnsemble`) unbiased variance 1/K averaging & rejection
//    of duplicate seeds, duplicate cache dirs, mismatched camera/settings, or non-finite pixels.
// 3. Parity gate (`parity.mjs`): `flipMedian`, `--require-judge` (`128 spp + OIDN` block), `worstRoiMeanMax`,
//    and `hdrFlipMeanMax` negative controls.
// 4. Closed-cavity multi-bounce T3 white-furnace detector (`detectClosedCavityFurnace`) across roughness cohorts.
import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  GPU_PROFILES,
  buildViewportContext,
  computeScopeRoofline,
  evaluateSteadyRoofline,
  evaluateZeroWhenOff
} from "../diagnostics/lib/roofline-model.mjs";
import { combineT1SeedEnsemble, t1Quality } from "../diagnostics/oracles/t1-cycles/index.mjs";
import { parseComparisonArgs } from "../diagnostics/compare-renderers.mjs";
import { gate, parseParityArgs } from "../diagnostics/parity.mjs";
import { PHENOMENA_KEYS } from "../diagnostics/lib/phenomena.mjs";
import { execFileSync } from "node:child_process";
import { detectClosedCavityFurnace } from "../diagnostics/detectors/furnace.mjs";
import {
  computeParaxialCurvatureVirtualPoint,
  detectDirectionalSpecularOcclusion,
  detectDualLobeClearcoatSeparation,
  detectThinBlockerOcclusion,
  evaluateCurvedVirtualMotion,
  projectPinholePx,
  solveExactFermatReflectionPoint
} from "../diagnostics/detectors/occlusion-reflection.mjs";
import {
  auditPsoColdCompileAndStreamingTail,
  auditSparseTileClosurePool,
  detectCoplanarWinnerCorruption,
  detectVtMipSeamAndIndexSpill,
  verifyProvokingMeshlet8Bit
} from "../diagnostics/detectors/surface-closure-pso.mjs";
import { selectCases } from "../diagnostics/gate.mjs";

const ROOT = resolve(import.meta.dirname, "../..");

test("Ruler-v2 Roofline: ContactAO defaults to half-res quarterPixels (0.054 ms) and GI/screen probes fused exposes 3.48 ms debt", () => {
  const gpu = GPU_PROFILES["gtx-1650-ti"];
  const ctxHalf = buildViewportContext({ outputWidth: 1920, outputHeight: 1080, renderScale: 1.0 });
  const ctxFull = buildViewportContext({ outputWidth: 1920, outputHeight: 1080, renderScale: 1.0, contactAoHalfRes: false });

  const aoHalf = computeScopeRoofline({ owner: "ContactAoPass", name: "ContactAO/horizon & LDS bilateral", p50Ms: 0.48 }, gpu, ctxHalf);
  const aoFull = computeScopeRoofline({ owner: "ContactAoPass", name: "ContactAO/horizon & LDS bilateral", p50Ms: 0.48 }, gpu, ctxFull);
  assert.equal(aoHalf.unit, "quarter-px");
  assert.equal(aoFull.unit, "internal-px");
  assert.ok(Math.abs(aoFull.tFloorMs / aoHalf.tFloorMs - 4.0) < 0.01, "full-res AO floor is 4x half-res floor");
  assert.ok(aoHalf.tFloorMs < 0.06, `1080p half-res ContactAO floor (${aoHalf.tFloorMs} ms) is ~0.054 ms, not 0.216 ms`);

  // With realistic per-probe placement/project/reproject and 50% Hi-Z miss rate, A3's 3.48 ms screen-probe span is flagged as roofline-debt (< 15% eta).
  const fused = computeScopeRoofline({ owner: "GI", name: "GI/screen probes fused", p50Ms: 3.48 }, gpu, ctxHalf);
  assert.equal(fused.modeled, true);
  assert.ok(fused.tFloorMs < 0.40, `non-inflated 13-stage floor (${fused.tFloorMs} ms) is below 0.40 ms`);
  assert.equal(fused.status, "roofline-debt", "3.48 ms fused screen probes can no longer hide behind an inflated 0.54 ms floor");
});

test("Ruler-v2 Roofline: ReSTIR DI, Cloud/CloudIBL, FogView, VSM, GI/rough specular, GI/LBVH and minModeledTimeCoverage are modeled", () => {
  const gpu = GPU_PROFILES["gtx-1650-ti"];
  const ctx = buildViewportContext({ outputWidth: 1920, outputHeight: 1080, renderScale: 0.67 });
  const mustModel = [
    ["SunShadowPass", "SunShadow/classify & pre-march"],
    ["SunShadowPass", "SunShadow/CWBVH-8 active tiles"],
    ["SunShadowPass", "SunShadow/SIGMA-Pyramid"],
    ["OpaqueDeferredLightingPass", "MegaLights/VNDF split-lobe"],
    ["OpaqueDeferredLightingPass", "MegaLights/ReBLUR-lite"],
    ["SharedShadowVolumePass", "SharedShadowVolume/froxel"],
    ["GI", "GI/rough specular"],
    ["GI", "GI/LBVH build & refit"],
    ["Cloud", "Cloud/solar BSM"],
    ["Cloud", "Cloud/view integration"],
    ["Cloud", "Cloud/temporal resolve"],
    ["CloudIBL", "CloudIBL/capture"],
    ["CloudIBL", "CloudIBL/GGX"],
    ["FogView", "FogView/inject & scatter"],
    ["FogView", "FogView/integrate"],
    ["Fog", "Camera joint transmission prefix"],
    ["WorldWeatherClipmap", "WorldWeatherClipmap/update"],
    ["VsmAtlasRasterPass", "VsmAtlasRasterPass/addToGraph/render-1"],
    ["VsmReceiverDemandPass", "VsmReceiverDemandPass/addToGraph/compute-1"],
    ["LocalVsmPass", "LocalVSM/raster"],
    ["HybridReflectionsRuntime", "HybridReflectionsRuntime/Refl/ClassifyBinSort"],
    ["HybridReflectionsRuntime", "HybridReflectionsRuntime/Refl/TraceGeometry"],
    ["HybridReflectionsRuntime", "HybridReflectionsRuntime/Refl/ShadeHits"],
    ["HybridReflectionsRuntime", "HybridReflectionsRuntime/Refl/Trace"],
    ["HybridReflectionsRuntime", "HybridReflectionsRuntime/Refl/Denoise"]
  ];
  for (const [owner, name] of mustModel) {
    const res = computeScopeRoofline({ owner, name, p50Ms: 0.3 }, gpu, ctx);
    assert.equal(res.modeled, true, `${owner}/${name} must be modeled`);
    assert.ok(res.tFloorMs > 0, `${owner}/${name} floor > 0`);
  }

  const envClear = computeScopeRoofline({ owner: "Cloud", name: "Environment/empty input clear", p50Ms: 0.2 }, gpu, ctx);
  const envResolve = computeScopeRoofline({ owner: "EnvironmentResolvePass", name: "EnvironmentResolvePass/addToGraph/compute-1", p50Ms: 0.2 }, gpu, ctx);
  assert.equal(envClear.readMiB, 0, "Scope 264 loadOp:clear pass performs zero reads and must not inherit EnvironmentResolvePass floor");
  assert.ok(envClear.tFloorMs < envResolve.tFloorMs * 0.5, "empty input clear floor is < 50% of full EnvironmentResolvePass floor");
  const sunStage1 = computeScopeRoofline({ owner: "SunShadowPass", name: "SunShadow/classify & pre-march", p50Ms: 0.12 }, gpu, ctx);
  assert.equal(sunStage1.modeled, true);
  const megaV2 = computeScopeRoofline({ owner: "OpaqueDeferredLightingPass", name: "MegaLights/VNDF split-lobe", p50Ms: 0.25 }, gpu, ctx);
  assert.equal(megaV2.modeled, true);
  const shv = computeScopeRoofline({ owner: "SharedShadowVolumePass", name: "SharedShadowVolume/froxel", p50Ms: 0.05 }, gpu, ctx);
  assert.equal(shv.modeled, true);

  // Anti-exemption check: an unmodeled 5.0 ms hotspot fails when minModeledTimeCoverage = 0.85 is enforced.
  const capture = {
    hasTimestampQuery: true,
    timestampResolution: { samples: 64, gcdNs: "32", quantized: false },
    clock: { before: { available: true, smMHz: 1860, memMHz: 6000 }, after: { available: true, smMHz: 1860, memMHz: 6000 } },
    gpuCommandMs: { p50: 5.5, p95: 5.7, p99: 5.8, max: 6.0 },
    gpuProductionUnionMs: { p50: 5.4 },
    gpuUnattributedMs: { p50: 0.1 },
    allScopes: [
      { owner: "SurfacePresentPass", name: "SurfacePresentPass/addToGraph/render-1", p50Ms: 0.35 },
      { owner: "CustomPass", name: "CustomPass/unmodeled-heavy-work", p50Ms: 5.05 }
    ]
  };
  const gated = evaluateSteadyRoofline({
    capture,
    gpuProfile: "gtx-1650-ti",
    thresholds: { minModeledTimeCoverage: 0.85 }
  });
  assert.equal(gated.status, "FAIL");
  assert.equal(gated.checks.modeledCoverageMet, false);
  assert.ok(gated.frame.modeledTimeCoverage < 0.10);

  // HybridReflectionsRuntime alias is caught by P4 zero-when-off under both `sssr` and `reflections`.
  const leakyFg = {
    available: true,
    passes: [{ name: "HybridReflectionsRuntime/Refl/Trace", owner: "HybridReflectionsRuntime", culled: false }]
  };
  const leakyMem = { topOwners: [{ owner: "HybridReflectionsRuntime", bytes: 8388608 }] };
  assert.equal(evaluateZeroWhenOff({ feature: "sssr", frameGraph: leakyFg, memoryAudit: leakyMem }).status, "FAIL");
  assert.equal(evaluateZeroWhenOff({ feature: "reflections", frameGraph: leakyFg, memoryAudit: leakyMem }).status, "FAIL");
});

test("Ruler-v2 T1 multi-seed ensemble: unbiased linear average scales variance by 1/K and rejects duplicate seeds or mismatched identity", () => {
  const root = mkdtempSync(join(tmpdir(), "ee-t1-ens-"));
  const writeSeedDir = (tag, seed, rgbValues, { samples = 1024, view = 0 } = {}) => {
    const dir = join(root, tag);
    mkdirSync(dir, { recursive: true });
    const file = "main.combined.f32";
    const posFile = "main.position.f32";
    const bytes = Buffer.from(new Float32Array(rgbValues).buffer);
    const posBytes = Buffer.from(new Float32Array([1, 2, 3, 4, 5, 6]).buffer);
    const meta = {
      width: 2,
      height: 1,
      samples,
      seed,
      tier: "judge",
      blenderVersion: "5.3.0",
      settings: { seed, samples, judge: true, denoise: false, filterGlossy: 0, caustics: true },
      planes: {
        main: {
          combined: { file, components: 3 },
          position: { file: posFile, components: 3 }
        },
        sun: {}
      },
      outputs: {
        [file]: { bytes: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") },
        [posFile]: { bytes: posBytes.length, sha256: createHash("sha256").update(posBytes).digest("hex") }
      }
    };
    writeFileSync(join(dir, "scene.json"), JSON.stringify({ camera: { width: 2, height: 1, viewMatrix: [view] } }));
    writeFileSync(join(dir, "meta.json"), JSON.stringify(meta));
    writeFileSync(join(dir, file), bytes);
    writeFileSync(join(dir, posFile), posBytes);
    return dir;
  };

  try {
    const d0 = writeSeedDir("s0", 0, [1.0, 2.0, 3.0, 10.0, 0.0, 2.0]);
    const d1 = writeSeedDir("s1", 1, [3.0, 2.0, 1.0, 2.0, 4.0, 2.0]);
    const d2 = writeSeedDir("s2", 2, [1.2, 2.0, 2.8, 9.0, 0.5, 2.0]);
    const d3 = writeSeedDir("s3", 3, [2.8, 2.0, 1.2, 3.0, 3.5, 2.0]);

    const ens = combineT1SeedEnsemble([d0, d1, d2, d3], { blender: "5.3.0" });
    assert.equal(ens.status, "VALID");
    assert.equal(ens.seedCount, 4);
    assert.equal(ens.effectiveSamples, 4096);
    assert.deepEqual([...ens.main.combined].map((x) => +x.toFixed(4)), [2.0, 2.0, 2.0, 6.0, 2.0, 2.0]);
    assert.equal(ens.splitHalfRelMad[0], 0, "symmetric first-half vs second-half pair cancels to 0 MAD");

    // Streaming planes filter + t1Quality skipSunRender cache-key isolation
    const ensMainOnly = combineT1SeedEnsemble([d0, d1], { blender: "5.3.0", planes: ["main.combined"] });
    assert.equal(ensMainOnly.status, "VALID");
    assert.ok(ensMainOnly.main.combined instanceof Float32Array);
    assert.equal(Object.keys(ensMainOnly.sun).length, 0);
    const qBase = t1Quality({ samples: 1024, sunSamples: 64, maxBounces: 8, contactAoDistance: 1, denoise: false, caustics: true, seed: 1, judge: true });
    const qNoSun = t1Quality({ samples: 1024, sunSamples: 64, maxBounces: 8, contactAoDistance: 1, denoise: false, caustics: true, seed: 1, judge: true, skipSunRender: true });
    assert.equal("noSun" in qBase, false, "default skipSunRender=false keeps existing R0b cache hash unchanged");
    assert.equal(qNoSun.noSun, true, "skipSunRender=true isolates no-sun auxiliary seed cache directory");

    // Negative controls: < 2 runs, duplicate dir, duplicate seed, mismatched samples, mismatched camera, NaN pixel
    assert.equal(combineT1SeedEnsemble([d0]).status, "INVALID");
    assert.equal(combineT1SeedEnsemble([d0, d0]).status, "INVALID");
    const dupSeed = writeSeedDir("s0_dup", 0, [1, 1, 1, 1, 1, 1]);
    assert.equal(combineT1SeedEnsemble([d0, dupSeed]).status, "INVALID");
    const wrongSpp = writeSeedDir("s_128", 4, [1, 1, 1, 1, 1, 1], { samples: 128 });
    assert.equal(combineT1SeedEnsemble([d0, wrongSpp]).status, "INVALID");
    const wrongCam = writeSeedDir("s_cam", 5, [1, 1, 1, 1, 1, 1], { view: 9 });
    assert.equal(combineT1SeedEnsemble([d0, wrongCam]).status, "INVALID");
    const nanSeed = writeSeedDir("s_nan", 6, [NaN, 1, 1, 1, 1, 1]);
    assert.equal(combineT1SeedEnsemble([d0, nanSeed]).status, "INVALID");

    // CLI argument checks for --seed-count and --require-judge
    const cmpArgs = parseComparisonArgs(["--reference", "--seed", "2", "--seed-count", "8"]);
    assert.equal(cmpArgs.seed, 2);
    assert.equal(cmpArgs.seedCount, 8);
    assert.throws(() => parseComparisonArgs(["--seed-count", "0"]), /seed-count/);
    const parArgs = parseParityArgs(["--require-judge", "--seed-count", "8"]);
    assert.equal(parArgs.requireJudge, true);
    assert.equal(parArgs.reference, true);
    assert.equal(parArgs.seedCount, 8);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("Ruler-v2 parity gate: enforces flipMedian, --require-judge (8-seed ensemble + blocks 128 spp + OIDN), worstRoiMeanMax and hdrFlipMeanMax", async () => {
  const { validateCapturedTermChannels } = await import("../diagnostics/terms-check.mjs");
  const fullCard = () => Object.fromEntries(PHENOMENA_KEYS.map((k) => [k, { s: "到位" }]));
  const cards = { hall: fullCard() };
  const baseParity = { jodMin: 9.5, flipMeanMax: 0.05, flipMedianMax: 0.05, flipBelow01Min: 0.9, scorecardAllPass: true };
  const validEnsemble = {
    seedCount: 8,
    seeds: [0, 1, 2, 3, 4, 5, 6, 7],
    dirs: ["d0", "d1", "d2", "d3", "d4", "d5", "d6", "d7"],
    samplesPerSeed: 1024,
    effectiveSamples: 8192
  };
  const makePose = (
    engineOver = {},
    cyclesOptions = { judge: true, denoise: false, caustics: true, filterGlossy: 0, samples: 1024, sunSamples: 64 },
    seedEnsemble = validEnsemble
  ) => ({
    id: "hall",
    cycles: {
      options: cyclesOptions,
      ...(seedEnsemble !== null ? { seedEnsemble } : {})
    },
    metrics: {
      displaySelfCheck: { pass: true },
      engine: {
        jod: 9.72,
        flipMean: 0.038,
        flipMedian: 0.029,
        pixelsBelow0_1: 0.94,
        local: { worstRoiMean: 0.14 },
        hdr: { hdrFlipMean: 0.08 },
        ...engineOver
      }
    }
  });

  assert.equal(gate({ requested: ["hall"], poses: [makePose()] }, baseParity, cards, { requireJudge: true }).status, "PASS");

  // Single-seed (missing seedEnsemble) or <8 unique seeds MUST be rejected as INVALID under --require-judge!
  assert.equal(
    gate({ requested: ["hall"], poses: [makePose({}, undefined, null)] }, baseParity, cards, { requireJudge: true }).status,
    "INVALID"
  );
  assert.equal(
    gate(
      {
        requested: ["hall"],
        poses: [makePose({}, undefined, { ...validEnsemble, seeds: [0, 1, 2, 3, 4, 5, 6, 6] })]
      },
      baseParity,
      cards,
      { requireJudge: true }
    ).status,
    "INVALID"
  );

  // terms-check.mjs: early-break uncaptured trailing channels must return UNCOVERED cleanly (no TypeError),
  // and missing meta.frameCount across all channels must return INVALID (not silently Set.size === 1).
  const partialTerms = { term_sun: { available: false, reason: "debug plane disabled" } };
  const uncoveredCheck = validateCapturedTermChannels(partialTerms, ["term_sun", "term_local", "term_total"]);
  assert.equal(uncoveredCheck.ok, false);
  assert.equal(uncoveredCheck.verdict.status, "UNCOVERED");
  const missingFrameMeta = {
    term_sun: { available: true, width: 4, height: 4, meta: {} },
    term_total: { available: true, width: 4, height: 4, meta: {} }
  };
  const missingFrameCheck = validateCapturedTermChannels(missingFrameMeta, ["term_sun", "term_total"]);
  assert.equal(missingFrameCheck.ok, false);
  assert.equal(missingFrameCheck.verdict.status, "INVALID");

  // flipMedian > 0.05 independently fails even if flipMean <= 0.05
  assert.equal(gate({ requested: ["hall"], poses: [makePose({ flipMedian: 0.058 })] }, baseParity, cards).status, "FAIL");

  // 128 spp + OIDN iterative tier AND decomposition overrides (--no-caustics / filterGlossy / truncated bounces)
  // are all blocked as INVALID when requireJudge is active
  const iterativePose = makePose({}, { judge: false, denoise: true, samples: 128 });
  const blocked = gate({ requested: ["hall"], poses: [iterativePose] }, baseParity, cards, { requireJudge: true });
  assert.equal(blocked.status, "INVALID");
  assert.equal(blocked.poses[0].checks.referenceTier, "INVALID");

  for (const badOpts of [
    { judge: true, denoise: false, caustics: false, filterGlossy: 0, samples: 1024, sunSamples: 64 },
    { judge: true, denoise: false, caustics: true, filterGlossy: 1, samples: 1024, sunSamples: 64 },
    { judge: true, denoise: false, caustics: true, filterGlossy: 0, samples: 256, sunSamples: 64 },
    { judge: true, denoise: false, caustics: true, filterGlossy: 0, samples: 1024, sunSamples: 64, maxBounces: 2 },
    { judge: true, denoise: false, caustics: true, filterGlossy: 0, samples: 1024, sunSamples: 64, lobeBounces: { diffuse: 1 } }
  ]) {
    const decomp = gate({ requested: ["hall"], poses: [makePose({}, badOpts)] }, baseParity, cards, { requireJudge: true });
    assert.equal(decomp.status, "INVALID", `decomposition options ${JSON.stringify(badOpts)} must be INVALID under --require-judge`);
    assert.equal(decomp.poses[0].checks.referenceTier, "INVALID");
  }

  // Optional local worst-ROI and HDR-FLIP hard gates trigger FAIL when exceeded
  const strictLocal = { ...baseParity, worstRoiMeanMax: 0.12 };
  assert.equal(gate({ requested: ["hall"], poses: [makePose()] }, strictLocal, cards).status, "FAIL");
  const strictHdr = { ...baseParity, hdrFlipMeanMax: 0.06 };
  assert.equal(gate({ requested: ["hall"], poses: [makePose()] }, strictHdr, cards).status, "FAIL");
});

test("Ruler-v2 closed-cavity T3 white-furnace detector: catches energy gain, AO double-occlusion loss and glossy handoff seams", () => {
  const width = 12;
  const height = 10;
  const n = width * height;
  const roughness = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    roughness[i] = i < 40 ? 0.08 : i < 80 ? 0.28 : 0.72;
  }

  // Exact conservation across mirror / glossy / rough -> PASS
  const cleanHdr = new Float32Array(n * 3).fill(2.5);
  const ok = detectClosedCavityFurnace({ width, height, hdr: cleanHdr, roughness, expectedRadiance: 2.5 });
  assert.equal(ok.status, "PASS");
  assert.equal(ok.metrics.signedRelBias, 0);
  assert.equal(ok.metrics.maxRoughnessSeamStepRel, 0);

  // Inject +8% energy gain in glossy cohort (`r = 0.28` GI + SSSR double-counting) -> FAIL
  const seamHdr = Float32Array.from(cleanHdr);
  for (let i = 40; i < 80; i++) {
    seamHdr[i * 3] = 2.72;
    seamHdr[i * 3 + 1] = 2.72;
    seamHdr[i * 3 + 2] = 2.72;
  }
  const seam = detectClosedCavityFurnace({ width, height, hdr: seamHdr, roughness, expectedRadiance: 2.5 });
  assert.equal(seam.status, "FAIL");
  assert.ok(seam.metrics.maxRoughnessSeamStepRel > 0.08);
  assert.ok(seam.metrics.maxEnergyGainRel > 0.08);

  // Inject -12% AO * GI double-occlusion darkening -> FAIL
  const darkHdr = new Float32Array(n * 3).fill(2.5 * 0.88);
  const dark = detectClosedCavityFurnace({ width, height, hdr: darkHdr, roughness, expectedRadiance: 2.5 });
  assert.equal(dark.status, "FAIL");
  assert.ok(dark.metrics.maxEnergyLossRel >= 0.119);
});

test("Ruler-v2 source-map: environment/weather shaders select pg-lighting-parity alongside white-furnace and gi-lab", () => {
  const map = JSON.parse(readFileSync(resolve(ROOT, "tools/diagnostics/source-map.json"), "utf8"));
  for (const file of [
    "engine/src/shaders/clouds.ts",
    "engine/src/shaders/atmosphere/volumetric_fog.ts",
    "engine/src/shaders/native/native_surface_weather.ts"
  ]) {
    const sel = selectCases([file], map);
    const ids = sel.cases.map((c) => c.id).sort();
    assert.deepEqual(ids, ["pg-lighting-parity", "pg-seed-gi-lab", "pg-t3-white-furnace"], file);
  }
});

test("Ruler-v2 occlusion & reflection detectors: catch thin-blocker horizon halos, double-AO, crevice specular leaks, dual-lobe crosstalk and curved R9 overshoot", () => {
  const pxCount = 16;
  const maskFirstHalf = new Uint8Array(pxCount);
  const maskSecondHalf = new Uint8Array(pxCount);
  for (let i = 0; i < pxCount; i++) {
    if (i < 8) {
      maskFirstHalf[i] = 1;
    } else {
      maskSecondHalf[i] = 1;
    }
  }

  // 1) Thin-blocker VBAO & [0.15, 0.35 m] overlap ratio check
  const cycDiff = new Float32Array(pxCount * 3);
  const engVbao = new Float32Array(pxCount * 3);
  const engHorizonDouble = new Float32Array(pxCount * 3);
  for (let i = 0; i < pxCount; i++) {
    const gt = i < 8 ? 0.862 : 0.824;
    const vbao = i < 8 ? 0.874 : 0.824; // +1.4% thin pipe, 0.0% overlap
    const bad = i < 8 ? 0.697 : 0.707;  // -19.2% horizon wall, -14.3% unpartitioned overlap
    cycDiff.set([gt, gt, gt], i * 3);
    engVbao.set([vbao, vbao, vbao], i * 3);
    engHorizonDouble.set([bad, bad, bad], i * 3);
  }
  assert.equal(
    detectThinBlockerOcclusion({
      engineDiffInd: engVbao,
      cyclesDiffInd: cycDiff,
      thinShadowMask: maskFirstHalf,
      overlapBandMask: maskSecondHalf
    }).status,
    "PASS"
  );
  const badThin = detectThinBlockerOcclusion({
    engineDiffInd: engHorizonDouble,
    cyclesDiffInd: cycDiff,
    thinShadowMask: maskFirstHalf,
    overlapBandMask: maskSecondHalf
  });
  assert.equal(badThin.status, "FAIL");
  assert.ok(badThin.metrics.thinSignedRelBias < -0.18);
  assert.ok(badThin.metrics.overlapSignedRelBias < -0.13);

  // 2) Directional Bitmask-GGX Specular Occlusion (grazing into crevice vs away toward open window)
  const cycSpec = new Float32Array(pxCount * 3);
  const engBitmaskSo = new Float32Array(pxCount * 3);
  const engIsoLagarde = new Float32Array(pxCount * 3);
  for (let i = 0; i < pxCount; i++) {
    const gt = i < 8 ? 0.01 : 1.0;
    const bitmask = i < 8 ? 0.012 : 0.99;
    const lagarde = 0.717; // leaks into crevice AND over-darkens toward window
    cycSpec.set([gt, gt, gt], i * 3);
    engBitmaskSo.set([bitmask, bitmask, bitmask], i * 3);
    engIsoLagarde.set([lagarde, lagarde, lagarde], i * 3);
  }
  assert.equal(
    detectDirectionalSpecularOcclusion({
      engineSpecInd: engBitmaskSo,
      cyclesSpecInd: cycSpec,
      intoCreviceMask: maskFirstHalf,
      towardWindowMask: maskSecondHalf
    }).status,
    "PASS"
  );
  const badSo = detectDirectionalSpecularOcclusion({
    engineSpecInd: engIsoLagarde,
    cyclesSpecInd: cycSpec,
    intoCreviceMask: maskFirstHalf,
    towardWindowMask: maskSecondHalf
  });
  assert.equal(badSo.status, "FAIL");
  assert.ok(badSo.metrics.creviceNormalizedLeak > 0.65);
  assert.ok(badSo.metrics.windowSignedRelBias < -0.25);

  // 3) Split-Regime Dual-Lobe Clearcoat + Colored Metallic Base separation
  const cycCoat = new Float32Array(pxCount * 3);
  const engSplit = new Float32Array(pxCount * 3);
  const engSingleBufCrosstalk = new Float32Array(pxCount * 3);
  for (let i = 0; i < pxCount; i++) {
    if (i < 8) {
      // Crisp white dielectric coat highlight + warm gold base
      cycCoat.set([6.65, 6.13, 5.92], i * 3);
      engSplit.set([6.67, 6.12, 5.92], i * 3);
      engSingleBufCrosstalk.set([9.81, 6.67, 2.06], i * 3); // 46.5% yellow-orange crosstalk
    } else {
      // Tilted gold metallic base flank away from coat highlight
      cycCoat.set([1.04, 0.55, 0.19], i * 3);
      engSplit.set([1.06, 0.54, 0.19], i * 3);
      engSingleBufCrosstalk.set([75.9, 53.1, 16.6], i * 3); // live coat-blur highlight stealing
    }
  }
  assert.equal(
    detectDualLobeClearcoatSeparation({
      engineSpecInd: engSplit,
      cyclesSpecInd: cycCoat,
      coatHighlightMask: maskFirstHalf,
      tiltedBaseFlankMask: maskSecondHalf
    }).status,
    "PASS"
  );
  const badCoat = detectDualLobeClearcoatSeparation({
    engineSpecInd: engSingleBufCrosstalk,
    cyclesSpecInd: cycCoat,
    coatHighlightMask: maskFirstHalf,
    tiltedBaseFlankMask: maskSecondHalf
  });
  assert.equal(badCoat.status, "FAIL");
  assert.ok(badCoat.metrics.coatChromaError > 0.10);
  assert.ok(badCoat.metrics.baseRatio > 50);

  // 4) 3D Fermat Paraxial Curvature-Velocity Virtual Motion (`R9`) across flat & convex R=0.5m sphere
  const motionCases = [
    {
      id: "flat-cam-pan",
      reflectorRadius: Infinity,
      cameraCur: [0, 0, 2.2],
      cameraPrev: [-0.045, 0, 2.2],
      targetCur: [0.3, 0.2, 1.4],
      targetPrev: [0.3, 0.2, 1.4]
    },
    {
      id: "flat-static-cam-moving-obj",
      reflectorRadius: Infinity,
      cameraCur: [0, 0, 2.2],
      cameraPrev: [0, 0, 2.2],
      targetCur: [0.3, 0.2, 1.4],
      targetPrev: [0.24, 0.22, 1.4]
    },
    {
      id: "convex-sphere-cam-pan",
      reflectorRadius: 0.5,
      cameraCur: [0, 0, 2.2],
      cameraPrev: [-0.045, 0, 2.2],
      targetCur: [0.35, 0.25, 2.8],
      targetPrev: [0.35, 0.25, 2.8]
    },
    {
      id: "convex-sphere-cam-and-obj-move",
      reflectorRadius: 0.5,
      cameraCur: [0, 0, 2.2],
      cameraPrev: [-0.045, 0, 2.2],
      targetCur: [0.35, 0.25, 2.8],
      targetPrev: [0.27, 0.27, 2.8]
    },
    {
      id: "flat-mirror-translate-with-cam-and-obj",
      reflectorRadius: Infinity,
      reflectorCenterCur: [0, 0, 0],
      reflectorCenterPrev: [0.15, 0, -0.05],
      cameraCur: [0, 0, 2.2],
      cameraPrev: [-0.045, 0, 2.2],
      targetCur: [0.3, 0.2, 1.4],
      targetPrev: [0.24, 0.22, 1.4]
    },
    {
      id: "convex-sphere-all-three-move",
      reflectorRadius: 0.5,
      reflectorCenterCur: [0, 0, 0],
      reflectorCenterPrev: [0.03, 0.01, -0.02],
      cameraCur: [0, 0, 2.2],
      cameraPrev: [-0.045, 0, 2.2],
      targetCur: [0.35, 0.25, 2.8],
      targetPrev: [0.27, 0.27, 2.8]
    }
  ];
  const r9Ok = evaluateCurvedVirtualMotion(motionCases, { maxEpePx: 0.25 });
  assert.equal(r9Ok.status, "PASS");
  assert.ok(r9Ok.metrics.worstEpePx < 0.08, `expected <= 0.08 px EPE, got ${r9Ok.metrics.worstEpePx}`);

  // Negative control: planar zero-curvature + unmagnified target displacement (NRD #93 trap) on convex R=0.5m sphere blows up > 30 px!
  const sphereCase = motionCases[3];
  const xCur = solveExactFermatReflectionPoint({
    cameraPos: sphereCase.cameraCur,
    targetPos: sphereCase.targetCur,
    reflectorRadius: 0.5
  });
  const naiveVirt = computeParaxialCurvatureVirtualPoint({
    cameraCur: sphereCase.cameraCur,
    reflectorPosCur: xCur,
    normalCur: [xCur[0] * 2, xCur[1] * 2, xCur[2] * 2],
    curvatureKappa: 0, // wrongly ignoring sphere curvature kappa = 2.0 m^-1!
    targetPosCur: sphereCase.targetCur,
    targetPosPrev: sphereCase.targetPrev
  });
  const naivePx = projectPinholePx(naiveVirt, sphereCase.cameraPrev, 1920, 1080, (50 * Math.PI) / 180);
  const r9Bad = evaluateCurvedVirtualMotion([{ ...sphereCase, predictedPrevPx: naivePx }], { maxEpePx: 0.25 });
  assert.equal(r9Bad.status, "FAIL");
  assert.ok(r9Bad.metrics.worstEpePx > 25, `expected planar overshoot > 25 px, got ${r9Bad.metrics.worstEpePx}`);
});

function resolveAuditPython() {
  if (process.env.EENGINE_PYTHON) {
    return { exe: process.env.EENGINE_PYTHON, sitePackages: process.env.PYTHONPATH ?? "" };
  }
  const mf = join(ROOT, ".local/tools/toolchain-manifest.json");
  if (existsSync(mf)) {
    const py = JSON.parse(readFileSync(mf, "utf8")).pythonAudit;
    if (py?.exe && existsSync(py.exe)) {
      return { exe: py.exe, sitePackages: py.sitePackages ?? "" };
    }
  }
  return { exe: process.platform === "win32" ? "python" : "python3", sitePackages: process.env.PYTHONPATH ?? "" };
}

test("Ruler-v2 component-ledger.py self-test: un-eroded contactRim band, p95AbsLog2 anti-cancellation and p95ChromaErr", () => {
  const py = resolveAuditPython();
  const out = execFileSync(py.exe, [resolve(ROOT, "tools/diagnostics/component-ledger.py"), "--self-test"], {
    encoding: "utf8",
    env: {
      ...process.env,
      ...(py.sitePackages ? { PYTHONPATH: py.sitePackages } : {}),
      PYTHONIOENCODING: "utf-8"
    }
  });
  const parsed = JSON.parse(out.trim());
  assert.equal(parsed.selfTest, "PASS");
  assert.ok(parsed.contactRimLeakRatio > 2.0);
  assert.ok(parsed.cohorts.includes("clearcoat_rough_base"));
  assert.ok(parsed.cohorts.includes("clearcoat_glossy_base"));
});

test("Ruler-v2 #9 Roofline: HW 1/8 VT Feedback uses 1/64 screen eighthPixels (fixes 116x inflation) and NativeSurface 4.51 ms !usesVt spill is flagged as debt", () => {
  const gpu = GPU_PROFILES["gtx-1650-ti"];
  const ctx = buildViewportContext({ outputWidth: 1920, outputHeight: 1080, renderScale: 1.0 });

  const vtFb = computeScopeRoofline({ owner: "ViewGeometryExecution", name: "Geometry/HW 1/8 VT Feedback", p50Ms: 0.08 }, gpu, ctx);
  assert.equal(vtFb.unit, "eighth-px");
  assert.equal(vtFb.activeElements, 240 * 135);
  assert.ok(vtFb.tFloorMs < 0.005, `1/8x1/8 VT feedback floor (${vtFb.tFloorMs} ms) must be < 0.005 ms, not 0.302 ms full-screen`);

  const uberHw = computeScopeRoofline({ owner: "ViewGeometryExecution", name: "Geometry/2B-Uber Fast HW MRT", p50Ms: 1.1 }, gpu, ctx);
  const microAttr = computeScopeRoofline({ owner: "NativeSurface", name: "NativeSurface/MicroVisAttrInterpolate", p50Ms: 0.25 }, gpu, ctx);
  const tileClosure = computeScopeRoofline({ owner: "NativeSurface", name: "NativeSurface/TileClosureShade", p50Ms: 0.35 }, gpu, ctx);
  assert.equal(uberHw.modeled, true);
  assert.equal(microAttr.modeled, true);
  assert.equal(tileClosure.modeled, true);

  // When !usesVt + 24-class cliff spills large triangles into NativeSurface compute (4.51 ms vs 14% micro-triangle floor ~0.048 ms),
  // eta falls well below 15% and is caught as roofline-debt instead of hiding behind a 100% full-screen floor.
  const spilledCompute = computeScopeRoofline({ owner: "NativeSurface", name: "NativeSurface/computePass1", p50Ms: 4.51 }, gpu, ctx);
  assert.equal(spilledCompute.status, "roofline-debt");

  // WorldWeatherClipmap P4 zero-when-off check
  const leakyWeatherFg = {
    available: true,
    passes: [{ name: "WorldWeatherClipmap/update", owner: "WorldWeatherClipmap", culled: false }]
  };
  const leakyWeatherMem = { topOwners: [{ owner: "WorldWeatherClipmap", bytes: 1572864 }] };
  assert.equal(evaluateZeroWhenOff({ feature: "weather", frameGraph: leakyWeatherFg, memoryAudit: leakyWeatherMem }).status, "FAIL");
});

test("Ruler-v2 #9 G + D/M8 detectors: coplanar winner guard, dual-mip VT seam & index spill, 8-bit meshopt provoking meshlet, 8x8 POPC closure pool & PSO/VSM/streaming gates", () => {
  // 1) Coplanar Winner Integrity: catches equal-depth loser triangle overwriting RT0..RT2
  const visWin = new Uint32Array([101, 101, 202, 202]);
  const cleanShade = new Uint32Array([101, 101, 202, 202]);
  const badShade = new Uint32Array([101, 999, 202, 202]); // pixel 1 overwritten by coplanar loser 999
  const winAlb = new Float32Array([0.8, 0.2, 0.1, 0.8, 0.2, 0.1, 0.1, 0.7, 0.3, 0.1, 0.7, 0.3]);
  const badAlb = Float32Array.from(winAlb);
  badAlb.set([0.05, 0.05, 0.9], 3);
  assert.equal(
    detectCoplanarWinnerCorruption({
      visibilityWinnerKey: visWin,
      shadedOwnerKey: cleanShade,
      gbufferAlbedo: winAlb,
      expectedWinnerAlbedo: winAlb
    }).status,
    "PASS"
  );
  const coplanarFail = detectCoplanarWinnerCorruption({
    visibilityWinnerKey: visWin,
    shadedOwnerKey: badShade,
    gbufferAlbedo: badAlb,
    expectedWinnerAlbedo: winAlb
  });
  assert.equal(coplanarFail.status, "FAIL");
  assert.equal(coplanarFail.metrics.corruptedPixels, 1);

  // 2) Stochastic Dual-Mip 1/8 HW VT Feedback Seam & Zero-Hole hwIndices Spill
  const swPairs = [[2, 3], [2, 3], [3, 4], [3, 4]];
  assert.equal(
    detectVtMipSeamAndIndexSpill({
      hwRequestedMips: [2, 3, 4], // stochastic dual-mip covers both floor(lambda) and floor(lambda)+1
      swSampledMipPairs: swPairs,
      routeCounters: { totalSurvivedTriangles: 3000000, hwWrittenTriangles: 2621440, swSpilledTriangles: 378560, idxTriCap: 2621440 }
    }).status,
    "PASS"
  );
  // Negative control A: live single-mip floor(lambda) misses level 4 partner -> FAIL
  // Negative control B: live proportional floor(raw_t * scale) drops 378,560 visible triangles -> FAIL
  const seamAndDropFail = detectVtMipSeamAndIndexSpill({
    hwRequestedMips: [2, 3],
    swSampledMipPairs: swPairs,
    routeCounters: { totalSurvivedTriangles: 3000000, hwWrittenTriangles: 2621440, swSpilledTriangles: 0, idxTriCap: 2621440 }
  });
  assert.equal(seamAndDropFail.status, "FAIL");
  assert.equal(seamAndDropFail.checks.dualMipTrilinearParity, false);
  assert.equal(seamAndDropFail.checks.zeroDroppedVisibleTriangles, false);
  assert.equal(seamAndDropFail.metrics.droppedVisibleTriangles, 378560);

  // 3) Portable MIT `meshopt_generateProvokingIndexBuffer` 8-bit slot verifier on a full 128-tri (9x9 = 81-vert) V5 cluster
  const tris128 = [];
  for (let y = 0; y < 8; y++) {
    for (let x = 0; x < 8; x++) {
      const v0 = y * 9 + x;
      const v1 = v0 + 1;
      const v2 = v0 + 9;
      const v3 = v2 + 1;
      tris128.push([v0, v1, v2], [v1, v3, v2]);
    }
  }
  assert.equal(tris128.length, 128);
  const provRes = verifyProvokingMeshlet8Bit({ triangles: tris128, vertexCount: 81 });
  assert.equal(provRes.status, "PASS");
  assert.ok(provRes.metrics.totalSlotsUsed <= 256, `slots ${provRes.metrics.totalSlotsUsed} must fit 8-bit index`);
  assert.ok(provRes.metrics.vsInvocationSavingVsUnindexedPct > 60, "saves >60% VS invocations vs unindexed 384");

  // 4) 8x8 Dual-Bitmask (POPC) Variable-Slab (0 / 16 / 32 B) Closure Pool Auditor
  const cleanTiles = [
    { mask1Lo: 0b1011, mask1Hi: 0, poolBase1: 0, flags: 1, mask2Lo: 0b0010, mask2Hi: 0, poolBase2: 0 }, // 3 Slab1, 1 Slab2
    { mask1Lo: 0, mask1Hi: 0b1100, poolBase1: 3, flags: 1, mask2Lo: 0, mask2Hi: 0, poolBase2: 1 } // 2 Slab1, 0 Slab2
  ];
  const poolOk = auditSparseTileClosurePool({
    viewport: [1920, 1080],
    tiles: cleanTiles,
    allocatedSlab1Records: 5,
    allocatedSlab2Records: 1,
    poolAllocatedBytes: 6 * 16,
    fullScreenRt3Bytes: 0,
    weatherActive: true,
    weatherAllocatedClosureSlabs: 0
  });
  assert.equal(poolOk.status, "PASS");
  // Negative control: weather allocating RT3 slabs + Slab2 bit without Slab1 + residual full-screen RT3 -> FAIL
  const poolBad = auditSparseTileClosurePool({
    viewport: [1920, 1080],
    tiles: [{ mask1Lo: 0b0001, mask1Hi: 0, poolBase1: 0, flags: 1, mask2Lo: 0b0010, mask2Hi: 0, poolBase2: 0 }],
    allocatedSlab1Records: 1,
    allocatedSlab2Records: 1,
    poolAllocatedBytes: 33177600,
    fullScreenRt3Bytes: 33177600,
    weatherActive: true,
    weatherAllocatedClosureSlabs: 1555200
  });
  assert.equal(poolBad.status, "FAIL");
  assert.equal(poolBad.checks.fullScreenRt3Retired, false);
  assert.equal(poolBad.checks.zeroWeatherRt3Inflation, false);
  assert.equal(poolBad.checks.slab2SubsetOfSlab1, false);

  // 5) D/M8 Cold PSO Compile, VSM Triangle-Incidence Cap & Quiet-Baseline Streaming Tail Auditor
  const psoOk = auditPsoColdCompileAndStreamingTail({
    syncPipelineCreations: 0,
    uniquePsoCount: 21,
    coldCompileWindowMs: 2920,
    vsmFrameIncidenceTris: [180000, 340000, 380000],
    quietBaselineMs: 7.72,
    streamingFrameTimesMs: [8.4, 10.2, 10.9], // max delta 3.18 ms <= 0.45 * 7.72 = 3.474 ms
    usesFixed60HzTarget: false,
    coScheduledHeavyEvents: 0,
    untrackedDirectBuffers: 0
  });
  assert.equal(psoOk.status, "PASS");

  // Negative control: live 06d0431a pathologies (12 sync PSOs, 135 PSOs / 47.6 s compile, <=4096 caster bypass 820k VSM tris,
  // 18.33 ms fixed 60 Hz streaming spike on 4.5 ms 2060S, co-scheduled bank realloc + upload, 1 untracked Mode A VRS buffer)
  const psoBad = auditPsoColdCompileAndStreamingTail({
    syncPipelineCreations: 12,
    uniquePsoCount: 135,
    coldCompileWindowMs: 47610,
    vsmFrameIncidenceTris: [120000, 820000],
    quietBaselineMs: 4.5,
    streamingFrameTimesMs: [18.33],
    usesFixed60HzTarget: true,
    coScheduledHeavyEvents: 2,
    untrackedDirectBuffers: 1
  });
  assert.equal(psoBad.status, "FAIL");
  assert.equal(psoBad.checks.zeroSyncPipelineStalls, false);
  assert.equal(psoBad.checks.psoCountWithinUberBudget, false);
  assert.equal(psoBad.checks.coldCompileWindowMet, false);
  assert.equal(psoBad.checks.vsmTriangleIncidenceCapped, false);
  assert.equal(psoBad.checks.noFixed60HzStreamingTarget, false);
  assert.equal(psoBad.checks.marginalStreamingBudgetMet, false);
  assert.equal(psoBad.checks.singleHeavyEventExclusivity, false);
  assert.equal(psoBad.checks.zeroUntrackedDirectAllocations, false);
});
