import assert from "node:assert/strict";
import test from "node:test";
import { streamingProductFixture, triangleProductFixture, addTriangleProductPages } from "../helpers/geometry-product-fixture.mjs";
import { selectExactLeaseCut, planExactLeaseProductBudgets } from "../../.test-dist/render/gi/GiSceneLease.js";
import { geometryQueryCut, geometryQueryPartialExactCut, geometryQueryMissingGroupPages } from "../../.test-dist/gpu/GeometryQueryCut.js";
import { geometryQueryDirectorySegments } from "../../.test-dist/gpu/GeometryQueryDirectory.js";
import { giSceneIndex,GI_SCENE_MISSING_SUBTREE_DIRECTORY } from "../../.test-dist/render/gi/GiSceneIndex.js";
import { giMissingLeafFeedbackWgsl } from "../../.test-dist/shaders/gi/gi_missing_leaf_feedback.js";
import { GEOMETRY_QUERY_DIRECTORY_HEADER_BYTES,GEOMETRY_QUERY_DIRECTORY_CLUSTER_BYTES } from "../../.test-dist/gpu/GeometryQueryDirectory.js";
import { prepareProductResidentAttributes } from "../../.test-dist/assets/geometry-product/GeometryProductResidentAttributes.js";

test("unproven coarse surfaces refine to the original exact leaf even at enormous error",async()=>{
 const fixture=await streamingProductFixture(6);const cut=geometryQueryCut(fixture.descriptor,[{active:true,domain:null,maximumError:1e30}]);
 assert.deepEqual(cut.clusters,[5]);assert.deepEqual(cut.pages,[5]);assert.equal(cut.primitiveCount,1);
 const page=await fixture.source.readPage(5);const prepared=prepareProductResidentAttributes(fixture.descriptor,5,page.bytes,page.queryBytes);
 const locations=[{pageId:5,location:{bankIndex:0,byteOffset:0,payloadBytes:176,productGeneration:17}}];
 const [segment]=geometryQueryDirectorySegments(fixture.descriptor,locations,17,288,cut,new Map([[5,prepared]]));
 const view=new DataView(segment.bytes.buffer);assert.equal(view.getUint32(view.getUint32(104,true)*4,true),0);
 assert.equal(segment.primitiveCount,1);
});

test("empty demand has no page pins, while malformed demand cannot hide the asset domain",async()=>{
 const {descriptor}=await streamingProductFixture(3);
 const cut=geometryQueryCut(descriptor,[{active:false,domain:null,maximumError:0}]);assert.deepEqual(cut.pages,[]);assert.deepEqual(cut.clusters,[]);
 const [segment]=geometryQueryDirectorySegments(descriptor,[],17,160,cut,new Map());assert.equal(segment.bytes.length,48);assert.equal(segment.primitiveCount,0);
 assert.throws(()=>geometryQueryCut(descriptor,[]),/asset domain/);
});

test("coverage-error cut stops where the replaced group's certified error fits the demand",async()=>{
 // Refine chain: cluster p lives in group p and refines to group p+1; using cluster p
 // costs the fine group's error 1/(p+1) (query group + 28).
 const {descriptor}=await streamingProductFixture(6);
 const cut=(maximumError)=>geometryQueryCut(descriptor,[{active:true,domain:null,maximumError}],"coverage-error");
 assert.deepEqual(cut(0.3).clusters,[3]);assert.deepEqual(cut(0.3).pages,[3]);
 assert.deepEqual(cut(0.6).clusters,[1]);
 assert.deepEqual(cut(0).clusters,[5]);
 // "exact" ignores the error entirely; inactive demand still pins nothing.
 assert.deepEqual(geometryQueryCut(descriptor,[{active:true,domain:null,maximumError:0.6}]).clusters,[5]);
 assert.deepEqual(geometryQueryCut(descriptor,[{active:false,domain:null,maximumError:0.6}],"coverage-error").clusters,[]);
});


test("world lease budget never promotes coarse source surfaces; whole missing asset stays omitted",async()=>{
 const {descriptor}=await streamingProductFixture(6);
 const exact=selectExactLeaseCut(descriptor,[true],[false],1024*1024,true);
 assert.deepEqual(exact.clusters,[5]);assert.deepEqual(exact.pages,[5]);
 assert.equal(exact.assets[0].maximumError,0);assert.equal(exact.assets[0].active,true);
 const pending=selectExactLeaseCut(descriptor,[true],[true],0,true);
 assert.deepEqual(pending.clusters,[]);assert.deepEqual(pending.pages,[]);assert.equal(pending.assets[0].active,false);
});


test("partial exact single asset retains real triangle, missing group bounds and descendant request identities",()=>{
 const {descriptor}=triangleProductFixture();
 descriptor.pageRecords=new Uint8Array(3*32);
 addTriangleProductPages(descriptor,3);
 // All three independent terminal roots belong to bootstrap coverage.
 // The reusable streaming helper pins only root 0 for eviction fixtures;
 // this independent-root fixture must instead describe its true forest.
 for(let group=0;group<3;group++){
   new DataView(descriptor.groupDirectory.buffer).setUint32(group*16+12,1,true);
   new DataView(descriptor.pageRecords.buffer).setUint32(group*32+28,1,true);
 }
 descriptor.bootstrapPageIds=Uint32Array.of(0,1,2);
 descriptor.activationPageIds=descriptor.bootstrapPageIds.slice();
 const full=geometryQueryCut(descriptor);
 assert.deepEqual(full.clusters,[0,1,2]);
 const partial=geometryQueryPartialExactCut(full,new Set([0]));
 assert.deepEqual(partial.clusters,[0]);assert.deepEqual(partial.pages,[0]);
 assert.deepEqual(partial.missingGroups,[1,2]);
 assert.deepEqual(geometryQueryMissingGroupPages(partial,2),[2]);
 assert.deepEqual(geometryQueryMissingGroupPages(partial,0),[]);
 const metadata={size:4096};
 const lease={cut:partial,productTableSlot:3,productGeneration:42,assetReferenceBegin:17,
  metadataByteLength:metadata.size,
  segments:[{metadata,queryTrianglePrefixWordOffset:(GEOMETRY_QUERY_DIRECTORY_HEADER_BYTES+GEOMETRY_QUERY_DIRECTORY_CLUSTER_BYTES)/4,queryAssets:[{primitiveBegin:0,cutCount:1}]}]};
 const index=giSceneIndex([lease],1024*1024);
 assert.equal(index.primitives,1);assert.equal(index.missingSubtreeCount,2);
 assert.deepEqual(index.missingRequests.map(r=>[r.productTableSlot,r.productGeneration,r.groupId,r.pageId]).sort(),[[3,42,1,1],[3,42,2,2]]);
 for(const req of index.missingRequests){
   const at=req.leafIndex*4;
   assert.equal(index.leafWords[at],GI_SCENE_MISSING_SUBTREE_DIRECTORY);
   assert.equal(index.leafWords[at+1],req.groupId);
   const boundIndex=index.leafWords[at+3];
   assert.ok(boundIndex>=index.cwbvh8LeafCount);
   const words=new Float32Array(index.leafWords.buffer);
   assert.deepEqual([...words.subarray(boundIndex*4,boundIndex*4+3)],[-.5,-.5,-.5]);
   assert.deepEqual([...words.subarray(boundIndex*4+4,boundIndex*4+7)],[.5,.5,.5]);
 }
});

test("partial leaf bitmap specialization preserves typed ordinary reads and exactly one writable binding",()=>{
 const source="@group(1) @binding(1) var<storage, read> leaves: array<GiCwbvh8Leaf>; fn a(){let x=leaves[7u]; let n=arrayLength(&leaves);}";
 const full=giMissingLeafFeedbackWgsl(source,false);
 assert.ok(full.includes(source));assert.doesNotMatch(full,/array<atomic/);
 const partial=giMissingLeafFeedbackWgsl(source,true);
 assert.match(partial,/var<storage, read_write> leaves: GiMissingLeafBuffer/);
 assert.match(partial,/leaves\.leaves\[7u\]/);
 assert.match(partial,/arrayLength\(&leaves\.leaves\)/);
 assert.match(partial,/atomicOr\(&leaves\.feedback/);
 assert.throws(()=>giMissingLeafFeedbackWgsl("no leaf binding",true),/one leaf binding/);
});

test("partial feedback preserves WGSL directives and binding attributes on the actual variable",()=>{
 const source="enable subgroups;\nrequires subgroup_id;\nstruct GiCwbvh8Leaf{a:u32}\n@group(1) @binding(2) var<storage, read> myLeaves: array<GiCwbvh8Leaf>;\n";
 const partial=giMissingLeafFeedbackWgsl(source,true);
 assert.ok(partial.startsWith("enable subgroups;\nrequires subgroup_id;"));
 assert.match(partial,/@group\(1\) @binding\(2\) var<storage, read_write> myLeaves: GiMissingLeafBuffer;/);
 assert.doesNotMatch(partial,/@binding\(2\) struct/);
});

test("cross-Product budgets reserve all actual required roots before spending on exact pages",()=>{
 const tiny=triangleProductFixture().descriptor;
 const big=triangleProductFixture().descriptor;
 const count=128;
 big.pageRecords=new Uint8Array(count*32);
 addTriangleProductPages(big,count);
 for(let group=0;group<count;group++){
   new DataView(big.groupDirectory.buffer).setUint32(group*16+12,1,true);
   new DataView(big.pageRecords.buffer).setUint32(group*32+28,1,true);
 }
 big.bootstrapPageIds=Uint32Array.from({length:count},(_,i)=>i);
 big.activationPageIds=big.bootstrapPageIds.slice();
 const cuts=[geometryQueryCut(tiny),geometryQueryCut(big)];
 // The one-triangle roots are cheaper exact than missing without a decoded
 // cache; the ordinary no-cache branch must stay exact when sufficient.
 const direct=planExactLeaseProductBudgets(cuts,1024*1024,0,false);
 assert.deepEqual(direct.map((bytes,i)=>selectExactLeaseCut(cuts[i].descriptor,[true],[true],bytes,false).clusters.length),[1,count]);
 for(const inline of [true]){
   const exact=planExactLeaseProductBudgets(cuts,1024*1024,0,inline);
   assert.deepEqual(exact.map((bytes,i)=>selectExactLeaseCut(cuts[i].descriptor,[true],[true],bytes,inline).clusters.length),[1,count]);
   const floors=planExactLeaseProductBudgets(cuts,1024*1024,30,inline);
   const feasible=floors.reduce((a,b)=>a+b,0);
   assert.ok(feasible<exact.reduce((a,b)=>a+b,0));
   // Same aggregate budget: old proportional allocation cannot represent
   // the small Product despite sufficient total room for all roots.
   const oldTiny=Math.floor(feasible*exact[0]/(exact[0]+exact[1]));
   assert.ok(oldTiny<floors[0]);
   assert.equal(selectExactLeaseCut(tiny,[true],[true],oldTiny,inline).assets[0].active,false);
   const budgets=planExactLeaseProductBudgets(cuts,feasible,0,inline);
   assert.deepEqual(budgets,floors);
   assert.deepEqual(planExactLeaseProductBudgets(cuts,feasible,4,inline),floors,"retry retains all feasible roots");
   const admitted=budgets.map((bytes,i)=>selectExactLeaseCut(cuts[i].descriptor,[true],[true],bytes,inline));
   assert.ok(admitted.every(cut=>cut.assets[0].active));
   assert.ok(admitted[1].missingGroups.length>0);
   for(const cut of admitted)assert.equal(cut.clusters.length+(cut.missingGroups?.length??0),cut.descriptor===tiny?1:count);
   // If actual memory cannot even hold all root representations, at least
   // one Product is explicitly omitted; no unsupported full-ready claim.
   const insufficient=planExactLeaseProductBudgets(cuts,feasible-1,0,inline);
   assert.ok(insufficient.reduce((a,b)=>a+b,0)<=feasible-1);
   assert.ok(insufficient.some((bytes,i)=>!selectExactLeaseCut(cuts[i].descriptor,[true],[true],bytes,inline).assets[0].active));
 }
});