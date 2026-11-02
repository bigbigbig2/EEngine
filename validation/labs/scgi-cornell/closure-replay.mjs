// Frozen production inputs only. Alternate kernels never enter a Renderer frame.
import { ScgiSupport as FrozenSupport } from "/@fs/__ROOT__/engine/src/render/gi/ScgiSupport.ts";
import { ScgiFilter as FrozenFilter } from "/@fs/__ROOT__/engine/src/render/gi/ScgiFilter.ts";
import { ScgiAnchors as FrozenAnchors } from "/@fs/__ROOT__/engine/src/render/gi/ScgiAnchors.ts";
import { scgiFilterWgsl as frozenFilterCode } from "/@fs/__ROOT__/engine/src/shaders/scgi_filter.ts";
import { scgiEstimatorWgsl as frozenEstimatorCode } from "/@fs/__ROOT__/engine/src/shaders/scgi_estimator.ts";
import { scgiWorldSeedWgsl as frozenSeedCode } from "/@fs/__ROOT__/engine/src/shaders/scgi_anchor.ts";

window.__scgiClosureReplay = async () => {
  const device = renderer.device,
    resources = [],
    captures = [];
  if (!device.features.has("timestamp-query")) throw Error("Frozen closure requires hardware timestamps");
  const create = (size, usage = GPUBufferUsage.STORAGE) => {
    const buffer = device.createBuffer({
      size,
      usage: usage | GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST
    });
    resources.push(buffer);
    return buffer;
  };
  const download = async (source) => {
    const read = device.createBuffer({
      size: source.size,
      usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST
    });
    try {
      const encoder = device.createCommandEncoder();
      encoder.copyBufferToBuffer(source, 0, read, 0, read.size);
      device.queue.submit([encoder.finish()]);
      await read.mapAsync(GPUMapMode.READ);
      const result = new Uint32Array(read.getMappedRange()).slice();
      read.unmap();
      return result;
    } finally {
      read.destroy();
    }
  };
  const freezeEntries = (command, entries, uniforms) =>
    entries.map((entry) => {
      if (!entry.resource.buffer || !(entry.resource.buffer.usage & GPUBufferUsage.COPY_SRC)) return entry;
      const resource = entry.resource,
        offset = resource.offset ?? 0;
      const buffer = create(
        resource.size ?? resource.buffer.size - offset,
        uniforms.includes(entry.binding) ? GPUBufferUsage.UNIFORM : GPUBufferUsage.STORAGE
      );
      command.copyBufferToBuffer(resource.buffer, offset, buffer, 0, buffer.size);
      return { binding: entry.binding, resource: { buffer } };
    });
  const wrap = (prototype, method, descriptor) => {
    const original = prototype[method];
    prototype[method] = function (transaction, ...args) {
      const owner = this,
        command = transaction.command,
        encoder = command.gpu_encoder;
      const begin = encoder.beginComputePass.bind(encoder);
      const group = device.createBindGroup.bind(device);
      let lastEntries;
      if (method === "encode" && owner instanceof FrozenFilter) owner.bindingCache.length = 0;
      device.createBindGroup = (options) => {
        if (
          options.layout === owner.layout ||
          options.label === "SCGI/seed/segments" ||
          (method === "encodeSeeds" && options.entries.length === 4)
        )
          lastEntries = options.entries;
        return group(options);
      };
      encoder.beginComputePass = (options) => {
        const stage = descriptor(options?.label);
        if (stage && !captures.some((c) => c.stage === stage)) {
          let entries = lastEntries;
          const plan = owner.plan;
          if (stage === "transport") {
            entries = [
              transaction.publication.world.buffer,
              transaction.publication.privateScratch.buffer,
              transaction.publication.previousNumeric?.buffer ?? owner.defaults,
              owner.buffer,
              owner.batch,
              owner.hits,
              owner.lightBuffer,
              owner.input.scene.sourceInstances.sourceSnapshot,
              owner.input.scene.receiverSnapshot.buffer,
              owner.input.scene.materialPublication.data,
              transaction.publication.supportIndex.buffer
            ].map((buffer, i) => ({ binding: i === 10 ? 15 : i, resource: { buffer } }));
            entries.push(
              { binding: 10, resource: { buffer: owner.settingsBuffer } },
              { binding: 11, resource: { buffer: owner.physicalParameters } },
              { binding: 12, resource: owner.environmentView },
              { binding: 13, resource: owner.transmittanceView },
              { binding: 14, resource: owner.sampler }
            );
          }
          if (!entries) throw Error("Frozen production bindings are missing: " + stage);
          captures.push({
            stage,
            plan,
            owner,
            entries: freezeEntries(
              command,
              entries,
              stage === "transport" ? [10, 11] : stage === "seed" ? [] : [2]
            ),
            layout:
              stage === "seed"
                ? device.createBindGroupLayout({
                    entries: [0, 1, 2, 3].map((binding) => ({
                      binding,
                      visibility: GPUShaderStage.COMPUTE,
                      buffer: { type: binding === 0 ? "storage" : "read-only-storage" }
                    }))
                  })
                : owner.layout,
            code:
              stage === "transport"
                ? frozenEstimatorCode(plan, owner.arena, owner.profile)
                : stage === "seed"
                  ? frozenSeedCode(plan)
                  : frozenFilterCode(plan),
            entry: stage === "transport" ? "hemisphere_hits" : stage === "seed" ? "main" : stage,
            count:
              stage === "transport"
                ? owner.profile.batchRays
                : stage === "lookup"
                  ? plan.halfPixels
                  : plan.profile.patches,
            indexBinding: stage === "transport" ? 15 : stage === "seed" ? 3 : 8
          });
        }
        return begin(options);
      };
      try {
        return original.call(owner, transaction, ...args);
      } finally {
        encoder.beginComputePass = begin;
        device.createBindGroup = group;
      }
    };
    return () => {
      prototype[method] = original;
    };
  };
  const restores = [
    wrap(DiagnosticEstimator.prototype, "encode", (label) =>
      label === "SCGI/estimator/hemisphere_hits" ? "transport" : null
    ),
    wrap(FrozenFilter.prototype, "encode", (label) =>
      label === "SCGI/filter/spatial" ? "spatial" : label === "SCGI/filter/lookup" ? "lookup" : null
    ),
    wrap(FrozenAnchors.prototype, "encodeSeeds", (label) =>
      label === "SCGI/new-patch-world-seed" ? "seed" : null
    )
  ];
  try {
    await frames(1);
    for (const restore of restores) restore();
    await device.queue.onSubmittedWorkDone();
    if (captures.length !== 4)
      throw Error("All four influence consumers must be captured, got " + captures.map((c) => c.stage));
    const result = {
      scope:
        "Frozen real producer + every influence consumer, current and explicitly open-visibility quality candidate; independent stage inputs, so summed index builds are conservative, not a whole-frame timing",
      stages: []
    };
    for (const capture of captures) {
      const { plan, entries, stage } = capture;
      const world = entries.find((e) => e.binding === 0).resource.buffer;
      const builder = await FrozenSupport.create(device, plan);
      const index = create(plan.support.bytes);
      const restoreBuffers = entries
        .filter(
          (e) =>
            e.resource.buffer &&
            e.resource.buffer.usage & GPUBufferUsage.COPY_SRC &&
            (stage === "seed" ? [0] : stage === "transport" ? [0, 1, 3] : [0, 1, 3, 5, 6]).includes(e.binding)
        )
        .map((e) => ({ buffer: e.resource.buffer, saved: create(e.resource.buffer.size) }));
      let encoder = device.createCommandEncoder();
      for (const item of restoreBuffers)
        encoder.copyBufferToBuffer(item.buffer, 0, item.saved, 0, item.saved.size);
      device.queue.submit([encoder.finish()]);
      const variants = [];
      for (const [name, open, radius] of [
        ["current", false, 2],
        ["open-visibility", true, 2],
        ...(stage === "spatial" ? [["radius-one", false, 1]] : [])
      ]) {
        const code = open
          ? capture.code.replace(
              /return scgi_moment_weight\(moments, distance \/ \(scale \* 2\.0\)\);/,
              "return 1.0;"
            )
          : capture.code;
        if (open && code === capture.code) throw Error("Occlusion candidate did not replace its exact test");
        const pipeline = await device.createComputePipelineAsync({
          layout: device.createPipelineLayout({ bindGroupLayouts: [capture.layout] }),
          compute: { module: device.createShaderModule({ code }), entryPoint: capture.entry }
        });
        let variantEntries = entries;
        if (name === "radius-one") {
          const parameter = await download(entries.find((e) => e.binding === 2).resource.buffer);
          new Float32Array(parameter.buffer)[12] = radius;
          const buffer = create(parameter.byteLength, GPUBufferUsage.UNIFORM);
          device.queue.writeBuffer(buffer, 0, parameter);
          variantEntries = entries.map((e) => (e.binding === 2 ? { binding: 2, resource: { buffer } } : e));
        }
        variants.push({
          name,
          pipeline,
          samples: [],
          group: device.createBindGroup({
            layout: capture.layout,
            entries: variantEntries.map((e) =>
              e.binding === capture.indexBinding
                ? {
                    binding: e.binding,
                    resource: {
                      buffer: index,
                      ...(stage === "spatial" || stage === "lookup"
                        ? { size: plan.support.ranges.filterSettings.offset }
                        : {})
                    }
                  }
                : e
            )
          })
        });
      }
      const savedWorld = restoreBuffers.find((item) => item.buffer === world).saved;
      const originalWorld = await download(savedWorld);
      for (const liveFraction of [0, 0.5, 1]) {
        const words = originalWorld.slice();
        const state = plan.world.ranges.cacheState.offset / 4;
        for (let slot = 0; slot < plan.profile.patches; slot++) {
          if (liveFraction === 0 || (liveFraction === 0.5 && slot % 2 === 0)) words[state + slot * 4 + 3] = 0;
        }
        device.queue.writeBuffer(savedWorld, 0, words);
        for (const variant of variants) variant.samples = [];
        for (let iteration = 0; iteration < 12; iteration++)
          for (const variant of iteration % 2 ? [...variants].reverse() : variants) {
            encoder = device.createCommandEncoder();
            for (const item of restoreBuffers)
              encoder.copyBufferToBuffer(item.saved, 0, item.buffer, 0, item.saved.size);
            const query = device.createQuerySet({ type: "timestamp", count: 2 });
            const resolve = create(16, GPUBufferUsage.QUERY_RESOLVE);
            const read = device.createBuffer({
              size: 16,
              usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST
            });
            encoder
              .beginComputePass({ timestampWrites: { querySet: query, beginningOfPassWriteIndex: 0 } })
              .end();
            builder.encode({
              state: "encoded",
              workset: { plan },
              publication: { world: { buffer: world }, supportIndex: { buffer: index } },
              command: {
                device,
                gpu_encoder: encoder,
                clearBuffer: (...args) => encoder.clearBuffer(...args)
              }
            });
            const pass = encoder.beginComputePass();
            pass.setPipeline(variant.pipeline);
            pass.setBindGroup(0, variant.group);
            pass.dispatchWorkgroups(Math.ceil(capture.count / 64));
            pass.end();
            encoder.beginComputePass({ timestampWrites: { querySet: query, endOfPassWriteIndex: 1 } }).end();
            encoder.resolveQuerySet(query, 0, 2, resolve, 0);
            encoder.copyBufferToBuffer(resolve, 0, read, 0, 16);
            device.queue.submit([encoder.finish()]);
            await read.mapAsync(GPUMapMode.READ);
            const times = new BigUint64Array(read.getMappedRange());
            variant.samples.push(Number(times[1] - times[0]) / 1e6);
            read.unmap();
            read.destroy();
            query.destroy();
            if (liveFraction === 1 && stage === "spatial" && iteration === 0) {
              const scratch = await download(entries.find((e) => e.binding === 1).resource.buffer);
              const sf = new Float32Array(scratch.buffer),
                wf = new Float32Array(originalWorld.buffer);
              const candidates = [];
              for (let slot = 0; slot < plan.profile.patches; slot++) {
                const at = plan.world.ranges.patches.offset / 4 + slot * 76;
                if (
                  originalWorld[state + slot * 4 + 3] !== 0 &&
                  originalWorld[state + slot * 4 + 1] === 0 &&
                  originalWorld[at + 24] >= 16 &&
                  originalWorld[at + 68] === 0
                ) {
                  candidates.push({
                    slot,
                    lifetime: originalWorld[at + 23],
                    version: originalWorld[at + 31],
                    identity: [...originalWorld.slice(at + 8, at + 20)],
                    position: [...wf.slice(at, at + 3)],
                    normal: [...wf.slice(at + 4, at + 7)],
                    a0: [...wf.slice(at + 40, at + 52)],
                    a1: [
                      ...sf.slice(
                        plan.scratch.ranges.a1.offset / 4 + slot * 12,
                        plan.scratch.ranges.a1.offset / 4 + (slot + 1) * 12
                      )
                    ]
                  });
                }
              }
              const points = [];
              for (let instance = 0; instance < 7; instance++) {
                const rows = candidates.filter((p) => p.identity[2] === instance);
                for (let i = 0; i < Math.min(12, rows.length); i++)
                  points.push(rows[Math.floor((i * rows.length) / Math.min(12, rows.length))]);
              }
              variant.quality = points;
            }
          }
        const control = await download(index);
        if (control[2] !== 0) throw Error("Frozen complete influence producer faulted");
        result.stages.push({
          stage,
          liveFraction,
          inputScope:
            liveFraction === 1
              ? "all original frozen live surfels"
              : "synthetic removed-owner occupancy stress, not a quality equivalence comparison",
          memberships: [control[0], control[1]],
          variants: variants.map(({ name, samples, quality }) => ({
            name,
            samples,
            ...(liveFraction === 1 && quality ? { quality } : {})
          }))
        });
      }
    }
    return result;
  } finally {
    for (const restore of restores) restore();
    await device.queue.onSubmittedWorkDone();
    for (const buffer of resources) buffer.destroy();
  }
};
