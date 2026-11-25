import assert from "node:assert/strict";
import { GEOMETRY_SOURCE_DECODE_V5_WGSL } from "../../.test-dist/shaders/geometry_source_decode_v5.js";
import {
  GEOMETRY_V5_MESHLET_HEADER_BYTES as MH,
  GEOMETRY_V5_MESHLET_FLAGS,
  geometryVertexFormatV5,
  encodeVertexFormatV5,
  encodeMeshletHeaderV5,
  decodeMeshletHeaderV5,
  decodeVertexFormatV5,
  geometryMeshletVertexBytesV5,
  geometryPositionHighOffsetV5,
  decodeMeshletPositionsV5
} from "../../.test-dist/assets/GeometryAbiV5.js";
import { decodeGeometryNormal, decodeGeometryUv, decodeGeometryVertexComponent, decodeGeometryColor, GEOMETRY_VERTEX_STREAM_FLAGS as SF } from "../../.test-dist/assets/GeometryAssetPackage.js";

/** V5 meshlet vertex decode (geometry_source_decode_v5.ts) versus CPU oracles:
 * positions bit-exact vs decodeMeshletPositionsV5; uv / tangent sign bit-exact;
 * oct normal/tangent xyz and unorm color vs the existing CPU decoders. */
const CASES = [
  { mask: 63, sign: 1, wide: false, step: -10, count: 37 },
  { mask: 63, sign: 2, wide: true, step: -12, count: 128 },
  { mask: 7, sign: 2, wide: false, step: 0, count: 9 },
  { mask: 3 | 8 | 32, sign: 0, wide: true, step: -24, count: 64 },
  { mask: 3 | 4 | 16, sign: 1, wide: true, step: 8, count: 1 }
];

function stream(semantic, data, stride, type, components, normalized, count, flags = 0) {
  return { semantic, dataByteOffset: data, elementStride: stride, dataType: type, componentCount: components, normalized, vertexCount: count, flags,
    decodeScale: [1, 1, 1, 1], decodeBias: [0, 0, 0, 0] };
}

export async function runGeometrySourceDecodeV5GpuOracle(device) {
  const bytes = new ArrayBuffer(1 << 18), view = new DataView(bytes);
  const jobs = []; let cursor = 0, total = 0;
  const halfs = [0, 0x8000, 1, 0x3c00, 0xbc00, 0x3555, 0x7bff, 0x0400];
  CASES.forEach((c, ci) => {
    const format = geometryVertexFormatV5(c.mask, c.sign, c.step);
    const formatAt = cursor; encodeVertexFormatV5(view, formatAt, format); cursor += 16;
    assert.deepEqual(decodeVertexFormatV5(view, formatAt), format);
    const headerAt = cursor; cursor += MH;
    const vertexAt = cursor, n = c.count;
    const origin = c.wide ? [-(1 << 23) + 5, 3 - ci, -70000] : [-1234 * ci, 77, 1 << 20];
    const header = { vertexCount: n, triangleCount: 1, flags: 1 | (c.wide ? GEOMETRY_V5_MESHLET_FLAGS.widePosition : 0),
      vertexByteOffset: vertexAt, triangleByteOffset: 0, refineGroupId: 0xffffffff, materialId: ci,
      bboxMin: [0, 0, 0], bboxMax: [1, 1, 1], positionOrigin: origin };
    encodeMeshletHeaderV5(view, headerAt, header);
    const high = vertexAt + geometryPositionHighOffsetV5(n, format);
    for (let v = 0; v < n; v++) {
      const seed = (v * 2654435761 + ci * 97) >>> 0;
      view.setUint16(vertexAt + v * 4, seed & 0xffff, true);
      view.setUint16(vertexAt + v * 4 + 2, (seed >>> 16) & 0xffff, true);
      view.setUint16(vertexAt + format.positionZOffset * n + v * 2, (seed * 7) & 0xffff, true);
      if (c.wide) [0, 1, 2].forEach((a) => view.setUint16(high + v * 6 + a * 2, [(v * 3) & 0x7f, v === 0 ? 0 : 0xff, (v + a) & 0x3f][a], true));
      const s = [-32768, -32767, -24576, -1, 0, 1, 16384, 32767];
      view.setInt16(vertexAt + 4 * n + v * 4, s[v & 7], true); view.setInt16(vertexAt + 4 * n + v * 4 + 2, s[(v >> 3) & 7], true);
      if (c.mask & 4) { view.setInt16(vertexAt + format.tangentOffset * n + v * 4, s[(v + 3) & 7], true); view.setInt16(vertexAt + format.tangentOffset * n + v * 4 + 2, s[(v + 5) & 7], true); }
      for (const [bit, off] of [[8, format.uv0Offset], [16, format.uv1Offset]]) if (c.mask & bit) {
        view.setUint16(vertexAt + off * n + v * 4, halfs[(v + bit) & 7], true); view.setUint16(vertexAt + off * n + v * 4 + 2, halfs[(v * 3 + 1) & 7], true);
      }
      if (c.mask & 32) for (let l = 0; l < 4; l++) view.setUint8(vertexAt + format.colorOffset * n + v * 4 + l, (v * 37 + l * 61 + ci) & 255);
      if (c.sign === 2) view.setInt16(vertexAt + (format.positionZOffset + 2) * n + v * 2, s[(v * 5) & 7], true);
      if (c.sign === 1 && (seed & 1)) view.setUint8(vertexAt + n * format.streamBytesPerVertex + (v >> 3), view.getUint8(vertexAt + n * format.streamBytesPerVertex + (v >> 3)) | (1 << (v & 7)));
    }
    cursor = vertexAt + geometryMeshletVertexBytesV5(n, format, c.wide);
    jobs.push({ c, format, formatAt, headerAt, vertexAt, n, first: total }); total += n;
  });
  // CPU references.
  const expected = new Float32Array(total * 16);
  for (const j of jobs) {
    const meshlet = decodeMeshletHeaderV5(view, j.headerAt);
    const positions = decodeMeshletPositionsV5(view, meshlet, j.format);
    const data = new Uint8Array(bytes), n = j.n, f = j.format;
    const asset = (list) => ({ vertexStreamDescriptors: list, vertexStreamData: data });
    const signAt = j.vertexAt + (f.positionZOffset + 2) * n;
    for (let v = 0; v < n; v++) {
      const at = (j.first + v) * 16;
      expected.set(positions.subarray(v * 3, v * 3 + 3), at);
      expected.set(decodeGeometryNormal(asset([stream("normal", j.vertexAt + 4 * n, 4, "int16", 2, true, n, SF.NormalOctSnorm16)]), v) ?? [], at + 4);
      if (f.attributeMask & 4) {
        const t = decodeGeometryNormal(asset([stream("normal", j.vertexAt + f.tangentOffset * n, 4, "int16", 2, true, n, SF.NormalOctSnorm16)]), v);
        const w = f.tangentSignEncoding === 1
          ? ((view.getUint8(j.vertexAt + n * f.streamBytesPerVertex + (v >> 3)) >> (v & 7)) & 1 ? -1 : 1)
          : decodeGeometryVertexComponent(view.getInt16(signAt + v * 2, true), "int16", true);
        expected.set([...t, w], at + 8);
      } else expected.set([1, 0, 0, 1], at + 8);
      for (const [k, bit, off] of [[0, 8, f.uv0Offset], [1, 16, f.uv1Offset]])
      {
        const uv = f.attributeMask & bit ? decodeGeometryUv(asset([stream(`uv${k}`, j.vertexAt + off * n, 4, "uint16", 2, false, n, SF.UvFloat16)]), `uv${k}`, v) : [0, 0];
        // The existing CPU decodeFloat16 folds half -0 (0x8000) to +0; WGSL unpack2x16float
        // keeps the sign. Restore it from the raw bits so the comparison stays bit-exact.
        if (f.attributeMask & bit) for (let c = 0; c < 2; c++)
          if (uv[c] === 0 && view.getUint16(j.vertexAt + off * n + v * 4 + c * 2, true) === 0x8000) uv[c] = -0;
        expected.set(uv, at + 12 + k * 2);
      }
      // Lane 15 unused; color goes in a second block below.
    }
  }
  const colors = new Float32Array(total * 4);
  for (const j of jobs) for (let v = 0; v < j.n; v++)
    colors.set(j.format.attributeMask & 32 ? decodeGeometryColor({ vertexStreamDescriptors: [stream("color", j.vertexAt + j.format.colorOffset * j.n, 4, "uint8", 4, true, j.n)], vertexStreamData: new Uint8Array(bytes) }, v) : [1, 1, 1, 1], (j.first + v) * 4);
  const jobsWords = new Uint32Array(jobs.length * 4);
  jobs.forEach((j, i) => jobsWords.set([j.headerAt, j.formatAt, j.first, j.n], i * 4));
  const resources = [];
  const make = (size, usage, data) => { const b = device.createBuffer({ size, usage }); resources.push(b); if (data) device.queue.writeBuffer(b, 0, data); return b; };
  try {
    const S = GPUBufferUsage.STORAGE;
    const src = make(cursor + 3 & ~3, S | GPUBufferUsage.COPY_DST, new Uint8Array(bytes, 0, cursor + 3 & ~3));
    const jb = make(jobsWords.byteLength, S | GPUBufferUsage.COPY_DST, jobsWords);
    const outBytes = (expected.byteLength + colors.byteLength);
    const out = make(outBytes, S | GPUBufferUsage.COPY_SRC), read = make(outBytes, GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ);
    const module = device.createShaderModule({ code: `
@group(0) @binding(0) var<storage, read> source: array<u32>;
@group(0) @binding(1) var<storage, read> jobs: array<vec4u>;
@group(0) @binding(2) var<storage, read_write> out: array<vec4f>;
fn geometry_v5_word(word: u32) -> u32 { return source[word]; }
${GEOMETRY_SOURCE_DECODE_V5_WGSL}
@compute @workgroup_size(128)
fn main(@builtin(workgroup_id) wg: vec3u, @builtin(local_invocation_index) v: u32) {
  let job = jobs[wg.x];
  if v >= job.w { return; }
  let m = geometry_v5_meshlet_header(job.x);
  let f = geometry_v5_format(job.y);
  let base = m.vertex_byte_offset;
  let o = (job.z + v) * 4u;
  out[o] = vec4f(frame_vertex_position_v5(base, m, f, v), 0.0);
  out[o + 1u] = vec4f(frame_vertex_normal_v5(base, m, f, v), 0.0);
  out[o + 2u] = frame_vertex_tangent_v5(base, m, f, v);
  out[o + 3u] = vec4f(frame_vertex_uv_v5(base, m, f, v, 0u), frame_vertex_uv_v5(base, m, f, v, 1u));
  out[${total * 4}u + job.z + v] = frame_vertex_color_v5(base, m, f, v);
}` });
    const pipeline = await device.createComputePipelineAsync({ layout: "auto", compute: { module, entryPoint: "main" } });
    const group = device.createBindGroup({ layout: pipeline.getBindGroupLayout(0), entries: [src, jb, out].map((buffer, binding) => ({ binding, resource: { buffer } })) });
    const enc = device.createCommandEncoder(), pass = enc.beginComputePass();
    pass.setPipeline(pipeline); pass.setBindGroup(0, group); pass.dispatchWorkgroups(jobs.length); pass.end();
    enc.copyBufferToBuffer(out, 0, read, 0, outBytes); device.queue.submit([enc.finish()]);
    await read.mapAsync(GPUMapMode.READ);
    const got = new Float32Array(read.getMappedRange().slice(0));
    read.unmap();
    const gotBits = new Uint32Array(got.buffer), expBits = new Uint32Array(expected.buffer);
    let exactLanes = 0, maxError = 0;
    for (let i = 0; i < total; i++) for (let lane = 0; lane < 16; lane++) {
      const k = i * 16 + lane;
      if (lane === 3 || lane === 7) continue;
      const bitExact = lane < 3 || lane === 11 || lane >= 12; // position, tangent sign, uv0/uv1
      if (bitExact) { assert.equal(gotBits[k], expBits[k], `vertex ${i} lane ${lane}: ${got[k]} vs ${expected[k]}`); exactLanes++; }
      else { const e = Math.abs(got[k] - expected[k]); maxError = Math.max(maxError, e); assert.ok(e <= 3e-6, `vertex ${i} lane ${lane}: ${got[k]} vs ${expected[k]}`); }
    }
    for (let i = 0; i < total * 4; i++) {
      const e = Math.abs(got[total * 16 + i] - colors[i]); maxError = Math.max(maxError, e);
      assert.ok(e <= 3e-6, `color ${i}: ${got[total * 16 + i]} vs ${colors[i]}`);
    }
    return { status: "passed", meshlets: jobs.length, vertices: total, exactLanes, maxError, wide: true, tangentSignEncodings: [1, 2] };
  } finally { resources.forEach((b) => b.destroy()); }
}
