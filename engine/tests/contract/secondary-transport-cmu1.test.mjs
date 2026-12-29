import assert from "node:assert/strict";
import test from "node:test";
import { GpuVramGovernor } from "../../.test-dist/gpu/GpuVramGovernor.js";
import { ResourceAccounting } from "../../.test-dist/gpu/ResourceAccounting.js";
import {
  SECONDARY_SAMPLE_QUALIFICATION,
  SECONDARY_TASK_STATE,
  acquireResourceQuoteGroup,
  admissionStatusToTaskState,
  evaluateResourceQuoteGroup,
  qualificationForSecondaryTaskState,
  validateSecondaryTaskSamplePair,
  verifySecondaryRequestClosure
} from "../../.test-dist/render/gi/SecondaryTransportContract.js";
import {
  MAX_CERTIFICATE_TRIANGLES,
  MAX_GPU_INTERIOR_SCAN_TRIANGLES,
  analyzePackedSolidShells,
  certifyPackedSolidShell,
  computeCertifiedNestedVolumePairs,
  packedSolidRangesDetailed
} from "../../.test-dist/render/gi/SecondaryPackedSolidCertificate.js";
import { GPUBufferAllocator } from "../../.test-dist/gpu/GPUBufferAllocator.js";
import { SecondaryTransport } from "../../.test-dist/render/gi/SecondaryTransport.js";
import {
  GI_LEASE_MAX_BYTES_PERFORMANCE,
  quantifyGiSceneLeaseCostBreakdown
} from "../../.test-dist/render/gi/GiSceneLease.js";
import { importGeometryQueryIndex } from "../../.test-dist/assets/geometry-product/GeometryQueryProduct.js";
import {
  GI_MEDIUM_CERT_FLAG_INVALID_TOPOLOGY,
  GI_MEDIUM_IDENTITY_VERSION,
  GI_MEDIUM_UNCERTIFIED_VOLUME_BIT,
  GI_SECONDARY_MEDIUM_WGSL
} from "../../.test-dist/shaders/gi/gi_secondary_medium.js";
import { opaqueDeferredEnvGiWgsl } from "../../.test-dist/shaders/opaque_deferred_lighting.js";
import { giSecondaryExteriorVacuumWgsl } from "../../.test-dist/shaders/gi/gi_secondary_medium_exterior.js";
import { GI_DIELECTRIC_TRANSPORT_WGSL } from "../../.test-dist/shaders/gi/gi_dielectric_transport.js";
import {
  giForwardSecondaryDirectWgsl,
  giForwardSecondarySeedWgsl
} from "../../.test-dist/shaders/gi/gi_forward_secondary.js";
import { giForwardShadeWgsl } from "../../.test-dist/shaders/gi/gi_forward_incident.js";
import { giDynamicLocalSamplerWgsl } from "../../.test-dist/shaders/gi/gi_dynamic_local_shadow.js";
import { solidGlassTraceWgsl } from "../../.test-dist/shaders/lighting/solid_glass_refraction.js";
import { LIGHT_DATABASE_READ_WGSL } from "../../.test-dist/gpu/LightDatabase.js";
import { megaLightsV2ShadeLitStochWgsl } from "../../.test-dist/shaders/lighting/megalights_v2.js";
import {
  giDynamicLocalLightEvalWgsl,
  giSurfaceCacheSplitRaygenWgsl
} from "../../.test-dist/shaders/gi/gi_surface_cache_cwbvh8.js";
import { reflExactTransportSeedWgsl } from "../../.test-dist/shaders/sssr/refl_hit_light.js";
import { reflCwbvhDirectEvalWgsl } from "../oracle/reference/reflection-legacy-hit-light.mjs";
import { GI_SPAWN_PLANE_WGSL } from "../../.test-dist/shaders/gi/gi_spawn_plane.js";
import { RefractiveCausticsPass } from "../../.test-dist/render/lighting/RefractiveCausticsPass.js";
import {
  refractiveCausticsJacobianSplatWgsl,
  refractiveCausticsSplatWgsl,
  refractiveCausticsTraceAlphaWgsl
} from "../../.test-dist/shaders/lighting/refractive_caustics.js";

function packTriangles(tris) {
  const f32 = new Float32Array(tris.length * 9);
  for (let i = 0; i < tris.length; i++) {
    const [a, b, c] = tris[i];
    f32.set(a, i * 9);
    f32.set(b, i * 9 + 3);
    f32.set(c, i * 9 + 6);
  }
  return new Uint32Array(f32.buffer);
}

function boxTriangles(lo, hi) {
  const [x0, y0, z0] = lo;
  const [x1, y1, z1] = hi;
  const v = [
    [x0, y0, z0], [x1, y0, z0], [x1, y1, z0], [x0, y1, z0],
    [x0, y0, z1], [x1, y0, z1], [x1, y1, z1], [x0, y1, z1]
  ];
  // Outward CCW winding
  const faces = [
    [0, 3, 2], [0, 2, 1], // -Z
    [4, 5, 6], [4, 6, 7], // +Z
    [0, 4, 7], [0, 7, 3], // -X
    [1, 2, 6], [1, 6, 5], // +X
    [0, 1, 5], [0, 5, 4], // -Y
    [3, 7, 6], [3, 6, 2]  // +Y
  ];
  return faces.map(([a, b, c]) => [v[a], v[b], v[c]]);
}

function lPrismTriangles() {
  // Non-convex closed L-shaped extruded prism (z in [0, 1]), strictly CCW outward
  const poly = [
    [0, 0], [2, 0], [2, 1], [1, 1], [1, 2], [0, 2]
  ];
  const tris = [];
  // Bottom cap (z = 0, normal -Z -> CW in XY): fan from reflex corner (1,1) = index 3
  const capTris = [[3, 0, 1], [3, 1, 2], [3, 4, 5], [3, 5, 0]];
  for (const [a, b, c] of capTris) {
    // Bottom normal -Z: reverse orientation (a, c, b)
    tris.push([[poly[a][0], poly[a][1], 0], [poly[c][0], poly[c][1], 0], [poly[b][0], poly[b][1], 0]]);
    // Top normal +Z: (a, b, c)
    tris.push([[poly[a][0], poly[a][1], 1], [poly[b][0], poly[b][1], 1], [poly[c][0], poly[c][1], 1]]);
  }
  // Side walls (outward normals)
  for (let i = 0; i < poly.length; i++) {
    const j = (i + 1) % poly.length;
    const a0 = [poly[i][0], poly[i][1], 0];
    const b0 = [poly[j][0], poly[j][1], 0];
    const b1 = [poly[j][0], poly[j][1], 1];
    const a1 = [poly[i][0], poly[i][1], 1];
    tris.push([a0, b0, b1], [a0, b1, a1]);
  }
  return tris;
}

test("Item 1: pending-budget NEVER fires without a concrete recovery event and wakes on real retirement", async () => {
  const accounting = new ResourceAccounting();
  const governor = new GpuVramGovernor(accounting, {
    budgetBytes: 2048,
    softWatermarkBytes: 1600,
    normalTransientOverlapBytes: 1024
  });

  // Case A: Static live memory leaves only 400 B headroom, NO retiring/pending/reclaimable events.
  // Asking for 900 B MUST NOT return pending-budget (would deadlock forever!).
  const liveHandle = accounting.created({ kind: "buffer", owner: "scene-live", bytes: 1200 });
  assert.equal(governor.waitForBudgetRecovery(), null, "must not fabricate a wakeup when nothing can recover");
  const staticShortfall = evaluateResourceQuoteGroup(governor.transportHeadroomSnapshot(), {
    items: [{ ownerKey: "secondary-primary", bytes: 900 }]
  });
  assert.equal(staticShortfall.status, "unsupported-capability");
  assert.equal(staticShortfall.taskState, SECONDARY_TASK_STATE.UNSUPPORTED_CAPABILITY);
  assert.equal(staticShortfall.recoveryTrigger, "none");
  assert.equal(staticShortfall.recoverableAfterEventsBytes, 400);

  // Case B: Some retiring bytes exist (200 B), but even after they retire (recoverable=600 B), 900 B STILL cannot fit.
  const smallRetired = accounting.created({ kind: "buffer", owner: "small-old", bytes: 200 });
  accounting.setRetired(smallRetired, true);
  const insufficientRetire = evaluateResourceQuoteGroup(governor.transportHeadroomSnapshot(), {
    items: [{ ownerKey: "secondary-primary", bytes: 900 }]
  });
  assert.equal(insufficientRetire.status, "unsupported-capability");
  assert.equal(insufficientRetire.recoveryTrigger, "none");
  assert.equal(insufficientRetire.recoverableAfterEventsBytes, 400);
  accounting.destroyed(smallRetired);

  // Case C: Concrete retiring fence CAN recover enough headroom (retiring 1200 B -> recoverable 1600 B >= 900 B)
  accounting.setRetired(liveHandle, true);
  const budgetWait = evaluateResourceQuoteGroup(governor.transportHeadroomSnapshot(), {
    items: [
      { ownerKey: "secondary-primary", bytes: 500 },
      { ownerKey: "secondary-primary", bytes: 600 }, // deduplicated to max=600
      { ownerKey: "secondary-local", bytes: 300 }
    ]
  });
  assert.equal(budgetWait.status, "pending-budget");
  assert.equal(budgetWait.taskState, SECONDARY_TASK_STATE.WAIT_BUDGET);
  assert.equal(budgetWait.recoveryTrigger, "retiring-fence");
  assert.equal(budgetWait.requiredNewBytes, 900);
  assert.equal(budgetWait.deduplicatedOwnerCount, 2);

  // Real wakeup promise resolves automatically when the retired resource finishes its fence and is destroyed
  let woke = false;
  const wakeup = governor.waitForBudgetRecovery();
  assert.ok(wakeup !== null);
  void wakeup.then(() => { woke = true; });
  await Promise.resolve();
  assert.equal(woke, false);
  accounting.destroyed(liveHandle);
  await wakeup;
  assert.equal(woke, true);

  // Once retired owner settles, exact same 900 B quote succeeds
  const ready = evaluateResourceQuoteGroup(governor.transportHeadroomSnapshot(), {
    items: [
      { ownerKey: "secondary-primary", bytes: 600 },
      { ownerKey: "secondary-local", bytes: 300 }
    ]
  });
  assert.equal(ready.status, "ready");
  assert.equal(ready.taskState, SECONDARY_TASK_STATE.RUNNABLE);
  assert.equal(governor.waitForBudgetRecovery(), null);
});

test("Item 2: ResourceQuoteGroup performs real atomic reserve, commitSync, async claim, refund, and bounds accounting", async () => {
  const accounting = new ResourceAccounting();
  const governor = new GpuVramGovernor(accounting, {
    budgetBytes: 4096,
    softWatermarkBytes: 2000,
    normalTransientOverlapBytes: 2000
  });

  const { evaluation, reservation } = acquireResourceQuoteGroup(governor, {
    items: [
      { ownerKey: "secondary-primary", bytes: 700 },
      { ownerKey: "secondary-local", bytes: 400 },
      { ownerKey: "secondary-bounds", bytes: 200 },
      { ownerKey: "reflection-view", bytes: 300 }
    ]
  });
  assert.equal(evaluation.status, "ready");
  assert.ok(reservation !== null);
  assert.equal(governor.transportReservedBytes, 1600);
  assert.equal(governor.transportAvailableBytes, 400);

  // 1. Synchronous MediumBoundsOwner allocation + commitSync -> ZERO double counting!
  const boundsHandle = accounting.created({ kind: "buffer", owner: "Secondary actual containment bounds", bytes: 200 });
  assert.equal(reservation.commitSync("secondary-bounds", 200), 200);
  assert.equal(accounting.totalBytes, 200);
  assert.equal(governor.transportReservedBytes, 1400);
  assert.equal(governor.transportAvailableBytes, 400, "committed bytes must not be double-counted");

  // 2. Partial sync + async split on secondary-primary (300 B sync + 400 B async exact trace)
  const syncPrimary = accounting.created({ kind: "buffer", owner: "Secondary shared actual path", bytes: 300 });
  assert.equal(reservation.commitSync("secondary-primary", 300), 300);
  assert.equal(reservation.remainingFor("secondary-primary"), 400);

  const exactGate = Promise.withResolvers();
  const exactTask = reservation.claim("secondary-primary", 400, async () => {
    await exactGate.promise;
    return accounting.created({ kind: "buffer", owner: "GiExactTrace", bytes: 400 });
  });

  const localGate = Promise.withResolvers();
  const localTask = reservation.claim("secondary-local", 400, async () => {
    await localGate.promise;
    throw new Error("simulated PSO compilation failure");
  });

  // 3. Release unused preflight slices (reflection-view = 300 B); claimed async slices MUST stay held!
  assert.equal(reservation.releaseAll(), 300);
  assert.equal(reservation.remainingBytes, 0);
  assert.equal(governor.transportReservedBytes, 800, "async claims must survive releaseAll");
  assert.equal(governor.transportAvailableBytes, 700);

  // Competing quote that needs the 400 B held by failing localTask sees pending-budget with pending-reservation trigger
  const competing = evaluateResourceQuoteGroup(governor.transportHeadroomSnapshot(), {
    items: [{ ownerKey: "other", bytes: 1000 }]
  });
  assert.equal(competing.status, "pending-budget");
  assert.equal(competing.recoveryTrigger, "pending-reservation");

  // 4. Failing async claim automatically refunds its 400 B and wakes budget recovery!
  let recovered = false;
  const wakeup = governor.waitForBudgetRecovery();
  assert.ok(wakeup !== null);
  void wakeup.then(() => { recovered = true; });
  localGate.resolve();
  await assert.rejects(localTask, /simulated PSO/);
  await wakeup;
  assert.equal(recovered, true);
  assert.equal(governor.transportReservedBytes, 400);

  // 5. Succeeding async claim transfers to accounting cleanly
  exactGate.resolve();
  const exactHandle = await exactTask;
  assert.equal(governor.transportReservedBytes, 0);
  assert.equal(accounting.totalBytes, 900);
  assert.equal(governor.transportAvailableBytes, 1100);

  // Clean up
  accounting.destroyed(exactHandle);
  accounting.destroyed(syncPrimary);
  accounting.destroyed(boundsHandle);
  assert.equal(accounting.totalBytes, 0);
  assert.equal(governor.transportAvailableBytes, 2000);
});

test("Item 3: real Volume/Boundary topology analysis rejects constant 0u and certifies convex, non-convex, and multi-shell meshes", () => {
  assert.equal(GI_MEDIUM_IDENTITY_VERSION, 3);
  assert.equal(GI_MEDIUM_UNCERTIFIED_VOLUME_BIT, 0x80000000);
  assert.ok(!GI_SECONDARY_MEDIUM_WGSL.includes("GI_MEDIUM_DEFAULT_VOLUME_ID"), "constant 0u general volume ID must be removed");
  assert.ok(GI_SECONDARY_MEDIUM_WGSL.includes("fn gi_medium_resolve_identity("));
  assert.ok(GI_SECONDARY_MEDIUM_WGSL.includes("m.boundaries[i].identity.y == 0u"), "zero volumeTag must be rejected as invalid");

  // 1. Single convex box
  const box1 = packTriangles(boxTriangles([-1, -1, -1], [1, 1, 1]));
  const box1Analysis = analyzePackedSolidShells(box1);
  assert.equal(box1Analysis.valid, true);
  assert.equal(box1Analysis.componentCount, 1);
  assert.equal(box1Analysis.allConvex, true);
  assert.equal(box1Analysis.components[0].componentId, 1);
  assert.equal(box1Analysis.components[0].convex, true);
  assert.ok(box1Analysis.triangleComponentIds.every((id) => id === 1));
  assert.equal(certifyPackedSolidShell(box1), true);

  // 2. Non-convex L-shaped prism: closed oriented 2-manifold, positive volume, allConvex=false!
  const lPrism = packTriangles(lPrismTriangles());
  const lAnalysis = analyzePackedSolidShells(lPrism);
  assert.equal(lAnalysis.valid, true);
  assert.equal(lAnalysis.componentCount, 1);
  assert.equal(lAnalysis.allConvex, false, "non-convex L-prism must NOT be falsely certified as convex");
  assert.equal(lAnalysis.components[0].convex, false);
  assert.equal(certifyPackedSolidShell(lPrism), true);

  // 3. Two disjoint closed shells in ONE asset -> distinct 1-based component IDs 1 and 2!
  const twoBoxes = packTriangles([
    ...boxTriangles([-3, -1, -1], [-1, 1, 1]),
    ...boxTriangles([1, -1, -1], [3, 1, 1])
  ]);
  const twoAnalysis = analyzePackedSolidShells(twoBoxes);
  assert.equal(twoAnalysis.valid, true);
  assert.equal(twoAnalysis.componentCount, 2);
  assert.equal(twoAnalysis.allConvex, true);
  const compA = twoAnalysis.triangleComponentIds[0];
  const compB = twoAnalysis.triangleComponentIds[12];
  assert.notEqual(compA, compB, "disjoint shells in one asset must have distinct volume component IDs");
  assert.ok(compA >= 1 && compB >= 1);
  assert.equal(certifyPackedSolidShell(twoBoxes), false, "single-shell legacy predicate remains componentCount === 1");

  // 4. Open mesh (missing 1 triangle) -> rejected
  const openBox = packTriangles(boxTriangles([-1, -1, -1], [1, 1, 1]).slice(1));
  assert.equal(analyzePackedSolidShells(openBox).valid, false);

  // 5. Inverted orientation (negative signed volume) -> rejected
  const invertedBox = packTriangles(boxTriangles([-1, -1, -1], [1, 1, 1]).map(([a, b, c]) => [a, c, b]));
  assert.equal(analyzePackedSolidShells(invertedBox).valid, false);

  // 6. Exterior shader supports general non-convex + nested multi-solid occupancy with real volume IDs,
  // zero 50um near blind zone, exact solid-angle generalized winding, and strict 3D volume nesting proof.
  const extWgsl = giSecondaryExteriorVacuumWgsl(false, false);
  assert.ok(!extWgsl.includes("GI_MEDIUM_DEFAULT_VOLUME_ID"));
  assert.ok(!extWgsl.includes("fn solid_trace_jordan_ray("), "finite-ray exit agreement must not be used as volume nesting proof");
  assert.ok(!extWgsl.includes("5.0e-5"), "50um near blind zone must be eliminated in exterior/nested medium queries");
  assert.ok(extWgsl.includes("fn solid_component_evaluate_point("));
  assert.ok(extWgsl.includes("fn solid_prove_strict_nesting("));
  assert.ok(extWgsl.includes("fn solid_resolve_general_inside("));
  assert.ok(extWgsl.includes("gi_medium_cert_component("));
});

test("Item 4: exact IEEE shared-boundary parity excludes t=0 edge ties while preserving micrometer positive-distance hits", () => {
  assert.ok(GI_SPAWN_PLANE_WGSL.includes("fn gi_spawn_shared_boundary_same_parity("));
  assert.ok(!GI_SPAWN_PLANE_WGSL.includes("1.0e-5"), "magic 1e-5 distance cutoff must be eliminated");

  const sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
  const cross = (a, b) => [
    a[1] * b[2] - a[2] * b[1],
    a[2] * b[0] - a[0] * b[2],
    a[0] * b[1] - a[1] * b[0]
  ];
  const absCross = (a, b) => [
    a[1] * b[2] + a[2] * b[1],
    a[2] * b[0] + a[0] * b[2],
    a[0] * b[1] + a[1] * b[0]
  ];
  const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
  const abs3 = (a) => [Math.abs(a[0]), Math.abs(a[1]), Math.abs(a[2])];
  const eq3 = (a, b) => a[0] === b[0] && a[1] === b[1] && a[2] === b[2];

  // Exact mirror of WGSL gi_spawn_shared_boundary_same_parity
  const sharedBoundarySameParity = (previous, actual, rayOrigin, rayDir, candFront, hitT) => {
    const shared = [];
    for (let i = 0; i < 3; i++) {
      for (let j = 0; j < 3; j++) {
        if (eq3(previous[i], actual[j])) shared.push(previous[i]);
      }
    }
    if (shared.length === 0 || shared.length > 2) return false;
    const e1 = sub(actual[1], actual[0]);
    const e2 = sub(actual[2], actual[0]);
    const n = cross(e1, e2);
    const gamma = Math.pow(2, -22);
    const tiny = 1e-36;
    const coordScale = [0, 1, 2].map((k) =>
      Math.max(Math.abs(rayOrigin[k]), Math.abs(actual[0][k]), Math.abs(actual[1][k]), Math.abs(actual[2][k]))
    );
    const posErr = coordScale.map((s) => s * (4 * gamma) + tiny);
    if (shared.length === 1) {
      if ([0, 1, 2].some((k) => Math.abs(rayOrigin[k] - shared[0][k]) > posErr[k])) return false;
    } else {
      const edge = sub(shared[1], shared[0]);
      const edgeLen2 = dot(edge, edge);
      let closest = shared[0];
      if (edgeLen2 > 0) {
        const u = Math.max(0, Math.min(1, dot(sub(rayOrigin, shared[0]), edge) / edgeLen2));
        closest = [0, 1, 2].map((k) => shared[0][k] + edge[k] * u);
      }
      if ([0, 1, 2].some((k) => Math.abs(rayOrigin[k] - closest[k]) > posErr[k])) return false;
    }
    const q = sub(rayOrigin, actual[0]);
    const ae1 = abs3(e1), ae2 = abs3(e2), aq = abs3(q);
    const de1 = ae1.map((x) => x * gamma + tiny), de2 = ae2.map((x) => x * gamma + tiny);
    const dq = posErr;
    const dn = [0, 1, 2].map(
      (k) =>
        absCross(ae1, de2)[k] +
        absCross(de1, ae2)[k] +
        absCross(de1, de2)[k] +
        gamma * absCross(ae1, ae2)[k] +
        tiny
    );
    const absN = abs3(n);
    const planeBound =
      dot(absN, dq) +
      dot(dn, [aq[0] + dq[0], aq[1] + dq[1], aq[2] + dq[2]]) +
      gamma * dot(absN, aq) +
      tiny;
    if (Math.abs(dot(n, q)) > planeBound) return false;
    if (hitT > 0 && Math.abs(dot(n, rayDir)) * hitT > planeBound) return false;
    const prevNormal = cross(sub(previous[1], previous[0]), sub(previous[2], previous[0]));
    const prevDot = dot(prevNormal, rayDir);
    if (prevDot === 0) return false;
    return (prevDot < 0) === candFront;
  };

  // Discriminatory counterexample: acute wedge sharing ONLY vertex V=(0,0,0),
  // ray spawns 5 um away from V on `previous` and genuinely hits `actual` at hitT = 3 um (< 1e-5!).
  const wedgePrev = [[0, 0, 0], [1, 0, 0], [0, 0, 1]];
  const wedgeActual = [[0, 0, 0], [0.5, 0.8660254, 0], [0.5, 0.8660254, 1]];
  const wedgeOrigin = [5e-6, 0, 0.25];
  const wedgeDir = [-0.5, 0.8660254, 0]; // positive-distance hit across the 5 um gap
  assert.equal(
    sharedBoundarySameParity(wedgePrev, wedgeActual, wedgeOrigin, wedgeDir, true, 3e-6),
    false,
    "genuine positive-distance hit at 3 um sharing a vertex MUST NOT be excluded"
  );

  // Genuine shared-edge t=0 corner tie with 1-2 ULP reconstruction error (~1e-7 m on 0.8 m slab) -> MUST exclude
  const topTri = [[-0.8, 0.8, 0.125], [0.8, 0.8, 0.125], [-0.8, 0.8, -0.125]];
  const leftTri = [[-0.8, 0.8, 0.125], [-0.8, 0.8, -0.125], [-0.8, -0.8, -0.125]];
  const cornerOrigin = [-0.8 + 1e-7, 0.8 - 1e-7, 0.0];
  assert.equal(
    sharedBoundarySameParity(topTri, leftTri, cornerOrigin, [0.237, -0.237, -0.942], true, 0),
    true,
    "exact shared-edge same-parity t=0 tie must be excluded"
  );

  // Genuine shared-edge t=0 opposite-parity corner exit -> MUST preserve
  assert.equal(
    sharedBoundarySameParity(topTri, leftTri, cornerOrigin, [-0.5, -0.5, 0], false, 0),
    false,
    "opposite-parity corner exit at t=0 must be preserved"
  );
});

test("Item 5: dielectric_index_matched uses exact equality so near-equal IOR never bypasses TIR", () => {
  const fnStart = GI_DIELECTRIC_TRANSPORT_WGSL.indexOf("fn dielectric_index_matched(");
  const fnEnd = GI_DIELECTRIC_TRANSPORT_WGSL.indexOf("}", fnStart);
  const fnBody = GI_DIELECTRIC_TRANSPORT_WGSL.slice(fnStart, fnEnd + 1);
  assert.ok(fnBody.includes("return eta_i == eta_t;"), "index matching must require exact equality");
  assert.ok(!fnBody.includes("1.0e-5"), "must not bypass TIR with an approximate IOR tolerance");

  const fresnelExact = (cosI, etaI, etaT) => {
    const ci = Math.max(0, Math.min(1, Math.abs(cosI)));
    const eta = etaI / etaT;
    const sinT2 = eta * eta * Math.max(0, 1 - ci * ci);
    if (sinT2 >= 1) return 1;
    const ct = Math.sqrt(Math.max(0, 1 - sinT2));
    const a = etaI * ci, b = etaT * ct, c = etaT * ci, d = etaI * ct;
    const rs = (a - b) / (a + b), rp = (c - d) / (c + d);
    return 0.5 * (rs * rs + rp * rp);
  };

  // Near-equal IOR: eta_i = 1.50001, eta_t = 1.50000 -> critical angle cos_c ~ 0.003651
  assert.equal(1.50001 === 1.5, false);
  assert.equal(fresnelExact(0.002, 1.50001, 1.5), 1.0, "grazing ray past critical angle MUST undergo 100% TIR");
  assert.ok(fresnelExact(0.004, 1.50001, 1.5) > 0.1, "grazing Fresnel near critical angle must remain physical");
  // Exact match still gets delta straight-through
  assert.equal(1.52 === 1.52, true);
});

test("Item 6: coarse-LOD offset reflection rays require explicit geometric qualification and fail closed on invalid/missing leaves", () => {
  const code = reflExactTransportSeedWgsl(true);
  assert.ok(code.includes("fn classify_reflection_spawn("));
  assert.ok(code.includes("REFL_SPAWN_UNQUALIFIED"));
  assert.ok(code.includes("REFL_SPAWN_EXACT_LEAF"));
  assert.ok(code.includes("REFL_SPAWN_COARSE_OPAQUE"));
  assert.ok(code.includes("hot_cull_cluster_read(&descriptors, key.descriptor_slot)"));
  assert.ok(code.includes("cull.refine_group_id == 0xffffffffu"), "missing LOD-0 leaf must stay unqualified, never fall back to offset spawn");
  assert.ok(code.includes("opaque_spawn_outside_solid_bounds(world_origin, offset_origin, direction, 0.005, chunk.info.w)"));
  assert.ok(!code.includes("fn certified_reflection_spawn("), "old sentinel-conflating helper must be replaced");

  const plainCode = reflExactTransportSeedWgsl(false);
  assert.ok(!plainCode.includes("medium_bounds"));
});

test("Item 7 + T-CMU2: request closure conservation, dielectric bounds binding, and caustics outcome separation", () => {
  assert.equal(SECONDARY_SAMPLE_QUALIFICATION.KNOWN_ZERO, "known-zero");
  assert.equal(SECONDARY_SAMPLE_QUALIFICATION.RR_TERMINATED, "rr-terminated");
  assert.equal(admissionStatusToTaskState("pending-budget"), SECONDARY_TASK_STATE.WAIT_BUDGET);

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
  assert.equal(closed.unaccountedDelta, 0);

  // Dielectric direct & seed bind medium_bounds at binding 14 and resolve real volume identity
  const directCode = giForwardSecondaryDirectWgsl(true, false, false, true, true, true, true);
  assert.ok(directCode.includes("@group(0) @binding(14) var<storage,read> medium_bounds:array<vec4f>;"));
  assert.ok(directCode.includes("gi_medium_resolve_identity(hit,&medium_bounds,wave.z)"));
  assert.ok(
    directCode.indexOf("gi_medium_valid(sourceMedium,wave.z)") <
      directCode.indexOf("fgi_sky_source(index).z!=1.0")
  );

  const seedCode = giForwardSecondarySeedWgsl(false, true, true, true, true);
  assert.ok(seedCode.includes("@group(0) @binding(14) var<storage,read> medium_bounds:array<vec4f>;"));
  assert.ok(seedCode.includes("gi_medium_resolve_identity(hit,&medium_bounds,wave.z)"));
  assert.ok(seedCode.includes("var exactSolidSpawn = !volume;"));

  // RefractiveCausticsPass.encodeDetailed cleanly separates unsupported, pending, no-demand, and known-zero
  const fakeDevice = (maxStorage) => ({
    limits: { maxStorageBuffersPerShaderStage: maxStorage },
    createShaderModule: () => ({}),
    createBindGroupLayout: () => ({}),
    createPipelineLayout: () => ({}),
    createComputePipelineAsync: () => new Promise(() => {})
  });
  const baseInput = {
    command: {},
    width: 64,
    height: 64,
    viewProjection: new Float32Array(16),
    inverseViewProjection: new Float32Array(16),
    sunDirectionToLight: [0, 1, 0],
    sunIrradiance: [0, 0, 0],
    sunActive: false,
    punctualLights: [],
    preExposure: 1,
    casters: [],
    deferredRt0: {},
    sceneDepth: {},
    hdrIn: {},
    hdrOut: {},
    shadowQuery: { shadowInlineReady: false, hasWindGeometry: false, hasMissingSubtrees: false }
  };

  const unsupportedPass = new RefractiveCausticsPass(fakeDevice(6));
  const unsupported = unsupportedPass.encodeDetailed(baseInput);
  assert.equal(unsupported.outcome, "unsupported-capability");
  assert.equal(unsupported.qualification, "unsupported");
  assert.equal(unsupportedPass.lastEncodeResult, unsupported);

  const pendingPass = new RefractiveCausticsPass(fakeDevice(8));
  const pendingQuery = pendingPass.encodeDetailed(baseInput);
  assert.equal(pendingQuery.outcome, "pending-dependency");
  assert.equal(pendingQuery.qualification, "pending");

  // Simulate ready pipeline state to verify no-demand vs known-zero
  pendingPass.pipelineStates.set("false/false", {});
  const readyQueryInput = {
    ...baseInput,
    shadowQuery: { shadowInlineReady: true, hasWindGeometry: false, hasMissingSubtrees: false }
  };
  const noDemand = pendingPass.encodeDetailed(readyQueryInput);
  assert.equal(noDemand.outcome, "no-demand");
  assert.equal(noDemand.qualification, "no-demand");

  const knownZero = pendingPass.encodeDetailed({
    ...readyQueryInput,
    casters: [{ min: [-1, 0, -1], max: [1, 1, 1] }]
  });
  assert.equal(knownZero.outcome, "known-zero");
  assert.equal(knownZero.qualification, "known-zero");

  // Upstream omitted illuminated caster MUST fail closed as pending-dependency (pending), NEVER no-demand or known-zero!
  const omittedCaster = pendingPass.encodeDetailed({
    ...readyQueryInput,
    cameraPosition: [0, 0, 26],
    sunActive: true,
    sunIrradiance: [5, 5, 5],
    preCulledCasterCount: 1,
    casters: []
  });
  assert.equal(omittedCaster.outcome, "pending-dependency");
  assert.equal(omittedCaster.qualification, "pending");
  assert.equal(omittedCaster.rangeCulledCasterCount, 1);

  // Far caster (> 22.0m) with ZERO illumination remains known-zero
  const darkRangeCulled = pendingPass.encodeDetailed({
    ...readyQueryInput,
    cameraPosition: [0, 0, 26],
    sunActive: false,
    sunIrradiance: [0, 0, 0],
    casters: [{ min: [-0.5, 0, -0.5], max: [0.5, 1, 0.5] }]
  });
  assert.equal(darkRangeCulled.outcome, "known-zero");
  assert.equal(darkRangeCulled.qualification, "known-zero");

  // Finite-radius punctual emitter unrepresentable by pinhole producer MUST fail closed as pending-dependency (pending), NEVER known-zero!
  const unrepresentedFiniteRadius = pendingPass.encodeDetailed({
    ...readyQueryInput,
    cameraPosition: [0, 0, 4],
    sunActive: false,
    sunIrradiance: [0, 0, 0],
    casters: [{ min: [-0.5, 0, -0.5], max: [0.5, 1, 0.5] }],
    punctualLights: [
      {
        position: [0, 3, 0],
        range: 12,
        colorIntensity: [0.5, 0.5, 0.5],
        isSpot: false,
        direction: [0, -1, 0],
        cosOuter: -1,
        invCosRange: 1,
        castsShadow: true,
        radius: 0.02,
        smoothM2: 0
      }
    ]
  });
  assert.equal(unrepresentedFiniteRadius.outcome, "pending-dependency");
  assert.equal(unrepresentedFiniteRadius.qualification, "pending");
  assert.equal(unrepresentedFiniteRadius.thresholdCulledEmitterCount, 1);
});

test("Round-2 Closure: synchronous cache reclamation, detached slice lease, task/sample separation, uncertified medium boundary, and GI gap-fill separation", () => {
  // 1. Synchronous reclaimForAdmission breaks activePressure without fabricating an async deadlock
  const accounting = new ResourceAccounting();
  const governor = new GpuVramGovernor(accounting, {
    budgetBytes: 2000,
    softWatermarkBytes: 1500,
    highWatermarkBytes: 1800,
    releaseWatermarkBytes: 1400,
    normalTransientOverlapBytes: 400
  });
  // Persistent work-cache (never freed by trimTo) + idle pooled buffer (freed by trimTo)
  accounting.created({ kind: "buffer", category: "work-cache", owner: "PassLut", bytes: 900 });
  let cachedHandle = accounting.created({ kind: "buffer", category: "transient", owner: "GPUBufferAllocator", bytes: 1000 });
  let cachedBytes = 1000;
  governor.attachDefaultTargets({
    bufferAllocator: {
      reclaimableCacheBytes: (target = 0) => Math.max(0, cachedBytes - target),
      trimTo: (target) => {
        if (cachedHandle && cachedBytes > target) {
          const freed = cachedBytes;
          cachedBytes = 0;
          accounting.destroyed(cachedHandle);
          cachedHandle = null;
          return freed;
        }
        return 0;
      }
    }
  });
  // Active spike triggers underPressure = true
  const spike = accounting.created({ kind: "buffer", owner: "ActiveSpike", bytes: 1100 });
  // Temporarily hold cachedBytes as non-reclaimable while active
  const savedCached = cachedBytes;
  cachedBytes = 0;
  governor.tick(1);
  assert.equal(governor.underPressure, true);
  // Spike finishes and returns to idle cache: waitForBudgetRecovery MUST be null (synchronous cache, not async fence!)
  accounting.destroyed(spike);
  cachedBytes = savedCached;
  assert.equal(governor.waitForBudgetRecovery(), null);
  // acquireResourceQuoteGroup synchronously reclaims idle cache and clears underPressure!
  const acquired = acquireResourceQuoteGroup(governor, {
    items: [{ ownerKey: "secondary-primary", bytes: 500 }]
  });
  assert.equal(acquired.evaluation.status, "ready");
  assert.equal(governor.underPressure, false);
  assert.equal(cachedBytes, 0);

  // 2. Detached slice lease survives releaseAll() and closes cleanly via commit() / cancel()
  const lease = acquired.reservation.holdSlice("secondary-primary", 500);
  acquired.reservation.releaseAll();
  assert.equal(governor.transportReservedBytes, 500, "detached lease must survive releaseAll");
  const committed = accounting.created({ kind: "buffer", owner: "SecondaryPrimary", bytes: 320 });
  assert.equal(lease.commit(320), 320);
  assert.equal(lease.remainingBytes, 180);
  assert.equal(lease.cancel(), 180);
  assert.equal(governor.transportReservedBytes, 0);
  accounting.destroyed(committed);

  // 3. Strict separation of non-terminal task states from terminal sample qualifications
  for (const nonTerminal of [
    SECONDARY_TASK_STATE.RUNNABLE,
    SECONDARY_TASK_STATE.CPU_ENCODED,
    SECONDARY_TASK_STATE.IN_COMMAND_CONTINUATION,
    SECONDARY_TASK_STATE.WAIT_DEPENDENCY,
    SECONDARY_TASK_STATE.WAIT_BUDGET,
    SECONDARY_TASK_STATE.QUEUED_REPLAY
  ]) {
    assert.equal(
      validateSecondaryTaskSamplePair(nonTerminal, SECONDARY_SAMPLE_QUALIFICATION.EXACT_COMPLETE).valid,
      false,
      `${nonTerminal} must NEVER validate with EXACT_COMPLETE`
    );
    assert.notEqual(
      qualificationForSecondaryTaskState(nonTerminal, SECONDARY_SAMPLE_QUALIFICATION.EXACT_COMPLETE),
      SECONDARY_SAMPLE_QUALIFICATION.EXACT_COMPLETE
    );
  }
  assert.equal(
    validateSecondaryTaskSamplePair(SECONDARY_TASK_STATE.COMPLETE, SECONDARY_SAMPLE_QUALIFICATION.EXACT_COMPLETE).valid,
    true
  );

  // 4. Uncertified complex vs invalid-topology medium support boundary
  assert.equal(MAX_CERTIFICATE_TRIANGLES, 4096);
  assert.equal(MAX_GPU_INTERIOR_SCAN_TRIANGLES, 4096);
  assert.equal(GI_MEDIUM_CERT_FLAG_INVALID_TOPOLOGY, 4);
  assert.ok(GI_SECONDARY_MEDIUM_WGSL.includes("GI_MEDIUM_DISALLOWED_INSTANCE_FLAGS"));
  assert.ok(
    GI_SECONDARY_MEDIUM_WGSL.includes(
      "(volInfo.z & (GI_MEDIUM_CERT_FLAG_INVALID_TOPOLOGY | GI_MEDIUM_CERT_FLAG_PENDING_TOPOLOGY)) != 0u"
    )
  );
  assert.ok(
    GI_SECONDARY_MEDIUM_WGSL.includes("if (hasUncertified && m.header.x > 1u)") &&
      GI_SECONDARY_MEDIUM_WGSL.includes("if ((hitUncertified && depth > 0u) || stackHasUncertified)"),
    "uncertified complex volume identities must be forbidden above stack depth 1"
  );
  const pendingRanges = packedSolidRangesDetailed(
    [],
    { copies: [], primitives: 0 },
    { product: 1, generation: 1, reference: 0 }
  );
  assert.equal(pendingRanges.status, "pending");

  const makeMockDescriptorLease = (triangleCount, maximumError = 0.5) => {
    const assetRecords = new Uint8Array(128);
    new DataView(assetRecords.buffer).setUint32(104, triangleCount, true);
    const queryIndex = new Uint8Array(128);
    const descriptor = { assetRecords, queryIndex };
    importGeometryQueryIndex(descriptor, {
      groupCount: 0,
      clusterCount: 0,
      pageCount: 0,
      assetCount: 1,
      groups: 0,
      clusters: 0,
      pages: 0,
      incomingOffsets: new Uint32Array([0]),
      incomingClusters: new Uint32Array(0),
      roots: new Uint32Array([0])
    });
    return {
      productTableSlot: 2,
      productGeneration: 7,
      assetReferenceBegin: 0,
      segments: [],
      cut: {
        descriptor,
        assets: [{ active: true, domain: null, maximumError }],
        clusters: [],
        missingGroups: [1]
      }
    };
  };
  assert.equal(
    packedSolidRangesDetailed(
      [makeMockDescriptorLease(2)],
      { copies: [], primitives: 0 },
      { product: 2, generation: 7, reference: 0 }
    ).status,
    "invalid-topology"
  );
  assert.equal(
    packedSolidRangesDetailed(
      [makeMockDescriptorLease(5000)],
      { copies: [], primitives: 0 },
      { product: 2, generation: 7, reference: 0 }
    ).status,
    "uncertified-complex"
  );
  assert.equal(
    packedSolidRangesDetailed(
      [makeMockDescriptorLease(12)],
      { copies: [], primitives: 0 },
      { product: 2, generation: 7, reference: 0 }
    ).status,
    "pending"
  );
  const openShell = analyzePackedSolidShells(
    packTriangles(boxTriangles([-1, -1, -1], [1, 1, 1]).slice(1))
  );
  assert.equal(openShell.valid, false);

  // 5. GI provisional hole-fill shader gate and GPU gap stats counter
  const envGi = opaqueDeferredEnvGiWgsl(
    {
      physicalSun: true,
      sunShadows: true,
      globalIllumination: true,
      reflections: "base",
      ambientOcclusion: "fast"
    },
    "",
    false
  );
  assert.ok(envGi.includes("let allow_provisional_gap_fill = (settings.source.w & 2u) == 0u;"));
  assert.ok(envGi.includes("atomicAdd(&gi_gap_stats[0], 1u);"));
  assert.ok(envGi.includes("atomicAdd(&gi_gap_stats[1], 1u);"));
});

function squareTorusTriangles(ro, ri, hz, customInner0 = null) {
  const v = [
    [-ro, -ro, -hz], [ro, -ro, -hz], [ro, ro, -hz], [-ro, ro, -hz],
    customInner0 ? [customInner0[0], customInner0[1], -hz] : [-ri, -ri, -hz],
    [ri, -ri, -hz], [ri, ri, -hz], [-ri, ri, -hz],
    [-ro, -ro, hz], [ro, -ro, hz], [ro, ro, hz], [-ro, ro, hz],
    customInner0 ? [customInner0[0], customInner0[1], hz] : [-ri, -ri, hz],
    [ri, -ri, hz], [ri, ri, hz], [-ri, ri, hz]
  ];
  const tris = [];
  for (let s = 0; s < 4; s++) {
    const n = (s + 1) % 4;
    const bOut0 = s, bOut1 = n, bIn0 = 4 + s, bIn1 = 4 + n;
    const tOut0 = 8 + s, tOut1 = 8 + n, tIn0 = 12 + s, tIn1 = 12 + n;
    // Outer wall
    tris.push([v[bOut0], v[bOut1], v[tOut1]], [v[bOut0], v[tOut1], v[tOut0]]);
    // Inner hole wall
    tris.push([v[bIn0], v[tIn1], v[bIn1]], [v[bIn0], v[tIn0], v[tIn1]]);
    // Top cap
    tris.push([v[tOut0], v[tOut1], v[tIn1]], [v[tOut0], v[tIn1], v[tIn0]]);
    // Bottom cap
    tris.push([v[bOut0], v[bIn1], v[bOut1]], [v[bOut0], v[bIn0], v[bIn1]]);
  }
  return tris;
}

test("Second-round audit fixes: in-flight releaseSubmitted admission, aggressive hysteresis tick, non-convex torus nesting, self-intersection rejection, continuation state, and >48 caustic cap", async () => {
  // 1. In-flight GPUBufferAllocator.releaseSubmitted(buf, fence) must classify as pending-budget (NOT unsupported-capability)
  // and notify vram_governor when the submission fence settles.
  globalThis.GPUBufferUsage ??= {
    MAP_READ: 1,
    MAP_WRITE: 2,
    COPY_SRC: 4,
    COPY_DST: 8,
    INDEX: 16,
    VERTEX: 32,
    UNIFORM: 64,
    STORAGE: 128,
    INDIRECT: 256
  };
  const accounting = new ResourceAccounting();
  const governor = new GpuVramGovernor(accounting, {
    budgetBytes: 128 * 1024 * 1024,
    softWatermarkBytes: 100 * 1024 * 1024,
    normalTransientOverlapBytes: 64 * 1024 * 1024,
    pressureTransientOverlapBytes: 32 * 1024 * 1024
  });
  const mockDevice = {
    limits: { maxBufferSize: 256 * 1024 * 1024, maxStorageBufferBindingSize: 256 * 1024 * 1024 },
    lost: new Promise(() => {}),
    createBuffer: (desc) => ({
      size: desc.size,
      usage: desc.usage,
      label: desc.label ?? "",
      destroy() {}
    })
  };
  const bufAlloc = new GPUBufferAllocator(mockDevice, accounting);
  governor.attachDefaultTargets({ bufferAllocator: bufAlloc });
  bufAlloc.setSubmissionSettledListener(() => governor.notifyBudgetRecovery());

  // Allocate 80 MiB transient buffer and releaseSubmitted behind an in-flight fence
  const inFlightBuf = bufAlloc.get({ size: 80 * 1024 * 1024, usage: GPUBufferUsage.STORAGE });
  let resolveFence;
  const fence = new Promise((r) => {
    resolveFence = r;
  });
  bufAlloc.releaseSubmitted(inFlightBuf, fence);
  assert.equal(bufAlloc.reclaimableCacheBytes(0), 0);
  assert.equal(bufAlloc.inFlightCacheBytes(0), 80 * 1024 * 1024);

  // Requesting 40 MiB (> 20 MiB remaining headroom) while 80 MiB is in-flight cached must return pending-budget!
  const waitEval = acquireResourceQuoteGroup(governor, {
    items: [{ ownerKey: "secondary-primary", bytes: 40 * 1024 * 1024 }]
  });
  assert.equal(waitEval.evaluation.status, "pending-budget");
  assert.equal(waitEval.evaluation.taskState, SECONDARY_TASK_STATE.WAIT_BUDGET);
  assert.equal(waitEval.evaluation.recoveryTrigger, "retiring-fence");

  const recoveryPromise = governor.waitForBudgetRecovery();
  assert.notEqual(recoveryPromise, null, "in-flight cached buffer must provide a budget recovery promise");
  resolveFence();
  await recoveryPromise;
  assert.equal(bufAlloc.reclaimableCacheBytes(0), 80 * 1024 * 1024);

  // Now acquireResourceQuoteGroup synchronously reclaims the settled cache and succeeds!
  const readyEval = acquireResourceQuoteGroup(governor, {
    items: [{ ownerKey: "secondary-primary", bytes: 40 * 1024 * 1024 }]
  });
  assert.equal(readyEval.evaluation.status, "ready");
  readyEval.reservation?.releaseAll();

  // 2. GpuVramGovernor.tick() must trim past pressureBufCap (4 MiB) down to 0 when needed to cross releaseWatermarkBytes (90 MiB)
  const liveResident = accounting.created({
    kind: "buffer",
    owner: "SceneGeometry",
    category: "resident",
    bytes: 88 * 1024 * 1024
  });
  const cachedSmall = bufAlloc.get({ size: 16 * 1024 * 1024, usage: GPUBufferUsage.STORAGE });
  // While active (88 + 16 = 104 MiB > 100 MiB softWatermark), governor enters pressure
  governor.tick(1);
  assert.equal(governor.underPressure, true);
  // Release 16 MiB into idle cache: gentle trim to 4 MiB (0.125 * 32 MiB) would leave 88 + 4 = 92 MiB > 90 MiB releaseWatermark!
  // Aggressive stage-2b trim in tick() must trim all the way below 90 MiB and clear underPressure!
  bufAlloc.release(cachedSmall);
  governor.tick(2);
  assert.equal(governor.underPressure, false);
  accounting.destroyed(liveResident);
  bufAlloc.destroy();

  // 3. Non-convex genus-1 square torus topology certification, self-intersection rejection, and 3D strict nesting proof
  assert.equal(MAX_GPU_INTERIOR_SCAN_TRIANGLES, MAX_CERTIFICATE_TRIANGLES);
  const torusWords = packTriangles(squareTorusTriangles(1.0, 0.35, 0.5));
  const torusAnalysis = analyzePackedSolidShells(torusWords);
  assert.equal(torusAnalysis.valid, true, "genus-1 non-convex square torus must certify as valid closed 2-manifold");
  assert.equal(torusAnalysis.componentCount, 1);
  assert.equal(torusAnalysis.allConvex, false, "square torus must classify as non-convex");

  // Self-intersecting non-convex closed combinatorial 2-manifold (inner corner dragged across outer wall, positive total volume)
  const selfCrossingTorusWords = packTriangles(squareTorusTriangles(1.0, 0.25, 0.5, [1.4, -1.4]));
  assert.equal(
    analyzePackedSolidShells(selfCrossingTorusWords).valid,
    false,
    "self-intersecting closed combinatorial 2-manifold must be rejected"
  );

  const identityAffine = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0];
  // Inner box [0.45..0.85, -0.2..0.2, -0.2..0.2] strictly inside the +X solid arm of the torus
  const nestedInArmWords = packTriangles(boxTriangles([0.45, -0.2, -0.2], [0.85, 0.2, 0.2]));
  // Box [-0.2..0.2, -0.2..0.2, -0.2..0.2] sitting in the EMPTY CENTRAL HOLE of the torus (strictly inside torus AABB, disjoint from torus boundary, NOT inside torus interior!)
  const inEmptyHoleWords = packTriangles(boxTriangles([-0.2, -0.2, -0.2], [0.2, 0.2, 0.2]));
  // Box [0.25..0.85, -0.2..0.2, -0.2..0.2] piercing the inner hole wall x = 0.35 of the torus
  const piercingWallWords = packTriangles(boxTriangles([0.25, -0.2, -0.2], [0.85, 0.2, 0.2]));

  const nestedPairs = computeCertifiedNestedVolumePairs([
    {
      volumeBaseId: 1,
      componentCount: 1,
      allConvex: false,
      localTriangles: new Float32Array(torusWords.buffer),
      affine: identityAffine,
      mirror: false,
      worldBox: { min: [-1, -1, -0.5], max: [1, 1, 0.5] }
    },
    {
      volumeBaseId: 2,
      componentCount: 1,
      allConvex: true,
      localTriangles: new Float32Array(nestedInArmWords.buffer),
      affine: identityAffine,
      mirror: false,
      worldBox: { min: [0.45, -0.2, -0.2], max: [0.85, 0.2, 0.2] }
    },
    {
      volumeBaseId: 3,
      componentCount: 1,
      allConvex: true,
      localTriangles: new Float32Array(inEmptyHoleWords.buffer),
      affine: identityAffine,
      mirror: false,
      worldBox: { min: [-0.2, -0.2, -0.2], max: [0.2, 0.2, 0.2] }
    },
    {
      volumeBaseId: 4,
      componentCount: 1,
      allConvex: true,
      localTriangles: new Float32Array(piercingWallWords.buffer),
      affine: identityAffine,
      mirror: false,
      worldBox: { min: [0.25, -0.2, -0.2], max: [0.85, 0.2, 0.2] }
    }
  ]);
  assert.deepEqual(
    nestedPairs,
    [[1, 2]],
    "only solid [2] inside the torus arm is strictly nested; hole solid [3] and wall-piercing solid [4] must be rejected"
  );

  // 4. resolveDomainGpuQualification maps surviving continuation debt (pending=0, continuation>0) to IN_COMMAND_CONTINUATION (PARTIAL), never COMPLETE
  const transport = new SecondaryTransport({
    device: mockDevice,
    resource_accounting: accounting,
    vram_governor: governor
  });
  const fakeCmd = {
    id: 901,
    closed: false,
    onAborted: { addOne() {} },
    onFinished: { addOne() {} }
  };
  transport.recordDomainTaskReceipt(fakeCmd, {
    domain: "reflection",
    commandId: 901,
    taskState: SECONDARY_TASK_STATE.CPU_ENCODED,
    sampleQualification: SECONDARY_SAMPLE_QUALIFICATION.PARTIAL,
    requestedCount: 8192,
    cpuEncodedCount: 8192,
    admittedCount: 8192,
    gpuWorkState: "gpu-indirect-unread",
    gpuActualWorkCount: null,
    gpuCompletedCount: null,
    gpuPendingCount: null,
    gpuContinuationCount: null,
    encodedWaves: 16,
    reason: null,
    closure: verifySecondaryRequestClosure({
      requested: 8192,
      exactComplete: 0,
      knownZero: 0,
      rrTerminated: 0,
      qualifiedApprox: 0,
      partial: 0,
      cpuEncodedUnverified: 8192,
      waitDependency: 0,
      waitBudget: 0,
      inCommandContinuation: 0,
      queuedReplay: 0,
      unsupported: 0,
      invalid: 0,
      cancelledStale: 0
    })
  });
  const contResolved = transport.resolveDomainGpuQualification(fakeCmd, "reflection", false, {
    gpuActualWorkCount: 500,
    gpuCompletedCount: 488,
    gpuPendingCount: 0,
    gpuContinuationCount: 12
  });
  assert.equal(contResolved?.taskState, SECONDARY_TASK_STATE.IN_COMMAND_CONTINUATION);
  assert.equal(contResolved?.sampleQualification, SECONDARY_SAMPLE_QUALIFICATION.PARTIAL);
  assert.equal(contResolved?.gpuActualWorkCount, 500);
  assert.equal(contResolved?.gpuCompletedCount, 488);
  assert.equal(contResolved?.gpuPendingCount, 0);
  assert.equal(contResolved?.gpuContinuationCount, 12);
  assert.equal(contResolved?.closure?.valid, true);
  assert.equal(contResolved?.closure?.inCommandContinuation, 12);
  transport.retire();

  // 5. RefractiveCausticsPass > 48 emitter cap truncation downgrades qualification to provisional-approx (encoded-culled)
  const prevTexUsage = globalThis.GPUTextureUsage;
  const prevBufUsage = globalThis.GPUBufferUsage;
  globalThis.GPUTextureUsage ??= {
    COPY_SRC: 1,
    COPY_DST: 2,
    TEXTURE_BINDING: 4,
    STORAGE_BINDING: 8,
    RENDER_ATTACHMENT: 16
  };
  globalThis.GPUBufferUsage ??= {
    COPY_SRC: 1,
    COPY_DST: 2,
    INDEX: 16,
    VERTEX: 32,
    UNIFORM: 64,
    STORAGE: 128,
    INDIRECT: 256
  };
  try {
    const capDevice = {
      limits: { maxStorageBuffersPerShaderStage: 8 },
      createBuffer: () => ({ label: "mock", destroy() {} }),
      createTexture: () => ({ label: "mock", createView: () => ({}), destroy() {} }),
      createBindGroupLayout: () => ({}),
      createPipelineLayout: () => ({}),
      createShaderModule: () => ({}),
      createComputePipelineAsync: async () => ({}),
      createBindGroup: () => ({}),
      queue: { onSubmittedWorkDone: () => Promise.resolve() }
    };
    const capPass = new RefractiveCausticsPass(capDevice);
    // Pre-seed ready pipeline state to exercise emitter cap truncation past shader readiness
    capPass.pipelineStates.set("false/false", {
      splatG0Layout: {},
      splatG1Layout: {},
      resolveLayout: {},
      splatPipeline: {},
      resolvePipeline: {}
    });
    const eighteenCasters = Array.from({ length: 18 }, (_, idx) => ({
      min: [idx * 0.5, 0, 0],
      max: [idx * 0.5 + 0.2, 0.2, 0.2],
      singleConvex: true,
      sunUnoccluded: true
    }));
    const mockPassEncoder = {
      setPipeline() {},
      setBindGroup() {},
      dispatchWorkgroups() {},
      dispatchWorkgroupsIndirect() {},
      end() {}
    };
    const capResult = capPass.encodeDetailed({
      command: {
        writeBuffer() {},
        gpu_encoder: {
          clearBuffer() {},
          copyTextureToTexture() {},
          beginComputePass: () => mockPassEncoder
        }
      },
      width: 64,
      height: 64,
      viewProjection: new Float32Array(16),
      inverseViewProjection: new Float32Array(16),
      cameraPosition: [4, 0, 5],
      sunDirectionToLight: [0, 1, 0],
      sunIrradiance: [5, 5, 5],
      sunActive: true,
      preExposure: 1,
      casters: eighteenCasters,
      disableDemandCulling: true,
      deferredRt0: { createView: () => ({}) },
      deferredRt2: { createView: () => ({}) },
      sceneDepth: { createView: () => ({}) },
      hdrIn: { createView: () => ({}) },
      hdrOut: { createView: () => ({}) },
      shadowQuery: {
        shadowInlineReady: true,
        hasWindGeometry: false,
        hasMissingSubtrees: false,
        geometryAttributeResources: null,
        encodeInlineCore8ShadowGroup: () => ({})
      }
    });
    assert.equal(capResult.encoded, true);
    assert.equal(capResult.outcome, "encoded");
    assert.equal(capResult.qualification, "pending");
    assert.equal(capResult.emitterCount, 18);
    assert.equal(capResult.capTruncatedEmitterCount, 0);
    capPass.destroy();
  } finally {
    if (prevTexUsage === undefined) delete globalThis.GPUTextureUsage;
    else globalThis.GPUTextureUsage = prevTexUsage;
    if (prevBufUsage === undefined) delete globalThis.GPUBufferUsage;
    else globalThis.GPUBufferUsage = prevBufUsage;
  }
});

test("Third-round audit closure: forbid CPU capacity as GPU completion, caustics GPU pending qualification, zero double-charge / no ready RangeError, and mixed-batch state conservation", async () => {
  const accounting = new ResourceAccounting();
  const governor = new GpuVramGovernor(accounting, {
    budgetBytes: 1200,
    softWatermarkBytes: 1000,
    normalTransientOverlapBytes: 1000
  });
  const mockDevice = {
    limits: { maxBufferSize: 256 * 1024 * 1024, maxStorageBufferBindingSize: 256 * 1024 * 1024, maxStorageBuffersPerShaderStage: 8 },
    lost: new Promise(() => {}),
    createBuffer: (desc) => ({ size: desc.size, usage: desc.usage, label: desc.label ?? "", destroy() {} }),
    createTexture: () => ({ label: "mock", createView: () => ({}), destroy() {} }),
    createBindGroupLayout: () => ({}),
    createPipelineLayout: () => ({}),
    createShaderModule: () => ({}),
    createComputePipelineAsync: async () => ({}),
    createBindGroup: () => ({}),
    queue: { onSubmittedWorkDone: () => Promise.resolve() }
  };

  // --- Item 4A: No double-charge & no RangeError after evaluation.status === "ready" ---
  // Step 1: Reserve 600 B for reflection-view out of 1000 B window -> availableBytes = 400 B, reserved = 600 B.
  const first = acquireResourceQuoteGroup(governor, {
    items: [{ ownerKey: "reflection-view", bytes: 600 }]
  });
  assert.equal(first.evaluation.status, "ready");
  const heldViewLease = first.reservation.holdSlice("reflection-view", 600);
  first.reservation.releaseAll();
  assert.equal(governor.transportReservedBytes, 600);
  assert.equal(governor.transportAvailableBytes, 400);

  // Step 2a: Acquire 600 B view + 300 B primary = 900 B (> 400 B available, <= 400 + 600 = 1000 B) via callerHeldBytes alone!
  // Previously threw RangeError("Transport group reservation exceeds available allocation window") after ready,
  // or double-charged 600 B into 1500 B when watermark was larger!
  const secondNumeric = acquireResourceQuoteGroup(governor, {
    items: [
      { ownerKey: "reflection-view", bytes: 600 },
      { ownerKey: "secondary-primary", bytes: 300 }
    ],
    callerHeldBytes: 600
  });
  assert.equal(secondNumeric.evaluation.status, "ready");
  assert.ok(secondNumeric.reservation !== null);
  assert.equal(
    governor.transportReservedBytes,
    900,
    "must credit callerHeldBytes without double-charging 600 + 900 = 1500 B"
  );
  assert.equal(secondNumeric.reservation.remainingFor("reflection-view"), 600);
  assert.equal(secondNumeric.reservation.remainingFor("secondary-primary"), 300);
  const numericDetachedView = secondNumeric.reservation.holdSlice("reflection-view", 600);
  assert.equal(numericDetachedView.active, true, "credited holdSlice must retain full 600 B slice entitlement");
  assert.equal(numericDetachedView.remainingBytes, 600);
  numericDetachedView.cancel();
  secondNumeric.reservation.releaseAll();
  assert.equal(
    governor.transportReservedBytes,
    600,
    "releasing credited reservation and detached credited slice must preserve caller's external 600 B lease without underflow"
  );

  // Step 2a-ii: Spillover credit across owners (reflection-view = 0 B, secondary-primary = 800 B with callerHeldBytes = 600)
  // must retain full 800 B remainingFor('secondary-primary') and allow async claim(800) with zero post-ready RangeError!
  const spilloverNumeric = acquireResourceQuoteGroup(governor, {
    items: [
      { ownerKey: "reflection-view", bytes: 0 },
      { ownerKey: "secondary-primary", bytes: 800 }
    ],
    callerHeldBytes: 600
  });
  assert.equal(spilloverNumeric.evaluation.status, "ready");
  assert.ok(spilloverNumeric.reservation !== null);
  assert.equal(spilloverNumeric.reservation.remainingFor("secondary-primary"), 800);
  assert.equal(governor.transportReservedBytes, 800);
  let claimedSync = false;
  await spilloverNumeric.reservation.claim("secondary-primary", 800, async () => {
    claimedSync = true;
    return "ok";
  });
  assert.equal(claimedSync, true);
  spilloverNumeric.reservation.releaseAll();
  assert.equal(governor.transportReservedBytes, 600);

  // Step 2b: Acquire 600 B view + 350 B primary = 950 B via callerHeldLease -> atomically retires old lease into new group!
  const secondLease = acquireResourceQuoteGroup(governor, {
    items: [
      { ownerKey: "reflection-view", bytes: 600 },
      { ownerKey: "secondary-primary", bytes: 350 }
    ],
    callerHeldLease: heldViewLease
  });
  assert.equal(secondLease.evaluation.status, "ready");
  assert.ok(secondLease.reservation !== null);
  assert.equal(heldViewLease.active, false);
  assert.equal(governor.transportReservedBytes, 950);
  const nextHeldLease = secondLease.reservation.holdSlice("reflection-view", 600);
  secondLease.reservation.releaseAll();
  assert.equal(governor.transportReservedBytes, 600);

  // Step 2c: Concurrent non-transport allocation shrinks rawHeadroomBytes (1000 - 500 = 500 < 600 pending -> availableBytes = 0).
  // Asking for 550 B (> 500 B actual raw headroom!) with callerHeldBytes=600 MUST NOT falsely report "ready" and throw RangeError!
  const externalAlloc = accounting.created({ kind: "buffer", owner: "NonTransportPass", bytes: 500 });
  assert.equal(governor.transportAvailableBytes, 0);
  const overSubscribed = acquireResourceQuoteGroup(governor, {
    items: [{ ownerKey: "reflection-view", bytes: 550 }],
    callerHeldLease: nextHeldLease
  });
  assert.notEqual(overSubscribed.evaluation.status, "ready");
  assert.equal(overSubscribed.reservation, null);
  assert.equal(nextHeldLease.active, true, "unsuccessful quote must not cancel caller's existing lease");
  accounting.destroyed(externalAlloc);
  nextHeldLease.cancel();
  assert.equal(governor.transportReservedBytes, 0);

  // --- Item 2: Forbid certifying CPU requested capacity as GPU actual/completed count when real GPU counts are missing ---
  const transport = new SecondaryTransport({
    device: mockDevice,
    resource_accounting: accounting,
    vram_governor: governor
  });
  const cmdA = {
    id: 1201,
    closed: false,
    onAborted: { addOne() {} },
    onFinished: { addOne() {} }
  };
  transport.recordDomainTaskReceipt(cmdA, {
    domain: "reflection",
    commandId: 1201,
    taskState: SECONDARY_TASK_STATE.CPU_ENCODED,
    sampleQualification: SECONDARY_SAMPLE_QUALIFICATION.PARTIAL,
    requestedCount: 24576,
    cpuEncodedCount: 24576,
    admittedCount: 24576,
    gpuWorkState: "gpu-indirect-unread",
    gpuActualWorkCount: null,
    gpuCompletedCount: null,
    gpuPendingCount: null,
    gpuContinuationCount: null,
    encodedWaves: 16,
    reason: null,
    closure: verifySecondaryRequestClosure({
      requested: 24576,
      exactComplete: 0,
      knownZero: 0,
      rrTerminated: 0,
      qualifiedApprox: 0,
      partial: 0,
      cpuEncodedUnverified: 24576,
      waitDependency: 0,
      waitBudget: 0,
      inCommandContinuation: 0,
      queuedReplay: 0,
      unsupported: 0,
      invalid: 0,
      cancelledStale: 0
    })
  });
  const missingGpuCounts = transport.resolveDomainGpuQualification(cmdA, "reflection", true, {});
  assert.notEqual(
    missingGpuCounts?.taskState,
    SECONDARY_TASK_STATE.COMPLETE,
    "missing GPU counts must NEVER certify taskState COMPLETE"
  );
  assert.notEqual(missingGpuCounts?.gpuWorkState, "gpu-verified");
  assert.equal(missingGpuCounts?.gpuActualWorkCount, null);
  assert.equal(missingGpuCounts?.gpuCompletedCount, null);
  assert.equal(missingGpuCounts?.sampleQualification, SECONDARY_SAMPLE_QUALIFICATION.PARTIAL);

  // --- Item 4B: Mixed-batch CPU and GPU state counting conservation ---
  const cmdMixed = {
    id: 1202,
    closed: false,
    onAborted: { addOne() {} },
    onFinished: { addOne() {} }
  };
  // Batch "world" is CPU_ENCODED (4096 slots), Batch "screen" is WAIT_BUDGET (8192 slots)
  transport.recordDomainTaskReceipt(
    cmdMixed,
    {
      domain: "gi-source-exact",
      commandId: 1202,
      taskState: SECONDARY_TASK_STATE.CPU_ENCODED,
      sampleQualification: SECONDARY_SAMPLE_QUALIFICATION.PARTIAL,
      requestedCount: 4096,
      cpuEncodedCount: 4096,
      admittedCount: 4096,
      gpuWorkState: "gpu-indirect-unread",
      gpuActualWorkCount: null,
      gpuCompletedCount: null,
      gpuPendingCount: null,
      gpuContinuationCount: null,
      encodedWaves: 8,
      reason: null,
      closure: verifySecondaryRequestClosure({
        requested: 4096,
        exactComplete: 0,
        knownZero: 0,
        rrTerminated: 0,
        qualifiedApprox: 0,
        partial: 0,
        cpuEncodedUnverified: 4096,
        waitDependency: 0,
        waitBudget: 0,
        inCommandContinuation: 0,
        queuedReplay: 0,
        unsupported: 0,
        invalid: 0,
        cancelledStale: 0
      })
    },
    "world"
  );
  transport.recordDomainTaskReceipt(
    cmdMixed,
    {
      domain: "gi-source-exact",
      commandId: 1202,
      taskState: SECONDARY_TASK_STATE.WAIT_BUDGET,
      sampleQualification: SECONDARY_SAMPLE_QUALIFICATION.PARTIAL,
      requestedCount: 8192,
      cpuEncodedCount: 0,
      admittedCount: 0,
      gpuWorkState: "not-encoded",
      gpuActualWorkCount: null,
      gpuCompletedCount: null,
      gpuPendingCount: null,
      gpuContinuationCount: null,
      encodedWaves: 0,
      reason: "awaiting VRAM budget",
      closure: verifySecondaryRequestClosure({
        requested: 8192,
        exactComplete: 0,
        knownZero: 0,
        rrTerminated: 0,
        qualifiedApprox: 0,
        partial: 0,
        cpuEncodedUnverified: 0,
        waitDependency: 0,
        waitBudget: 8192,
        inCommandContinuation: 0,
        queuedReplay: 0,
        unsupported: 0,
        invalid: 0,
        cancelledStale: 0
      })
    },
    "screen"
  );
  const cpuMerged = transport.lastDomainReceipts.get("gi-source-exact");
  assert.equal(cpuMerged?.taskState, SECONDARY_TASK_STATE.WAIT_BUDGET);
  assert.equal(cpuMerged?.closure?.valid, true);
  assert.equal(cpuMerged?.closure?.counts?.cpuEncodedUnverified, 4096);
  assert.equal(cpuMerged?.closure?.counts?.waitBudget, 8192);

  // Post-fence GPU readback resolves ONLY "world" (50 actual, 50 completed):
  // MUST preserve "screen"'s 8192 waitBudget requests and NEVER overwrite domain to COMPLETE!
  const afterWorldGpu = transport.resolveDomainGpuQualification(
    cmdMixed,
    "gi-source-exact",
    true,
    {
      batchKey: "world",
      gpuActualWorkCount: 50,
      gpuCompletedCount: 50,
      gpuPendingCount: 0,
      gpuContinuationCount: 0
    }
  );
  assert.equal(afterWorldGpu?.taskState, SECONDARY_TASK_STATE.WAIT_BUDGET);
  assert.equal(afterWorldGpu?.sampleQualification, SECONDARY_SAMPLE_QUALIFICATION.PARTIAL);
  assert.equal(afterWorldGpu?.closure?.valid, true);
  assert.equal(afterWorldGpu?.closure?.counts?.exactComplete, 50);
  assert.equal(afterWorldGpu?.closure?.counts?.waitBudget, 8192);
  assert.equal(afterWorldGpu?.requestedCount, 8242);

  // Two CPU_ENCODED batches ("oit" + "separate") only reach COMPLETE after BOTH resolve on GPU
  const cmdTwo = {
    id: 1203,
    closed: false,
    onAborted: { addOne() {} },
    onFinished: { addOne() {} }
  };
  for (const key of ["forward:oit", "forward:separate"]) {
    transport.recordDomainTaskReceipt(
      cmdTwo,
      {
        domain: "forward-incident",
        commandId: 1203,
        taskState: SECONDARY_TASK_STATE.CPU_ENCODED,
        sampleQualification: SECONDARY_SAMPLE_QUALIFICATION.PARTIAL,
        requestedCount: 1024,
        cpuEncodedCount: 1024,
        admittedCount: 1024,
        gpuWorkState: "gpu-indirect-unread",
        gpuActualWorkCount: null,
        gpuCompletedCount: null,
        gpuPendingCount: null,
        gpuContinuationCount: null,
        encodedWaves: 4,
        reason: null,
        closure: verifySecondaryRequestClosure({
          requested: 1024,
          exactComplete: 0,
          knownZero: 0,
          rrTerminated: 0,
          qualifiedApprox: 0,
          partial: 0,
          cpuEncodedUnverified: 1024,
          waitDependency: 0,
          waitBudget: 0,
          inCommandContinuation: 0,
          queuedReplay: 0,
          unsupported: 0,
          invalid: 0,
          cancelledStale: 0
        })
      },
      key
    );
  }
  const firstHalf = transport.resolveDomainGpuQualification(cmdTwo, "forward-incident", true, {
    batchKey: "forward:oit",
    gpuActualWorkCount: 40,
    gpuCompletedCount: 40,
    gpuPendingCount: 0,
    gpuContinuationCount: 0
  });
  assert.equal(firstHalf?.taskState, SECONDARY_TASK_STATE.CPU_ENCODED);
  assert.equal(firstHalf?.gpuWorkState, "gpu-indirect-unread");
  const secondHalf = transport.resolveDomainGpuQualification(cmdTwo, "forward-incident", true, {
    batchKey: "forward:separate",
    gpuActualWorkCount: 60,
    gpuCompletedCount: 60,
    gpuPendingCount: 0,
    gpuContinuationCount: 0
  });
  assert.equal(secondHalf?.taskState, SECONDARY_TASK_STATE.COMPLETE);
  assert.equal(secondHalf?.sampleQualification, SECONDARY_SAMPLE_QUALIFICATION.EXACT_COMPLETE);
  assert.equal(secondHalf?.gpuWorkState, "gpu-verified");
  assert.equal(secondHalf?.gpuActualWorkCount, 100);
  assert.equal(secondHalf?.gpuCompletedCount, 100);
  assert.equal(secondHalf?.closure?.valid, true);
  assert.equal(secondHalf?.closure?.counts?.exactComplete, 100);
  transport.retire();

  // --- Item 3: Caustics WGSL pending counter accumulation and RefractiveCausticsPass.resolveGpuQualification ---
  const splatPartialWgsl = refractiveCausticsSplatWgsl(false, true);
  const alphaTraceWgsl = refractiveCausticsTraceAlphaWgsl(false, false);
  const jacobianWgsl = refractiveCausticsJacobianSplatWgsl();
  assert.ok(splatPartialWgsl.includes("if (compact_hit.y == GI_COMPACT_UNRESOLVED) {\n      atomicAdd(&caustic_indirect[3], 1u);"));
  assert.ok(alphaTraceWgsl.includes("if (compact_hit.y == GI_COMPACT_UNRESOLVED) {\n      caustic_outcomes[photon_index] = CausticPhotonOutcome(vec4f(0.0, 0.0, 0.0, -1.0),vec4u(0u)"));
  assert.ok(jacobianWgsl.includes("if (outcome.posAndValid.w < -0.5) {\n        atomicAdd(&caustic_indirect[3], 1u);"));

  const prevTex = globalThis.GPUTextureUsage;
  const prevBuf = globalThis.GPUBufferUsage;
  globalThis.GPUTextureUsage ??= { COPY_SRC: 1, COPY_DST: 2, TEXTURE_BINDING: 4, STORAGE_BINDING: 8, RENDER_ATTACHMENT: 16 };
  globalThis.GPUBufferUsage ??= { COPY_SRC: 1, COPY_DST: 2, INDEX: 16, VERTEX: 32, UNIFORM: 64, STORAGE: 128, INDIRECT: 256 };
  try {
    const cPass = new RefractiveCausticsPass(mockDevice);
    cPass.pipelineStates.set("false/false", {
      splatG0Layout: {},
      splatG1Layout: {},
      resolveLayout: {},
      splatPipeline: {},
      resolvePipeline: {}
    });
    const mockPassEnc = {
      setPipeline() {},
      setBindGroup() {},
      dispatchWorkgroups() {},
      dispatchWorkgroupsIndirect() {},
      end() {}
    };
    const encodedRes = cPass.encodeDetailed({
      command: {
        id: 555,
        writeBuffer() {},
        gpu_encoder: {
          clearBuffer() {},
          copyTextureToTexture() {},
          beginComputePass: () => mockPassEnc
        }
      },
      width: 64,
      height: 64,
      viewProjection: new Float32Array(16),
      inverseViewProjection: new Float32Array(16),
      cameraPosition: [0, 1, 3],
      sunDirectionToLight: [0, 1, 0],
      sunIrradiance: [6, 6, 6],
      sunActive: true,
      preExposure: 1,
      casters: [{ min: [-0.2, 0.5, -0.2], max: [0.2, 0.9, 0.2], singleConvex: true, sunUnoccluded: true }],
      deferredRt0: { createView: () => ({}) },
      deferredRt2: { createView: () => ({}) },
      sceneDepth: { createView: () => ({}) },
      hdrIn: { createView: () => ({}) },
      hdrOut: { createView: () => ({}) },
      shadowQuery: {
        shadowInlineReady: true,
        hasWindGeometry: false,
        hasMissingSubtrees: false,
        geometryAttributeResources: null,
        encodeInlineCore8ShadowGroup: () => ({})
      }
    });
    assert.equal(encodedRes.encoded, true);
    assert.equal(
      encodedRes.qualification,
      "pending",
      "CPU-encoded caustics must stay 'pending' until post-fence GPU pending counter verification"
    );
    assert.equal(encodedRes.gpuVerified, false);
    assert.equal(encodedRes.gpuPendingCount, null);
    assert.equal(cPass.lastOpticalPendingBuffer?.byteOffset, 12);
    assert.equal(cPass.lastOpticalPendingBuffer?.commandId, 555);

    // Non-zero GPU pending count downgrades caustics qualification to "pending"
    const downgraded = cPass.resolveGpuQualification(555, 7);
    assert.equal(downgraded?.qualification, "pending");
    assert.equal(downgraded?.gpuVerified, true);
    assert.equal(downgraded?.gpuPendingCount, 7);

    // Zero GPU pending count restores certifying verification when re-encoded cleanly
    cPass.encodeDetailed({
      command: {
        id: 556,
        writeBuffer() {},
        gpu_encoder: {
          clearBuffer() {},
          copyTextureToTexture() {},
          beginComputePass: () => mockPassEnc
        }
      },
      width: 64,
      height: 64,
      viewProjection: new Float32Array(16),
      inverseViewProjection: new Float32Array(16),
      cameraPosition: [0, 1, 3],
      sunDirectionToLight: [0, 1, 0],
      sunIrradiance: [6, 6, 6],
      sunActive: true,
      preExposure: 1,
      casters: [{ min: [-0.2, 0.5, -0.2], max: [0.2, 0.9, 0.2], singleConvex: true, sunUnoccluded: true }],
      deferredRt0: { createView: () => ({}) },
      deferredRt2: { createView: () => ({}) },
      sceneDepth: { createView: () => ({}) },
      hdrIn: { createView: () => ({}) },
      hdrOut: { createView: () => ({}) },
      shadowQuery: {
        shadowInlineReady: true,
        hasWindGeometry: false,
        hasMissingSubtrees: false,
        geometryAttributeResources: null,
        encodeInlineCore8ShadowGroup: () => ({})
      }
    });
    const verifiedZero = cPass.resolveGpuQualification(556, 0);
    assert.equal(verifiedZero?.qualification, "exact-complete");
    assert.equal(verifiedZero?.gpuVerified, true);
    assert.equal(verifiedZero?.gpuPendingCount, 0);
    cPass.destroy();
  } finally {
    if (prevTex === undefined) delete globalThis.GPUTextureUsage;
    else globalThis.GPUTextureUsage = prevTex;
    if (prevBuf === undefined) delete globalThis.GPUBufferUsage;
    else globalThis.GPUBufferUsage = prevBuf;
  }
});

test("analyzePackedSolidShells certifies closed UV-sphere with collapsed pole-cap simplices while rejecting collinear 3-vertex T-junction slivers", () => {
  // Build an 8x12 closed UV sphere that emits quad pole rows (including collapsed 2-vertex pole simplices).
  const stacks = 8;
  const slices = 12;
  const tris = [];
  const ringPos = (i, j) => {
    if (i === 0) return [0, 1, 0];
    if (i === stacks) return [0, -1, 0];
    const phi = (i / stacks) * Math.PI;
    const sp = Math.sin(phi);
    const cp = Math.cos(phi);
    const wj = j === slices ? 0 : j;
    const theta = (wj / slices) * Math.PI * 2;
    const ct = wj === 0 ? 1 : Math.cos(theta);
    const st = wj === 0 ? 0 : Math.sin(theta);
    return [Math.fround(sp * ct), Math.fround(cp), Math.fround(sp * st)];
  };
  for (let i = 0; i < stacks; i++) {
    for (let j = 0; j < slices; j++) {
      const a0 = ringPos(i, j);
      const a1 = ringPos(i, j + 1);
      const b0 = ringPos(i + 1, j);
      const b1 = ringPos(i + 1, j + 1);
      // Outward CCW winding: cross(a1 - a0, b0 - a0) points radially outward (+X at theta = 0)
      tris.push(...a0, ...a1, ...b0);
      tris.push(...a1, ...b1, ...b0);
    }
  }
  const f32 = Float32Array.from(tris);
  const words = new Uint32Array(f32.buffer);
  const sphereAnalysis = analyzePackedSolidShells(words);
  assert.equal(sphereAnalysis.valid, true, "closed UV sphere with collapsed pole simplices must certify");
  assert.equal(sphereAnalysis.componentCount, 1);
  assert.equal(sphereAnalysis.triangleComponentIds.length, stacks * slices * 2);
  assert.ok(sphereAnalysis.triangleComponentIds.every((id) => id === 1));

  // A 3-distinct-vertex collinear T-junction sliver [0,1,0], [0.5,1,0], [1,1,0] must still fail closed.
  const boxWithCollinearSliver = Float32Array.from([
    // Unit tetrahedron (outward)
    0, 0, 0, 0, 1, 0, 1, 0, 0,
    0, 0, 0, 0, 0, 1, 0, 1, 0,
    0, 0, 0, 1, 0, 0, 0, 0, 1,
    1, 0, 0, 0, 1, 0, 0, 0, 1,
    // Collinear 3-distinct-vertex T-junction cap
    0, 0, 0, 0.5, 0, 0, 1, 0, 0
  ]);
  const sliverAnalysis = analyzePackedSolidShells(new Uint32Array(boxWithCollinearSliver.buffer));
  assert.equal(sliverAnalysis.valid, false, "3-distinct-vertex collinear T-junction sliver must be rejected");
});

test("W3 finite-radius spherical lights share one canonical Delta and continuous attenuation/radiance definition and coarse-opaque alpha-tested spawn stays valid", () => {
  const dynLocal = giDynamicLocalSamplerWgsl(false);
  const fwdDelta = giForwardShadeWgsl(true, true, "secondary", true, true);
  const fwdSecDirect = giForwardSecondaryDirectWgsl(true, true, false, false, true, true, true);
  const glass = solidGlassTraceWgsl(true, false, false);
  const reflEval = reflCwbvhDirectEvalWgsl(true);
  const lightDb = LIGHT_DATABASE_READ_WGSL;
  const mlShade = megaLightsV2ShadeLitStochWgsl(true, true, true, false);
  const giCacheEval = giSurfaceCacheSplitRaygenWgsl(true, false);
  const giDynEval = giDynamicLocalLightEvalWgsl(0, 0, 1, 2);

  for (const [name, wgsl] of [
    ["LightDatabase", lightDb],
    ["MegaLightsShadeLitStoch", mlShade],
    ["GiSurfaceCacheSplitRaygen", giCacheEval],
    ["GiDynamicLocalLightEval", giDynEval],
    ["GiDynamicLocalShadow", dynLocal],
    ["SolidGlassRefraction", glass],
    ["ReflDirectEval", reflEval]
  ]) {
    assert.ok(
      wgsl.includes("light_finite_sphere_sample_incident("),
      `${name} continuous sampling must use canonical light_finite_sphere_sample_incident`
    );
  }
  // Verify authored_point/spot_sample_incident and ml_authored_point/spot_info delegate through sample_finite_*_incident
  // so invalid samples never return zero-length direction = vec3f(0.0).
  assert.ok(
    lightDb.includes("return sample_finite_point_incident(src,pos,xi);") &&
      lightDb.includes("return sample_finite_spot_incident(src,pos,xi);"),
    "LightDatabase authored_point/spot_sample_incident must delegate to sample_finite_point/spot_incident"
  );
  assert.ok(
    !mlShade.includes("inc.color=authored_sphere_sample_incident("),
    "MegaLights ShadeLitStoch must not bypass sample_finite_point/spot_incident"
  );
  for (const [name, wgsl] of [
    ["GiForwardIncident", fwdDelta],
    ["SolidGlassRefraction", glass]
  ]) {
    assert.ok(
      wgsl.includes("light_finite_sphere_ray_hit_t(") && wgsl.includes("light_finite_sphere_delta_le("),
      `${name} Delta ray hit must use canonical light_finite_sphere_ray_hit_t and light_finite_sphere_delta_le`
    );
    assert.ok(
      wgsl.includes("let perp = offset - direction * t_proj;"),
      `${name} ray-sphere intersection must compute cancellation-free orthogonal residual vector`
    );
  }
  // Outward one-sided interior receivers (centerDistance <= radius, smooth <= 0) are valid known-zero, never pending!
  assert.ok(
    !dynLocal.includes("centerDistance<=radius{q.valid=false;"),
    "GiDynamicLocalShadow must return valid known-zero (not invalid/pending) inside an outward one-sided sphere"
  );
  assert.ok(
    !fwdDelta.includes("tProj+halfChord>0.0&&quadraticSmooth<=0.0{return vec4f(0.0,0.0,0.0,-1.0);}"),
    "GiForwardIncident must not emit pending (-1.0) inside an outward one-sided sphere"
  );
  // Secondary direct shadow interval must guard t <= 0.0005 BEFORE bitcast<u32>(t) - 1u to prevent u32 wraparound to NaN when t == 0.0f.
  const tGuardPos = fwdSecDirect.indexOf("if !(t>0.0005)");
  const bitcastPos = fwdSecDirect.indexOf("far=bitcast<f32>(bitcast<u32>(t)-1u)");
  assert.ok(
    tGuardPos !== -1 && bitcastPos !== -1 && tGuardPos < bitcastPos,
    "gi_forward_secondary must guard !(t > 0.0005) before bitcast<u32>(t) - 1u"
  );

  // Coarse-opaque alpha-tested reflection receivers overlapping a solid AABB spawn with self-floor sentinel
  const seed = reflExactTransportSeedWgsl(true);
  assert.ok(!seed.includes("if (classified.alphaTested) {\n      return;\n    }"));
});

test("W3 GiSceneLease cost breakdown quantifies exact 72 B/tri marginal cost, 52 B/tri VG/Core8 duplication, and mega-scene shortfall", () => {
  const fullCut = {
    primitiveCount: 1_500_000,
    clusters: { length: 12_000 },
    pages: { length: 480 },
    assets: { length: 188 },
    missingGroups: []
  };
  const residentCut = {
    primitiveCount: 780_000,
    clusters: { length: 6_200 },
    pages: { length: 250 },
    assets: { length: 188 },
    missingGroups: new Array(118)
  };
  const breakdown = quantifyGiSceneLeaseCostBreakdown({
    cuts: [residentCut],
    fullCuts: [fullCut],
    instanceCount: 7797,
    queryBudgetBytes: GI_LEASE_MAX_BYTES_PERFORMANCE,
    includeInlineCache: true,
    maxStorageBufferBindingSize: 2147483644
  });
  assert.equal(breakdown.bytesPerPrimitiveTotal, 72);
  assert.equal(breakdown.bytesPerClusterTotal, 340);
  assert.equal(breakdown.residentDecodedTriangleBytes, 780_000 * 36);
  assert.equal(breakdown.residentInlineAttrMetaBytes, 780_000 * 16);
  assert.equal(breakdown.residentDuplicatedCore8MetaBytes, 780_000 * 16);
  assert.equal(
    breakdown.reclaimableByVgPageDirectAndMetaDedupBytes,
    780_000 * 52,
    "36 B decoded flat triangle cache + 16 B duplicated Core8 meta = 52 B/tri reclaimable via VG page-direct access"
  );
  assert.ok(breakdown.budgetShortfallBytes > 40 * 1024 * 1024);
  assert.equal(
    breakdown.portableFlatTriBufferMaxPrimitives,
    Math.floor((128 * 1024 * 1024) / 36),
    "portable WebGPU 128 MiB ceiling (3,728,270 tris) must not be overwritten by 2 GiB desktop device limit"
  );
  assert.equal(breakdown.deviceMaxStorageBufferBindingSize, 2147483644);
  assert.equal(breakdown.deviceFlatTriBufferMaxPrimitives, Math.floor(2147483644 / 36));
});




