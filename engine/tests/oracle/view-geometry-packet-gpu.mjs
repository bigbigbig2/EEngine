import assert from "node:assert/strict";
import { viewGeometryPacketWgsl } from "../../.test-dist/shaders/view_geometry_packet.js";
import { viewGeometryCapacity, VIEW_GEOMETRY_CONTROL_BYTES } from "../../.test-dist/gpu/ViewGeometryAbi.js";
import { GPU_FRAME_INSTANCE_STRIDE, GPU_FRAME_INSTANCE_OFFSETS as FRAME } from "../../.test-dist/gpu/GpuFrameInstanceAbi.js";
import { GPU_INSTANCE_RECORD_OFFSETS as INSTANCE } from "../../.test-dist/gpu/GpuInstanceAbi.js";
import { RESIDENT_CLUSTER_WORDS } from "../../.test-dist/gpu/ResidentClusterAbi.js";
import { geometryProvokingTopology } from "../../.test-dist/assets/codec/GeometryZstd.js";

/** Production packet kernels against independent source topology expectations.
 * Covers both profiles, original primitive identity, mirror order, exact counts,
 * all bins and rejection of an entire packet with stale frozen input, plus a
 * triangle payload below pre-cull demand: proportional reservations, complete
 * written prefixes and reported drops instead of a failed frame. */
export async function runViewGeometryPacketGpuOracle(device) {
  const triangleCounts = [1, 32, 33, 64, 65, 96, 128, 7];
  const counts = Array.from({ length: 128 }, (_, index) => triangleCounts[index % triangleCounts.length]);
  const results = [];
  for (const provoking of [false, true]) {
    const resources = [];
    const buffer = (value, usage, label) => {
      const data = typeof value === "number" ? null : value;
      const result = device.createBuffer({ size: data?.byteLength ?? value, usage, label });
      resources.push(result);
      if (data) device.queue.writeBuffer(result, 0, data);
      return result;
    };
    const storage = (value, label) => buffer(value,
      GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC, label);
    try {
      const plan = viewGeometryCapacity(128, 4, provoking);
      const descriptors = new Uint32Array(65536);
      descriptors[0] = counts.length + 1;
      let tail = (counts.length + 1) * RESIDENT_CLUSTER_WORDS;
      const topologies = [];
      for (let i = 0; i < counts.length; i++) {
        const triangles = Uint8Array.from({ length: counts[i] * 3 }, (_, at) => at % 3);
        const topology = provoking ? await geometryProvokingTopology(triangles, 3) : null;
        topologies.push(topology);
        const at = (i + 1) * RESIDENT_CLUSTER_WORDS;
        descriptors.set([0, 0, 48, 3 | (counts[i] << 8), 3, 0, 0, 0, i, 0, 1, 0], at);
        // V5 position origin (-128, -128, 128) at step 2^-8.
        descriptors.set([-128 >>> 0, -128 >>> 0, 128, -8 >>> 0], at + 20);
        if (topology) {
          descriptors[at + 19] = tail;
          descriptors.set([topology.reorder.length, 0, ...topology.reorder], tail);
          tail += 2 + topology.reorder.length;
          new Uint16Array(descriptors.buffer, tail * 4, topology.indices.length).set(topology.indices);
          tail += Math.ceil(topology.indices.length / 2);
        }
      }
      const bankBytes = new Uint8Array(48 + 128 * 3);
      // Geometry ABI V5 block, 3 vertices: u16 xy @0, oct normal @12, u16 z @24;
      // decodes exactly to the former SoA x=[-0.5,0.5,0] y=[-0.5,-0.5,0.5] z=0.5.
      new Uint16Array(bankBytes.buffer, 0, 6).set([0, 0, 256, 0, 128, 256]);
      for (let at = 48; at < bankBytes.length; at++) bankBytes[at] = (at - 48) % 3;
      const frozen = new Uint8Array(counts.length * GPU_FRAME_INSTANCE_STRIDE);
      const frozenView = new DataView(frozen.buffer);
      for (let i = 0; i < counts.length; i++) {
        const at = i * GPU_FRAME_INSTANCE_STRIDE;
        frozenView.setUint32(at + INSTANCE.material_handle, i % 2, true);
        frozenView.setUint32(at + INSTANCE.flags, i % 3 === 0 ? 16 : 0, true);
        const matrix = [i % 2 ? -1 : 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
        new Float32Array(frozen.buffer, at + FRAME.objectToClip, 16).set(matrix);
        frozenView.setFloat32(at + FRAME.normalX + 12, i % 2 ? -1 : 1, true);
        frozenView.setUint32(at + FRAME.generation, 7, true);
      }
      const headerWords = VIEW_GEOMETRY_CONTROL_BYTES / 4;
      const refs = new Uint32Array(headerWords + counts.length * 2);
      refs.set([counts.length, 0, 7, 0, 0, counts.length]);
      for (let i = 0; i < counts.length; i++) refs.set([i, i + 1], headerWords + i * 2);
      const source = storage(refs, "Oracle/exact selected references");
      const heap = storage(descriptors, "Oracle/resident descriptors and donor topology");
      const instances = storage(frozen, "Oracle/frozen mirrored instances");
      const bank = storage(bankBytes, "Oracle/source SoA and local indices");
      const payload = storage(plan.payloadBytes, "Oracle/packet output");
      const control = storage(plan.controlBytes, "Oracle/bin counts and output commands");
      const materials = storage(new Uint32Array([0, 0, 0, 1, 0, 1, 0, 1]), "Oracle/two program classes");
      const settings = buffer(new Uint32Array([128, 4, 65535, 7,
        plan.indexWord, plan.primitiveWord, 0, 0]),
      GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST, "Oracle/packet limits");
      const args = buffer(48, GPUBufferUsage.INDIRECT | GPUBufferUsage.STORAGE, "Oracle/immutable indirect");
      const dispatchLayout = device.createBindGroupLayout({ entries: [
        { binding: 0, visibility: 4, buffer: { type: "storage" } }
      ] });
      const dispatchGroup = device.createBindGroup({ layout: dispatchLayout,
        entries: [{ binding: 0, resource: { buffer: args } }] });
      const layout = device.createBindGroupLayout({ entries: [
        { binding: 0, visibility: 4, buffer: { type: "uniform" } },
        ...[1, 2, 3, 4, 5, 6, 7, 8, 9, 10].map((binding) => ({ binding, visibility: 4,
          buffer: { type: [1, 5, 6].includes(binding) ? "storage" : "read-only-storage" } }))
      ] });
      const group = device.createBindGroup({ layout, entries:
        [settings, source, heap, instances, materials, payload, control, bank, bank, bank, bank]
          .map((value, binding) => ({ binding, resource: { buffer: value } })) });
      const module = device.createShaderModule({ code: viewGeometryPacketWgsl(4, provoking) });
      const entries = ["prepare_packet_dispatch", "count_packet_bins", "prefix_packet_bins", "emit_indexed_packet", "finalize_packet"];
      const pipelines = await Promise.all(entries.map((entryPoint) => device.createComputePipelineAsync({
        layout: device.createPipelineLayout({ bindGroupLayouts:
          entryPoint === "prepare_packet_dispatch" ? [layout, dispatchLayout] : [layout] }),
        compute: { module, entryPoint }
      })));
      const read = buffer(plan.controlBytes + plan.payloadBytes + 96,
        GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ, "Oracle/exact output inspection");
      const run = async () => {
        const encoder = device.createCommandEncoder();
        const pass = encoder.beginComputePass();
        for (let stage = 0; stage < pipelines.length; stage++) {
          pass.setPipeline(pipelines[stage]);
          pass.setBindGroup(0, group);
          if (stage === 0) {
            pass.setBindGroup(1, dispatchGroup);
            pass.dispatchWorkgroups(1);
          } else {
            pass.dispatchWorkgroupsIndirect(args, stage === 1 ? 12 : stage === 3 ? 28 : 0);
          }
        }
        pass.end();
        encoder.copyBufferToBuffer(control, 0, read, 0, plan.controlBytes);
        encoder.copyBufferToBuffer(payload, 0, read, plan.controlBytes, plan.payloadBytes);
        encoder.copyBufferToBuffer(source, 0, read, plan.controlBytes + plan.payloadBytes, 64);
        encoder.copyBufferToBuffer(source, 80, read, plan.controlBytes + plan.payloadBytes + 80, 8);
        device.queue.submit([encoder.finish()]);
        await read.mapAsync(GPUMapMode.READ);
        const result = new Uint32Array(read.getMappedRange().slice(0));
        read.unmap();
        return result;
      };
      const output = await run();
      assert.equal(output[0], 0);
      assert.equal(output[3], counts.reduce((sum, count) => sum + count, 0));
      const words = output.subarray(plan.controlBytes / 4);
      const inspected = new Set();
      for (let bin = 0; bin < 4; bin++) {
        const at = 16 + bin * 12;
        const base = output[at + 3], triangles = output[at + 5];
        assert.equal(output[at + 6], triangles * 3);
        for (let triangle = 0; triangle < triangles; triangle++) {
          const indices = words.subarray(plan.indexWord + (base + triangle) * 3,
            plan.indexWord + (base + triangle + 1) * 3);
          const ref = indices[0] >>> 8;
          const primitive = provoking ? indices[0] & 255 : words[plan.primitiveWord + base + triangle];
          assert.ok(primitive < counts[ref]);
          assert.equal(bin, (ref % 2) * 2 + Number(ref % 3 === 0));
          const identity = `${ref}/${primitive}`;
          assert.equal(inspected.has(identity), false, "each original primitive appears once");
          inspected.add(identity);
          for (let corner = 0; corner < 3; corner++) {
            const encoded = indices[corner];
            assert.equal(encoded >>> 8, ref);
            const alias = encoded & 255;
            const original = provoking ? topologies[ref].reorder[alias] : alias;
            const ordered = ref % 2 && corner > 0 ? 3 - corner : corner;
            // Every source primitive in this fixture is the same oriented
            // triangle. Donor alias numbering is deliberately not the oracle.
            const firstOriginal = provoking ? topologies[ref].reorder[indices[0] & 255] : 0;
            assert.equal(original, (firstOriginal + ordered) % 3, "source cyclic order and mirrored winding are preserved");
          }
        }
      }
      assert.equal(inspected.size, counts.reduce((sum, count) => sum + count, 0));
      // Reuse the same dirty buffers across full -> partial tile -> empty ->
      // stale -> retry. Old payload/index tails must never be consumed.
      for (const count of [65, 7, 0]) {
        device.queue.writeBuffer(source, 0, new Uint32Array([count]));
        const partial = await run();
        assert.equal(partial[0], 0);
        assert.equal(partial[3], counts.slice(0, count).reduce((sum, value) => sum + value, 0));
        for (let bin = 0; bin < 4; bin++) {
          let expected = 0;
          for (let ref = 0; ref < count; ref++) {
            if ((ref % 2) * 2 + Number(ref % 3 === 0) === bin) expected += counts[ref];
          }
          assert.equal(partial[16 + bin * 12 + 6], expected * 3);
        }
      }
      device.queue.writeBuffer(source, 0, new Uint32Array([counts.length]));
      for (let i = 0; i < counts.length; i++) frozenView.setUint32(i * GPU_FRAME_INSTANCE_STRIDE + FRAME.generation, 6, true);
      device.queue.writeBuffer(instances, 0, frozen);
      const invalid = await run();
      assert.notEqual(invalid[0], 0);
      for (let bin = 0; bin < 4; bin++) assert.equal(invalid[16 + bin * 12 + 6], 0);
      for (let i = 0; i < counts.length; i++) frozenView.setUint32(i * GPU_FRAME_INSTANCE_STRIDE + FRAME.generation, 7, true);
      device.queue.writeBuffer(instances, 0, frozen);
      // A new selection/window publishes a fresh status after a failed frame.
      device.queue.writeBuffer(source, 4, new Uint32Array([0]));
      const retry = await run();
      assert.equal(retry[0], 0);
      assert.equal(retry[3], counts.reduce((sum, count) => sum + count, 0));
      // Payload below demand: every bin reserves the same fraction, the frame
      // stays valid, each drawn slot is a real primitive and drops are counted.
      const total = counts.reduce((sum, count) => sum + count, 0);
      const limit = Math.floor(total / 3);
      device.queue.writeBuffer(settings, 28, new Uint32Array([limit]));
      device.queue.writeBuffer(source, 0, new Uint32Array(refs.subarray(0, headerWords)));
      const tight = await run();
      assert.equal(tight[0], 0, "overflow degrades the packet instead of failing it");
      const tightWords = tight.subarray(plan.controlBytes / 4);
      let reserved = 0, drawn = 0;
      const seen = new Set();
      for (let bin = 0; bin < 4; bin++) {
        const at = 16 + bin * 12;
        const reserve = tight[at + 1], base = tight[at + 3], count = tight[at + 6] / 3;
        assert.equal(base, reserved, "reservations are packed in bin order");
        assert.ok(count <= reserve);
        reserved += reserve;
        drawn += count;
        for (let triangle = 0; triangle < count; triangle++) {
          const first = tightWords[plan.indexWord + (base + triangle) * 3];
          const ref = first >>> 8;
          const primitive = provoking ? first & 255 : tightWords[plan.primitiveWord + base + triangle];
          assert.ok(ref < counts.length && primitive < counts[ref], "every drawn slot was written this frame");
          assert.equal(bin, (ref % 2) * 2 + Number(ref % 3 === 0));
          const identity = `${ref}/${primitive}`;
          assert.equal(seen.has(identity), false);
          seen.add(identity);
        }
      }
      assert.ok(reserved <= limit, "reservations never exceed the triangle payload");
      assert.ok(reserved >= limit - 4, "proportional reservations use the payload");
      assert.equal(tight[3], drawn);
      assert.ok(tight[5] > 0, "scaled bins are reported");
      assert.equal(tight[6], total - drawn, "every surviving triangle is either drawn or counted as dropped");
      const tightSource = tight.subarray(plan.controlBytes / 4 + plan.payloadBytes / 4);
      assert.equal(tightSource[1], 0);
      assert.equal(tightSource[20], total - drawn, "drops reach the View completion header");
      assert.equal(tightSource[21], tight[5]);
      device.queue.writeBuffer(settings, 28, new Uint32Array([0]));
      results.push({ provoking, inspected: inspected.size, staleInputRejected: true,
        partialAndEmptyReset: true, retry: true, overflow: { limit, drawn, dropped: total - drawn } });
    } finally {
      resources.forEach((resource) => resource.destroy());
    }
  }
  return { status: "passed", counts, results };
}
