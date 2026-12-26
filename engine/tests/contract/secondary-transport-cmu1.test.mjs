import assert from "node:assert/strict";
import test from "node:test";
import { GpuVramGovernor } from "../../.test-dist/gpu/GpuVramGovernor.js";
import { ResourceAccounting } from "../../.test-dist/gpu/ResourceAccounting.js";
import {
  SECONDARY_SAMPLE_QUALIFICATION,
  SECONDARY_TASK_STATE,
  admissionStatusToTaskState,
  evaluateResourceQuoteGroup,
  verifySecondaryRequestClosure
} from "../../.test-dist/render/gi/SecondaryTransportContract.js";
import {
  GI_MEDIUM_DEFAULT_VOLUME_ID,
  GI_MEDIUM_IDENTITY_VERSION,
  GI_SECONDARY_MEDIUM_WGSL
} from "../../.test-dist/shaders/gi/gi_secondary_medium.js";
import { giSecondaryExteriorVacuumWgsl } from "../../.test-dist/shaders/gi/gi_secondary_medium_exterior.js";
import { GI_DIELECTRIC_TRANSPORT_WGSL } from "../../.test-dist/shaders/gi/gi_dielectric_transport.js";
import {
  giForwardSecondaryDirectWgsl,
  giForwardSecondarySeedWgsl
} from "../../.test-dist/shaders/gi/gi_forward_secondary.js";
import { reflExactTransportSeedWgsl } from "../../.test-dist/shaders/sssr/refl_hit_light.js";
import { GI_SPAWN_PLANE_WGSL } from "../../.test-dist/shaders/gi/gi_spawn_plane.js";

test("ResourceQuoteGroup separates temporary budget/retiring waits from permanent capability limits", async () => {
  const accounting = new ResourceAccounting();
  const governor = new GpuVramGovernor(accounting, {
    budgetBytes: 2048,
    softWatermarkBytes: 1600,
    normalTransientOverlapBytes: 1024
  });

  // Occupy 1200 bytes as retiring (in-flight until GPU fence settles)
  const retiredHandle = accounting.created({ kind: "buffer", owner: "old-scratch", bytes: 1200 });
  accounting.setRetired(retiredHandle, true);

  // Headroom is 400 B now, recoverable ceiling is 1600 B -> 900 B quote is WAIT_BUDGET, NOT unsupported
  const budgetWait = evaluateResourceQuoteGroup(governor.transportHeadroomSnapshot(), {
    items: [
      { ownerKey: "secondary-primary", bytes: 500 },
      { ownerKey: "secondary-primary", bytes: 600 }, // deduplicated to max=600
      { ownerKey: "secondary-local", bytes: 300 }
    ]
  });
  assert.equal(budgetWait.status, "pending-budget");
  assert.equal(budgetWait.taskState, SECONDARY_TASK_STATE.WAIT_BUDGET);
  assert.equal(budgetWait.requiredNewBytes, 900);
  assert.equal(budgetWait.deduplicatedOwnerCount, 2);
  assert.equal(budgetWait.retiringBytes, 1200);

  // Requesting more than recoverable ceiling (1600 B) is permanent UNSUPPORTED_CAPABILITY
  const tooLarge = evaluateResourceQuoteGroup(governor.transportHeadroomSnapshot(), {
    items: [{ ownerKey: "secondary-primary", bytes: 1700 }]
  });
  assert.equal(tooLarge.status, "unsupported-capability");
  assert.equal(tooLarge.taskState, SECONDARY_TASK_STATE.UNSUPPORTED_CAPABILITY);

  // Explicit device limit violation wins over budget checks
  const deviceLimit = evaluateResourceQuoteGroup(governor.transportHeadroomSnapshot(), {
    items: [{ ownerKey: "secondary-primary", bytes: 100 }],
    deviceLimitViolation: "exceeds maxStorageBufferBindingSize"
  });
  assert.equal(deviceLimit.status, "unsupported-capability");
  assert.equal(deviceLimit.taskState, SECONDARY_TASK_STATE.UNSUPPORTED_CAPABILITY);

  // Invalid negative quote returns INVALID_INPUT
  const invalid = evaluateResourceQuoteGroup(governor.transportHeadroomSnapshot(), {
    items: [{ ownerKey: "secondary-primary", bytes: -1 }]
  });
  assert.equal(invalid.status, "invalid");
  assert.equal(invalid.taskState, SECONDARY_TASK_STATE.INVALID_INPUT);

  // Once the retired owner is destroyed after GPU fence completion, the exact same 900 B quote succeeds
  accounting.destroyed(retiredHandle);
  const ready = evaluateResourceQuoteGroup(governor.transportHeadroomSnapshot(), {
    items: [
      { ownerKey: "secondary-primary", bytes: 600 },
      { ownerKey: "secondary-local", bytes: 300 }
    ]
  });
  assert.equal(ready.status, "ready");
  assert.equal(ready.taskState, SECONDARY_TASK_STATE.RUNNABLE);
  assert.equal(ready.requiredNewBytes, 900);
});

test("unbudgeted governor classifies overlap exhaustion with retiring owners as pending-budget", () => {
  const accounting = new ResourceAccounting();
  const governor = new GpuVramGovernor(accounting, { normalTransientOverlapBytes: 512 });
  const retiredHandle = accounting.created({ kind: "buffer", owner: "old-chunk", bytes: 384 });
  accounting.setRetired(retiredHandle, true);

  const wait = evaluateResourceQuoteGroup(governor.transportHeadroomSnapshot(), {
    items: [{ ownerKey: "secondary-primary", bytes: 256 }]
  });
  assert.equal(wait.status, "pending-budget");
  assert.equal(wait.taskState, SECONDARY_TASK_STATE.WAIT_BUDGET);

  const overCeiling = evaluateResourceQuoteGroup(governor.transportHeadroomSnapshot(), {
    items: [{ ownerKey: "secondary-primary", bytes: 600 }]
  });
  assert.equal(overCeiling.status, "unsupported-capability");
});

test("request closure conservation enforces exact accounting of terminated, pending, unsupported, invalid, and stale lanes", () => {
  assert.equal(SECONDARY_SAMPLE_QUALIFICATION.KNOWN_ZERO, "known-zero");
  assert.equal(SECONDARY_SAMPLE_QUALIFICATION.RR_TERMINATED, "rr-terminated");
  assert.equal(admissionStatusToTaskState("pending-budget"), SECONDARY_TASK_STATE.WAIT_BUDGET);
  assert.equal(admissionStatusToTaskState("pending-dependency"), SECONDARY_TASK_STATE.WAIT_DEPENDENCY);
  assert.equal(admissionStatusToTaskState("unsupported-capability"), SECONDARY_TASK_STATE.UNSUPPORTED_CAPABILITY);

  const closed = verifySecondaryRequestClosure({
    requested: 1000,
    exactComplete: 520,
    knownZero: 180,
    rrTerminated: 210,
    qualifiedApprox: 0,
    partial: 40,
    waitDependency: 10,
    waitBudget: 15,
    inCommandContinuation: 12,
    queuedReplay: 3,
    unsupported: 4,
    invalid: 1,
    cancelledStale: 5
  });
  assert.equal(closed.valid, true);
  assert.equal(closed.terminated, 910);
  assert.equal(closed.pending, 80);
  assert.equal(closed.unaccountedDelta, 0);

  const leaky = verifySecondaryRequestClosure({
    requested: 100,
    exactComplete: 90,
    knownZero: 0,
    rrTerminated: 0,
    qualifiedApprox: 0,
    partial: 5,
    waitDependency: 0,
    waitBudget: 0,
    inCommandContinuation: 0,
    queuedReplay: 0,
    unsupported: 0,
    invalid: 0,
    cancelledStale: 0
  });
  assert.equal(leaky.valid, false);
  assert.equal(leaky.unaccountedDelta, 5);
});

test("physical volume identity decouples from surface materialSlot and supports nested/coincident exit", () => {
  assert.equal(GI_MEDIUM_IDENTITY_VERSION, 2);
  assert.equal(GI_MEDIUM_DEFAULT_VOLUME_ID, 0);
  assert.ok(GI_SECONDARY_MEDIUM_WGSL.includes("fn gi_medium_volume_identity("));
  // gi_medium_identity must use GI_MEDIUM_DEFAULT_VOLUME_ID, NOT hit.identity.z (materialSlot)
  const idFn = GI_SECONDARY_MEDIUM_WGSL.slice(
    GI_SECONDARY_MEDIUM_WGSL.indexOf("fn gi_medium_identity("),
    GI_SECONDARY_MEDIUM_WGSL.indexOf("fn gi_medium_valid(")
  );
  assert.ok(!idFn.includes("hit.identity.z"), "volume identity must not couple to surface materialSlot");
  assert.ok(idFn.includes("hit.identity.y") && idFn.includes("GI_MEDIUM_DEFAULT_VOLUME_ID"));
  assert.ok(GI_SECONDARY_MEDIUM_WGSL.includes("fn gi_medium_find_entry("));

  const extWgsl = giSecondaryExteriorVacuumWgsl(false, false);
  assert.ok(extWgsl.includes("gi_medium_volume_identity(id.x, GI_MEDIUM_DEFAULT_VOLUME_ID, id.z, id.w)"));
  // Verify tightened orthogonal tangent guard parameters clear 189 um while covering tMin = 50 um
  assert.ok(extWgsl.includes("orthoHalf") && extWgsl.includes("orthoPost"));
  for (const magnitude of [0, 1, 10, 50]) {
    const scaleGuard = magnitude * Math.pow(2, -20);
    const orthoHalf = Math.max(0.00008, scaleGuard * 2 + 0.00005);
    const orthoPost = Math.max(0.00003, scaleGuard);
    const tMin = 5e-5;
    assert.ok(orthoHalf - tMin >= scaleGuard, "active interval must start strictly before p");
    assert.ok(orthoPost >= scaleGuard, "active interval must end strictly past p");
    assert.ok(orthoHalf + orthoPost > 0.0001, "total orthogonal trace must clear exterior_status floor");
    if (magnitude <= 10) {
      assert.ok(orthoPost < 0.000189 && orthoHalf - tMin < 0.000189, "must clear adjacent glass at 189 um");
    }
  }
});

test("dielectric grazing shading-normal alignment and index-matched delta transmission math invariants", () => {
  assert.ok(GI_DIELECTRIC_TRANSPORT_WGSL.includes("fn dielectric_align_normal("));
  assert.ok(GI_DIELECTRIC_TRANSPORT_WGSL.includes("fn dielectric_index_matched("));

  // Mirror exact WGSL dielectric_align_normal logic on actual Atrium grazing failure vectors
  const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
  const norm = v => {
    const l = Math.hypot(v[0], v[1], v[2]);
    return [v[0] / l, v[1] / l, v[2] / l];
  };
  const alignNormal = (shading, geometric, viewDir) => {
    const nv = dot(shading, viewDir);
    if (nv > 0) return shading;
    const gv = dot(geometric, viewDir);
    if (!(gv > 0) || dot(shading, geometric) < 0) return geometric;
    const target = Math.min(gv, 0.001);
    const denom = gv - nv;
    if (!(denom > 0)) return geometric;
    const blend = Math.max(0, Math.min(1, (target - nv) / denom));
    const blended = [
      shading[0] * (1 - blend) + geometric[0] * blend,
      shading[1] * (1 - blend) + geometric[1] * blend,
      shading[2] * (1 - blend) + geometric[2] * blend
    ];
    const len2 = dot(blended, blended);
    if (!(len2 > 1e-6)) return geometric;
    const aligned = norm(blended);
    return dot(aligned, viewDir) > 0 && dot(aligned, geometric) > 0 ? aligned : geometric;
  };

  // Non-grazing control: returned bit-identical
  const g0 = [0, 0, 1];
  const s0 = norm([0.1, 0, 1]);
  const v0 = norm([0, 0, 1]);
  assert.deepEqual(alignNormal(s0, g0, v0), s0);

  // Actual Atrium glass@d2 grazing prism case (gv=0.1968, nv=-0.0385) and beveled case (gv=0.0389, nv=-0.3156)
  const prismCases = [
    {
      g: [0.98523468, 0, 0.17120937],
      s: [0.99731880, 0, -0.07317851],
      v: [0.01622459, 0.22330633, 0.97461319]
    },
    {
      g: [0.91381156, -0.40613848, 0],
      s: [0.99627227, -0.08626460, 0.00000527],
      v: [-0.28135237, -0.95960122, -0.00249436]
    }
  ];
  for (const c of prismCases) {
    assert.ok(dot(c.g, c.v) > 0 && dot(c.s, c.v) <= 0);
    const nEff = alignNormal(c.s, c.g, c.v);
    assert.ok(dot(nEff, c.v) > 0, "aligned normal must face view direction");
    assert.ok(dot(nEff, c.g) > 0, "aligned normal must remain in geometric hemisphere");
    assert.ok(Math.abs(Math.hypot(...nEff) - 1) < 1e-6, "aligned normal must stay unit length");
  }
});

test("secondary direct/seed check gi_medium_valid before segmentS/T and use exact surface spawn in dielectric scenes", () => {
  const directCode = giForwardSecondaryDirectWgsl(true, false, false, true, true, true, true);
  assert.ok(
    directCode.indexOf("gi_medium_valid(sourceMedium,wave.z)") <
      directCode.indexOf("paths[index].segmentS.w!=paths[index].segmentT.w"),
    "direct shader must diagnose medium stack validity before fog segment tag"
  );

  const seedCode = giForwardSecondarySeedWgsl(false, true, true, true, true);
  assert.ok(
    seedCode.indexOf("gi_medium_valid(nextMedium,wave.z)") <
      seedCode.indexOf("prior.segmentS.w!=prior.segmentT.w"),
    "seed shader must diagnose medium stack validity before fog segment tag"
  );
  assert.ok(
    seedCode.includes("var exactSolidSpawn = !volume;"),
    "dielectric scenes must enable exact surface spawn for opaque bounces contacting solid glass"
  );
});

test("certified reflection spawn binds medium_bounds and only permits coarse-LOD offset spawn outside solid AABBs", () => {
  const code = reflExactTransportSeedWgsl(true);
  assert.ok(code.includes("@group(0) @binding(18) var<storage,read> medium_bounds:array<vec4f>;"));
  assert.ok(code.includes("fn opaque_spawn_outside_solid_bounds("));
  assert.ok(code.includes("opaque_spawn_outside_solid_bounds(world_origin, offset_origin, direction, 0.005, chunk.info.w)"));

  const plainCode = reflExactTransportSeedWgsl(false);
  assert.ok(!plainCode.includes("medium_bounds"), "non-dielectric reflection seed must not carry solid bounds binding");
});

test("manifold corner spawn parity excludes same-side shared-corner t=0 ties while preserving real corner exits", () => {
  assert.ok(GI_SPAWN_PLANE_WGSL.includes("fn gi_spawn_corner_same_parity("));
  const sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
  const cross = (a, b) => [
    a[1] * b[2] - a[2] * b[1],
    a[2] * b[0] - a[0] * b[2],
    a[0] * b[1] - a[1] * b[0]
  ];
  const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
  const sameParity = (prev, actual, rayDir, candFront, hitT) => {
    if (!(hitT <= 1e-5)) return false;
    const shares = prev.some(p => actual.some(q => p[0] === q[0] && p[1] === q[1] && p[2] === q[2]));
    if (!shares) return false;
    const prevN = cross(sub(prev[1], prev[0]), sub(prev[2], prev[0]));
    const prevDot = dot(prevN, rayDir);
    if (prevDot === 0) return false;
    return (prevDot < 0) === candFront;
  };

  // Top face (normal +Y) and Left face (normal -X) sharing corner edge (-0.8, +0.8, z)
  const topTri = [[-0.8, 0.8, 0.125], [0.8, 0.8, 0.125], [-0.8, 0.8, -0.125]];
  const leftTri = [[-0.8, 0.8, 0.125], [-0.8, 0.8, -0.125], [-0.8, -0.8, -0.125]];
  // Corner reflection going inward (+0.237, -0.237, -0.942): both prevEntered=true and candFront=true -> MUST exclude
  assert.equal(sameParity(topTri, leftTri, [0.237, -0.237, -0.942], true, 0), true);
  // Real corner exit at t=0 (entering top face going inward, immediately exiting left face candFront=false) -> MUST keep
  assert.equal(sameParity(topTri, leftTri, [-0.5, -0.5, 0], false, 0), false);
  // Real distant hit (hitT > 1e-5) -> MUST keep
  assert.equal(sameParity(topTri, leftTri, [0.237, -0.237, -0.942], true, 0.01), false);
});
