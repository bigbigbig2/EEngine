import assert from "node:assert/strict";
import test from "node:test";
import { GeometryProductMultiRuntimeV1 } from "../../.test-dist/gpu/GeometryProductMultiRuntime.js";
import { geometryProductGpuBudgetEvidence } from "../../.test-dist/gpu/GeometryProductGpuBudget.js";
import { planGeometryReplacement, selectGeometryUnusedHeadroom } from "../../.test-dist/gpu/GeometryResidencyPolicy.js";
import { prepareResidentDrawPage } from "../../.test-dist/assets/geometry-product/GeometryProductResidentAttributes.js";
import { streamingProductFixture } from "../helpers/geometry-product-fixture.mjs";
import { geometryPublicationCommand } from "../helpers/geometry-publication.mjs";

globalThis.GPUBufferUsage ??= { STORAGE: 128, COPY_DST: 8, COPY_SRC: 4 };
function device() {
  return {
    features: new Set(["primitive-index"]), lost: new Promise(() => {}),
    limits: { maxBufferSize: 16 * 1024 ** 2, maxStorageBufferBindingSize: 16 * 1024 ** 2, maxStorageBuffersPerShaderStage: 16 },
    queue: { writeBuffer(buffer, offset, data) { buffer.bytes.set(new Uint8Array(data.buffer, data.byteOffset, data.byteLength), offset); },
      onSubmittedWorkDone: async () => {} },
    createBuffer(descriptor) {
      return { ...descriptor, bytes: new Uint8Array(descriptor.size), destroy() {},
        getMappedRange() { return this.bytes.buffer; }, unmap() {} };
    }
  };
}
async function stage(residency, source, pageId) {
  const page = await source.readPage(pageId);
  await residency.preparePageForUpload(page);
  residency.stagePage(page);
  const command = geometryPublicationCommand();
  residency.preparePublication(command, [pageId]);
  command.submit();
  return page;
}

test("unused batch reclamation preserves every mapping on abort and every physical lease until its shared fence", async () => {
  const gpu = device();
  const runtime = new GeometryProductMultiRuntimeV1(gpu, { metadataBytes: 64 * 1024,
    residency: { configuredCapacityBytes: 2 * 1024 ** 2, maxPageLeases: 7 } });
  try {
    const sources = [], residents = [];
    for (let index = 0; index < 4; index++) {
      const fixture = await streamingProductFixture(2);
      fixture.descriptor.productId[0] = 80 + index;
      sources.push(fixture.source);
      const residency = (await runtime.load(fixture.source)).residency;
      residents.push(residency); residency.advanceStreamingTime(0);
      if (index < 3) await stage(residency, fixture.source, 1);
    }
    const incoming = await sources[3].readPage(1);
    await residents[3].preparePageForUpload(incoming);
    assert.equal(residents[3].tryStagePage(incoming), false);
    for (const residency of residents) residency.advanceStreamingTime(100);
    const candidates = residents.flatMap(residency => residency.replacementCandidates(10));
    assert.equal(candidates.length, 3);
    assert.ok(candidates.every(page => page.category === 0 && page.priority === 0));
    const request = residents[3].allocationRequest(incoming);
    const exact = planGeometryReplacement({ category: 3, priority: 1 }, candidates,
      pages => residents[3].canAllocateAfterRetiring(request, pages.map(page => page.lease)));
    assert.ok(exact.length > 0, "the incoming page needs at least one victim");
    const batch = selectGeometryUnusedHeadroom(candidates, 3 * 176, 3);
    assert.equal(batch.length, 3);
    for (const page of batch) page.residency.beginRetirePage(page.pageId);
    const abort = geometryPublicationCommand();
    for (const residency of residents) residency.preparePublication(abort, []);
    abort.abort();
    assert.ok(residents.slice(0, 3).every(residency => residency.pageLocation(1)));
    assert.equal(residents[3].tryStagePage(incoming), false);
    let complete;
    const fence = new Promise(resolve => { complete = resolve; });
    const commit = geometryPublicationCommand(fence);
    for (const residency of residents) residency.preparePublication(commit, []);
    commit.submit();
    assert.ok(residents.slice(0, 3).every(residency => residency.pageLocation(1) === undefined));
    assert.equal(residents[3].tryStagePage(incoming), false, "revoked pages still retain all physical leases");
    complete(); await fence;
    assert.equal(residents[3].tryStagePage(incoming), true);
    const publish = geometryPublicationCommand(); residents[3].preparePublication(publish, [1]); publish.submit();
    assert.ok(residents.every(residency => residency.pageLocation(0)), "all activation roots survive batch retirement");
  } finally {
    runtime.destroy();
  }
  assert.equal(geometryProductGpuBudgetEvidence(gpu).totalBytes, 0);
});

test("actual shared pool replacement preserves query, dependency, cooldown and retirement fence ownership", async () => {
  const gpu = device();
  const runtime = new GeometryProductMultiRuntimeV1(gpu, {
    metadataBytes: 64 * 1024,
    residency: { configuredCapacityBytes: 2 * 1024 ** 2, maxPageLeases: 3 }
  });
  try {
    const first = await streamingProductFixture(3), second = await streamingProductFixture(2);
    second.descriptor.productId[0] = 31;
    const a = (await runtime.load(first.source)).residency;
    const b = (await runtime.load(second.source)).residency;
    a.advanceStreamingTime(0); b.advanceStreamingTime(0);
    await stage(a, first.source, 1);
    const incoming = await second.source.readPage(1);
    await b.preparePageForUpload(incoming);
    assert.equal(b.tryStagePage(incoming), false, "three leases are occupied");
    a.recordStreamingBid(1, 0x10000 | 20);
    a.touchPage(1, 9);
    assert.equal(a.replacementCandidates(9).length, 0, "freshly installed page has time protection");
    a.advanceStreamingTime(100); b.advanceStreamingTime(100);
    a.touchPage(1, 10);
    const request = b.allocationRequest(incoming);
    const candidates = a.replacementCandidates(10);
    assert.deepEqual(candidates.map(page => page.pageId), [1]);
    assert.equal(b.canAllocateAfterRetiring({ ...request,
      descriptors: a.evidence().residentClusters.descriptorCapacity }, [candidates[0].lease]), false,
      "freeing payload and a lease cannot bypass descriptor capacity");
    assert.equal(planGeometryReplacement({ category: 3, priority: 39 }, candidates,
      pages => b.canAllocateAfterRetiring(request, pages.map(page => page.lease))), undefined);
    assert.equal(planGeometryReplacement({ category: 3, priority: 40 }, candidates,
      pages => b.canAllocateAfterRetiring(request, pages.map(page => page.lease))).length, 1);
    const query = a.retainQueryPages([1]);
    assert.equal(a.replacementCandidates(10).length, 0, "exact query readers cannot be outbid");
    query.release();
    assert.equal(a.replacementCandidates(10, new Map([[1, true]])).length, 0);
    assert.ok(a.replacementDependencyPages(2).includes(1), "resident ancestor remains an incoming dependency");

    a.beginRetirePage(1);
    assert.equal(b.canAllocateAfterRetiring(request, a.pendingRetirementLeases), true);
    const abort = geometryPublicationCommand();
    a.preparePublication(abort, []); abort.abort();
    assert.ok(a.pageLocation(1));
    assert.equal(b.tryStagePage(incoming), false);
    let resolveFence;
    const fence = new Promise(resolve => { resolveFence = resolve; });
    const retirement = geometryPublicationCommand(fence);
    a.preparePublication(retirement, []); retirement.submit();
    assert.equal(a.pageLocation(1), undefined);
    assert.equal(b.tryStagePage(incoming), false, "revocation does not authorize physical reuse");
    resolveFence(); await fence;
    assert.equal(b.tryStagePage(incoming), true);
    const publication = geometryPublicationCommand(); b.preparePublication(publication, [1]); publication.submit();
    assert.ok(b.pageLocation(1));
    assert.equal(a.evidence().evictedPages, 1);
  } finally {
    runtime.destroy();
  }
  assert.equal(geometryProductGpuBudgetEvidence(gpu).totalBytes, 0);
});

test("residency protection uses elapsed time at 30, 60 and 240 fps and short-term reload counts actual bytes", async () => {
  for (const fps of [30, 60, 240]) {
    const gpu = device();
    const runtime = new GeometryProductMultiRuntimeV1(gpu, { metadataBytes: 64 * 1024,
      residency: { configuredCapacityBytes: 2 * 1024 ** 2 } });
    try {
      const fixture = await streamingProductFixture(2);
      const residency = (await runtime.load(fixture.source)).residency;
      residency.advanceStreamingTime(0);
      const original = await stage(residency, fixture.source, 1);
      const expectedUpload = (await prepareResidentDrawPage(fixture.descriptor, 1, original.bytes, original.queryBytes)).repackedBytes.byteLength;
      assert.equal(residency.pageLocation(1).payloadBytes, expectedUpload);
      residency.recordDemand(1, 0, true, true);
      const at = ms => {
        residency.advanceStreamingTime(ms);
        return residency.replacementCandidates(Math.floor(fps * ms / 1000));
      };
      assert.equal(at(100).length, 0);
      assert.equal(at(150).length, 1);
      residency.beginRetirePage(1);
      const revoke = geometryPublicationCommand(); residency.preparePublication(revoke, []); revoke.submit();
      await revoke.gpuDone;
      residency.advanceStreamingTime(200);
      residency.recordDemand(1, Math.floor(fps * 0.2), true, false);
      await stage(residency, fixture.source, 1);
      assert.equal(residency.evidence().thrashBytes, expectedUpload);
      assert.equal(residency.evidence().reloads, 1);
      assert.equal(residency.evidence().shortTermRerequests, 1);
      assert.equal(at(300).length, 0);
      assert.equal(at(350).length, 1);
    } finally { runtime.destroy(); }
    assert.equal(geometryProductGpuBudgetEvidence(gpu).totalBytes, 0);
  }
});
