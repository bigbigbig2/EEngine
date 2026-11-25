import assert from "node:assert/strict";
import test from "node:test";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { crc32 } from "node:zlib";
import { NATIVE_COOKER_PATH } from "../../tools/native-compiler.mjs";
import { installGeometryZstdNodeHost } from "../helpers/geometry-zstd-node-host.mjs";
import { openOegPackV6, MemoryRangeReadablePackV6 } from "../../.test-dist/assets/OegPackV6.js";
import { descriptorFromOegPack, OegPackProductRevisionSource } from "../../.test-dist/assets/geometry-product/OegPackProductProvider.js";
import { validateGeometryQueryIndex, verifyGeometryQueryIndexContent, decodeGeometryQueryPage, geometryQueryPrimitiveIdentity, geometryQueryClusterGroup } from "../../.test-dist/assets/geometry-product/GeometryQueryProduct.js";
import { prepareProductResidentAttributes } from "../../.test-dist/assets/geometry-product/GeometryProductResidentAttributes.js";
import { createGeometryCookRecipeV4, geometryCookRecipeV4Key } from "../../.test-dist/assets/GeometryCookRecipe.js";
import { meshSdfSectionLayoutV1 } from "../../.test-dist/assets/MeshSdfFormatV1.js";
installGeometryZstdNodeHost();
const root=await mkdtemp(join(tmpdir(),"eengine-oeg5-"));
const input=join(root,"source.glb");await writeFile(input,buildFixtureGlb());
function cook(name,threads=1,extra=[]) {
 const output=join(root,name),run=spawnSync(NATIVE_COOKER_PATH,[input,"--out",output,"--threads",String(threads),"--pack-format","6",...extra],{encoding:"utf8",windowsHide:true});
 assert.equal(run.status,0,run.stderr);return output;
}
async function packs(output) {
 const scene=JSON.parse(await readFile(join(output,"scene.oescene")));
 return {scene,bytes:await Promise.all(scene.packs.map(pack=>readFile(join(output,pack.uri))))};
}
const hash=bytes=>createHash("sha256").update(bytes).digest("hex");
function metadataHash(bytes) {const view=new DataView(bytes.buffer,bytes.byteOffset,bytes.byteLength);bytes.fill(0,176,208);bytes.set(createHash("sha256").update(bytes.subarray(0,Number(view.getBigUint64(128,true)))).digest(),176);}

test("Native OEGPACK6 is deterministic, material bindings are external, and effective prefixes are authenticated",async()=>{
 const first=await packs(cook("one",1)),second=await packs(cook("four",4));
 assert.deepEqual(first,second);assert.equal(first.scene.assets.length,2);assert.equal(first.scene.instances.length,6);
 for(const bytes of first.bytes) {
  const pack=await openOegPackV6(new MemoryRangeReadablePackV6(bytes));
  assert.equal(pack.header.formatMajor,6);assert.notEqual(pack.header.productId,pack.header.packContentHash);
  assert.equal(pack.header.recipeHash,hash(geometryCookRecipeV4Key(createGeometryCookRecipeV4())));
  assert.ok(pack.pages.every(page=>page.decodedBytes>0&&page.decodedBytes<=262144));
  assert.ok(pack.pages.some(page=>page.decodedBytes<262144));
  const descriptor=descriptorFromOegPack(pack),index=validateGeometryQueryIndex(descriptor);
  await verifyGeometryQueryIndexContent(index);
  const source=new OegPackProductRevisionSource(pack,descriptor),leafIds=[];
  for(let id=0;id<pack.pages.length;id++) {
   const page=await source.readPage(id);
   assert.equal(page.bytes.byteLength,pack.pages[id].decodedBytes);
   prepareProductResidentAttributes(descriptor,id,page.bytes,page.queryBytes);
   const query=decodeGeometryQueryPage(descriptor,id,page.queryBytes);
   for(let record=0;record<query.clusterCount;record++) {
    const cluster=query.view.getUint32(64+record*20,true);
    const group=geometryQueryClusterGroup(index,cluster);
    assert.equal(index.view.getUint32(index.groups+group*64,true),id);
    if(index.view.getUint32(index.clusters+cluster*8,true)!==0xffffffff)continue;
    const triangles=index.view.getUint32(index.clusters+cluster*8+4,true)&65535;
    for(let triangle=0;triangle<triangles;triangle++)leafIds.push(geometryQueryPrimitiveIdentity(query,cluster,triangle));
   }
  }
  assert.deepEqual(leafIds.sort((a,b)=>a-b),Array.from({length:pack.assets[0].sourceTriangleCount},(_,i)=>i));
  source.release();await assert.rejects(source.readPage(0),/released/);
 }
});

test("Range open fetches only the small root; page reads fetch one adjacent G/Q pair",async()=>{
 const {bytes:[bytes]}=await packs(cook("range"));const reads=[];
 const memory=new MemoryRangeReadablePackV6(bytes);
 const source={async read(offset,length,signal){reads.push([offset,length]);return memory.read(offset,length,signal);}};
 const pack=await openOegPackV6(source);assert.equal(reads.length,2);
 assert.equal(reads.reduce((sum,row)=>sum+row[1],0),Number(pack.header.pageBlobOffset));
 await pack.readPage(pack.pages.length-1);assert.equal(reads.length,3);
 const page=pack.pages.at(-1);assert.deepEqual(reads[2],[page.geometry.offset,page.geometry.encodedBytes+page.query.encodedBytes]);
 const before=reads.length;
 const batch=await pack.readPages(Array.from({length:pack.pages.length},(_,id)=>id));
 assert.equal(reads.length,before+1,"small adjacent G/Q pairs coalesce into one range");
 assert.equal(batch.length,pack.pages.length);
});

test("header, locator, query and geometry corruption fail before publication",async()=>{
 const {bytes:[original]}=await packs(cook("corrupt"));
 const pack=await openOegPackV6(new MemoryRangeReadablePackV6(original));
 const badVersion=Buffer.from(original);badVersion.writeUInt32LE(4,8);
 await assert.rejects(openOegPackV6(new MemoryRangeReadablePackV6(badVersion)),/recook/);
 const badOffset=Buffer.from(original),view=new DataView(badOffset.buffer,badOffset.byteOffset,badOffset.byteLength);
 const block=Math.ceil(Number(pack.header.controlIndexOffset+pack.header.controlIndexBytes)/16)*16;
 view.setBigUint64(block+32,0xffffffffffffffffn,true);metadataHash(badOffset);
 await assert.rejects(openOegPackV6(new MemoryRangeReadablePackV6(badOffset)),/coverage/);
 for(const entry of [pack.pages[0].geometry,pack.pages[0].query]) {
  const bad=Buffer.from(original);bad[Number(entry.offset)]^=1;
  const opened=await openOegPackV6(new MemoryRangeReadablePackV6(bad));
  await assert.rejects(opened.readPage(0),/identity mismatch/);
 }
 const path=join(root,"broken.oegpack"),bad=Buffer.from(original);bad[bad.length-1]^=1;await writeFile(path,bad);
 const run=spawnSync(NATIVE_COOKER_PATH,["validate",path],{encoding:"utf8",windowsHide:true});assert.equal(run.status,1);
});

test("repacking transport blocks changes package identity and preserves Product identity", async () => {
  const { bytes: [original] } = await packs(cook("repack"));
  const pack = await openOegPackV6(new MemoryRangeReadablePackV6(original));
  const blocks = [];
  for (let page = 0; page < pack.pages.length; page++) {
    const decoded = await pack.readPage(page);
    blocks.push(decoded.bytes, new Uint8Array(decoded.queryBytes));
  }
  // Mesh SDF pages (GI P2-1) follow the geometry blocks and are repacked raw the same way.
  const sdfPages = [];
  for (let page = 0; page < pack.meshSdf.pageCount; page++) sdfPages.push(await pack.readMeshSdfPage(page));
  const prefix = Number(pack.header.pageBlobOffset);
  const output = Buffer.alloc(prefix + [...blocks, ...sdfPages].reduce((sum, bytes) => sum + bytes.length, 0));
  output.set(original.subarray(0, prefix));
  const directory = Math.ceil(Number(pack.header.controlIndexOffset + pack.header.controlIndexBytes) / 16) * 16;
  const sdfDirectory =
    Number(pack.header.sdfSectionOffset) + meshSdfSectionLayoutV1(pack.assets.length, pack.meshSdf.brickCount).pageDirectoryOffset;
  const records = [
    ...blocks.map((bytes, block) => [bytes, directory + block * 64]),
    ...sdfPages.map((bytes, page) => [bytes, sdfDirectory + page * 64])
  ];
  let offset = prefix;
  for (const [bytes, at] of records) {
    output.set(createHash("sha256").update(bytes).digest(), at);
    output.writeBigUInt64LE(BigInt(offset), at + 32);
    output.writeUInt32LE(bytes.length, at + 40);
    output.writeUInt32LE(0, at + 48);
    output.writeUInt32LE(crc32(bytes), at + 52);
    output.set(bytes, offset); offset += bytes.length;
  }
  output.writeBigUInt64LE(BigInt(output.length), 136);
  metadataHash(output);
  const repacked = await openOegPackV6(new MemoryRangeReadablePackV6(output));
  assert.equal(repacked.header.productId, pack.header.productId);
  assert.notEqual(repacked.header.packContentHash, pack.header.packContentHash);
  for (let page = 0; page < pack.pages.length; page++) {
    assert.deepEqual((await repacked.readPage(page)).bytes, blocks[page * 2]);
  }
  for (let page = 0; page < sdfPages.length; page++) assert.deepEqual(await repacked.readMeshSdfPage(page), sdfPages[page]);
});

function buildFixtureGlb({ distinctMaterialIds = false } = {}) {
  const size = 33;
  const vertices = size * size;
  const positions = new Float32Array(vertices * 3);
  const normals = new Float32Array(vertices * 3);
  const uv0 = new Float32Array(vertices * 2);
  const uv1 = new Float32Array(vertices * 2);
  const colors = new Uint8Array(vertices * 4);
  for (let y = 0; y < size; y++)
    for (let x = 0; x < size; x++) {
      const vertex = y * size + x;
      positions.set([x / 8, y / 8, Math.sin(x * 0.3) * Math.cos(y * 0.2) * 0.15], vertex * 3);
      normals.set([0, 0, 1], vertex * 3);
      uv0.set([x / (size - 1), y / (size - 1)], vertex * 2);
      uv1.set([(x % 8) / 7, (y % 8) / 7], vertex * 2);
      colors.set([x * 7, y * 7, 180, 255], vertex * 4);
    }
  const indices = new Uint32Array((size - 1) * (size - 1) * 6);
  let cursor = 0;
  for (let y = 0; y < size - 1; y++)
    for (let x = 0; x < size - 1; x++) {
      const a = y * size + x,
        b = a + 1,
        c = a + size,
        d = c + 1;
      indices.set([a, b, d, a, d, c], cursor);
      cursor += 6;
    }
  const chunks = [positions, normals, uv0, uv1, colors, indices];
  const offsets = [];
  let byteOffset = 0;
  for (const chunk of chunks) {
    byteOffset = (byteOffset + 3) & ~3;
    offsets.push(byteOffset);
    byteOffset += chunk.byteLength;
  }
  const binary = new Uint8Array((byteOffset + 3) & ~3);
  chunks.forEach((chunk, index) =>
    binary.set(new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength), offsets[index]),
  );
  const bufferViews = chunks.map((chunk, index) => ({
    buffer: 0,
    byteOffset: offsets[index],
    byteLength: chunk.byteLength,
  }));
  const accessors = [
    {
      bufferView: 0,
      componentType: 5126,
      count: vertices,
      type: "VEC3",
      min: [0, 0, -0.15],
      max: [4, 4, 0.15],
    },
    { bufferView: 1, componentType: 5126, count: vertices, type: "VEC3" },
    { bufferView: 2, componentType: 5126, count: vertices, type: "VEC2" },
    { bufferView: 3, componentType: 5126, count: vertices, type: "VEC2" },
    { bufferView: 4, componentType: 5121, normalized: true, count: vertices, type: "VEC4" },
    { bufferView: 5, componentType: 5125, count: indices.length, type: "SCALAR" },
  ];
  const attributes = { POSITION: 0, NORMAL: 1, TEXCOORD_0: 2, TEXCOORD_1: 3, COLOR_0: 4 };
  const json = {
    asset: { version: "2.0", generator: "EEngine OEG3 acceptance fixture" },
    buffers: [{ byteLength: binary.byteLength }],
    bufferViews,
    accessors,
    materials: distinctMaterialIds
      ? [
          { name: "opaque" },
          { name: "mask", alphaMode: "MASK", alphaCutoff: 0.5, doubleSided: true },
          { name: "opaque-copy" },
          { name: "mask-copy", alphaMode: "MASK", alphaCutoff: 0.5, doubleSided: true },
        ]
      : [{ name: "opaque" }, { name: "mask", alphaMode: "MASK", alphaCutoff: 0.5, doubleSided: true }],
    meshes: [
      {
        name: "shared",
        primitives: [
          { attributes, indices: 5, material: 0 },
          { attributes, indices: 5, material: 1 },
        ],
      },
      {
        name: "content-duplicate",
        primitives: [
          { attributes, indices: 5, material: distinctMaterialIds ? 2 : 0 },
          { attributes, indices: 5, material: distinctMaterialIds ? 3 : 1 },
        ],
      },
    ],
    nodes: [{ mesh: 0 }, { mesh: 0, translation: [5, 0, 0] }, { mesh: 1, translation: [0, 5, 0] }],
    scenes: [{ nodes: [0, 1, 2] }],
    scene: 0,
  };
  const jsonBytes = new TextEncoder().encode(JSON.stringify(json));
  const jsonLength = (jsonBytes.length + 3) & ~3;
  const total = 12 + 8 + jsonLength + 8 + binary.byteLength;
  const glb = new Uint8Array(total);
  const header = new DataView(glb.buffer);
  header.setUint32(0, 0x46546c67, true);
  header.setUint32(4, 2, true);
  header.setUint32(8, total, true);
  header.setUint32(12, jsonLength, true);
  header.setUint32(16, 0x4e4f534a, true);
  glb.fill(0x20, 20, 20 + jsonLength);
  glb.set(jsonBytes, 20);
  const binHeader = 20 + jsonLength;
  header.setUint32(binHeader, binary.byteLength, true);
  header.setUint32(binHeader + 4, 0x004e4942, true);
  glb.set(binary, binHeader + 8);
  return glb;
}

// Updated only when an intentional ABI/algorithm/recipe change is reviewed.
// 2026-09-19: page identity is now rolled up from Group payloads (ADR-0017 step 1) instead of
// being the SHA-256 of the whole decoded page, so every pack byte stream changes.
// v3.2 recipe identity invalidates packs cooked with the unsafe seam fallback.
// v4.1 makes sphere merging conservative about the stored f32 center. The
// independent translated-hierarchy oracle and native/Web parity validate the
// numerical change before this content/recipe golden is advanced.
// V4 changes the header/recipe, component-SoA records and Zstd frame bytes.
// Thread determinism, actual decoding, source topology and bounds are checked above.
// The EEngine hierarchy name changes recipe/asset/pack/query identities;
// physical records and every encoded geometry page match the prior fixture.
