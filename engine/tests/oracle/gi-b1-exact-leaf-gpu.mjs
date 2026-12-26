import assert from "node:assert/strict";
import { GeometryProductMultiRuntimeV1 } from "../../.test-dist/gpu/GeometryProductMultiRuntime.js";
import { geometryQueryCut } from "../../.test-dist/gpu/GeometryQueryCut.js";
import { giExactLeafWgsl } from "../../.test-dist/shaders/gi/gi_exact_leaf.js";
import { giAssetDistanceWgsl } from "../../.test-dist/shaders/gi/gi_asset_distance.js";
import { giAssetDistanceMip } from "../../.test-dist/render/gi/GiAssetDistance.js";
import { meshSdfSourceFromPagesV1 } from "../../.test-dist/assets/geometry-product/GeometryMeshSdfSourceV1.js";
import {
  createDefaultWebGeometryCookerModule,
  encodeWebCanonicalGeometryV1,
  encodeWebGeometryCookRecipeV1,
  WEB_GEOMETRY_ATTRIBUTE_POSITION,
  WEB_GEOMETRY_ATTRIBUTE_UV0,
  WEB_GEOMETRY_CANONICAL_VERTEX_FLOATS,
  WEB_GEOMETRY_MESHLET_OPAQUE,
} from "../../.test-dist/assets/web-cook/wasm/WebGeometryCookerAbi.js";
import { cookWasmGeometryProductRevisionV1 } from "../../.test-dist/assets/geometry-product/WasmGeometryProductV1.js";
import { giB1NativeHit } from "./fixtures/gi-b1-native-hit.mjs";

const workgroupSize = 32;
const resultWords = 20;
const cases = [
  { target: [0.65, 0.25], scale: [0.5, 2, 3], primitive: 0, front: 1, t: 2.75 },
  { target: [0.25, 0.65], scale: [2, 3, 0.5], primitive: 1, front: 1, t: 2.75 },
  { target: [0.25, 0.65], scale: [2, -3, 0.5], primitive: 1, front: 0, t: 2.75 },
  { target: [0.5, 0.5], scale: [-0.5, 2, 4], primitive: 0, front: 1, t: 2.75 },
  { target: [1.01, 0.25], scale: [2, 3, 0.5], status: 0, t: 5 },
  { target: [0.25, 0.65], scale: [2, 3, 0.5], budget: 1, status: 2, t: 2.75 },
  { target: [0.25, 0.65], scale: [2, 3, 0.5], invalidGeneration: true, status: 2, t: 0 },
  { target: [0.25, 0.65], scale: [2, 3, 0.5], upper: 2, status: 0, t: 2 },
  { target: [0.25, 0.65], scale: [2, 3, 0.5], near: 2.125, primitive: 1, front: 1, t: 2.75 },
];

export function cookGiB1Panel(revision = 0, triangleOnly=false) {
  const module = createDefaultWebGeometryCookerModule();
  const corners = [[0, 0], [1, 0], [1, 1], [0, 1]];
  const vertices = new Float32Array(corners.length * WEB_GEOMETRY_CANONICAL_VERTEX_FLOATS);
  for (const [index, corner] of corners.entries()) {
    const begin = index * WEB_GEOMETRY_CANONICAL_VERTEX_FLOATS;
    vertices.set([0, ...corner], begin);
    vertices.set(corner, begin + 10);
  }
  const canonical = encodeWebCanonicalGeometryV1([{
    materialId: 7,
    vertices,
    indices: new Uint32Array(triangleOnly?[0,2,1]:[0, 2, 1, 0, 3, 2]),
    generateNormals: true,
    meshletFlags: WEB_GEOMETRY_MESHLET_OPAQUE,
    attributeMask: WEB_GEOMETRY_ATTRIBUTE_POSITION | WEB_GEOMETRY_ATTRIBUTE_UV0,
  }]);
  return Promise.resolve(module).then((cooker) => cookWasmGeometryProductRevisionV1(
    cooker, canonical, encodeWebGeometryCookRecipeV1(), {
      producerId: "gi-b1-exact-leaf",
      producerVersion: "1",
      revision,
      sourceIdentityKind: "content-sha256",
      sourceIdentityHash: new Uint8Array(32),
      maxDecodedProductBytes: 4 * 262144,
    },
  ));
}

function batch(generation) {
  const data = new ArrayBuffer(cases.length * 24 * 4);
  const floats = new Float32Array(data);
  const words = new Uint32Array(data);
  for (const [index, ray] of cases.entries()) {
    const at = index * 24;
    const [scaleX, scaleY, scaleZ] = ray.scale;
    floats.set([0.25, 1 + ray.target[0] * scaleY, 2 + ray.target[1] * scaleZ, ray.near ?? 0], at);
    floats.set([1, 0, 0, ray.upper ?? 5], at + 4);
    floats.set([1 / scaleX, 0, 0, -3 / scaleX, 0, 1 / scaleY, 0, -1 / scaleY, 0, 0, 1 / scaleZ, -2 / scaleZ], at + 8);
    words.set([0, generation + Number(Boolean(ray.invalidGeneration)), Number(scaleX * scaleY * scaleZ < 0), ray.budget ?? 128], at + 20);
  }
  return data;
}

function shader(bankCount = 4) {
  return /* wgsl */ `
${giExactLeafWgsl(0, 0, false, bankCount)}
${giAssetDistanceWgsl(0, 7)}
@group(0) @binding(5) var<storage, read> requests: array<GiLeafRequest>;
@group(0) @binding(6) var<storage, read_write> results: array<u32>;
@compute @workgroup_size(${workgroupSize})
fn main(@builtin(global_invocation_id) id: vec3u) {
  if id.x >= arrayLength(&requests) {
    return;
  }
  let request = requests[id.x];
  let origin = gi_leaf_affine(request.worldToObject, request.origin.xyz, 1.0);
  let direction = gi_leaf_affine(request.worldToObject, request.direction.xyz, 0.0);
  let interval = vec2f(request.origin.w, request.direction.w);
  let prefix = gi_distance_empty_prefix(origin, direction, interval, 32u);
  let hit = gi_exact_leaf(0u, request.identity.x, request.identity.y, origin, direction,
    interval, request.identity.z != 0u, request.identity.w);
  var refined: GiLeafHit;
  if prefix > interval.y {
    refined.status = GI_LEAF_CLEAR;
  } else {
    refined = gi_exact_leaf(0u, request.identity.x, request.identity.y, origin, direction,
      vec2f(prefix, interval.y), request.identity.z != 0u, request.identity.w);
  }
  let at = id.x * ${resultWords}u;
  results[at] = hit.status;
  results[at + 1u] = hit.sourcePrimitive;
  results[at + 2u] = hit.material;
  results[at + 3u] = hit.front;
  results[at + 4u] = bitcast<u32>(hit.t);
  results[at + 5u] = bitcast<u32>(hit.uv0.x);
  results[at + 6u] = bitcast<u32>(hit.uv0.y);
  results[at + 7u] = hit.tests;
  results[at + 8u] = hit.cluster;
  results[at + 9u] = hit.primitive;
  results[at + 10u] = bitcast<u32>(hit.barycentrics.x);
  results[at + 11u] = bitcast<u32>(hit.barycentrics.y);
  results[at + 12u] = bitcast<u32>(prefix);
  results[at + 13u] = refined.status;
  results[at + 14u] = refined.sourcePrimitive;
  results[at + 15u] = bitcast<u32>(refined.t);
  let farther = gi_exact_leaf(0u, request.identity.x, gi_leaf_directory[4u], origin - direction, direction,
    interval, request.identity.z != 0u, 128u);
  var nearerUnknown = hit;
  nearerUnknown.status = GI_LEAF_UNKNOWN;
  let selection = gi_merge_leaf(gi_merge_leaf(gi_leaf_selection(interval.y), farther), nearerUnknown);
  results[at + 16u] = gi_resolve_leaves(selection).status;
  results[at + 17u] = farther.status;
  results[at + 18u] = bitcast<u32>(farther.t);
  let nearHit = gi_merge_leaf(gi_leaf_selection(interval.y), hit);
  var fartherUnknown = farther;
  fartherUnknown.status = GI_LEAF_UNKNOWN;
  results[at + 19u] = gi_resolve_leaves(gi_merge_leaf(nearHit, fartherUnknown)).status;
}
`;
}

export async function runGiB1ExactLeafGpu(device) {
  const runtime = new GeometryProductMultiRuntimeV1(device, {
    metadataBytes: 1024 * 1024,
    residency: { configuredCapacityBytes: 4 * 1024 * 1024 },
  });
  const owned = [];
  let lease;
  try {
    const cooked = await cookGiB1Panel();
    const sdf = await cooked.buildMeshSdf({ maxInstanceScales: [4], maskCoverages: [null] });
    const sdfSource = meshSdfSourceFromPagesV1(sdf.sectionBytes, 1, sdf.pages);
    const mip = giAssetDistanceMip(sdfSource, 0, 2, 256 * 1024);
    assert.ok(mip);
    assert.equal(giAssetDistanceMip(sdfSource, 0, 2, 32), null);
    const shard = await runtime.load({
      descriptor: cooked.product,
      readPage: cooked.readPage.bind(cooked),
      release: cooked.release.bind(cooked),
    });
    const residency = shard.residency;
    const cut = geometryQueryCut(residency.descriptor, [{ active: true, domain: null, maximumError: 0 }], "exact");
    lease = residency.retainQueryGeometry(undefined, 4096, cut);
    assert.equal(lease.segments.length, 1);
    assert.equal(lease.queryPrimitiveCount, 2);
    assert.equal(cut.clusters.length, 1);
    const module = device.createShaderModule({ code: shader(lease.banks.length) });
    const compilation = await module.getCompilationInfo();
    assert.deepEqual(compilation.messages.filter((message) => message.type === "error").map((message) => message.message), []);
    const pipeline = await device.createComputePipelineAsync({ layout: "auto", compute: { module, entryPoint: "main" } });
    const data = batch(lease.productGeneration);
    const bytes = cases.length * resultWords * 4;
    const requests = device.createBuffer({ size: data.byteLength, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST });
    const results = device.createBuffer({ size: bytes, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC });
    const readback = device.createBuffer({ size: bytes, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
    const indexBuffer = device.createBuffer({ size: mip.index.byteLength, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST });
    const pages = device.createBuffer({ size: mip.pageBytes, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST });
    owned.push(requests, results, readback, indexBuffer, pages);
    device.queue.writeBuffer(requests, 0, data);
    device.queue.writeBuffer(indexBuffer, 0, mip.index);
    let pageOffset = 0;
    for (const page of mip.pages) {
      const decoded = await sdfSource.readPage(page);
      device.queue.writeBuffer(pages, pageOffset, decoded);
      pageOffset += decoded.byteLength;
    }
    const group = device.createBindGroup({
      layout: pipeline.getBindGroupLayout(0),
      entries: [
        ...lease.banks.map((buffer, binding) => ({ binding, resource: { buffer } })),
        { binding: 4, resource: { buffer: lease.segments[0].metadata } },
        { binding: 5, resource: { buffer: requests } },
        { binding: 6, resource: { buffer: results } },
        { binding: 7, resource: { buffer: indexBuffer } },
        { binding: 8, resource: { buffer: pages } },
      ],
    });
    const encoder = device.createCommandEncoder();
    const pass = encoder.beginComputePass();
    pass.setPipeline(pipeline);
    pass.setBindGroup(0, group);
    pass.dispatchWorkgroups(Math.ceil(cases.length / workgroupSize));
    pass.end();
    encoder.copyBufferToBuffer(results, 0, readback, 0, bytes);
    device.queue.submit([encoder.finish()]);
    await readback.mapAsync(GPUMapMode.READ);
    const copy = readback.getMappedRange().slice(0);
    readback.unmap();
    const words = new Uint32Array(copy);
    const floats = new Float32Array(copy);
    for (const [index, ray] of cases.entries()) {
      const at = index * resultWords;
      assert.equal(words[at], ray.status ?? 1, `case ${index} status`);
      assert.ok(Math.abs(floats[at + 4] - ray.t) < 2e-5, `case ${index} t=${floats[at + 4]}`);
      if (!ray.invalidGeneration) {
        assert.equal(words[at + 13], words[at], `case ${index} SDF skip changed result`);
      }
      if (ray.primitive !== undefined) {
        assert.equal(words[at + 1], ray.primitive, `case ${index} source primitive`);
        assert.equal(words[at + 2], 0, `case ${index} Product-local material`);
        assert.equal(words[at + 3], ray.front, `case ${index} front`);
        for (const [axis, target] of ray.target.entries()) {
          assert.ok(Math.abs(floats[at + 5 + axis] - target) < 2e-5, `case ${index} UV ${axis}`);
        }
        assert.equal(words[at + 8], cut.clusters[0]);
        assert.equal(words[at + 7], 2);
        assert.ok(floats[at + 10] >= 0 && floats[at + 11] >= 0 && floats[at + 10] + floats[at + 11] <= 1);
        assert.equal(words[at + 14], words[at + 1], `case ${index} SDF skip changed identity`);
        assert.ok(Math.abs(floats[at + 15] - ray.t) < 2e-5);
        assert.ok(floats[at + 12] <= ray.t && floats[at + 12] >= (ray.near ?? 0));
        assert.equal(words[at + 16], 2, "nearer unresolved leaf must block a farther hit");
        assert.equal(words[at + 17], 1, "genuine farther repeat of the cooked leaf");
        assert.ok(Math.abs(floats[at + 18] - (ray.t + 1)) < 2e-5);
        assert.equal(words[at + 19], 1, "farther unresolved leaf must not block a nearer hit");
      } else {
        assert.equal(words[at + 7], 0, `case ${index} did not enter the leaf`);
      }
    }
    const advanced = [...cases.keys()].filter((index) => floats[index * resultWords + 12] > (cases[index].near ?? 0)).length;
    assert.ok(advanced > 0, "Cooked distance product must prove at least one nonempty prefix");
    const native = await giB1NativeHit(device, results, cases.length, resultWords, lease, requests);
    return { passed: true, cases: cases.length, advanced, leases: lease.retainedPageCount,
      metadataBytes: lease.metadataByteLength, sdfBytes: mip.pageBytes + mip.index.byteLength, native };
  } finally {
    await device.queue.onSubmittedWorkDone();
    lease?.release();
    for (const buffer of owned) buffer.destroy();
    runtime.destroy();
  }
}
