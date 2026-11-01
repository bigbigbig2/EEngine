import { createHash } from "node:crypto";
import { triangleProductFixture } from "./geometry-product-fixture.mjs";
import { attachTriangleQuerySection } from "./geometry-query-fixture.mjs";

export function webCookTransferFixture(count = 1, revision = 1, fill = 7) {
  const { descriptor, page } = triangleProductFixture();
  descriptor.revision = revision;
  descriptor.productId.fill(fill);
  const node = descriptor.hierarchyNodes.slice(), group = descriptor.groupDirectory.slice();
  descriptor.hierarchyNodes = new Uint8Array(count * 48);
  descriptor.groupDirectory = new Uint8Array(count * 16);
  descriptor.pageRecords = new Uint8Array(count * 32);
  descriptor.rootNodeIds = Uint32Array.from({ length: count }, (_, id) => id);
  descriptor.bootstrapPageIds = descriptor.rootNodeIds.slice();
  descriptor.activationPageIds = descriptor.rootNodeIds.slice();
  const assets = new DataView(descriptor.assetRecords.buffer);
  for (const at of [76, 84, 92, 100, 104, 108, 112]) assets.setUint32(at, count, true);
  const pages = Array.from({ length: count }, () => page.slice());
  const hashes = pages.map(bytes => createHash("sha256").update(bytes).digest());
  for (let id = 0; id < count; id++) {
    descriptor.hierarchyNodes.set(node, id * 48);
    new DataView(descriptor.hierarchyNodes.buffer).setUint32(id * 48 + 44, 1 | (id << 1), true);
    descriptor.groupDirectory.set(group, id * 16);
    new DataView(descriptor.groupDirectory.buffer).setUint32(id * 16, id, true);
    descriptor.pageRecords.set(hashes[id].subarray(0, 16), id * 32);
    const view = new DataView(descriptor.pageRecords.buffer);
    for (const [at, value] of [[16, id], [20, 1], [24, 176], [28, 1]]) view.setUint32(id * 32 + at, value, true);
  }
  attachTriangleQuerySection(descriptor, pages);
  return { descriptor, page: pages[0], hash: hashes[0], productId: descriptor.productId, pages, hashes, revision };
}
