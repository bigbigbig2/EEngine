import assert from "node:assert/strict";
import test from "node:test";
import { giForwardPathBytes } from "../../engine/.test-dist/shaders/gi/gi_forward_incident.js";
import {
  GI_MEDIUM_CERT_HEADER_VEC4S,
  GI_MEDIUM_IDENTITY_VERSION
} from "../../engine/.test-dist/shaders/gi/gi_secondary_medium.js";
import {
  SECONDARY_CENSUS_SCHEMA,
  evaluateStochasticTransportEquivalence,
  evaluateTransportProductQualification,
  expectedSecondaryPathWords,
  verifySecondaryCensusLayout,
  verifySecondaryDomainReceipt
} from "../diagnostics/lib/transport-proof.mjs";
import {
  classifyTransportComparisonLegs,
  coreTransportNet,
  shortOptions
} from "../diagnostics/short-bench.mjs";

test("SECONDARY_CENSUS_SCHEMA matches WGSL FgiPath and GiPathMedium v3 ABI word-for-word", () => {
  assert.equal(SECONDARY_CENSUS_SCHEMA.mediumIdentityVersion, GI_MEDIUM_IDENTITY_VERSION);
  assert.equal(SECONDARY_CENSUS_SCHEMA.mediumCertHeaderVec4s, GI_MEDIUM_CERT_HEADER_VEC4S);
  for (const dielectric of [false, true]) {
    for (const medium of [false, true]) {
      assert.equal(
        expectedSecondaryPathWords(dielectric, medium),
        giForwardPathBytes(dielectric, medium) / 4,
        `mismatch for dielectric=${dielectric} medium=${medium}`
      );
    }
  }

  const validWords = new Array(80).fill(0);
  validWords[22] = 3; // boxCount
  validWords[68] = 2; // certCount <= boxCount
  const validRow = {
    schemaVersion: 2,
    mediumIdentityVersion: 3,
    mediumCertHeaderVec4s: 4,
    dielectric: true,
    medium: true,
    pathWords: 76,
    hasBounds: true,
    words: validWords
  };
  assert.equal(verifySecondaryCensusLayout(validRow).valid, true);

  // Reject stale schemaVersion, mismatched pathWords, or impossible certCount > boxCount
  assert.equal(verifySecondaryCensusLayout({ ...validRow, schemaVersion: 1 }).valid, false);
  assert.equal(verifySecondaryCensusLayout({ ...validRow, pathWords: 60 }).valid, false);
  const badCertWords = [...validWords];
  badCertWords[68] = 4;
  assert.equal(verifySecondaryCensusLayout({ ...validRow, words: badCertWords }).valid, false);
});

test("evaluateTransportProductQualification enforces task/sample separation and provisional caustics/GI boundaries", () => {
  // Forbidden: cpu-encoded or in-command-continuation carrying exact-complete
  assert.equal(
    verifySecondaryDomainReceipt({
      domain: "reflection",
      taskState: "cpu-encoded",
      sampleQualification: "exact-complete",
      gpuWorkState: "gpu-indirect-unread"
    }).valid,
    false
  );
  assert.equal(
    verifySecondaryDomainReceipt({
      domain: "glass",
      taskState: "in-command-continuation",
      sampleQualification: "exact-complete",
      gpuWorkState: "gpu-indirect-unread"
    }).valid,
    false
  );

  // Ordinary frame (gpu-indirect-unread) passes basic invariant check, fails requireGpuVerified
  const ordinaryObs = {
    opticalQualification: {
      commandId: 42,
      frameIndex: 10,
      gpuQualified: false,
      opticalComplete: null,
      caustics: {
        encoded: true,
        outcome: "encoded",
        qualification: "pending",
        gpuVerified: false,
        gpuPendingCount: null,
        rangeCulledCasterCount: 0,
        thresholdCulledEmitterCount: 0,
        capTruncatedEmitterCount: 0
      },
      secondaryDomains: {
        reflection: {
          domain: "reflection",
          commandId: 42,
          taskState: "cpu-encoded",
          sampleQualification: "partial",
          gpuWorkState: "gpu-indirect-unread",
          closure: { valid: true, unaccountedDelta: 0 }
        }
      },
      startupDomainQualifications: null
    }
  };
  assert.equal(evaluateTransportProductQualification(ordinaryObs).valid, true);
  assert.equal(
    evaluateTransportProductQualification(ordinaryObs, { requireGpuVerified: true }).valid,
    false
  );

  // Closure mismatch reports actual unaccountedDelta
  const badClosureCheck = verifySecondaryDomainReceipt({
    domain: "reflection",
    taskState: "cpu-encoded",
    sampleQualification: "partial",
    gpuWorkState: "gpu-indirect-unread",
    closure: { valid: false, unaccountedDelta: -4 }
  });
  assert.equal(badClosureCheck.valid, false);
  assert.ok(badClosureCheck.reasons.some((r) => r.includes("unaccountedDelta=-4")));

  // Post-fence GPU-verified frame passes requireGpuVerified + requireExactOptical
  const verifiedObs = {
    opticalQualification: {
      commandId: 43,
      frameIndex: 11,
      gpuQualified: true,
      opticalComplete: true,
      caustics: {
        encoded: true,
        outcome: "encoded",
        qualification: "exact-complete",
        gpuVerified: true,
        gpuPendingCount: 0,
        rangeCulledCasterCount: 0,
        thresholdCulledEmitterCount: 0,
        capTruncatedEmitterCount: 0
      },
      giGapStats: {
        commandId: 43,
        unresolvedGapPixels: 0,
        provisionalFillPixels: 0,
        provisionalFillAllowed: true
      },
      secondaryDomains: {
        reflection: {
          domain: "reflection",
          commandId: 43,
          taskState: "complete",
          sampleQualification: "exact-complete",
          gpuWorkState: "gpu-verified",
          gpuActualWorkCount: 640,
          gpuCompletedCount: 640,
          gpuPendingCount: 0,
          gpuContinuationCount: 0,
          closure: { valid: true, unaccountedDelta: 0 }
        }
      },
      startupDomainQualifications: {
        world: "exact-complete",
        gi: "exact-complete",
        reflection: "exact-complete",
        caustics: "exact-complete"
      }
    }
  };
  assert.equal(
    evaluateTransportProductQualification(verifiedObs, {
      requireGpuVerified: true,
      requireExactOptical: true
    }).valid,
    true
  );

  // Missing gpuActualWorkCount or surviving gpuContinuationCount > 0 must fail requireGpuVerified
  assert.equal(
    verifySecondaryDomainReceipt(
      {
        ...verifiedObs.opticalQualification.secondaryDomains.reflection,
        gpuActualWorkCount: null
      },
      { requireGpuVerified: true }
    ).valid,
    false
  );
  assert.equal(
    verifySecondaryDomainReceipt(
      {
        ...verifiedObs.opticalQualification.secondaryDomains.reflection,
        gpuContinuationCount: 3
      },
      { requireGpuVerified: true }
    ).valid,
    false
  );

  // Unresolved GI sub-probe gap stats must fail requireExactOptical
  assert.equal(
    evaluateTransportProductQualification(
      {
        opticalQualification: {
          ...verifiedObs.opticalQualification,
          giGapStats: {
            commandId: 43,
            unresolvedGapPixels: 12,
            provisionalFillPixels: 12,
            provisionalFillAllowed: true
          }
        }
      },
      { requireExactOptical: true }
    ).valid,
    false
  );

  // Demand-culled caustics (provisional-approx) fails requireExactOptical
  const culledCausticsObs = {
    opticalQualification: {
      ...verifiedObs.opticalQualification,
      opticalComplete: false,
      caustics: {
        encoded: false,
        outcome: "demand-culled",
        qualification: "provisional-approx",
        rangeCulledCasterCount: 1,
        thresholdCulledEmitterCount: 0,
        capTruncatedEmitterCount: 0,
        reason: "culled > 22m"
      },
      startupDomainQualifications: {
        ...verifiedObs.opticalQualification.startupDomainQualifications,
        caustics: "provisional-approx"
      }
    }
  };
  assert.equal(evaluateTransportProductQualification(culledCausticsObs).valid, true);
  assert.equal(
    evaluateTransportProductQualification(culledCausticsObs, { requireExactOptical: true }).valid,
    false
  );
});

test("evaluateStochasticTransportEquivalence validates unbiased equivalence and negative-control occlusion drop", () => {
  const armA = [0.412, 0.418, 0.409, 0.415, 0.411, 0.416, 0.414, 0.413];
  const armB = [0.414, 0.41, 0.417, 0.412, 0.415, 0.411, 0.416, 0.413];
  const blocked = [0.142, 0.146, 0.139, 0.144, 0.141, 0.145, 0.143, 0.14];

  const pass = evaluateStochasticTransportEquivalence(armA, armB, {
    blockedSamples: blocked,
    relTolerance: 0.04,
    minOcclusionDropRatio: 0.4
  });
  assert.equal(pass.equivalent, true);
  assert.equal(pass.negativeControl?.separated, true);

  // Biased arm must fail equivalence
  const biased = armB.map((v) => v * 1.15);
  assert.equal(
    evaluateStochasticTransportEquivalence(armA, biased, { relTolerance: 0.04 }).equivalent,
    false
  );

  // Unseparated blocker negative control must fail
  assert.equal(
    evaluateStochasticTransportEquivalence(armA, armB, {
      blockedSamples: armB,
      relTolerance: 0.04
    }).equivalent,
    false
  );
});

test("shortOptions validates --transport-baseline legacy|coherent exclusively on core-transport", () => {
  const base = ["--event", "core-transport", "--frames", "32", "--size", "1920x1080", "--scale", "1"];
  assert.equal(
    shortOptions("quick", [...base, "--transport-baseline", "coherent"])["transport-baseline"],
    "coherent"
  );
  assert.equal(
    shortOptions("quick", [...base, "--transport-baseline", "legacy"])["transport-baseline"],
    "legacy"
  );
  assert.throws(
    () => shortOptions("quick", [...base, "--transport-baseline", "unknown"]),
    /transport-baseline/
  );
  assert.throws(
    () => shortOptions("quick", ["--transport-baseline", "coherent"]),
    /transport-baseline/
  );
});

test("Round-3 Closure: transport-proof rejects missing required evidence and forbids A/A legs from passing as A1/B net win", () => {
  // 1. Minimal bare opticalQualification object MUST fail basic, requireGpuVerified, and requireExactOptical
  assert.equal(
    evaluateTransportProductQualification({ opticalQualification: { commandId: 1 } }).valid,
    false
  );
  // Empty secondaryDomains {} with no startupDomains/caustics MUST fail even in basic mode (zero options)
  assert.equal(
    evaluateTransportProductQualification({
      opticalQualification: { commandId: 1, secondaryDomains: {} }
    }).valid,
    false
  );
  assert.equal(
    evaluateTransportProductQualification(
      { opticalQualification: { commandId: 1, secondaryDomains: {} } },
      { requireGpuVerified: true }
    ).valid,
    false
  );
  assert.equal(
    evaluateTransportProductQualification(
      { opticalQualification: { commandId: 1, secondaryDomains: {} } },
      { requireExactOptical: true }
    ).valid,
    false
  );
  // startupDomainQualifications containing ONLY 'world' without any optical lighting domain MUST fail
  assert.equal(
    evaluateTransportProductQualification(
      {
        opticalQualification: {
          commandId: 1,
          gpuQualified: true,
          opticalComplete: true,
          secondaryDomains: {},
          startupDomainQualifications: { world: "exact-complete" }
        }
      },
      { requireExactOptical: true }
    ).valid,
    false
  );
  // Unverified CPU-encoded caustics claiming exact-complete MUST fail even without requireGpuVerified
  assert.equal(
    evaluateTransportProductQualification({
      opticalQualification: {
        commandId: 1,
        secondaryDomains: {},
        caustics: {
          encoded: true,
          outcome: "encoded",
          qualification: "exact-complete",
          gpuVerified: false,
          gpuPendingCount: null
        }
      }
    }).valid,
    false
  );
  // Active transport.reflection / glassRequired witness missing secondaryDomains receipt MUST fail
  assert.equal(
    evaluateTransportProductQualification({
      transport: {
        reflection: { encodedChunks: 2, unresolvedChunks: 0 },
        glassRequired: true,
        world: {
          commandId: 1,
          ready: true,
          inlineReady: true,
          epochsConsistent: true,
          support: { unrepresentedAssetCount: 0, unmatchedInstanceCount: 0, pendingInstanceCount: 0 }
        },
        opticalQualification: {
          commandId: 1,
          secondaryDomains: {
            "gi-source-exact": {
              domain: "gi-source-exact",
              commandId: 1,
              taskState: "cpu-encoded",
              sampleQualification: "partial",
              gpuWorkState: "gpu-indirect-unread",
              closure: { valid: true, unaccountedDelta: 0 }
            }
          }
        }
      }
    }).valid,
    false
  );

  // 2. Empty or incomplete secondary domain receipt MUST fail even without requireGpuVerified
  assert.equal(verifySecondaryDomainReceipt({ domain: "reflection" }).valid, false);
  assert.equal(
    verifySecondaryDomainReceipt({
      domain: "reflection",
      taskState: "cpu-encoded",
      sampleQualification: "partial",
      gpuWorkState: "gpu-indirect-unread",
      requestedCount: 64,
      closure: null
    }).valid,
    false
  );
  assert.equal(
    verifySecondaryDomainReceipt({
      domain: "reflection",
      taskState: "complete",
      sampleQualification: "exact-complete",
      gpuWorkState: "not-encoded",
      requestedCount: 64,
      closure: { valid: true, unaccountedDelta: 0 }
    }).valid,
    false
  );
  // Null gpuPendingCount / gpuContinuationCount must fail requireGpuVerified
  assert.equal(
    verifySecondaryDomainReceipt(
      {
        domain: "reflection",
        taskState: "complete",
        sampleQualification: "exact-complete",
        gpuWorkState: "gpu-verified",
        gpuActualWorkCount: 64,
        gpuCompletedCount: 64,
        gpuPendingCount: null,
        gpuContinuationCount: 0,
        closure: { valid: true, unaccountedDelta: 0 }
      },
      { requireGpuVerified: true }
    ).valid,
    false
  );

  const validVerifiedBase = {
    commandId: 77,
    frameIndex: 12,
    gpuQualified: true,
    opticalComplete: true,
    caustics: {
      encoded: true,
      outcome: "encoded",
      qualification: "exact-complete",
      gpuVerified: true,
      gpuPendingCount: 0,
      rangeCulledCasterCount: 0,
      thresholdCulledEmitterCount: 0,
      capTruncatedEmitterCount: 0
    },
    giGapStats: {
      commandId: 77,
      unresolvedGapPixels: 0,
      provisionalFillPixels: 0,
      provisionalFillAllowed: true
    },
    secondaryDomains: {
      reflection: {
        domain: "reflection",
        commandId: 77,
        taskState: "complete",
        sampleQualification: "exact-complete",
        gpuWorkState: "gpu-verified",
        gpuActualWorkCount: 320,
        gpuCompletedCount: 320,
        gpuPendingCount: 0,
        gpuContinuationCount: 0,
        closure: { valid: true, unaccountedDelta: 0 }
      },
      glass: {
        domain: "glass",
        commandId: 77,
        taskState: "complete",
        sampleQualification: "exact-complete",
        gpuWorkState: "gpu-verified",
        gpuActualWorkCount: 128,
        gpuCompletedCount: 128,
        gpuPendingCount: 0,
        gpuContinuationCount: 0,
        closure: { valid: true, unaccountedDelta: 0 }
      }
    },
    startupDomainQualifications: {
      world: "exact-complete",
      gi: "exact-complete",
      reflection: "exact-complete",
      caustics: "exact-complete",
      glass: "exact-complete"
    }
  };
  assert.equal(
    evaluateTransportProductQualification(
      { opticalQualification: validVerifiedBase },
      { requireGpuVerified: true, requireExactOptical: true }
    ).valid,
    true
  );

  // Missing gpuQualified, opticalComplete: null, or missing startupDomainQualifications must fail
  assert.equal(
    evaluateTransportProductQualification(
      { opticalQualification: { ...validVerifiedBase, gpuQualified: false } },
      { requireGpuVerified: true }
    ).valid,
    false
  );
  assert.equal(
    evaluateTransportProductQualification(
      { opticalQualification: { ...validVerifiedBase, opticalComplete: null } },
      { requireExactOptical: true }
    ).valid,
    false
  );
  assert.equal(
    evaluateTransportProductQualification(
      { opticalQualification: { ...validVerifiedBase, startupDomainQualifications: {} } },
      { requireExactOptical: true }
    ).valid,
    false
  );

  // Missing demanded caustics, missing giGapStats, missing secondaryDomains.glass, or caustics gpuPendingCount > 0 must fail
  assert.equal(
    evaluateTransportProductQualification(
      { opticalQualification: { ...validVerifiedBase, caustics: null } },
      { requireGpuVerified: true, requireExactOptical: true }
    ).valid,
    false
  );
  assert.equal(
    evaluateTransportProductQualification(
      {
        opticalQualification: {
          ...validVerifiedBase,
          caustics: { ...validVerifiedBase.caustics, gpuVerified: false, gpuPendingCount: null }
        }
      },
      { requireGpuVerified: true }
    ).valid,
    false
  );
  assert.equal(
    evaluateTransportProductQualification(
      {
        opticalQualification: {
          ...validVerifiedBase,
          caustics: { ...validVerifiedBase.caustics, gpuPendingCount: 4 }
        }
      },
      { requireGpuVerified: true }
    ).valid,
    false
  );
  assert.equal(
    evaluateTransportProductQualification(
      { opticalQualification: { ...validVerifiedBase, giGapStats: null } },
      { requireExactOptical: true }
    ).valid,
    false
  );
  assert.equal(
    evaluateTransportProductQualification(
      {
        opticalQualification: {
          ...validVerifiedBase,
          secondaryDomains: { reflection: validVerifiedBase.secondaryDomains.reflection }
        }
      },
      { requireGpuVerified: true }
    ).valid,
    false
  );

  // Present observation.transport with missing world or missing world.support must fail
  assert.equal(
    evaluateTransportProductQualification({
      transport: { opticalQualification: validVerifiedBase, world: null }
    }).valid,
    false
  );
  assert.equal(
    evaluateTransportProductQualification({
      transport: {
        opticalQualification: validVerifiedBase,
        world: { commandId: 77, ready: true, inlineReady: true, epochsConsistent: true, support: null }
      }
    }).valid,
    false
  );

  // 3. Repeated identical coherent legs [1,1,1,1,1,1,1,1] MUST classify solely as AA_NOISE_BASELINE_ONLY, NEVER PASS
  const makeFakeLeg = (value, ms) => ({
    value,
    clock: { before: null, after: null },
    catalog: [{ id: 241, name: "GI/ScreenProbes" }],
    frames: Array.from({ length: 8 }, () => ({
      commandMs: ms,
      observed: { transport: { coherent: value === 1 && false } },
      rows: [{ id: 241, status: "available", rawStartNs: "0", rawEndNs: String(Math.round(ms * 1e6)) }]
    }))
  });
  // Even if legs 5 & 6 happen to run faster (8.0 ms vs 10.0 ms) due to thermal drift,
  // identical value=1 across all 8 legs MUST NEVER report status === "PASS"!
  const aaLegs = [
    makeFakeLeg(1, 10.0),
    makeFakeLeg(1, 10.0),
    makeFakeLeg(1, 10.0),
    makeFakeLeg(1, 10.0),
    makeFakeLeg(1, 10.0),
    makeFakeLeg(1, 8.0),
    makeFakeLeg(1, 8.0),
    makeFakeLeg(1, 10.0)
  ];
  assert.equal(classifyTransportComparisonLegs(aaLegs), "AA_NOISE_BASELINE");
  const aaNet = coreTransportNet(aaLegs);
  assert.equal(aaNet.comparisonKind, "AA_NOISE_BASELINE");
  assert.equal(aaNet.status, "AA_NOISE_BASELINE_ONLY");
  assert.notEqual(aaNet.status, "PASS");
});
