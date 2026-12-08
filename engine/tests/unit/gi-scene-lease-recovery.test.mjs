import assert from "node:assert/strict";
import test from "node:test";
import { GiSceneLease } from "../../.test-dist/render/gi/GiSceneLease.js";
import { giSurfaceCacheOwnerWgsl } from "../../.test-dist/shaders/gi/gi_surface_cache.js";

test("GiSceneLease tryBuild never deadlocks pending.building on transient candidate-state or retirement races", () => {
  const requeued = [];
  let available = false;
  let throwOnRetain = false;
  let released = 0;
  const fakeProduct = {
    publicationActive: true,
    queryPagesAvailable: () => available,
    retainQueryGeometry: () => {
      if (throwOnRetain) {
        available = false;
        throw new Error("Query pages require a committed publication or its exact open command");
      }
      return {
        metadataByteLength: 0,
        cut: { assets: [], clusters: [] },
        release: () => {
          released++;
        }
      };
    }
  };
  const fakeStreaming = {
    requestQueryCut: (_product, cut, _now, _set, force) => {
      requeued.push({ cut, force });
      return 1;
    }
  };
  const lease = new GiSceneLease({}, {}, undefined, () => fakeStreaming);
  const pending = {
    tier: "coarse",
    reason: "refresh",
    window: { center: [0, 0, 0], half: 63 },
    queryBytes: 64 * 1024 * 1024,
    fineErrorIndex: 0,
    source: { count: 10, destroy: () => {} },
    sets: [{ product: fakeProduct, set: { retire: () => {} } }],
    cuts: [{ pages: [0, 1], assets: [], clusters: [], primitiveCount: 10 }],
    selectedErrors: [0.25],
    requested: [true],
    building: false
  };
  lease.pending = pending;

  // 1. Transient unavailability (open streaming candidate or pending retirement) must not lock building.
  lease.tryBuild(pending);
  assert.equal(pending.building, false, "pending.building must stay false when pages are transiently unavailable");
  assert.equal(lease.pending, pending, "pending lease must stay alive for next-frame retry");
  assert.equal(requeued.length, 1);
  assert.equal(requeued[0].force, true, "missing/retiring pages must be force-requeued");

  // 2. Transient retainQueryGeometry throw during race must release partial leases and never lock building.
  available = true;
  throwOnRetain = true;
  lease.tryBuild(pending);
  assert.equal(pending.building, false, "pending.building must stay false after transient retain race");
  assert.equal(lease.error, undefined, "transient candidate race must not poison lease.failure");
  assert.equal(released, 0);
});

test("GiSurfaceCache decay grants 48-frame grace to newly discovered moving-camera cells", () => {
  const wgsl = giSurfaceCacheOwnerWgsl(true);
  assert.match(wgsl, /GI_SURFACE_CACHE_LIFE - 48u/);
});
