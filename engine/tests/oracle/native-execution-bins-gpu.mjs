import { NATIVE_MATERIAL_RECIPE_FEATURE as F } from "../../.test-dist/material/NativeMaterialRecipe.js";
import { NativeExecutionBins } from "../../.test-dist/render/surface/NativeExecutionBins.js";
import {
  GPU_FRAME_INSTANCE_STRIDE,
  GPU_FRAME_INSTANCE_OFFSETS
} from "../../.test-dist/gpu/GpuFrameInstanceAbi.js";
import {
  VIEW_GEOMETRY_CONTROL_BYTES,
  VIEW_CLUSTER_REF_BYTES
} from "../../.test-dist/gpu/ViewGeometryAbi.js";

const check = (value, message) => {
  if (!value) throw new Error(message);
};

/** Component oracle: actual Visibility/Work/frame-instance/native-directory ABI.
 * This verifies routing and indirect consumer ownership, not material shading.
 * No readback influences GPU commands; diagnostics are inspected after submit.
 */
export async function runNativeExecutionBinsGpuOracle(device) {
  const resources = [];
  const owners = [];
  const reports = [];
  const buffer = (data, usage) => {
    const resource = device.createBuffer({
      size: Math.max(4, data.byteLength),
      usage,
      mappedAtCreation: true
    });
    new Uint8Array(resource.getMappedRange()).set(
      new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
    );
    resource.unmap();
    resources.push(resource);
    return resource;
  };
  const read = async (encoder, source) => {
    const result = device.createBuffer({
      size: source.size,
      usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ
    });
    resources.push(result);
    encoder.copyBufferToBuffer(source, 0, result, 0, source.size);
    return result;
  };
  try {
    for (const fixture of [
      { name: "tail-multimaterial", width: 19, height: 13, binCount: 3, maxGroups: 4 },
      { name: "many-empty-bins", width: 37, height: 21, binCount: 513, maxGroups: 8 },
      { name: "uniform-high-count-2d", width: 128, height: 128, binCount: 2, maxGroups: 16, uniform: true },
      {
        name: "uniform-primitive",
        width: 16,
        height: 16,
        binCount: 2,
        maxGroups: 8,
        uniform: true,
        primitive: true
      },
      { name: "low-uniform-npot", width: 19, height: 13, binCount: 2, maxGroups: 4, uniform: true, primitive: true, low: true },
      { name: "low-mixed-primitive", width: 19, height: 13, binCount: 3, maxGroups: 4, low: true },
      { name: "low-stale-generation", width: 19, height: 13, binCount: 2, maxGroups: 4, uniform: true, primitive: true, low: true, stale: true },
      { name: "all-empty", width: 17, height: 9, binCount: 5, maxGroups: 8, empty: true },
      { name: "malformed-winners", width: 19, height: 13, binCount: 3, maxGroups: 4, malformed: true },
      { name: "stale-generation", width: 19, height: 13, binCount: 3, maxGroups: 4, stale: true }
    ]) {
      const { width, height, binCount } = fixture;
      const pixels = width * height;
      const generation = 7;
      // Program and resource sets are deliberately independent of material slots.
      const bins = Array.from({ length: binCount }, (_, bin) => ({
        lowRate: !!fixture.low,
        programIndex: bin % 3,
        bindingSet: Math.floor(bin / 3)
      }));
      const slots = binCount * 2;
      // The production completion binding is the control header followed by
      // the ref runtime array. WGSL requires room for at least one ref even
      // though pixel classification reads only the control header.
      const work = new Uint32Array((VIEW_GEOMETRY_CONTROL_BYTES + VIEW_CLUSTER_REF_BYTES) / 4);
      work[2] = generation;
      const instances = new Uint32Array(slots * GPU_FRAME_INSTANCE_STRIDE / 4);
      for (let slot = 0; slot < slots; slot++) {
        const at = slot * GPU_FRAME_INSTANCE_STRIDE / 4;
        instances[at + GPU_FRAME_INSTANCE_OFFSETS.generation / 4] = generation;
        instances[at + 1] = slot;
      }
      const directory = new Uint32Array(slots * 8);
      for (let slot = 0; slot < slots; slot++) {
        const bin = slot % binCount;
        directory.set([slot * 4, bins[bin].programIndex, bins[bin].bindingSet, bin], slot * 8);
        if (fixture.low) directory[slot * 8 + 7] = F.UniformMaterial | F.Unlit;
      }
      if (fixture.malformed) {
        directory[(slots - 2) * 8 + 3] = 0xffffffff;
        instances[(slots - 1) * GPU_FRAME_INSTANCE_STRIDE / 4 + 1] = slots + 3;
      }
      const keys = new Uint32Array(pixels * 2).fill(0xffffffff);
      const expected = new Int32Array(pixels).fill(-1);
      let expectedInvalid = 0;
      for (let at = 0; at < pixels; at++) {
        if (fixture.empty || (!fixture.uniform && at % 11 === 0)) {
          keys[at * 2] = 0xffffffff;
        } else {
          const slot = fixture.uniform ? 0 : (at * 7 + Math.floor(at / width)) % slots;
          keys[at * 2] = slot;
          keys[at * 2 + 1] = 1 | ((fixture.primitive ? 0 : at % 128) << 24);
          expected[at] = slot % binCount;
          if (fixture.malformed && at % 13 === 0) {
            keys[at * 2] = at % 2 ? 0xfffffffe : 0x80000000;
            expected[at] = -1;
            expectedInvalid++;
          } else if (fixture.stale || (fixture.malformed && slot >= slots - 2)) {
            expected[at] = -1;
            expectedInvalid++;
          }
        }
      }
      const lowOwned = new Uint8Array(pixels);
      let lowSamples = 0;
      if (fixture.low) {
        for (let y = 0; y + 1 < height; y += 2) {
          for (let x = 0; x + 1 < width; x += 2) {
            const quad = [y * width + x, y * width + x + 1, (y + 1) * width + x, (y + 1) * width + x + 1];
            const first = quad[0];
            if (expected[first] >= 0 && quad.every(pixel => expected[pixel] === expected[first] &&
              keys[pixel * 2] === keys[first * 2] && keys[pixel * 2 + 1] === keys[first * 2 + 1])) {
              quad.forEach(pixel => lowOwned[pixel] = 1);
              lowSamples++;
            }
          }
        }
      }
      const visibility = device.createTexture({
        size: [width, height],
        format: "rg32uint",
        usage: GPUTextureUsage.COPY_DST | GPUTextureUsage.TEXTURE_BINDING
      });
      resources.push(visibility);
      device.queue.writeTexture({ texture: visibility }, keys, { bytesPerRow: width * 8 }, [width, height]);
      const inputs = {
        visibility: visibility.createView(),
        meshletWork: buffer(work, GPUBufferUsage.STORAGE),
        frameInstances: buffer(instances, GPUBufferUsage.STORAGE),
        materialDirectory: buffer(
          new Uint32Array([4, slots, 4 + slots * 8, 0, ...directory]),
          GPUBufferUsage.STORAGE
        ),
        generation: fixture.stale ? generation + 1 : generation
      };
      const owner = new NativeExecutionBins(device, {
        width,
        height,
        bins,
        maxWorkgroupsPerDimension: fixture.maxGroups
      });
      owners.push(owner);
      await owner.ready;
      const bindings = owner.createBindings(inputs);
      const selected = bins.map((_, bin) =>
        buffer(new Uint32Array([bin, width, height, 0]), GPUBufferUsage.UNIFORM)
      );
      const written = buffer(
        new Uint32Array(pixels + 1),
        GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC
      );
      const membership = buffer(
        new Uint32Array(pixels),
        GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC
      );
      const module = device.createShaderModule({
        code: /* wgsl */ `
@group(0) @binding(0) var<storage, read> queue: array<u32>;
@group(0) @binding(1) var<storage, read_write> written: array<atomic<u32>>;
@group(0) @binding(2) var<storage, read_write> membership: array<u32>;
@group(0) @binding(3) var<uniform> selected: vec4u;
@compute @workgroup_size(64)
fn main(@builtin(workgroup_id) group: vec3u, @builtin(num_workgroups) groups: vec3u,
    @builtin(local_invocation_index) lane: u32) {
  let at = group.y * groups.x + group.x;
  let record = selected.x * 8u;
  if at >= queue[record + 1u] { return; }
  let address = queue[record] + at * 3u;
  let mask = queue[address + 1u + lane / 32u];
  if (mask & (1u << (lane % 32u))) == 0u { return; }
  let tile = queue[address] & 0x7fffffffu;
  let tiles_x = (selected.y + 7u) / 8u;
  let xy = vec2u((tile % tiles_x) * 8u + lane % 8u, (tile / tiles_x) * 8u + lane / 8u);
  if xy.x >= selected.y || xy.y >= selected.z { return; }
  let pixel = xy.y * selected.y + xy.x;
  atomicAdd(&written[selected.y * selected.z], 1u);
  atomicAdd(&written[pixel], 1u);
  membership[pixel] = selected.x + 1u;
}
@compute @workgroup_size(64)
fn low(@builtin(workgroup_id) group: vec3u, @builtin(num_workgroups) groups: vec3u,
  @builtin(local_invocation_index) lane: u32) {
  let at = (group.y * groups.x + group.x) * 4u + lane / 16u;
  let record = queue[selected.x * 8u + 7u];
  if (at >= queue[record + 1u]) { return; }
  let address = queue[record] + at * 2u;
  let quad = lane % 16u;
  if ((queue[address + 1u] & (1u << quad)) == 0u) { return; }
  let tile = queue[address];
  let tiles_x = (selected.y + 7u) / 8u;
  let first = vec2u((tile % tiles_x) * 8u + (quad % 4u) * 2u,
    (tile / tiles_x) * 8u + (quad / 4u) * 2u);
  atomicAdd(&written[selected.y * selected.z], 1u);
  for (var y = 0u; y < 2u; y++) {
    for (var x = 0u; x < 2u; x++) {
      let pixel = (first.y + y) * selected.y + first.x + x;
      atomicAdd(&written[pixel], 1u);
      membership[pixel] = selected.x + 1u;
    }
  }
}`
      });
      const pipeline = await device.createComputePipelineAsync({
        layout: "auto",
        compute: { module, entryPoint: "main" }
      });
      const lowPipeline = fixture.low ? await device.createComputePipelineAsync({
        layout: "auto",
        compute: { module, entryPoint: "low" }
      }) : null;
      const groups = bins.map((_, bin) =>
        device.createBindGroup({
          layout: pipeline.getBindGroupLayout(0),
          entries: [owner.queue, written, membership, selected[bin]].map((resource, binding) => ({
            binding,
            resource: { buffer: resource }
          }))
        })
      );
      const lowGroups = lowPipeline ? bins.map((_, bin) => device.createBindGroup({
        layout: lowPipeline.getBindGroupLayout(0),
        entries: [owner.queue, written, membership, selected[bin]].map((resource, binding) => ({
          binding, resource: { buffer: resource }
        }))
      })) : [];
      for (const replay of [0, 1]) {
        const encoder = device.createCommandEncoder();
        encoder.clearBuffer(written);
        encoder.clearBuffer(membership);
        owner.encode(encoder, bindings);
        const pass = encoder.beginComputePass();
        pass.setPipeline(pipeline);
        for (let bin = 0; bin < binCount; bin++) {
          pass.setBindGroup(0, groups[bin]);
          pass.dispatchWorkgroupsIndirect(owner.queue, owner.indirectOffset(bin));
        }
        pass.end();
        if (lowPipeline) {
          const lowPass = encoder.beginComputePass();
          lowPass.setPipeline(lowPipeline);
          for (let bin = 0; bin < binCount; bin++) {
            lowPass.setBindGroup(0, lowGroups[bin]);
            lowPass.dispatchWorkgroupsIndirect(owner.queue, owner.indirectOffset(bin, 0, true));
          }
          lowPass.end();
        }
        const readbacks = await Promise.all(
          [written, membership, owner.queue, owner.scratch].map((source) => read(encoder, source))
        );
        device.queue.submit([encoder.finish()]);
        const values = [];
        for (const readback of readbacks) {
          await readback.mapAsync(GPUMapMode.READ);
          values.push(new Uint32Array(readback.getMappedRange()).slice());
          readback.unmap();
        }
        const [writers, actual, queue, scratch] = values;
        check(
          scratch[0] === expectedInvalid && scratch[1] === 0,
          `${fixture.name} classification/capacity invariant failure: ${scratch[0]}/${scratch[1]} expected ${expectedInvalid}/0`
        );
        const expectedSamples = expected.reduce((sum, bin, pixel) => sum + Number(bin >= 0 && !lowOwned[pixel]), 0) + lowSamples;
        check(writers[pixels] === expectedSamples, `${fixture.name} actual samples ${writers[pixels]} != ${expectedSamples}`);
        const counts = new Uint32Array(binCount);
        for (let at = 0; at < pixels; at++) {
          const valid = expected[at] >= 0;
          check(
            writers[at] === (valid ? 1 : 0),
            `${fixture.name} replay ${replay}: pixel ${at} has ${writers[at]} writers`
          );
          check(actual[at] === expected[at] + 1, `${fixture.name} replay ${replay}: wrong bin for ${at}`);
          if (valid) counts[expected[at]]++;
        }
        const tilesX = Math.ceil(width / 8);
        const tileCapacity = tilesX * Math.ceil(height / 8);
        const expectedTiles = Array.from({ length: binCount }, () => new Set());
        for (let at = 0; at < pixels; at++) {
          if (expected[at] >= 0 && !lowOwned[at])
            expectedTiles[expected[at]].add(
              Math.floor((at % width) / 8) + Math.floor(Math.floor(at / width) / 8) * tilesX
            );
        }
        for (let bin = 0; bin < binCount; bin++) {
          const base = owner.plan.metadataWords + bin * tileCapacity * 3;
          check(queue[bin * 8] === base, `${fixture.name} incorrect tile bank at bin ${bin}`);
          check(
            queue[bin * 8 + 1] === expectedTiles[bin].size,
            `${fixture.name} incorrect tile count at bin ${bin}`
          );
          const seen = new Set();
          for (let at = 0; at < queue[bin * 8 + 1]; at++) {
            const packed = queue[base + at * 3];
            const tile = packed & 0x7fffffff;
            check(
              expectedTiles[bin].has(tile) && !seen.has(tile),
              `${fixture.name} duplicate or unexpected tile`
            );
            seen.add(tile);
            let primitive;
            let uniformPrimitive = true;
            for (let lane = 0; lane < 64; lane++) {
              const active = (queue[base + at * 3 + 1 + Math.floor(lane / 32)] >>> (lane % 32)) & 1;
              const x = (tile % tilesX) * 8 + (lane % 8);
              const y = Math.floor(tile / tilesX) * 8 + Math.floor(lane / 8);
              const valid = x < width && y < height && expected[y * width + x] === bin && !lowOwned[y * width + x];
              check(active === Number(valid), `${fixture.name} wrong exact tile mask`);
              if (valid) {
                const pixel = y * width + x;
                const key = [keys[pixel * 2], keys[pixel * 2 + 1]];
                primitive ??= key;
                uniformPrimitive &&= key[0] === primitive[0] && key[1] === primitive[1];
              }
            }
            // Broadcast is scoped to this bin's exact coverage mask. A partial
            // tile can still contain one primitive on every active lane.
            check(
              Boolean(packed >>> 31) === uniformPrimitive,
              `${fixture.name} incorrect two-word primitive broadcast flag`
            );
          }
        }
        if (fixture.uniform && !fixture.primitive)
          check(queue[3] > 1, "High-count fixture did not exercise 2D indirect dispatch");
        if (fixture.low) {
          const lowTiles = queue[binCount * 8 + 1];
          check(queue[binCount * 8 + 2] === Math.min(Math.ceil(lowTiles / 4), fixture.maxGroups), "Low groups must pack four tiles");
          if (fixture.uniform && !fixture.stale) check(lowSamples > 0 && lowTiles > 0, "Low fixture must reduce actual work");
        }
        if (fixture.primitive && !fixture.low) check(scratch[3] === tileCapacity, "Uniform primitive classification missing");
      }
      reports.push({
        name: fixture.name,
        pixels,
        bins: binCount,
        lowSamples,
        materialSamples: expected.reduce((sum, bin, pixel) => sum + Number(bin >= 0 && !lowOwned[pixel]), 0) + lowSamples,
        dispatches: owner.plan.dispatches,
        queueBytes: owner.plan.queueBytes,
        scratchBytes: owner.plan.scratchBytes,
        checked:
          "winner/material routing, exact membership, one writer, background, exact tile masks, uniform primitive flags, empty bins, indirect, replay"
      });
      await owner.retire(device.queue.onSubmittedWorkDone());
    }
    return {
      status: "passed",
      scope: "tile execution-bins component, no performance claim",
      reports
    };
  } finally {
    for (const owner of owners) owner.destroy();
    for (const resource of resources) resource.destroy();
  }
}
