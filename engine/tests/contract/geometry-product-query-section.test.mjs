import assert from "node:assert/strict";
import test from "node:test";
import { triangleProductFixture, streamingProductFixture } from "../helpers/geometry-product-fixture.mjs";
import { cloneGeometryProductDescriptorV1, snapshotGeometryProductSourceV1 } from "../../.test-dist/assets/geometry-product/GeometryProductV1.js";
import { validateGeometryQueryIndex, verifyGeometryQueryIndexContent, verifyGeometryQueryPage, decodeGeometryQueryPage, geometryQueryPrimitiveIdentity } from "../../.test-dist/assets/geometry-product/GeometryQueryProduct.js";
import { prepareProductResidentAttributes } from "../../.test-dist/assets/geometry-product/GeometryProductResidentAttributes.js";

test("Query4 authenticates its graph separately from each source identity page",async()=>{
 const {descriptor,page}=triangleProductFixture();const index=validateGeometryQueryIndex(descriptor);
 await verifyGeometryQueryIndexContent(index);
 const query=descriptor.queryPages[0].slice().buffer;
 await verifyGeometryQueryPage(descriptor,0,query);
 assert.equal(index.bytes.length,248);assert.equal(query.byteLength,84);
 const decoded=decodeGeometryQueryPage(descriptor,0,query);assert.equal(geometryQueryPrimitiveIdentity(decoded,0,0),0);
 const prepared=prepareProductResidentAttributes(descriptor,0,page.buffer,query);
 assert.equal(prepared.uploadBytes,176);assert.equal(prepared.triangleCount,1);
 new Uint8Array(query)[query.byteLength-1]^=1;
 await assert.rejects(verifyGeometryQueryPage(descriptor,0,query),/hash mismatch/);
});

test("Query root extent, static revision and independent leaf correspondence fail closed",async()=>{
 const fixture=triangleProductFixture();const descriptor=cloneGeometryProductDescriptorV1(fixture.descriptor);
 const view=new DataView(descriptor.queryIndex.buffer);view.setUint32(76,1,true);
 assert.throws(()=>validateGeometryQueryIndex(descriptor),/revision/);view.setUint32(76,0,true);
 view.setUint32(4,3,true);assert.throws(()=>validateGeometryQueryIndex(descriptor),/version/);view.setUint32(4,4,true);
 descriptor.queryIndex[120]=1;assert.throws(()=>validateGeometryQueryIndex(descriptor),/revision/);descriptor.queryIndex[120]=0;
 descriptor.queryIndex[128]^=1;await assert.rejects(verifyGeometryQueryIndexContent({bytes:descriptor.queryIndex}),/hash mismatch/);
 const query=fixture.descriptor.queryPages[0].slice().buffer;
 const q=new DataView(query);q.setUint32(76,2,true);q.setUint32(80,0xffffffff,true);
 assert.throws(()=>decodeGeometryQueryPage(fixture.descriptor,0,query),/default correspondence/);
});

test("admission captures metadata once and independent readers preserve source receiver and release",async()=>{
 const fixture=await streamingProductFixture(3);const calls=[];
 const provider={descriptor:fixture.descriptor,sceneAssetIndices:[7],
  readPage(id,signal){calls.push(id);return fixture.source.readPage(id,signal);},
  readPages(ids,signal,priority){calls.push(priority);return Promise.all([...ids].map(id=>fixture.source.readPage(id,signal)));},release(){calls.push("release");}};
 const captured=snapshotGeometryProductSourceV1(provider);assert.equal(snapshotGeometryProductSourceV1(captured),captured);
 const original=captured.descriptor.queryIndex.slice();provider.descriptor.recipeHash.fill(0);
 assert.deepEqual(captured.descriptor.queryIndex,original);assert.equal(captured.descriptor.recipeHash[0],4);
 await captured.readPage(0);await captured.readPages([1,2],undefined,2);captured.release();assert.deepEqual(calls,[0,2,"release"]);
});
