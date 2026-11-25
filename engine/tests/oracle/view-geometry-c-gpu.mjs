import assert from "node:assert/strict";
import { RESIDENT_CLUSTER_WORDS } from "../../.test-dist/gpu/ResidentClusterAbi.js";
import { GEOMETRY_V5_MESHLET_HEADER_BYTES } from "../../.test-dist/assets/GeometryAbiV5.js";
import { baseline } from "./reference/view-geometry-c/baseline.mjs";
import { masks } from "./reference/view-geometry-c/masks.mjs";
import { viewGeometrySelectionWgsl } from "../../.test-dist/shaders/view_geometry_selection.js";
import { viewGeometryPacketWgsl } from "../../.test-dist/shaders/view_geometry_packet.js";
import { VIEW_GEOMETRY_CONTROL_BYTES, viewGeometryCapacity } from "../../.test-dist/gpu/ViewGeometryAbi.js";
import { GPU_FRAME_INSTANCE_STRIDE, GPU_FRAME_INSTANCE_OFFSETS as FRAME } from "../../.test-dist/gpu/GpuFrameInstanceAbi.js";
import { GPU_INSTANCE_RECORD_OFFSETS as INSTANCE } from "../../.test-dist/gpu/GpuInstanceAbi.js";
import { packHierarchyViewUniform } from "../../.test-dist/render/GeometryViewUniform.js";
import { SHADOW_TILE_DOMAIN_BYTES } from "../../.test-dist/shaders/shadow_tile_domain.js";

function groupWidth(code, width) {
  if (width === 8) return code;
  const groups = 64 / width;
  return code.replaceAll("(8u);", `(${groups}u);`)
    .replaceAll("lane / 8u", `lane / ${width}u`).replaceAll("lane & 7u", `lane & ${width - 1}u`)
    .replaceAll("tile * 8u", `tile * ${groups}u`).replaceAll("local += 8u", `local += ${width}u`)
    .replaceAll("local / 8u", `local / ${width}u`).replaceAll("bit * 8u", `bit * ${width}u`);
}

function adaptFrameInstanceAbi(code) {
  // Frozen references predate later ABI growth: frame-instance motion normals,
  // the packet overflow words of the View control header (review 10.19), and the
  // P1-3 V5 cut (ResidentCluster 20->24 words, meshlet header 44->56 B).
  return code.replaceAll("RESIDENT_CLUSTER_WORDS: u32 = 20u", `RESIDENT_CLUSTER_WORDS: u32 = ${RESIDENT_CLUSTER_WORDS}u`).replaceAll("64u + local * 44u;", `64u + local * ${GEOMETRY_V5_MESHLET_HEADER_BYTES}u;`).replace(
    "  normal_z: vec4f,\n}",
    "  normal_z: vec4f,\n  motion_normal_x: vec4f,\n  motion_normal_y: vec4f,\n  motion_normal_z: vec4f,\n}"
  ).replace(
    "  selected_vertices_high: atomic<u32>,\n}",
    "  selected_vertices_high: atomic<u32>,\n  packet_dropped_triangles: atomic<u32>,\n  packet_scaled_bins: atomic<u32>,\n  traversal_dropped: atomic<u32>,\n  traversal_peak_wave: atomic<u32>,\n}"
  ).replace(
    "emitted_triangles_high: u32, selected_vertices_high: u32,\n}",
    "emitted_triangles_high: u32, selected_vertices_high: u32,\n  packet_dropped_triangles: u32, packet_scaled_bins: u32,\n  traversal_dropped: u32, traversal_peak_wave: u32,\n}"
  );
}

function histogram(code) {
  const start = code.indexOf("  bin_ids[lane] = bin;");
  const end = code.indexOf("\n}\n@compute", start);
  assert.ok(start >= 0 && end > start);
  return code.slice(0, start)
      .replace("var<workgroup> bin_ids: array<u32, 64>;", "var<workgroup> keys: array<atomic<u32>, 64>;")
      .replace("var<workgroup> bin_triangles: array<u32, 64>;", "var<workgroup> totals: array<atomic<u32>, 64>;") + `
  atomicStore(&keys[lane], 0xffffffffu);
  atomicStore(&totals[lane], 0u);
  workgroupBarrier();
  if bin != 0xffffffffu {
    var slot = bin & 63u;
    loop {
      let exchange = atomicCompareExchangeWeak(&keys[slot], 0xffffffffu, bin);
      if exchange.exchanged || exchange.old_value == bin {
        atomicAdd(&totals[slot], triangles);
        break;
      }
      if exchange.old_value != 0xffffffffu { slot = (slot + 1u) & 63u; }
    }
  }
  workgroupBarrier();
  let key = atomicLoad(&keys[lane]);
  if key != 0xffffffffu { atomicAdd(&control[17u + key * 12u], atomicLoad(&totals[lane])); }
` + code.slice(end);
}

function packedTriangles(code) {
  return code.replace("return resident_triangle(cluster, primitive);", `
  let byte = cluster.triangle_byte + primitive * 3u;
  let shift = (byte & 3u) * 8u;
  let low = resident_bank_word(cluster.bank, byte / 4u);
  var packed = low >> shift;
  if shift > 8u {
    let high = resident_bank_word(cluster.bank, byte / 4u + 1u);
    packed |= high << (32u - shift);
  }
  return vec3u(packed & 255u, (packed >> 8u) & 255u, (packed >> 16u) & 255u);`);
}

export async function runViewGeometryCGpu(device) {
  const owned = [];
  const make = (value, usage) => {
    const buffer = device.createBuffer({ size: typeof value === "number" ? value : value.byteLength, usage });
    owned.push(buffer);
    if (typeof value !== "number") device.queue.writeBuffer(buffer, 0, value);
    return buffer;
  };
  const storageUsage = GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC;
  const storage = value => make(value, storageUsage);
  const uniform = value => make(value, GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST);
  const query = device.createQuerySet({ type: "timestamp", count: 16 }); owned.push(query);
  const resolve = make(128, GPUBufferUsage.QUERY_RESOLVE | GPUBufferUsage.COPY_SRC);
  const timing = make(128, GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST);
  const measure = async (variants, encode) => {
    const samples = Object.fromEntries(variants.map(name => [name, []]));
    const cpuEncodeSamples = Object.fromEntries(variants.map(name => [name, []]));
    for (let sample = 0; sample < 21; sample++) {
      for (const name of sample % 2 ? [...variants].reverse() : variants) {
        const start = performance.now();
        const encoder = device.createCommandEncoder();
        for (let repeat = 0; repeat < 8; repeat++) {
          encode(encoder, name, { querySet: query, beginningOfPassWriteIndex: repeat * 2, endOfPassWriteIndex: repeat * 2 + 1 });
        }
        encoder.resolveQuerySet(query, 0, 16, resolve, 0);
        encoder.copyBufferToBuffer(resolve, 0, timing, 0, 128);
        const commands = encoder.finish();
        const cpu = (performance.now() - start) / 8;
        device.queue.submit([commands]);
        await timing.mapAsync(GPUMapMode.READ);
        const ticks = new BigUint64Array(timing.getMappedRange());
        let elapsed = 0;
        for (let i = 0; i < 8; i++) elapsed += Number(ticks[i * 2 + 1] - ticks[i * 2]);
        timing.unmap();
        if (sample >= 5) {
          samples[name].push(elapsed / 8e6);
          cpuEncodeSamples[name].push(cpu);
        }
      }
    }
    const percentile = (values, fraction) => [...values].sort((a, b) => a - b)[Math.ceil(values.length * fraction) - 1];
    return { samples, cpuEncodeSamples, summary: Object.fromEntries(Object.entries(samples).map(([name, values]) =>
      [name, { p50Ms: percentile(values, 0.5), p95Ms: percentile(values, 0.95),
        cpuEncodeP50Ms: percentile(cpuEncodeSamples[name], 0.5), cpuEncodeP95Ms: percentile(cpuEncodeSamples[name], 0.95) }])) };
  };
  const measureEncoding = (variants, encode) => {
    const samples = Object.fromEntries(variants.map(name => [name, []]));
    // Never submitted: isolate command recording/finish from GPU queue, fence
    // and timestamp readback. Aggregate enough encodes for the host clock.
    for (let sample = 0; sample < 26; sample++) {
      for (const name of sample % 2 ? [...variants].reverse() : variants) {
        const start = performance.now();
        for (let repeat = 0; repeat < 32; repeat++) {
          const encoder = device.createCommandEncoder();
          encode(encoder, name);
          encoder.finish();
        }
        if (sample >= 5) samples[name].push((performance.now() - start) / 32);
      }
    }
    const percentile = (values, fraction) => [...values].sort((a, b) => a - b)[Math.ceil(values.length * fraction) - 1];
    return { repeats: 32, samples, summary: Object.fromEntries(Object.entries(samples).map(([name, values]) =>
      [name, { p50Ms: percentile(values, 0.5), p95Ms: percentile(values, 0.95) }])) };
  };
  const compute = async (code, entries, layouts) => {
    const module = device.createShaderModule({ code });
    return Promise.all(entries.map(entryPoint => device.createComputePipelineAsync({
      layout: device.createPipelineLayout({ bindGroupLayouts: layouts }), compute: { module, entryPoint }
    })));
  };
  const layout = (entries) => device.createBindGroupLayout({ entries: entries.map(([binding, type]) => ({
    binding, visibility: GPUShaderStage.COMPUTE, buffer: { type }
  })) });
  const bind = (layout, buffers) => device.createBindGroup({ layout,
    entries: buffers.map((buffer, binding) => ({ binding, resource: { buffer } })) });
  try {
    // Actual shader metadata readers over one legal synthetic Product. Different
    // instance transforms give independent task identity; no shader stubbed out.
    const taskCount = 1025, maxClusters = 128, nodeCapacity = 2048;
    const metadata = new Uint32Array(136);
    metadata.set([8, 1, 1, 136, 16, 32, 36, 68, 72, 84, 108, 116, 8192]);
    metadata.set([7, 1, 0, 1, 0, 1, 0, 1, 0, 1, 0, 1, 0, 1], 16);
    metadata.set([0, 7, 0, 0], 32);
    metadata.set([0, 1, 0, 1, 0, 1], 36 + 18);
    new Float32Array(metadata.buffer)[72 + 3] = 1;
    metadata[72 + 11] = 1;
    metadata.set([0, 0, 8192, 0x100], 84);
    metadata[84 + 4 + 3] = maxClusters;
    metadata.set([4, 0, 7, 8192, 1, maxClusters, 9, 0], 108);
    const heap = new Uint32Array((maxClusters + 1) * RESIDENT_CLUSTER_WORDS);
    heap[0] = maxClusters + 1;
    for (let cluster = 0; cluster < maxClusters; cluster++) {
      const at = (cluster + 1) * RESIDENT_CLUSTER_WORDS;
      heap.set([0, 0, 0, 3 | (1 << 8), 3, 0, 0, 0, cluster, 0, 9], at);
      new Float32Array(heap.buffer).set([-0.5, -0.5, 0, 0.5, 0.5, 0], at + 12);
    }
    const bankWords = new Uint32Array(2048);
    for (let cluster = 0; cluster < maxClusters; cluster++) bankWords[(64 + cluster * GEOMETRY_V5_MESHLET_HEADER_BYTES + 12) / 4] = 0xffffffff;
    const frameBytes = new Uint8Array(taskCount * GPU_FRAME_INSTANCE_STRIDE);
    for (let instance = 0; instance < taskCount; instance++) {
      const at = instance * GPU_FRAME_INSTANCE_STRIDE;
      const view = new DataView(frameBytes.buffer);
      view.setUint32(at + INSTANCE.geometry_generation, 7, true);
      view.setUint32(at + INSTANCE.flags, 1, true);
      new Float32Array(frameBytes.buffer, at + INSTANCE.current_affine, 12).set([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0]);
    }
    const tasks = new Uint32Array(16 + nodeCapacity * 12);
    tasks[2] = taskCount;
    for (let task = 0; task < taskCount; task++) tasks.set([task, 0, 0, 0], 16 + nodeCapacity * 8 + task * 4);
    const settings = new Uint32Array(32);
    settings.set([0, taskCount, taskCount * maxClusters, 0]);
    settings.set([0, 1, 0, 0], 4);
    settings.set([nodeCapacity, 0, 0, 0], 28);
    const view = packHierarchyViewUniform({ kind: "orthographic", cameraPosition: [0, 0, 2],
      viewportHeight: 256, verticalWorldSize: 2, frustumPlanes: Array.from({ length: 6 }, () => [0, 0, 0, 1]) },
      2, taskCount, taskCount, 1, false, 65535, { pageDemandMaskWordCount: 1 });
    const output = storage(VIEW_GEOMETRY_CONTROL_BYTES + taskCount * maxClusters * 8);
    const meta = storage(metadata), resident = storage(heap), instances = storage(frameBytes), seeds = storage(tasks);
    const rejected = storage(64), bank = storage(bankWords);
    const selectionLayout = layout([[0,"uniform"],[1,"uniform"],[2,"read-only-storage"],[3,"read-only-storage"],
      [4,"read-only-storage"],[5,"storage"],[6,"storage"],[7,"storage"],...[8,9,10,11].map(binding => [binding,"read-only-storage"])]);
    const selectionGroup = bind(selectionLayout, [uniform(view), uniform(settings), meta, resident, instances, seeds, output, rejected, bank, bank, bank, bank]);
    const hzbLayout = device.createBindGroupLayout({ entries: [
      { binding: 0, visibility: 4, texture: { sampleType: "unfilterable-float" } },
      ...[1,2].map(binding => ({ binding, visibility: 4, buffer: { type: "storage" } })),
      { binding: 3, visibility: 4, buffer: { type: "read-only-storage" } }] });
    const hzb = device.createTexture({ size: [1,1], format: "r32float", usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST }); owned.push(hzb);
    device.queue.writeTexture({ texture: hzb }, new Float32Array([0]), {}, [1,1]);
    const hzbGroup = device.createBindGroup({ layout: hzbLayout, entries: [
      { binding: 0, resource: hzb.createView() }, { binding: 1, resource: { buffer: storage(64) } },
      { binding: 2, resource: { buffer: storage(20) } },
      { binding: 3, resource: { buffer: storage(SHADOW_TILE_DOMAIN_BYTES) } }] });
    const selectionVariants = { baseline: adaptFrameInstanceAbi(baseline.selection), masks8: adaptFrameInstanceAbi(masks),
      masks16: groupWidth(adaptFrameInstanceAbi(masks), 16), masks32: groupWidth(adaptFrameInstanceAbi(masks), 32), production: viewGeometrySelectionWgsl(4) };
    const selectionPipelines = {};
    for (const [name, code] of Object.entries(selectionVariants)) selectionPipelines[name] = (await compute(code, ["select_groups"], [selectionLayout, hzbLayout]))[0];
    const inspection = make(output.size, GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST);
    const selectionResults = [];
    for (const clusters of [1, 8, 32, 128]) {
      metadata[84 + 4 + 3] = clusters; device.queue.writeBuffer(meta, 0, metadata);
      const encode = (encoder, name, timestampWrites) => {
        encoder.clearBuffer(output);
        const pass = encoder.beginComputePass({ timestampWrites });
        pass.setPipeline(selectionPipelines[name]); pass.setBindGroup(0, selectionGroup); pass.setBindGroup(1, hzbGroup);
        const width = name.endsWith("32") ? 32 : name.endsWith("16") ? 16 : 8;
        pass.dispatchWorkgroups(Math.ceil(taskCount / (64 / width))); pass.end();
      };
      for (const name of Object.keys(selectionVariants)) {
        const encoder = device.createCommandEncoder(); encode(encoder, name);
        encoder.copyBufferToBuffer(output, 0, inspection, 0, output.size); device.queue.submit([encoder.finish()]);
        await inspection.mapAsync(GPUMapMode.READ);
        const actual = new Uint32Array(inspection.getMappedRange());
        assert.equal(actual[0], taskCount * clusters, `${name}/${clusters}: complete refs`);
        assert.equal(actual[1], 0);
        assert.equal(actual[15], taskCount * clusters * 3);
        const seen = new Set();
        for (let ref = 0; ref < actual[0]; ref++) {
          const at = VIEW_GEOMETRY_CONTROL_BYTES / 4 + ref * 2;
          assert.ok(actual[at] < taskCount && actual[at + 1] >= 1 && actual[at + 1] <= clusters);
          seen.add(`${actual[at]}/${actual[at + 1]}`);
        }
        assert.equal(seen.size, taskCount * clusters); inspection.unmap();
      }
      selectionResults.push({ clusters, tasks: taskCount, ...(await measure(Object.keys(selectionVariants), encode)) });
    }

    // Same complete hierarchy kernels and node data, old copy/pass encoding
    // versus production dispatch-ordered args. Chain depth changes actual work,
    // rather than merely adding empty indirect dispatches to a one-node fixture.
    const dispatchLayout = layout([[0, "storage"]]);
    const args = make(48, storageUsage | GPUBufferUsage.INDIRECT);
    const argsGroup = bind(dispatchLayout, [args]);
    const baselineEntries = ["begin_packet_selection", "seed_tasks", "select_nodes", "advance_wave", "select_groups", "finish_traversal"];
    const productionEntries = ["begin_packet_selection", "select_nodes", "advance_wave", "select_groups", "finish_traversal"];
    const wavePipelines = {};
    for (const [name, code] of Object.entries({ baseline: adaptFrameInstanceAbi(baseline.selection), production: viewGeometrySelectionWgsl(4) })) {
      wavePipelines[name] = [];
      const entries = name === "production" ? productionEntries : baselineEntries;
      for (const entry of entries) {
        const layouts = [selectionLayout, hzbLayout];
        if (name === "production" && ["begin_packet_selection", "advance_wave"].includes(entry)) layouts.push(dispatchLayout);
        wavePipelines[name].push((await compute(code, [entry], layouts))[0]);
      }
    }
    const waveResults = [];
    for (const depth of [1, 4, 12, 24]) {
      const groupsAt = 72 + depth * 12, locationAt = groupsAt + 24, formatAt = locationAt + 8;
      const chain = new Uint32Array(formatAt + 20);
      chain.set(metadata.subarray(0, 72));
      chain[3] = chain.length;
      chain.set([16, 32, 36, 68, 72, groupsAt, locationAt, formatAt], 4);
      chain[16 + 7] = depth; chain[36 + 21] = depth;
      chain.set(metadata.subarray(84, 108), groupsAt);
      chain[groupsAt + 7] = 1;
      new Float32Array(chain.buffer)[groupsAt + 11] = 1e20;
      chain.set(metadata.subarray(108, 116), locationAt);
      chain.set(metadata.subarray(116, 136), formatAt);
      for (let node = 0; node < depth; node++) {
        const at = 72 + node * 12;
        new Float32Array(chain.buffer)[at + 3] = 1;
        new Float32Array(chain.buffer)[at + 10] = 1e20;
        chain[at + 11] = node + 1 === depth ? 1 : (1 << 28) | ((node + 1) << 1);
      }
      const seedWord = nodeCapacity * 12, frontier = seedWord + taskCount * 4;
      const chainTasks = new Uint32Array(16 + frontier + 4);
      for (let task = 0; task < taskCount; task++) chainTasks.set([task, 0, 0, 0], 16 + seedWord + task * 4);
      chainTasks[16 + frontier] = 0xffffffff;
      const chainSeeds = storage(chainTasks), chainSettings = settings.slice();
      chainSettings.set([nodeCapacity, nodeCapacity * 3, frontier, 0], 28);
      const chainMeta = storage(chain), chainView = uniform(view), settingsBuffer = uniform(chainSettings);
      const chainBind = (viewBuffer, settingsBuffer) => bind(selectionLayout, [viewBuffer, settingsBuffer, chainMeta, resident,
        instances, chainSeeds, output, rejected, bank, bank, bank, bank]);
      const chainGroup = chainBind(chainView, settingsBuffer);
      const twoDimensionalView = view.slice();
      new DataView(twoDimensionalView.buffer).setUint32(160, 2, true);
      const twoDimensionalGroup = chainBind(uniform(twoDimensionalView), settingsBuffer);
      const emptySettings = chainSettings.slice(); emptySettings[1] = 0;
      const emptyGroup = chainBind(chainView, uniform(emptySettings));
      const encode = (encoder, name, timestamp, group = chainGroup, encodedDepth = depth) => {
        encoder.clearBuffer(output);
        const ordered = name === "production";
        const begin = (first, last) => {
          const timestampWrites = timestamp && (first || last) ? { querySet: timestamp.querySet,
            ...(first ? { beginningOfPassWriteIndex: timestamp.beginningOfPassWriteIndex } : {}),
            ...(last ? { endOfPassWriteIndex: timestamp.endOfPassWriteIndex } : {}) } : undefined;
          const pass = encoder.beginComputePass({ timestampWrites });
          pass.setBindGroup(0, group); pass.setBindGroup(1, hzbGroup);
          if (ordered) pass.setBindGroup(2, argsGroup);
          return pass;
        };
        let pass = begin(true, ordered);
        const dispatch = (stage, indirect = -1, count = 1) => {
          pass.setPipeline(wavePipelines[name][stage]);
          if (indirect >= 0) pass.dispatchWorkgroupsIndirect(args, indirect);
          else pass.dispatchWorkgroups(count);
        };
        dispatch(0);
        if (!ordered) {
          dispatch(1, -1, Math.ceil(taskCount / 64));
          pass.end(); encoder.copyBufferToBuffer(chainSeeds, 16, args, 0, 12);
        }
        for (let wave = 0; wave < encodedDepth; wave++) {
          if (!ordered) pass = begin(false, false);
          dispatch(ordered ? 1 : 2, 0); dispatch(ordered ? 2 : 3);
          if (!ordered) { pass.end(); encoder.copyBufferToBuffer(chainSeeds, 16, args, 0, 12); }
        }
        if (!ordered) {
          encoder.copyBufferToBuffer(chainSeeds, 32, args, 16, 12);
          pass = begin(false, true);
        }
        dispatch(ordered ? 4 : 5); dispatch(ordered ? 3 : 4, 16); pass.end();
      };
      for (const name of Object.keys(wavePipelines)) {
        for (const group of [chainGroup, twoDimensionalGroup]) {
          const encoder = device.createCommandEncoder(); encode(encoder, name, undefined, group);
          encoder.copyBufferToBuffer(output, 0, inspection, 0, output.size); device.queue.submit([encoder.finish()]);
          await inspection.mapAsync(GPUMapMode.READ);
          const actual = new Uint32Array(inspection.getMappedRange());
          assert.equal(actual[1], 0, `${name}/${depth}: no traversal overflow or invalid data`);
          assert.equal(actual[0], taskCount, `${name}/${depth}: complete hierarchy output (control ${[...actual.subarray(0, 20)]})`);
          assert.equal(actual[3], taskCount);
          assert.equal(actual[4], taskCount * depth);
          assert.equal(actual[15], taskCount * 3);
          const seen = new Set();
          for (let ref = 0; ref < actual[0]; ref++) {
            const at = VIEW_GEOMETRY_CONTROL_BYTES / 4 + ref * 2;
            assert.ok(actual[at] < taskCount); assert.equal(actual[at + 1], 1);
            seen.add(actual[at]);
          }
          assert.equal(seen.size, taskCount); inspection.unmap();
        }
        // Full then empty within one command buffer must not retain old args.
        const emptyEncoder = device.createCommandEncoder();
        encode(emptyEncoder, name); encode(emptyEncoder, name, undefined, emptyGroup);
        emptyEncoder.copyBufferToBuffer(output, 0, inspection, 0, VIEW_GEOMETRY_CONTROL_BYTES);
        device.queue.submit([emptyEncoder.finish()]); await inspection.mapAsync(GPUMapMode.READ);
        assert.deepEqual([...new Uint32Array(inspection.getMappedRange(), 0, VIEW_GEOMETRY_CONTROL_BYTES / 4)], Array(VIEW_GEOMETRY_CONTROL_BYTES / 4).fill(0),
          `${name}/${depth}: consecutive empty traversal clears arguments and counters`);
        inspection.unmap();
        if (depth > 1) {
          const unfinished = device.createCommandEncoder(); encode(unfinished, name, undefined, chainGroup, depth - 1);
          unfinished.copyBufferToBuffer(output, 0, inspection, 0, VIEW_GEOMETRY_CONTROL_BYTES);
          device.queue.submit([unfinished.finish()]); await inspection.mapAsync(GPUMapMode.READ);
          const control = new Uint32Array(inspection.getMappedRange());
          assert.equal(control[0], 0); assert.equal(control[1], 2, `${name}/${depth}: incomplete traversal is an explicit error`);
          inspection.unmap();
        }
      }
      waveResults.push({ depth, tasks: taskCount, oldPasses: depth + 2, newPasses: 1,
        oldCopies: depth + 2, newCopies: 0, twoDimensionalOutput: true, emptyReuse: true, unfinishedRejected: depth > 1,
        ...(await measure(Object.keys(wavePipelines), encode)), cpuOnly: measureEncoding(Object.keys(wavePipelines), encode) });
    }
    const capacity = viewGeometryCapacity(16384, 256, false);
    const count = 8193, header = VIEW_GEOMETRY_CONTROL_BYTES / 4;
    const refs = new Uint32Array(header + count * 2);
    refs.set([count, 0, 7]);
    for (let ref = 0; ref < count; ref++) refs.set([ref % 256, ref % 128 + 1], header + ref * 2);
    const packetInstances = new Uint8Array(256 * GPU_FRAME_INSTANCE_STRIDE);
    const frameView = new DataView(packetInstances.buffer);
    for (let instance = 0; instance < 256; instance++) {
      frameView.setUint32(instance * GPU_FRAME_INSTANCE_STRIDE + INSTANCE.material_handle, instance, true);
      frameView.setUint32(instance * GPU_FRAME_INSTANCE_STRIDE + FRAME.generation, 7, true);
      frameView.setFloat32(instance * GPU_FRAME_INSTANCE_STRIDE + FRAME.normalX + 12, 1, true);
    }
    const packetHeap = heap.slice();
    for (let cluster = 1; cluster <= 128; cluster++) packetHeap[cluster * RESIDENT_CLUSTER_WORDS + 3] = 3 | (128 << 8);
    const triangleBytes = new Uint8Array(388);
    for (let corner = 0; corner < 384; corner++) triangleBytes[corner] = corner % 3;
    const materials = new Uint32Array(256 * 4);
    for (let material = 0; material < 256; material++) materials[material * 4 + 3] = 1;
    const source = storage(refs), packetControl = storage(capacity.controlBytes), payload = storage(capacity.payloadBytes);
    const materialBuffer = storage(materials), packetResident = storage(packetHeap), packetBank = storage(triangleBytes);
    const packetLayout = layout([[0,"uniform"],[1,"storage"],[2,"read-only-storage"],[3,"read-only-storage"],
      [4,"read-only-storage"],[5,"storage"],[6,"storage"],...[7,8,9,10].map(binding => [binding,"read-only-storage"])]);
    const packetSettings = uniform(new Uint32Array([16384, 256, 65535, 7, capacity.indexWord, capacity.primitiveWord, 0, 0]));
    const packetGroup = bind(packetLayout, [packetSettings, source, packetResident, storage(packetInstances), materialBuffer,
      payload, packetControl, packetBank, packetBank, packetBank, packetBank]);
    const entries = ["prepare_packet_dispatch", "count_packet_bins", "prefix_packet_bins", "emit_indexed_packet", "finalize_packet"];
    const packetPipelines = {};
    const basePacket = adaptFrameInstanceAbi(baseline.packetNative);
    const packetVariants = { baseline: basePacket, histogram: histogram(basePacket),
      packed: packedTriangles(basePacket), production: viewGeometryPacketWgsl(4, false) };
    for (const [name, code] of Object.entries(packetVariants)) {
      packetPipelines[name] = [];
      for (const [stage, entry] of entries.entries()) {
        const layouts = name === "production" && stage === 0 ? [packetLayout, dispatchLayout] : [packetLayout];
        packetPipelines[name].push((await compute(code, [entry], layouts))[0]);
      }
    }
    const controlRead = make(packetControl.size, GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST);
    const packetResults = [];
    for (const bins of [1, 2, 16, 64, 128]) {
      for (let material = 0; material < 256; material++) materials[material * 4 + 1] = material % bins;
      device.queue.writeBuffer(materialBuffer, 0, materials);
      const encode = (encoder, name, timestampWrites, isolated = -1) => {
        encoder.clearBuffer(packetControl);
        for (let stage = 0; stage < entries.length; stage++) {
          const timing = timestampWrites && (isolated === stage || (isolated < 0 && (stage === 0 || stage === entries.length - 1))) ? {
            querySet: timestampWrites.querySet,
            ...(isolated === stage || stage === 0 ? { beginningOfPassWriteIndex: timestampWrites.beginningOfPassWriteIndex } : {}),
            ...(isolated === stage || stage === entries.length - 1 ? { endOfPassWriteIndex: timestampWrites.endOfPassWriteIndex } : {})
          } : undefined;
          const pass = encoder.beginComputePass({ timestampWrites: timing });
          pass.setPipeline(packetPipelines[name][stage]); pass.setBindGroup(0, packetGroup);
          if (name === "production" && stage === 0) pass.setBindGroup(1, argsGroup);
          pass.dispatchWorkgroups(stage === 1 ? Math.ceil(count / 64) : stage === 3 ? count : 1); pass.end();
        }
      };
      for (const name of Object.keys(packetVariants)) {
        const encoder = device.createCommandEncoder(); encode(encoder, name);
        encoder.copyBufferToBuffer(packetControl, 0, controlRead, 0, packetControl.size);
        device.queue.submit([encoder.finish()]); await controlRead.mapAsync(GPUMapMode.READ);
        const actual = new Uint32Array(controlRead.getMappedRange());
        assert.equal(actual[0], 0); assert.equal(actual[3], count * 128);
        for (let bin = 0; bin < 256; bin++) {
          let expected = 0;
          for (let ref = 0; ref < count; ref++) if ((ref % 256) % bins * 2 === bin) expected += 128;
          assert.equal(actual[16 + bin * 12 + 1], expected);
          assert.equal(actual[16 + bin * 12 + 6], expected * 3);
        }
        controlRead.unmap();
      }
      packetResults.push({ bins, refs: count,
        chain: await measure(Object.keys(packetVariants), encode),
        count: await measure(Object.keys(packetVariants), (encoder, name, timestamp) => encode(encoder, name, timestamp, 1)),
        emit: await measure(Object.keys(packetVariants), (encoder, name, timestamp) => encode(encoder, name, timestamp, 3)) });
    }
    return { passed: true, selection: selectionResults, wave: waveResults, packet: packetResults };
  } finally {
    await device.queue.onSubmittedWorkDone();
    for (const resource of owned) resource.destroy();
  }
}
