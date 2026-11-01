import assert from "node:assert/strict";
import test from "node:test";
import { createHash } from "node:crypto";
import { triangleProductFixture } from "../helpers/geometry-product-fixture.mjs";
import { cloneGeometryProductDescriptorV1 } from "../../.test-dist/assets/geometry-product/GeometryProductV1.js";
import { validateGeometryProductQuerySection, verifyGeometryProductQueryContent, geometryProductQueryPrimitiveIdentity } from "../../.test-dist/assets/geometry-product/GeometryProductQuerySection.js";
import { geometryQueryCut } from "../../.test-dist/gpu/GeometryQueryCut.js";

// Two coarse meshlets in one replacement cohort share one exact child.
// This is a DAG, with distinct coarse identities and invalid coarse vertices.
function cohortFixture() {
  const descriptor = { ...cloneGeometryProductDescriptorV1(triangleProductFixture().descriptor) };
  const assets = new DataView(descriptor.assetRecords.buffer);
  assets.setUint32(76,2,true);assets.setUint32(84,2,true);assets.setUint32(92,2,true);assets.setUint32(112,3,true);
  descriptor.groupDirectory = new Uint8Array(32);
  new DataView(descriptor.groupDirectory.buffer).setUint32(16,1,true);
  descriptor.hierarchyNodes = new Uint8Array(96);
  const hierarchy = new DataView(descriptor.hierarchyNodes.buffer);
  hierarchy.setUint32(44,1|(1<<25),true);hierarchy.setUint32(92,3,true);
  descriptor.rootNodeIndices = new Uint32Array([0,1]);
  const records = [
    [0,0,0,1,0,0,6,0, 100,0,0,101,1,1, 1,0,1,1,0,0],
    [0,0,1,1,0,0,6,0, 0,0,0,1,1,1, 1,1,1,1,1,3],
    [1,1,0,1,0,0,5,0, 0,0,0,1,1,1, 0,2,0,0,2,6]
  ];
  const tables = [[0,2,0,1,0,1,0,0],records.flat(),[2,2],[0,1],[2],[1],[1,2,0],[0xffffffff,0xffffffff,0xffffffff,0xffffffff,0xffffffff,0xffffffff,0,1,2]];
  const counts = [1,3,2,2,1,1,3,9],bytes = new Uint8Array(504),view = new DataView(bytes.buffer);
  [0x3251474f,3,160,504].forEach((x,i)=>view.setUint32(i*4,x,true));bytes.set(descriptor.recipeHash,16);
  let cursor=160;
  tables.forEach((table,i)=>{
    view.setUint32(i<6?48+i*4:96+(i-6)*4,counts[i],true);view.setUint32(i<6?72+i*4:104+(i-6)*4,cursor,true);
    table.forEach((x,j)=>{
      const field=j%20;
      if(i===1&&field>=8&&field<=14)view.setFloat32(cursor,x,true);else view.setUint32(cursor,x,true);
      cursor+=4;
    });
  });
  bytes.set(createHash("sha256").update(bytes.subarray(160)).digest(),128);
  descriptor.querySection=bytes;
  return descriptor;
}

test("coarse identity and invalid vertex correspondence remain authenticated; exact leaf keeps its bijection", async () => {
  const descriptor=cohortFixture(),section=validateGeometryProductQuerySection(descriptor);
  await verifyGeometryProductQueryContent(section);
  assert.deepEqual([0,1,2].map(id=>geometryProductQueryPrimitiveIdentity(section,id,0)),[1,2,0]);
  assert.equal(section.view.getUint32(section.vertices,true),0xffffffff);
  const cut=geometryQueryCut(descriptor,[{active:true,domain:null,maximumError:1e20}]);
  assert.deepEqual(cut.clusters,[2]);assert.deepEqual(cut.pages,[1]);assert.equal(cut.primitiveCount,1);
  section.view.setUint32(section.vertices+6*4,0xffffffff,true);
  assert.throws(()=>validateGeometryProductQuerySection(descriptor),/source vertex correspondence/);
  await assert.rejects(verifyGeometryProductQueryContent(section),/content hash mismatch/);
});

test("out-of-domain coarse bounds cannot prune a relevant descendant; shared children are emitted once", () => {
  const descriptor=cohortFixture();
  // Root 0 is completely outside this finite domain; its shared exact child is inside.
  const demand={active:true,domain:{min:[0.3,0.2,0.2],max:[0.4,0.4,0.4]},maximumError:0};
  assert.deepEqual(geometryQueryCut(descriptor,[demand]).clusters,[2]);
  assert.deepEqual(geometryQueryCut(descriptor,[{...demand,domain:{min:[7,7,7],max:[8,8,8]}}]).clusters,[]);
  const section=validateGeometryProductQuerySection(descriptor);
  section.view.setUint32(section.children,0,true);
  assert.throws(()=>validateGeometryProductQuerySection(descriptor),/cycle|refinement/);
});
