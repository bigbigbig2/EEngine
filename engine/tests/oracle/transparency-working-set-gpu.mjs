import assert from "node:assert/strict";
import { GpuModelResidency } from "../../.test-dist/gpu/GpuModelResidency.js";
import { geometryProductGpuBudgetEvidence } from "../../.test-dist/gpu/GeometryProductGpuBudget.js";
import { streamingProductFixture } from "../helpers/geometry-product-fixture.mjs";

/** Real Product metadata/payload admission and fenced last-lease retirement.
 * Deliberately shares the same multi-LOD payload for opaque and BLEND. */
export async function runTransparencyWorkingSetGpu(device) {
  const results = [];
  for (const blend of [false, true]) {
    const fixture = await streamingProductFixture(24);
    const owner = new GpuModelResidency(device);
    let retains = 0;
    const content = {
      identity: {},
      definition: { materials: [], primitives: [{ geometryIndex: 0 }] },
      retain() {
        retains++;
        return () => retains--;
      },
      mapProduct: async () => ({ materials: [{ transparency_mode: blend ? 2 : 0 }], profiles: [{}] }),
      acquireGeometry() {
        return {
          release() {},
          async *revisions() {
            yield fixture.source;
          }
        };
      }
    };
    try {
      const lease = owner.acquire(content);
      await lease.ready;
      const shared = owner.acquire(content);
      await shared.ready;
      assert.equal(lease.parts[0], shared.parts[0]);
      const residency = lease.parts[0].shard.residency;
      const active = residency.evidence(),
        contentActive = owner.evidence();
      assert.equal(active.pinnedPages, blend ? 24 : 1);
      assert.equal(active.stagedBytes, 0);
      await shared.release(Promise.resolve());
      const world = {};
      owner.registerWorld(world, (identity) => identity === content.identity);
      let signal;
      const fence = new Promise((resolve) => (signal = resolve));
      const release = lease.release(fence);
      await Promise.resolve();
      const pending = { content: owner.evidence(), budget: geometryProductGpuBudgetEvidence(device) };
      assert.ok(
        geometryProductGpuBudgetEvidence(device).allocatedBytes > 0,
        "pending fence retains payload banks"
      );
      signal();
      await release;
      assert.equal(residency.evidence().pinnedPages, 0, "idle cache releases its active asset pins");
      const resumed = owner.acquire(content);
      await resumed.ready;
      assert.equal(resumed.parts[0], lease.parts[0], "idle reactivation shares the existing Product");
      assert.equal(
        residency.evidence().pinnedPages,
        blend ? 24 : 1,
        "reactivation restores the complete selected profile"
      );
      await resumed.release(Promise.resolve());
      await owner.releaseWorld(world, Promise.resolve());
      const after = owner.evidence();
      assert.equal(after.sharedGeometryProducts, 0);
      assert.equal(retains, 0);
      results.push({ blend, active, contentActive, pending, after, reads: fixture.reads });
    } finally {
      owner.destroy();
    }
    assert.equal(geometryProductGpuBudgetEvidence(device).totalBytes, 0, "no Product allocation leaks");
  }
  return {
    results,
    note: "Actual allocated GPU buffers and live payload leases, not OS physical VRAM residency. Mixed Product BLEND policy pins all groups."
  };
}
