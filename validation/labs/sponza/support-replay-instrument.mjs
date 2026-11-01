// Isolated diagnostic candidates; no runtime backend switch or fallback.
import { ScgiEstimator as SupportEstimator } from "/@fs/__ROOT__/engine/src/render/gi/ScgiEstimator.ts";
import { scgiEstimatorWgsl as supportEstimatorCode } from "/@fs/__ROOT__/engine/src/shaders/scgi_estimator.ts";
import { ScgiFilter as SupportFilter } from "/@fs/__ROOT__/engine/src/render/gi/ScgiFilter.ts";
import { scgiSupportOccupancyWgsl } from "/@fs/__ROOT__/engine/src/shaders/scgi_support.ts";
import { scgiFilterWgsl as supportFilterCode } from "/@fs/__ROOT__/engine/src/shaders/scgi_filter.ts";

window.sponzaSupportReplay = async (options = {}) => {
  const device = renderer.device,
    resources = [],
    frozen = {};
  const create = (size, usage = GPUBufferUsage.STORAGE) => {
    const buffer = device.createBuffer({
      size,
      usage:
        usage & GPUBufferUsage.MAP_READ
          ? usage | GPUBufferUsage.COPY_DST
          : usage | GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST
    });
    resources.push(buffer);
    return buffer;
  };
  const originalEstimator = SupportEstimator.prototype.encode;
  SupportEstimator.prototype.encode = function (transaction, ...args) {
    const owner = this,
      command = transaction.command,
      encoder = command.gpu_encoder,
      begin = encoder.beginComputePass.bind(encoder);
    encoder.beginComputePass = (descriptor) => {
      if (descriptor?.label === "SCGI/estimator/hemisphere_hits" && !frozen.transport) {
        const buffers = [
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
          owner.settingsBuffer,
          owner.physicalParameters,
          transaction.publication.supportOccupancy.buffer
        ];
        const entries = buffers.map((buffer, index) => {
          if (!(buffer.usage & GPUBufferUsage.COPY_SRC)) {
            return { binding: index === 12 ? 15 : index, resource: { buffer } };
          }
          const copy = create(
            buffer.size,
            [10, 11].includes(index) ? GPUBufferUsage.UNIFORM : GPUBufferUsage.STORAGE
          );
          command.copyBufferToBuffer(buffer, 0, copy, 0, copy.size);
          return { binding: index === 12 ? 15 : index, resource: { buffer: copy } };
        });
        entries.push(
          { binding: 12, resource: owner.environmentView },
          { binding: 13, resource: owner.transmittanceView },
          { binding: 14, resource: owner.sampler }
        );
        frozen.transport = { owner, entries, plan: owner.plan, arena: owner.arena, profile: owner.profile };
      }
      return begin(descriptor);
    };
    try {
      return originalEstimator.call(this, transaction, ...args);
    } finally {
      encoder.beginComputePass = begin;
    }
  };
  const original = SupportFilter.prototype.encode;
  let plan;
  SupportFilter.prototype.encode = function (transaction, settings) {
    plan = this.plan;
    this.bindingCache.length = 0;
    const command = transaction.command,
      encoder = command.gpu_encoder;
    const createGroup = device.createBindGroup.bind(device),
      begin = encoder.beginComputePass.bind(encoder);
    let bindings;
    const captureBindings = (entries) =>
      entries.map((entry) => {
        const resource = entry.resource,
          offset = resource.offset ?? 0;
        const buffer = create(
          resource.size ?? resource.buffer.size - offset,
          entry.binding === 2 ? GPUBufferUsage.UNIFORM : GPUBufferUsage.STORAGE
        );
        command.copyBufferToBuffer(resource.buffer, offset, buffer, 0, buffer.size);
        return { binding: entry.binding, resource: { buffer } };
      });
    device.createBindGroup = (descriptor) => {
      if (descriptor.layout === this.layout) {
        bindings = descriptor.entries;
      }
      return createGroup(descriptor);
    };
    encoder.beginComputePass = (descriptor) => {
      const stage =
        descriptor?.label === "SCGI/filter/spatial"
          ? "spatial"
          : descriptor?.label === "SCGI/filter/lookup"
            ? "lookup"
            : null;
      if (stage && !frozen[stage]) {
        frozen[stage] = captureBindings(bindings);
      }
      return begin(descriptor);
    };
    try {
      return original.call(this, transaction, settings);
    } finally {
      device.createBindGroup = createGroup;
      encoder.beginComputePass = begin;
    }
  };
  try {
    await window.sponzaDemo.frames(1);
  } finally {
    SupportFilter.prototype.encode = original;
    SupportEstimator.prototype.encode = originalEstimator;
  }
  if (!frozen.lookup || !frozen.spatial) {
    throw new Error("Missing complete frozen filter stages");
  }
  await device.queue.onSubmittedWorkDone();
  const download = async (buffer) => {
    const read = create(buffer.size, GPUBufferUsage.MAP_READ);
    const encoder = device.createCommandEncoder();
    encoder.copyBufferToBuffer(buffer, 0, read, 0, buffer.size);
    device.queue.submit([encoder.finish()]);
    await read.mapAsync(GPUMapMode.READ);
    const words = new Uint32Array(read.getMappedRange()).slice();
    read.unmap();
    read.destroy();
    return words;
  };
  const K = plan.profile.patches,
    cells = plan.cells / 16;
  const patch = plan.world.ranges.patches.offset / 4,
    cache = plan.world.ranges.cacheState.offset / 4;
  const map = plan.world.ranges.map.offset / 4,
    mask = K * 24;
  const code = supportFilterCode(plan)
    .replace("@group(0) @binding(8) var<storage, read> support_occupancy: array<u32>;", "")
    .replace("    if (support_occupancy[cell / 16u] == 0u) { continue; }", "");
  const helper = `
@group(0) @binding(8) var<storage, read> support: array<u32>;
fn support_f(slot: u32, word: u32) -> f32 { return bitcast<f32>(support[slot * 24u + word]); }
fn support_v(slot: u32, word: u32) -> vec3f {
 return bitcast<vec3f>(vec3u(support[slot * 24u + word], support[slot * 24u + word + 1u], support[slot * 24u + word + 2u]));
}
fn support_matches(slot: u32, identity: SupportIdentity) -> bool {
 let at = slot * 24u;
 return all(vec4u(support[at+8u],support[at+9u],support[at+10u],support[at+11u]) == identity.lineage) &&
 all(vec4u(support[at+12u],support[at+13u],support[at+14u],support[at+15u]) == identity.geometry) &&
 all(vec3u(support[at+17u],support[at+18u],support[at+19u]) == identity.material);
}
`;
  const producer = (hot, occupancy) => `
@group(0) @binding(0) var<storage, read> world: array<u32>;
@group(0) @binding(1) var<storage, read_write> support: array<u32>;
@compute @workgroup_size(64) fn main(@builtin(global_invocation_id) id: vec3u) {
 ${
   hot
     ? `if (id.x < ${K}u) {
 let source = ${patch}u + id.x * 76u; let at = id.x * 24u;
 for (var word = 0u; word < 20u; word++) { support[at + word] = world[source + word]; }
 support[at+20u]=world[source+23u]; support[at+21u]=world[source+31u];
 support[at+22u]=world[source+68u]; support[at+23u]=world[${cache}u+id.x*4u+3u];
 }`
     : ""
 }
 ${
   occupancy
     ? `if (id.x < ${cells}u) {
 var bits=0u;
 for(var bin=0u;bin<16u;bin++) {
 let entry=${map}u+(id.x*16u+bin)*2u; let slot=world[entry];
 if(slot<${K}u && world[${cache}u+slot*4u+3u]!=0u && world[${patch}u+slot*76u+23u]==world[entry+1u]) {bits|=1u<<bin;}
 }
 support[${mask}u+id.x]=bits;
 }`
     : ""
 }
}`;
  const transform = (hot, occupancy, source = code, cooperative = false, geometryFirst = false) => {
    let begin = source.indexOf("fn reconstruct_cascade(");
    let end = source.indexOf("@compute", begin);
    let body = source.slice(begin, end);
    if (hot) {
      body = body
        .replace("!live(slot)", `!(slot < K && support[slot*24u+23u]!=0u)`)
        .replaceAll("world[at + 23u]", "support[slot*24u+20u]")
        .replaceAll("supports(at, identity)", "support_matches(slot, identity)")
        .replaceAll("vec(at + 4u)", "support_v(slot, 4u)")
        .replaceAll("vec(at)", "support_v(slot, 0u)")
        .replaceAll("wf(at + 7u)", "support_f(slot, 7u)");
    }
    if (occupancy) {
      body = body.replace(
        "    // One representative",
        `    if (support[${mask}u + cell / 16u] == 0u) { continue; }
    // One representative`
      );
    }
    if (geometryFirst) {
      body = body
        .replace("!supports(at, identity) || dot", "dot")
        .replace(
          "      if (!spatial && (scratch[VALID + slot] & 1u) == 0u)",
          "      if (!supports(at, identity)) { continue; }\n      if (!spatial && (scratch[VALID + slot] & 1u) == 0u)"
        );
    }
    let result = source.slice(0, begin) + helper + body + source.slice(end);
    if (cooperative) {
      const cooperativeCode = `
var<workgroup> shared_map: array<vec2u, ${plan.profile.cascades * 27 * 16}>;
var<workgroup> shared_center: array<vec3i, ${plan.profile.cascades}>;
var<workgroup> shared_valid: array<u32, ${plan.profile.cascades}>;
fn cooperative_prepare(group: u32, lane: u32) {
 let first = group * 64u;
 for(var c=0u;c<${plan.profile.cascades}u;c++) {
  if(lane==0u) {
   let scale=wf(27u+c*4u);
   shared_valid[c]=0u;
   if(first<settings.segment_count && anchors[first].positionValid[3]==1.0 && scale>0.0) {
    let a=anchors[first];
    shared_center[c]=vec3i(floor(vec3f(a.positionValid[0],a.positionValid[1],a.positionValid[2])/scale));
    shared_valid[c]=1u;
   }
  }
 }
 workgroupBarrier();
 for(var linear=lane;linear<${plan.profile.cascades * 27 * 16}u;linear+=64u) {
  let c=linear/(27u*16u);let neighbor=(linear/16u)%27u;let bin=linear%16u;
  var value=vec2u(0xffffffffu,0u);
  if(shared_valid[c]!=0u) {
   let coordinate=shared_center[c]+vec3i(i32(neighbor%3u)-1,i32((neighbor/3u)%3u)-1,i32(neighbor/9u)-1);
   let origin=bitcast<vec3i>(vec3u(world[40u+c*4u],world[41u+c*4u],world[42u+c*4u]));
   let relative=coordinate-origin;
   if(all(relative>=vec3i(0)) && all(relative<vec3i(${plan.profile.resolution}))) {
    let xyz=((coordinate%vec3i(${plan.profile.resolution}))+vec3i(${plan.profile.resolution}))%vec3i(${plan.profile.resolution});
    let cell=(c*${plan.profile.resolution ** 3}u+u32((xyz.x*${plan.profile.resolution}+xyz.y)*${plan.profile.resolution}+xyz.z))*16u;
    let at=MAP+(cell+bin)*2u;value=vec2u(world[at],world[at+1u]);
   }
  }
  shared_map[linear]=value;
 }
 workgroupBarrier();
}
fn cooperative_entry(c:u32,coordinate:vec3i,bin:u32,at:u32)->vec2u {
 let relative=coordinate-shared_center[c]+vec3i(1);
 if(shared_valid[c]!=0u && all(relative>=vec3i(0)) && all(relative<vec3i(3))) {
  let neighbor=u32((relative.z*3+relative.y)*3+relative.x);
  return shared_map[(c*27u+neighbor)*16u+bin];
 }
 return vec2u(world[at],world[at+1u]);
}
`;
      result = result.replace("fn reconstruct_cascade(", cooperativeCode + "fn reconstruct_cascade(");
      result = result
        .replace(
          "      let slot = world[entry];",
          "      let pair = cooperative_entry(c, coord, scgi_support_bin(primary_bin, direction), entry);\n      let slot = pair.x;"
        )
        .replaceAll("world[entry + 1u]", "pair.y");
      result = result.replace(
        "fn lookup(@builtin(global_invocation_id) id: vec3u) {",
        "fn lookup(@builtin(global_invocation_id) id: vec3u, @builtin(local_invocation_index) lane: u32, @builtin(workgroup_id) group: vec3u) {\n  cooperative_prepare(group.x, lane);"
      );
    }
    return result;
  };
  const result = {
    scope: "Frozen real filter inputs, same ordered candidates/math; producer included; not renderer PERF",
    stages: []
  };
  try {
    const transport = frozen.transport;
    if (!transport) {
      throw new Error("Missing frozen transport");
    }
    {
      const { owner, entries, plan: transportPlan, profile, arena } = transport;
      const source = supportEstimatorCode(transportPlan, arena, profile);
      const original = source.replace("        if (support_occupancy[cell / 16u] == 0u) { continue; }", "");
      const variants = [];
      const layout = owner.layout,
        pipelineLayout = device.createPipelineLayout({ bindGroupLayouts: [layout] });
      for (const [name, code] of [
        ["original", original],
        ["production", source]
      ]) {
        const pipeline = await device.createComputePipelineAsync({
          layout: pipelineLayout,
          compute: { entryPoint: "hemisphere_hits", module: device.createShaderModule({ code }) }
        });
        variants.push({ name, pipeline, group: device.createBindGroup({ layout, entries }), samples: [] });
      }
      const reset = entries
        .filter((entry) => [0, 1, 3].includes(entry.binding))
        .map((entry) => ({ target: entry.resource.buffer, copy: create(entry.resource.buffer.size) }));
      let encoder = device.createCommandEncoder();
      for (const item of reset) encoder.copyBufferToBuffer(item.target, 0, item.copy, 0, item.copy.size);
      device.queue.submit([encoder.finish()]);
      await device.queue.onSubmittedWorkDone();
      const build = await device.createComputePipelineAsync({
        layout: "auto",
        compute: {
          entryPoint: "main",
          module: device.createShaderModule({ code: scgiSupportOccupancyWgsl(transportPlan) })
        }
      });
      const buildGroup = device.createBindGroup({
        layout: build.getBindGroupLayout(0),
        entries: [
          { binding: 0, resource: entries.find((entry) => entry.binding === 0).resource },
          { binding: 1, resource: entries.find((entry) => entry.binding === 15).resource }
        ]
      });
      let expected;
      for (let iteration = 0; iteration < 16; iteration++)
        for (const variant of iteration % 2 ? [...variants].reverse() : variants) {
          const query = device.createQuerySet({ type: "timestamp", count: 2 }),
            resolved = create(16, GPUBufferUsage.QUERY_RESOLVE),
            timing = create(16, GPUBufferUsage.MAP_READ);
          encoder = device.createCommandEncoder();
          for (const item of reset) encoder.copyBufferToBuffer(item.copy, 0, item.target, 0, item.copy.size);
          let pass = encoder.beginComputePass({
            timestampWrites: { querySet: query, beginningOfPassWriteIndex: 0 }
          });
          if (variant.name === "production") {
            pass.setPipeline(build);
            pass.setBindGroup(0, buildGroup);
            pass.dispatchWorkgroups(Math.ceil(transportPlan.cells / 1024));
          }
          pass.end();
          pass = encoder.beginComputePass({ timestampWrites: { querySet: query, endOfPassWriteIndex: 1 } });
          pass.setPipeline(variant.pipeline);
          pass.setBindGroup(0, variant.group);
          pass.dispatchWorkgroups(Math.ceil(profile.batchRays / 64));
          pass.end();
          encoder.resolveQuerySet(query, 0, 2, resolved, 0);
          encoder.copyBufferToBuffer(resolved, 0, timing, 0, 16);
          device.queue.submit([encoder.finish()]);
          await timing.mapAsync(GPUMapMode.READ);
          const ticks = new BigUint64Array(timing.getMappedRange());
          variant.samples.push(Number(ticks[1] - ticks[0]) / 1e6);
          timing.unmap();
          timing.destroy();
          resolved.destroy();
          query.destroy();
          const output = await download(entries.find((entry) => entry.binding === 3).resource.buffer);
          if (expected === undefined) {
            expected = output;
          } else {
            for (let i = 0; i < output.length; i++)
              if (output[i] !== expected[i]) throw new Error(`transport/${i} mismatch`);
          }
        }
      result.stages.push({
        stage: "hemisphere_hits",
        density: 1,
        exact: true,
        variants: variants.map(({ name, samples }) => ({ name, samples }))
      });
    }
    for (const density of options.fullMatrix ? [0, 0.5, 1, "full"] : [1]) {
      for (const stage of ["spatial", "lookup"]) {
        const stageResourceBegin = resources.length;
        const inputs = frozen[stage].filter((entry) => entry.binding !== 8),
          sourceWorld = inputs[0].resource.buffer;
        const worldBytes = await download(sourceWorld);
        const originalWorld = worldBytes.slice();
        if (density !== 1 && density !== "full") {
          for (let cell = 0; cell < cells; cell++) {
            if (density === 0 || cell % 2 === 0) {
              worldBytes.fill(0xffffffff, map + cell * 32, map + cell * 32 + 32);
            }
          }
          device.queue.writeBuffer(sourceWorld, 0, worldBytes);
        }
        if (density === "full") {
          // Worst-case logical occupancy, every map entry live/generation-matched.
          // Geometry/identity still reject independently; no candidate list is truncated.
          const live = [];
          for (let slot = 0; slot < K; slot++) {
            if (worldBytes[cache + slot * 4 + 3] !== 0) {
              live.push(slot);
            }
          }
          if (!live.length) {
            throw new Error("Full occupancy requires a live representative");
          }
          for (let cell = 0; cell < cells; cell++) {
            for (let bin = 0; bin < 16; bin++) {
              const slot = live[(cell * 16 + bin) % live.length],
                at = map + (cell * 16 + bin) * 2;
              worldBytes[at] = slot;
              worldBytes[at + 1] = worldBytes[patch + slot * 76 + 23];
            }
          }
          device.queue.writeBuffer(sourceWorld, 0, worldBytes);
        }
        let occupiedCells = 0;
        for (let cell = 0; cell < cells; cell++) {
          for (let bin = 0; bin < 16; bin++) {
            const at = map + (cell * 16 + bin) * 2,
              slot = worldBytes[at];
            if (
              slot < K &&
              worldBytes[cache + slot * 4 + 3] !== 0 &&
              worldBytes[patch + slot * 76 + 23] === worldBytes[at + 1]
            ) {
              occupiedCells++;
              break;
            }
          }
        }
        const variants = [];
        for (const [name, hot, occupancy] of [
          ["original", false, false],
          ["production", false, true],
          ["geometry-first", false, true],
          ["hot", true, false],
          ["occupancy", false, true],
          ["hot-occupancy", true, true],
          ...(stage === "lookup"
            ? [
                ["cooperative", false, false],
                ["cooperative-occupancy", false, true]
              ]
            : [])
        ]) {
          const support = create((mask + cells) * 4);
          // Explicit layout avoids auto-layout entry differences across variants/entry points.
          const layoutEntries = [0, 1, 2, 3, 4, 5, 6, 7, ...(name === "original" ? [] : [8])].map(
            (binding) => ({
              binding,
              visibility: GPUShaderStage.COMPUTE,
              buffer: {
                type:
                  binding === 2 ? "uniform" : [4, 7, 8].includes(binding) ? "read-only-storage" : "storage"
              }
            })
          );
          const layout = device.createBindGroupLayout({ entries: layoutEntries });
          const actual = await device.createComputePipelineAsync({
            layout: device.createPipelineLayout({ bindGroupLayouts: [layout] }),
            compute: {
              entryPoint: stage,
              module: device.createShaderModule({
                code:
                  name === "production"
                    ? supportFilterCode(plan)
                    : name === "original"
                      ? code
                      : transform(
                          hot,
                          occupancy,
                          code,
                          name.startsWith("cooperative"),
                          name === "geometry-first"
                        )
              })
            }
          });
          const group = device.createBindGroup({
            layout,
            entries: [
              ...inputs,
              ...(name === "original" ? [] : [{ binding: 8, resource: { buffer: support } }])
            ]
          });
          let build, buildGroup;
          if (hot || occupancy) {
            build = await device.createComputePipelineAsync({
              layout: "auto",
              compute: {
                entryPoint: "main",
                module: device.createShaderModule({
                  code: name === "production" ? scgiSupportOccupancyWgsl(plan) : producer(hot, occupancy)
                })
              }
            });
            buildGroup = device.createBindGroup({
              layout: build.getBindGroupLayout(0),
              entries: [sourceWorld, support].map((buffer, binding) => ({ binding, resource: { buffer } }))
            });
          }
          variants.push({ name, actual, group, build, buildGroup, samples: [], hot, occupancy });
        }
        // Untouched clone per run avoids touched/validity/A1 feedback and measures producer each time.
        const reset = inputs
          .filter((entry) => [0, 1, 3, 5].includes(entry.binding))
          .map((entry) => ({ target: entry.resource.buffer, copy: create(entry.resource.buffer.size) }));
        let encoder = device.createCommandEncoder();
        for (const item of reset) encoder.copyBufferToBuffer(item.target, 0, item.copy, 0, item.copy.size);
        device.queue.submit([encoder.finish()]);
        await device.queue.onSubmittedWorkDone();
        let expected;
        for (let iteration = 0; iteration < 10; iteration++) {
          const order = iteration % 2 ? [...variants].reverse() : variants;
          for (const variant of order) {
            const query = device.createQuerySet({ type: "timestamp", count: 2 });
            const resolved = create(16, GPUBufferUsage.QUERY_RESOLVE);
            const timing = create(16, GPUBufferUsage.MAP_READ);
            encoder = device.createCommandEncoder();
            for (const item of reset)
              encoder.copyBufferToBuffer(item.copy, 0, item.target, 0, item.copy.size);
            let pass = encoder.beginComputePass({
              timestampWrites: { querySet: query, beginningOfPassWriteIndex: 0 }
            });
            if (variant.build) {
              pass.setPipeline(variant.build);
              pass.setBindGroup(0, variant.buildGroup);
              pass.dispatchWorkgroups(
                Math.ceil(Math.max(variant.hot ? K : 0, variant.occupancy ? cells : 0) / 64)
              );
            }
            pass.end();
            pass = encoder.beginComputePass({ timestampWrites: { querySet: query, endOfPassWriteIndex: 1 } });
            pass.setPipeline(variant.actual);
            pass.setBindGroup(0, variant.group);
            pass.dispatchWorkgroups(Math.ceil((stage === "spatial" ? K : plan.halfPixels) / 64));
            pass.end();
            encoder.resolveQuerySet(query, 0, 2, resolved, 0);
            encoder.copyBufferToBuffer(resolved, 0, timing, 0, 16);
            device.queue.submit([encoder.finish()]);
            await timing.mapAsync(GPUMapMode.READ);
            const ticks = new BigUint64Array(timing.getMappedRange());
            variant.samples.push(Number(ticks[1] - ticks[0]) / 1e6);
            timing.unmap();
            query.destroy();
            timing.destroy();
            resolved.destroy();
            const outputs = await Promise.all(
              [0, 1, 3, 5].map((binding) => download(inputs[binding].resource.buffer))
            );
            const output = new Uint32Array(outputs.reduce((n, words) => n + words.length, 0));
            let outputOffset = 0;
            for (const words of outputs) {
              output.set(words, outputOffset);
              outputOffset += words.length;
            }
            if (expected === undefined) {
              expected = output;
            } else {
              for (let i = 0; i < output.length; i++) {
                if (output[i] !== expected[i])
                  throw new Error(`${stage}/${variant.name} mismatch ${i}: ${output[i]} != ${expected[i]}`);
              }
            }
          }
        }
        device.queue.writeBuffer(sourceWorld, 0, originalWorld);
        result.stages.push({
          stage,
          density,
          occupiedCells,
          totalCells: cells,
          variants: variants.map(({ name, samples }) => ({ name, samples })),
          exact: true
        });
        for (const buffer of resources.slice(stageResourceBegin)) {
          buffer.destroy();
        }
        console.log("support-replay stage", density, stage);
      }
    }
    return result;
  } finally {
    for (const buffer of resources) buffer.destroy();
  }
};
