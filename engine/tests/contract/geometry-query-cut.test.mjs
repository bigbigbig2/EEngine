import assert from "node:assert/strict";
import test from "node:test";
import { streamingProductFixture } from "../helpers/geometry-product-fixture.mjs";
import { geometryQueryCut } from "../../.test-dist/gpu/GeometryQueryCut.js";
import { geometryQueryDirectorySegments } from "../../.test-dist/gpu/GeometryQueryDirectory.js";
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
