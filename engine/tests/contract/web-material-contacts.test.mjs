import assert from "node:assert/strict";
import test from "node:test";
import { offlineSemanticFixture } from "../helpers/offline-semantic-fixture.mjs";
import { openGlbRangeSource } from "../../.test-dist/loaders/gltf/streaming/GlbRangeSource.js";
import { buildGlbSceneCatalog } from "../../.test-dist/loaders/gltf/streaming/GlbSceneCatalog.js";
import { canonicalizeGlbPrimitiveV1, protectGlbMaterialContacts } from "../../.test-dist/assets/web-cook/gltf/GlbPrimitiveCanonicalizer.js";
import { encodeWebCanonicalGeometryV1 } from "../../.test-dist/assets/web-cook/wasm/WebGeometryCookerAbi.js";

for (const doubleSided of [false, true]) test(`material contacts retain referenced sibling geometry for doubleSided=${doubleSided}`, async () => {
  const fixture = offlineSemanticFixture({ placements: 2, edit(document, accessor) {
    document.materials[0].doubleSided = doubleSided;
    const primitives = document.meshes[0].primitives;
    // The first three sibling vertices touch only target vertex0. Its unused
    // fourth vertex coincides with target vertex1 and must not freeze it.
    primitives[1].attributes = { POSITION: accessor(new Float32Array([0, 0, 0, 2, 0, 0, 2, 1, 0, 1, 0, 0]), "VEC3") };
    primitives[1].indices = accessor(new Uint32Array([0, 1, 2]), "SCALAR", 5125);
  }});
  const source = await openGlbRangeSource("https://fixture.test/contacts.glb", {
    fetch: async () => new Response(fixture.glb.slice().buffer, { status: 200 })
  });
  try {
    const catalog = await buildGlbSceneCatalog(source);
    const reader = { readRange: range => source.readBufferRange(range.bufferIndex, range.byteOffset, range.byteLength) };
    const unit = catalog.primitives[0];
    const domain = await canonicalizeGlbPrimitiveV1(unit, reader);
    const protectedDomain = await protectGlbMaterialContacts(unit, domain, catalog.primitives, reader, 1024 * 1024);
    assert.deepEqual([...protectedDomain.boundaryLocks], [1, 0, 0]);
    assert.notDeepEqual(encodeWebCanonicalGeometryV1([protectedDomain]), encodeWebCanonicalGeometryV1([domain]));
    assert.deepEqual(protectedDomain.vertices, domain.vertices);
    await assert.rejects(protectGlbMaterialContacts(unit, domain, catalog.primitives, reader, 1), /scratch exceeds/);
  } finally {
    source.release();
  }
});
