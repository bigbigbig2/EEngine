import {
  VsmAllocatePagesPass,
  packVsmResidencyConstants
} from "../../.test-dist/render/vsm/VsmAllocatePagesPass.js";
import { VsmResources } from "../../.test-dist/render/vsm/VsmResources.js";
import { negotiateVsmCapabilities } from "../../.test-dist/render/vsm/VsmCapabilities.js";
import { FrameGraph } from "../../.test-dist/framegraph/FrameGraph.js";
import { VsmReceiverDemandPass } from "../../.test-dist/render/vsm/VsmReceiverDemandPass.js";
import { VsmResources as BaselineResources } from "./reference/vsm-pipeline/VsmResources.js";
import { negotiateVsmCapabilities as baselineCapabilities } from "./reference/vsm-pipeline/VsmCapabilities.js";

const check = (value, message) => {
  if (!value) throw new Error(message);
};
const percentile = (values, q) => [...values].sort((a, b) => a - b)[Math.ceil(values.length * q) - 1];
const summarize = (values) => ({
  p50Ms: percentile(values, 0.5),
  p95Ms: percentile(values, 0.95),
  samplesMs: values
});
const identity = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];

/** Frozen pre-change owner and current production owner, identical persistent
 * input bytes. Test-only baseline remains outside production. */
export async function runVsmAllocationPerformanceGpuOracle(device) {
  const { VsmAllocatePagesPass: BaselinePass } =
    await import("/engine/tests/oracle/reference/vsm-pipeline/VsmAllocatePagesPass.js");
  const { baselineRevision } = await import("/engine/tests/oracle/reference/vsm-pipeline/identity.mjs");
  const retained = [];
  const make = (size, usage) => {
    const b = device.createBuffer({ size, usage });
    retained.push(b);
    return b;
  };
  const inspect = async (source) => {
    const read = make(source.size, GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST);
    const encoder = device.createCommandEncoder();
    encoder.copyBufferToBuffer(source, 0, read, 0, source.size);
    device.queue.submit([encoder.finish()]);
    await read.mapAsync(GPUMapMode.READ);
    const result = new Uint8Array(read.getMappedRange().slice(0));
    read.unmap();
    return result;
  };
  const querySet = device.createQuerySet({ type: "timestamp", count: 2 });
  const resolve = make(16, GPUBufferUsage.QUERY_RESOLVE | GPUBufferUsage.COPY_SRC);
  const read = make(16, GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST);
  const timestamp = { querySet, beginningOfPassWriteIndex: 0, endOfPassWriteIndex: 1 };
  const rows = [];
  try {
    for (const atlasMiB of [16, 64]) {
      const current = VsmResources.create(
        device,
        negotiateVsmCapabilities(device, { atlasMiB, clipLevels: 16 })
      );
      const profile = current.capabilities;
      const words = Math.ceil(profile.virtualEntryCount / 32);
      const baseline = BaselineResources.create(
        device,
        baselineCapabilities(device, { atlasMiB, clipLevels: 16 })
      );
      const old = new BaselinePass(device),
        next = new VsmAllocatePagesPass(device);
      try {
        await old.preparePipelines();
        await next.preparePipelines();
        const frame = {
          lightView: identity,
          namespace: current.namespace,
          projectionEpoch: 7,
          clipOriginExtent: Array.from({ length: 16 }, (_, i) => {
            const extent = 128 * 2 ** i;
            return [-extent / 2, -extent / 2, extent, extent / 4096];
          }),
          settings: { dirtyPageBudget: 64 }
        };
        function graphFor(owner, pass) {
          const graph = new FrameGraph("VSM identical-input residency timing");
          const imported = (name, buffer) => graph.import_resource(name, { kind: "imported" }, buffer);
          pass.addToGraph(graph, {
            resources: owner,
            frame: { ...frame, namespace: current.namespace },
            generation: 7,
            frameSerial: 12,
            demand: imported("raw", owner.requestedPages),
            priority: imported("score", owner.getBuffer("receiverPriority")),
            contentVersion: imported("content", owner.contentVersion)
          });
          return graph.compile();
        }
        const graphs = [graphFor(baseline, old), graphFor(current, next)];
        const owners = [baseline, current];
        const fineCapacity = profile.residentSlots - profile.coarseReservedSlots;
        for (const workload of [
          "empty",
          "sparse-cold",
          "sparse-resident",
          "capacity-resident",
          "pressure-cold",
          "dirty-backlog"
        ]) {
          const count =
            workload === "empty"
              ? 0
              : workload.startsWith("sparse")
                ? 32
                : workload === "capacity-resident"
                  ? fineCapacity
                  : fineCapacity + 300;
          const raw = new Uint32Array(profile.requestedPagesBytes / 4),
            scores = new Uint32Array(profile.virtualEntryCount);
          const pages = [];
          for (let i = 0; i < count; i++) {
            const page = workload.startsWith("sparse") ? (i * 193) % 4096 : i;
            pages.push(page);
            raw[page >>> 5] |= 1 << (page & 31);
            scores[page] = i % 5 === 0 ? 1024 : 2;
          }
          if (count)
            for (let level = 0; level < 16; level++) {
              const page = level * 4112 + 4096;
              raw[page >>> 5] |= 1 << (page & 31);
            }
          const table = new Uint32Array(profile.virtualEntryCount * 12),
            metas = new Uint32Array(profile.residentSlots * 8);
          if (workload.endsWith("resident"))
            for (let i = 0; i < pages.length; i++) {
              const page = pages[i],
                slot = profile.coarseReservedSlots + i,
                x = page % 64,
                y = Math.floor(page / 64);
              table.set(
                [
                  slot % profile.atlasPagesPerAxis,
                  Math.floor(slot / profile.atlasPagesPerAxis),
                  0,
                  9,
                  7,
                  5,
                  1,
                  7,
                  (x >= 32 ? x - 64 : x) >>> 0,
                  (y >= 32 ? y - 64 : y) >>> 0,
                  current.namespace,
                  0
                ],
                page * 12
              );
              metas.set([page, 0, 11, 9, 7, slot, 1, 0], slot * 8);
            }
          if (workload === "dirty-backlog")
            for (let slot = 0; slot < profile.residentSlots; slot++) {
              const page = slot,
                x = page % 64,
                y = Math.floor(page / 64);
              const flags = 15;
              table.set(
                [
                  slot % profile.atlasPagesPerAxis,
                  Math.floor(slot / profile.atlasPagesPerAxis),
                  0,
                  flags,
                  7,
                  5,
                  1,
                  7,
                  (x >= 32 ? x - 64 : x) >>> 0,
                  (y >= 32 ? y - 64 : y) >>> 0,
                  current.namespace,
                  0
                ],
                page * 12
              );
              metas.set(
                [page, 0, 11, flags, 7, slot, 1, slot === profile.residentSlots - 1 ? 1 : 9],
                slot * 8
              );
            }
          const zeroCounters = new Uint32Array(64),
            zeroContent = new Uint32Array([0, 0, 7, current.namespace]);
          const descriptorState = new Uint32Array(current.getBuffer("descriptorMutations").size / 4);
          if (workload === "dirty-backlog")
            for (let slot = 0; slot < profile.residentSlots; slot++)
              descriptorState[4 + words + (slot >>> 5)] |= 1 << (slot & 31);
          function reset(owner) {
            device.queue.writeBuffer(owner.requestedPages, 0, raw);
            const activity = new Uint32Array(profile.demandWordsBytes / 4);
            for (let word = 0; word < raw.length; word++)
              if (raw[word]) activity[4 + (word >>> 5)] |= 1 << (word & 31);
            const activeList = [];
            for (let word = 0; word < raw.length; word++) if (raw[word]) activeList.push(word);
            activity.set([Math.ceil(activeList.length / 64), 1, 1, activeList.length]);
            activity.set(activeList, 4 + Math.ceil(raw.length / 32));
            if (owner === current) device.queue.writeBuffer(owner.getBuffer("demandWords"), 0, activity);
            device.queue.writeBuffer(owner.getBuffer("receiverPriority"), 0, scores);
            device.queue.writeBuffer(
              owner.getBuffer("descriptorMutations"),
              0,
              descriptorState.subarray(0, owner.getBuffer("descriptorMutations").size / 4)
            );
            device.queue.writeBuffer(owner.getBuffer("admittedPages"), 0, new Uint32Array(raw.length));
            device.queue.writeBuffer(owner.pageTable, 0, table);
            device.queue.writeBuffer(owner.metaTable, 0, metas);
            device.queue.writeBuffer(owner.overflowCounters, 0, zeroCounters);
            device.queue.writeBuffer(owner.contentVersion, 0, zeroContent);
          }
          async function run(index, timed) {
            const owner = owners[index];
            reset(owner);
            const encoder = device.createCommandEncoder();
            const command = {
              gpu_encoder: encoder,
              clearBuffer: (...args) => encoder.clearBuffer(...args),
              writeBuffer(buffer, offset, data, dataOffset, size) {
                device.queue.writeBuffer(buffer, offset, data, dataOffset, size);
              }
            };
            const original = encoder.beginComputePass.bind(encoder);
            encoder.beginComputePass = (descriptor) =>
              original(timed ? { ...descriptor, timestampWrites: timestamp } : descriptor);
            const { FrameGraphContext } = await import("../../.test-dist/framegraph/FrameGraph.js");
            graphs[index].execute(new FrameGraphContext({ device, encoder: command }), undefined);
            if (timed) {
              encoder.resolveQuerySet(querySet, 0, 2, resolve, 0);
              encoder.copyBufferToBuffer(resolve, 0, read, 0, 16);
            }
            device.queue.submit([encoder.finish()]);
            if (!timed) {
              await device.queue.onSubmittedWorkDone();
              return;
            }
            await read.mapAsync(GPUMapMode.READ);
            const ticks = new BigUint64Array(read.getMappedRange());
            const ms = Number(ticks[1] - ticks[0]) / 1e6;
            read.unmap();
            return ms;
          }
          await run(0, false);
          await run(1, false);
          for (const key of [
            "pageTable",
            "metaTable",
            "admittedPages",
            "allocation",
            "overflowCounters",
            "admissionStatistics"
          ]) {
            const a = await inspect(baseline.getBuffer(key)),
              b = await inspect(current.getBuffer(key));
            const length =
              key === "demand"
                ? 16 + new Uint32Array(b.buffer)[1] * 16
                : key === "allocation"
                  ? 16 + new Uint32Array(b.buffer)[1] * 32
                  : a.length;
            check(
              length <= b.length && a.subarray(0, length).every((v, i) => v === b[i]),
              `${atlasMiB}/${workload}/${key} differs from frozen production`
            );
          }
          const samples = [[], []];
          for (let cycle = 0; cycle < 8; cycle++)
            for (const index of [0, 1, 1, 0]) {
              const ms = await run(index, true);
              if (cycle >= 2) samples[index].push(ms);
            }
          const a = summarize(samples[0]),
            b = summarize(samples[1]);
          rows.push({
            atlasMiB,
            workload,
            rawFineCount: count,
            residentSlots: profile.residentSlots,
            baseline: a,
            current: b,
            speedup: a.p50Ms / b.p50Ms,
            baselineBytes: [...baseline.buffers.values()].reduce((s, b) => s + b.size, 0),
            currentBytes: [...current.buffers.values()].reduce((s, b) => s + b.size, 0)
          });
        }
        graphs.forEach((g) => g.destroy());
      } finally {
        old.destroy();
        next.destroy();
        baseline.destroy();
        current.destroy();
      }
    }
    return {
      baselineRevision,
      rows,
      scope:
        "same complete residency kernels and exact state; interleaved ABBA timestamps exclude reset uploads, not full Renderer FPS"
    };
  } finally {
    querySet.destroy();
    retained.forEach((b) => b.destroy());
  }
}

export async function runVsmDemandPerformanceGpuOracle(device, combined = false) {
  const { VsmReceiverDemandPass: BaselineReceiver } =
    await import("/engine/tests/oracle/reference/vsm-pipeline/VsmReceiverDemandPass.js");
  const { VsmAllocatePagesPass: BaselineAllocator } =
    await import("/engine/tests/oracle/reference/vsm-pipeline/VsmAllocatePagesPass.js");
  const retained = [];
  const make = (size, usage, bytes) => {
    const b = device.createBuffer({ size, usage, mappedAtCreation: !!bytes });
    if (bytes) {
      new Uint8Array(b.getMappedRange()).set(new Uint8Array(bytes.buffer));
      b.unmap();
    }
    retained.push(b);
    return b;
  };
  const profile = negotiateVsmCapabilities(device, { clipLevels: 16 });
  const owners = [
    BaselineResources.create(device, baselineCapabilities(device, { clipLevels: 16 })),
    VsmResources.create(device, profile)
  ];
  const allocators = [new BaselineAllocator(device), new VsmAllocatePagesPass(device)];
  const passes = [new BaselineReceiver(device), new VsmReceiverDemandPass(device)];
  const query = device.createQuerySet({ type: "timestamp", count: 2 });
  const resolve = make(16, GPUBufferUsage.QUERY_RESOLVE | GPUBufferUsage.COPY_SRC),
    read = make(16, GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST);
  const storage = GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST;
  const camera = new Float32Array(156),
    instance = new Uint32Array(44),
    work = new Uint32Array(14);
  instance[2] = 7 | (4 << 8);
  work.set([1, 1, 1, 1, 0, 7, 0, 0]);
  const cameraBuffer = make(624, GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST, camera),
    instances = make(176, storage, instance),
    workBuffer = make(56, storage, work),
    z = make(16, storage, new Float32Array([0, 1, 1, 1]));
  const depth = device.createTexture({
    size: [1920, 1080],
    format: "depth32float",
    usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING
  });
  const keys = device.createTexture({
    size: [1920, 1080],
    format: "r32uint",
    usage: GPUTextureUsage.COPY_DST | GPUTextureUsage.TEXTURE_BINDING
  });
  device.queue.writeTexture(
    { texture: keys },
    new Uint32Array(1920 * 1080),
    { bytesPerRow: 1920 * 4 },
    [1920, 1080]
  );
  const clear = device.createCommandEncoder();
  clear
    .beginRenderPass({
      colorAttachments: [],
      depthStencilAttachment: {
        view: depth.createView(),
        depthLoadOp: "clear",
        depthStoreOp: "store",
        depthClearValue: 0.5
      }
    })
    .end();
  device.queue.submit([clear.finish()]);
  const results = [];
  try {
    await Promise.all([...passes, ...allocators].map((p) => p.preparePipelines()));
    for (const spread of [0.1, 64, 8192]) {
      camera.fill(0);
      camera.set([spread, 0, 0, 0, 0, spread, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1], 112);
      device.queue.writeBuffer(cameraBuffer, 0, camera);
      const graphs = owners.map((owner, i) => {
        const graph = new FrameGraph("VSM full demand producer timing"),
          imp = (name, b) => graph.import_resource(name, { kind: "imported" }, b);
        const demand = passes[i].addToGraph(graph, {
          width: 1920,
          height: 1080,
          camera: imp("camera", cameraBuffer),
          instances: imp("instances", instances),
          meshletWork: imp("work", workBuffer),
          depthRange: imp("z", z),
          depth: imp("depth", depth),
          visibilityKey: imp("key", keys),
          resources: owner,
          generation: 7,
          frame: {
            lightView: identity,
            cameraPosition: [0, 0, 0],
            generation: 7,
            projectionEpoch: 7,
            namespace: owner.namespace,
            clipOriginExtent: Array.from({ length: 16 }, (_, l) => {
              const e = 64 * 2 ** l;
              return [-e / 2, -e / 2, e, e / 4096];
            }),
            settings: { filterMode: "stable-pcf", clipTransitionRatio: 0.16 }
          }
        });
        if (combined)
          allocators[i].addToGraph(graph, {
            demand: demand.demand,
            priority: demand.priority,
            resources: owner,
            generation: 7,
            frameSerial: 12,
            contentVersion: imp("content", owner.contentVersion),
            frame: {
              lightView: identity,
              cameraPosition: [0, 0, 0],
              generation: 7,
              projectionEpoch: 7,
              namespace: owners[0].namespace,
              clipOriginExtent: Array.from({ length: 16 }, (_, l) => {
                const e = 64 * 2 ** l;
                return [-e / 2, -e / 2, e, e / 4096];
              }),
              settings: { dirtyPageBudget: 64 }
            }
          });
        return graph.compile();
      });
      async function run(index, timed) {
        const encoder = device.createCommandEncoder();
        if (timed)
          encoder
            .beginComputePass({ timestampWrites: { querySet: query, beginningOfPassWriteIndex: 0 } })
            .end();
        const command = {
          gpu_encoder: encoder,
          clearBuffer: (...args) => encoder.clearBuffer(...args),
          copyBufferToBuffer: (...args) => encoder.copyBufferToBuffer(...args),
          writeBuffer: (b, o, data, offset, size) => device.queue.writeBuffer(b, o, data, offset, size)
        };
        const { FrameGraphContext } = await import("../../.test-dist/framegraph/FrameGraph.js");
        graphs[index].execute(new FrameGraphContext({ device, encoder: command }), undefined);
        if (timed) {
          encoder.beginComputePass({ timestampWrites: { querySet: query, endOfPassWriteIndex: 1 } }).end();
          encoder.resolveQuerySet(query, 0, 2, resolve, 0);
          encoder.copyBufferToBuffer(resolve, 0, read, 0, 16);
        }
        device.queue.submit([encoder.finish()]);
        if (!timed) {
          await device.queue.onSubmittedWorkDone();
          return;
        }
        await read.mapAsync(GPUMapMode.READ);
        const t = new BigUint64Array(read.getMappedRange());
        const ms = Number(t[1] - t[0]) / 1e6;
        read.unmap();
        return ms;
      }
      const samples = [[], []];
      for (let cycle = 0; cycle < 8; cycle++)
        for (const index of [0, 1, 1, 0]) {
          const ms = await run(index, true);
          if (cycle > 1) samples[index].push(ms);
        }
      const inspect = async (buffer) => {
        const b = make(buffer.size, GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST);
        const e = device.createCommandEncoder();
        e.copyBufferToBuffer(buffer, 0, b, 0, buffer.size);
        device.queue.submit([e.finish()]);
        await b.mapAsync(GPUMapMode.READ);
        const bytes = new Uint8Array(b.getMappedRange()).slice();
        b.unmap();
        return bytes;
      };
      let activeWords = 0;
      for (const key of combined
        ? [
            "requestedPages",
            "receiverPriority",
            "pageTable",
            "metaTable",
            "admittedPages",
            "allocation",
            "overflowCounters"
          ]
        : ["requestedPages", "receiverPriority"]) {
        const a = await inspect(owners[0].getBuffer(key)),
          b = await inspect(owners[1].getBuffer(key));
        check(
          a.every((v, i) => v === b[i]),
          "Demand producer mismatch " + spread + "/" + key
        );
        if (key === "requestedPages") activeWords = new Uint32Array(a.buffer).filter((v) => v !== 0).length;
      }
      results.push({ spread, activeWords, baseline: summarize(samples[0]), current: summarize(samples[1]) });
      graphs.forEach((g) => g.destroy());
    }
    return {
      width: 1920,
      height: 1080,
      results,
      scope: combined
        ? "Complete demand-reset/receiver/coarse plus residency command span, identical persistent outputs and inputs, ABBA"
        : "Complete reset/receiver/coarse GPU command span, exact raw bits and scores, same input ABBA"
    };
  } finally {
    await device.queue.onSubmittedWorkDone();
    [...passes, ...allocators].forEach((p) => p.destroy());
    owners.forEach((o) => o.destroy());
    retained.forEach((b) => b.destroy());
    query.destroy();
    depth.destroy();
    keys.destroy();
  }
}

export const runVsmPageChainPerformanceGpuOracle = (device) => runVsmDemandPerformanceGpuOracle(device, true);
