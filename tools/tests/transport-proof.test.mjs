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
import { shortOptions } from "../diagnostics/short-bench.mjs";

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
        qualification: "exact-complete",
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
