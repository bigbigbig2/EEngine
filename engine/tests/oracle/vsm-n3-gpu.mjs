import assert from "node:assert/strict";
import { NativeExecutionBins, executionLayouts } from "../../.test-dist/render/surface/NativeExecutionBins.js";
import { VsmReceiverDemandPass } from "../../.test-dist/render/vsm/VsmReceiverDemandPass.js";
import { VsmResources } from "../../.test-dist/render/vsm/VsmResources.js";
import { negotiateVsmCapabilities } from "../../.test-dist/render/vsm/VsmCapabilities.js";
import { VSM_DEFAULT_SETTINGS } from "../../.test-dist/render/vsm/VsmSettings.js";
import { FrameGraph, FrameGraphContext } from "../../.test-dist/framegraph/FrameGraph.js";
import { vsmExecutionTilesWgsl } from "../../.test-dist/shaders/vsm/vsm_execution_tiles.js";
import { GPU_FRAME_INSTANCE_STRIDE, GPU_FRAME_INSTANCE_OFFSETS } from "../../.test-dist/gpu/GpuFrameInstanceAbi.js";
import { GPU_INSTANCE_RECORD_STRIDE } from "../../.test-dist/gpu/GpuInstanceAbi.js";
import { VIEW_GEOMETRY_CONTROL_BYTES } from "../../.test-dist/gpu/ViewGeometryAbi.js";
import { packNativeTemporalSeedView } from "../../.test-dist/gpu/FinalPixelAbi.js";
import { ShadowDirtyDomain } from "../../.test-dist/render/vsm/ShadowDirtyDomain.js";
import { SHADOW_TILE_QUERY_WGSL } from "../../.test-dist/shaders/shadow_tile_domain.js";
import { vsmWorldPageEntryIndex } from "../../.test-dist/render/vsm/VsmPageState.js";
import { hierarchyShadowLodWgsl } from "../../.test-dist/shaders/hierarchy_lod.js";
import { HIERARCHICAL_VIEW_OFFSETS } from "../../.test-dist/render/GeometryViewUniform.js";

const identity = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];

/** Production light-view LOD kernel: the same node error is measured in the
 * texel of the finest selected page it intersects, falls back to the coarsest
 * page texel outside the domain, and a non-shadow orthographic view keeps the
 * single verticalWorldSize divisor bit for bit. */
async function shadowLodErrorByPage(device, dirty, allocation, clips, generation, commandFor, inspect, buffer) {
  device.queue.writeBuffer(allocation, 4, new Uint32Array([4]));
  const cases = [
    { name: "fine clip 0 page", center: [-15.25, 3.75], texel: clips[0][3] },
    { name: "clip 1 page", center: [1.5, 2.5], texel: clips[1][3] },
    { name: "clip 2 coarse page", center: [-32, 96], texel: clips[2][3] * 32 },
    { name: "outside selected domain", center: [5000, 5000], texel: clips.at(-1)[3] * 32 }
  ];
  const spheres = buffer(new Float32Array(cases.flatMap(({ center }) => [center[0], center[1], 0, 0])));
  const results = buffer(cases.length * 8);
  const viewBytes = new Float32Array(64);
  viewBytes.set([1, 1, 0, 0], HIERARCHICAL_VIEW_OFFSETS.sse / 4);
  const views = [1, 0].map((flag) => {
    viewBytes.set([2, 1, 1, flag], HIERARCHICAL_VIEW_OFFSETS.orthographic / 4);
    return buffer(viewBytes.slice(), GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST);
  });
  const pipeline = await device.createComputePipelineAsync({ layout: "auto", compute: {
    module: device.createShaderModule({ code: `${hierarchyShadowLodWgsl()}
${SHADOW_TILE_QUERY_WGSL.replace("@group(2) @binding(15)", "@group(0) @binding(0)")}
@group(0) @binding(1) var<storage, read> spheres: array<vec4f>;
@group(0) @binding(2) var<storage, read_write> errors: array<f32>;
@group(0) @binding(3) var<uniform> shadow_view: EEngineHierarchyView;
@group(0) @binding(4) var<uniform> plain_view: EEngineHierarchyView;
@compute @workgroup_size(1)
fn main(@builtin(global_invocation_id) id: vec3u) {
  let sphere = EEngineWorldSphere(spheres[id.x].xyz, spheres[id.x].w);
  errors[id.x * 2u] = hierarchy_projected_error_pixels(1.0, sphere, 1.0, &shadow_view);
  errors[id.x * 2u + 1u] = hierarchy_projected_error_pixels(1.0, sphere, 1.0, &plain_view);
}` }), entryPoint: "main" } });
  const group = device.createBindGroup({ layout: pipeline.getBindGroupLayout(0), entries:
    [dirty.buffer, spheres, results, ...views].map((resource, binding) => ({ binding, resource: { buffer: resource } })) });
  const encoder = device.createCommandEncoder();
  dirty.encode(commandFor(encoder), { lightView: identity, clipOriginExtent: clips, cameraPosition: [0, 0, 0], generation, projectionEpoch: generation, namespace: 1 }, allocation);
  const pass = encoder.beginComputePass();
  pass.setPipeline(pipeline); pass.setBindGroup(0, group); pass.dispatchWorkgroups(cases.length); pass.end();
  device.queue.submit([encoder.finish()]);
  const errors = new Float32Array((await inspect(results)).buffer);
  const plain = Math.fround(1 / 2);
  cases.forEach(({ name, texel }, index) => {
    const expected = Math.fround(1 / Math.fround(texel));
    assert.ok(Math.abs(errors[index * 2] - expected) <= expected * 1e-6, `${name}: ${errors[index * 2]} != ${expected}`);
    assert.equal(errors[index * 2 + 1], plain, `${name}: non-shadow orthographic error changed`);
  });
  assert.ok(errors[0] > errors[2] && errors[2] > errors[4] && errors[4] > errors[6], "error must fall with clip texel");
  return { shadowLodByPage: cases.map(({ name }, index) => ({ name, shadowError: errors[index * 2], plainError: errors[index * 2 + 1] })) };
}

export async function runVsmN3GpuOracle(device) {
  const retained = [];
  const owners = [];
  const storage = GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC;
  const buffer = (bytes, usage = storage) => {
    const data = typeof bytes === "number" ? null : bytes;
    const result = device.createBuffer({ size: data?.byteLength ?? bytes, usage, mappedAtCreation: !!data });
    if (data) {
      new Uint8Array(result.getMappedRange()).set(new Uint8Array(data.buffer, data.byteOffset, data.byteLength));
      result.unmap();
    }
    retained.push(result);
    return result;
  };
  const texture = (descriptor) => {
    const result = device.createTexture(descriptor);
    retained.push(result);
    return result;
  };
  const inspect = async (source) => {
    const read = buffer(source.size, GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ);
    const encoder = device.createCommandEncoder();
    if (source.usage & GPUBufferUsage.COPY_SRC) {
      encoder.copyBufferToBuffer(source, 0, read, 0, source.size);
    } else {
      const copy = buffer(source.size);
      const pipeline = await device.createComputePipelineAsync({ layout: "auto", compute: {
        module: device.createShaderModule({ code: `
@group(0) @binding(0) var<storage, read> source: array<u32>;
@group(0) @binding(1) var<storage, read_write> copied: array<u32>;
@compute @workgroup_size(64)
fn main(@builtin(global_invocation_id) id: vec3u) {
  if id.x < arrayLength(&source) { copied[id.x] = source[id.x]; }
}` }), entryPoint: "main" } });
      const pass = encoder.beginComputePass();
      pass.setPipeline(pipeline);
      pass.setBindGroup(0, device.createBindGroup({ layout: pipeline.getBindGroupLayout(0), entries: [source, copy].map((buffer, binding) => ({ binding, resource: { buffer } })) }));
      pass.dispatchWorkgroups(Math.ceil(source.size / 4 / 64));
      pass.end();
      encoder.copyBufferToBuffer(copy, 0, read, 0, source.size);
    }
    device.queue.submit([encoder.finish()]);
    await read.mapAsync(GPUMapMode.READ);
    const result = new Uint32Array(read.getMappedRange().slice(0));
    read.unmap();
    return result;
  };
  const commandFor = (encoder) => ({
    gpu_encoder: encoder,
    clearBuffer: (...args) => encoder.clearBuffer(...args),
    copyBufferToBuffer: (...args) => encoder.copyBufferToBuffer(...args),
    writeBuffer: (...args) => device.queue.writeBuffer(...args),
    onFinished: { addOne() {} }
  });
  const reports = [];
  try {
    const width = 37, height = 21, generation = 7, slots = 6;
    const work = new Uint32Array((VIEW_GEOMETRY_CONTROL_BYTES + 8) / 4);
    work[2] = generation;
    const completion = buffer(work);
    const source = new Uint32Array(slots * GPU_INSTANCE_RECORD_STRIDE / 4);
    const instances = new Uint32Array(slots * GPU_FRAME_INSTANCE_STRIDE / 4);
    for (let slot = 0; slot < slots; slot++) {
      const sourceWord = slot * GPU_INSTANCE_RECORD_STRIDE / 4;
      source[sourceWord + 1] = slot;
      source[sourceWord + 2] = slot === 4 ? 1 : slot === 5 ? 69 | (4 << 8) : 5 | (4 << 8);
      const frameWord = slot * GPU_FRAME_INSTANCE_STRIDE / 4;
      instances.set(source.subarray(sourceWord, sourceWord + GPU_INSTANCE_RECORD_STRIDE / 4), frameWord);
      instances[frameWord + GPU_FRAME_INSTANCE_OFFSETS.generation / 4] = generation;
    }
    const sourceBuffer = buffer(source), frameBuffer = buffer(instances);
    const camera = new Float32Array(156);
    camera.set(identity.map((value, index) => index === 0 || index === 5 ? value * 48 : value), 112);
    const cameraBuffer = buffer(camera, GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST);
    const depthRange = buffer(new Float32Array([-10, 10, 0.05, 1, -10, -10, 10, 10, -10, 10, 0, 1]));
    const depth = texture({ size: [width, height], format: "depth32float", usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING });
    const keys = texture({ size: [width, height], format: "rg32uint", usage: GPUTextureUsage.COPY_DST | GPUTextureUsage.TEXTURE_BINDING });
    const keyWords = new Uint32Array(width * height * 2).fill(0xffffffff);
    for (let pixel = 0; pixel < width * height; pixel++) {
      if (pixel % 11 === 0) continue;
      keyWords[pixel * 2] = pixel % slots;
      keyWords[pixel * 2 + 1] = 1 | ((pixel % 128) << 24);
    }
    device.queue.writeTexture({ texture: keys }, keyWords, { bytesPerRow: width * 8 }, [width, height]);
    const encoder = device.createCommandEncoder();
    encoder.beginRenderPass({ colorAttachments: [], depthStencilAttachment: {
      view: depth.createView(), depthLoadOp: "clear", depthStoreOp: "store", depthClearValue: 0.5
    } }).end();
    device.queue.submit([encoder.finish()]);
    const directory = new Uint32Array(4 + slots * 8);
    directory.set([4, slots, directory.length, 0]);
    for (let slot = 0; slot < slots; slot++) directory.set([slot * 4, slot % 3, 0, slot % 3], 4 + slot * 8);
    const materials = buffer(directory);
    const temporal = [0, 1].map(() => {
      const make = (format) => texture({ size: [width, height], format, usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.COPY_SRC });
      return { seed: make("rg32uint"), response: make("rgba8unorm"), identity: make("rgba32uint"),
        view: buffer(packNativeTemporalSeedView(width, height, false, [identity, identity, identity, identity]), GPUBufferUsage.UNIFORM) };
    });
    const bins = [0, 1].map(() => new NativeExecutionBins(device, {
      width, height, finalPixel: true, bins: [0, 1, 2].map((programIndex) => ({ programIndex, bindingSet: 0 })),
      maxWorkgroupsPerDimension: 4
    }));
    owners.push(...bins);
    await Promise.all(bins.map((owner) => owner.ready));
    const bindings = bins.map((owner, index) => owner.createBindings({ visibility: keys.createView(), meshletWork: completion,
      frameInstances: frameBuffer, materialDirectory: materials, generation,
      temporal: { view: temporal[index].view, seed: temporal[index].seed.createView(),
        response: temporal[index].response.createView(), identity: temporal[index].identity.createView() } }));
    const receivers = [0, 1].map(() => new VsmReceiverDemandPass(device));
    const resources = [0, 1].map(() => VsmResources.create(device, negotiateVsmCapabilities(device, { clipLevels: 10 })));
    owners.push(...receivers, ...resources);
    await Promise.all(receivers.map((owner) => owner.preparePipelines({ transparent: false, media: false })));
    const fusedLayout = device.createBindGroupLayout(executionLayouts(device, true).classifyDescriptor);
    const receiverLayout = receivers[1].layout;
    const fused = await device.createComputePipelineAsync({ layout: device.createPipelineLayout({ bindGroupLayouts: [receiverLayout, fusedLayout] }),
      compute: { module: device.createShaderModule({ code: vsmExecutionTilesWgsl() }), entryPoint: "classify" } });
    const clips = Array.from({ length: 10 }, (_, level) => { const extent = 32 * 2 ** level; return [-extent / 2, -extent / 2, extent, extent / 4096]; });
    for (const filterMode of ["stable-pcf", "soft-pcss"]) {
      for (const malformed of [false, true]) {
        const updatedWork = work.slice();
        if (malformed) updatedWork[1] = 1;
        device.queue.writeBuffer(completion, 0, updatedWork);
        for (let index = 0; index < 2; index++) {
          const graph = new FrameGraph("N3 independent receiver equivalence");
          const imported = (name, value) => graph.import_resource(name, { kind: "imported" }, value);
          receivers[index].addToGraph(graph, {
            width, height, camera: imported("camera", cameraBuffer), instances: imported("instances", sourceBuffer),
            meshletWork: imported("completion", completion), depthRange: imported("depth range", depthRange),
            depth: imported("depth", depth), visibilityKey: imported("key", keys), resources: resources[index], generation,
            frame: { lightView: identity, clipOriginExtent: clips, cameraPosition: [0, 0, 0], generation,
              projectionEpoch: generation, namespace: resources[index].namespace, settings: { ...VSM_DEFAULT_SETTINGS, filterMode } },
            boundedFilterFootprintRadiusTexels: 16,
            ...(index === 1 ? { executionTiles: { dependencies: [], outputs: [], prepare() {}, owner: {
              bins: bins[index], encode(encoder, fusion) { bins[index].encode(encoder, bindings[index], fusion ? { ...fusion, pipeline: fused } : undefined); }
            } } } : {})
          });
          const compiled = graph.compile();
          const encoder = device.createCommandEncoder();
          if (index === 0) bins[index].encode(encoder, bindings[index]);
          compiled.execute(new FrameGraphContext({ device, encoder: commandFor(encoder) }), undefined);
          device.queue.submit([encoder.finish()]);
          await device.queue.onSubmittedWorkDone();
          compiled.destroy();
        }
        for (const key of ["requestedPages", "receiverPriority", "receiverMinimumDepth"]) {
          assert.deepEqual(await inspect(resources[1].getBuffer(key)), await inspect(resources[0].getBuffer(key)), `${filterMode}/${malformed}/${key}`);
        }
        assert.deepEqual(await inspect(bins[1].scratch), await inspect(bins[0].scratch), "Tile histogram/masks exact");
        const requested = await inspect(resources[0].requestedPages);
        assert.ok(malformed || requested.some((word) => word !== 0), "nonempty receiver fixture");
        reports.push({ filterMode, malformed, exactDemandScoresDepth: true, exactTileHistogram: true });
      }
    }
    device.queue.writeBuffer(completion, 0, work);
    const stableView = {};
    const reuseFrame = async (index, phase, { submit = true, revision = 1, spatial = false, accumulate = false,
      filterMode = "stable-pcf" } = {}) => {
      const graph = new FrameGraph("N3 bounded receiver phase support");
      const imported = (name, value) => graph.import_resource(name, { kind: "imported" }, value);
      const shifted = camera.slice();
      shifted[124] = phase * 32;
      device.queue.writeBuffer(cameraBuffer, 0, shifted);
      receivers[index].addToGraph(graph, {
        viewIdentity: stableView,
        viewState: index === 1 ? [revision, filterMode === "soft-pcss" ? 1 : 0] : undefined,
        viewPhase: [phase],
        accumulate,
        width, height, camera: imported("camera", cameraBuffer), instances: imported("instances", sourceBuffer),
        meshletWork: imported("completion", completion), depthRange: imported("range", depthRange),
        depth: imported("depth", depth), visibilityKey: imported("key", keys), resources: resources[index], generation,
        frame: { lightView: identity, clipOriginExtent: clips, cameraPosition: [0, 0, 0], generation,
          projectionEpoch: generation, namespace: resources[index].namespace, settings: { ...VSM_DEFAULT_SETTINGS, filterMode } }
      });
      const compiled = graph.compile();
      const encoder = device.createCommandEncoder();
      const finished = [];
      const command = { ...commandFor(encoder), onFinished: { addOne(callback) { finished.push(callback); } } };
      if (spatial) resources[index].noteSpatialUpdate(command);
      compiled.execute(new FrameGraphContext({ device, encoder: command }), undefined);
      const reused = resources[index].reusesDemand(command);
      const commands = encoder.finish();
      if (submit) {
        device.queue.submit([commands]);
        finished.forEach((callback) => callback());
        await device.queue.onSubmittedWorkDone();
      }
      compiled.destroy();
      return { reused, bits: await inspect(resources[index].requestedPages),
        scores: await inspect(resources[index].getBuffer("receiverPriority")) };
    };
    const firstReference = await reuseFrame(0, 0);
    const firstCached = await reuseFrame(1, 0);
    assert.equal(firstCached.reused, false);
    assert.deepEqual(firstCached.bits, firstReference.bits);
    const secondReference = await reuseFrame(0, 1);
    const secondCached = await reuseFrame(1, 1);
    assert.equal(secondCached.reused, false);
    const union = firstReference.bits.map((word, index) => word | secondReference.bits[index]);
    assert.deepEqual(secondCached.bits, union, "phase support must retain both complete receiver sets");
    assert.deepEqual(secondCached.scores, firstReference.scores.map((value, index) => Math.max(value, secondReference.scores[index])),
      "phase scores are max support, not accumulated counts");
    const repeated = await reuseFrame(1, 0);
    assert.equal(repeated.reused, true);
    assert.deepEqual(repeated.bits, union);
    assert.deepEqual(repeated.scores, secondCached.scores);
    await reuseFrame(1, 2, { submit: false });
    assert.equal((await reuseFrame(1, 2)).reused, false, "aborted phase must not gain reuse eligibility");
    const reset = await reuseFrame(1, 1, { revision: 2 });
    assert.equal(reset.reused, false);
    assert.deepEqual(reset.bits, secondReference.bits, "changed domain must delete the old phase support");
    assert.equal((await reuseFrame(1, 1, { revision: 2 })).reused, true);
    assert.equal((await reuseFrame(1, 1, { revision: 2, spatial: true })).reused, false);
    assert.equal((await reuseFrame(1, 1, { revision: 2, accumulate: true })).reused, false);
    assert.equal((await reuseFrame(1, 1, { revision: 2 })).reused, false, "multiview must revoke the single-view cache");
    for (let phase = 0; phase < 33; phase++) {
      assert.equal((await reuseFrame(1, phase, { revision: 3 })).reused, false);
    }
    assert.equal((await reuseFrame(1, 0, { revision: 3 })).reused, false, "phase capacity must reset, not retain truncated eligibility");
    for (const phase of [0, 1]) {
      const reference = await reuseFrame(0, phase, { filterMode: "soft-pcss" });
      const cached = await reuseFrame(1, phase, { filterMode: "soft-pcss" });
      assert.equal(cached.reused, false);
      cached.bits.forEach((word, index) => assert.equal((word & reference.bits[index]) >>> 0, reference.bits[index], "PCSS phase union omitted support"));
      assert.equal((await reuseFrame(1, phase, { filterMode: "soft-pcss" })).reused, true);
    }
    reports.push({ boundedPhaseUnion: true, exactPeakScores: true, knownPhaseReuse: true,
      domainReset: true, spatialReset: true, multiviewReset: true, abortedPhase: true,
      phaseCapacityReset: true, pcssSupportUnion: true });
    await ShadowDirtyDomain.prepare(device);
    const dirty = new ShadowDirtyDomain(device);
    owners.push(dirty);
    const pageRecords = [];
    for (const [level, mip, x, y] of [[0, 0, -31, 7], [0, 0, 33, -57], [1, 0, 1, 2], [2, 5, -1, 1]]) {
      pageRecords.push({ level, mip, x, y });
    }
    const allocationBytes = new Uint32Array(4 + pageRecords.length * 8);
    allocationBytes.set([pageRecords.length, pageRecords.length, 0, generation]);
    pageRecords.forEach(({ level, mip, x, y }, index) => allocationBytes.set([
      vsmWorldPageEntryIndex(level, mip, x, y, 64), index, 0, generation, 0, mip, x >>> 0, y >>> 0
    ], 4 + index * 8));
    const allocation = buffer(allocationBytes);
    const queries = [];
    let seed = 17;
    for (let index = 0; index < 2048; index++) {
      const random = () => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed / 2 ** 32; };
      queries.push([Math.fround((random() - 0.5) * 300), Math.fround((random() - 0.5) * 300), 0, Math.fround(random() * 4)]);
    }
    for (const page of pageRecords) {
      const cell = clips[page.level][2] / (64 >> page.mip);
      queries.push([(page.x + 0.5) * cell, (page.y + 0.5) * cell, 5000, 0]);
      queries.push([(page.x - 4 / 64) * cell, (page.y + 0.5) * cell, -5000, 0]);
    }
    const spheres = buffer(new Float32Array(queries.flat()));
    const hits = buffer(queries.length * 4);
    const queryPipeline = await device.createComputePipelineAsync({ layout: "auto", compute: {
      module: device.createShaderModule({ code: `struct EEngineWorldSphere { center: vec3f, radius: f32, }
${SHADOW_TILE_QUERY_WGSL.replace("@group(2) @binding(15)", "@group(0) @binding(0)")}
@group(0) @binding(1) var<storage, read> spheres: array<vec4f>;
@group(0) @binding(2) var<storage, read_write> hits: array<u32>;
@compute @workgroup_size(64)
fn main(@builtin(global_invocation_id) id: vec3u) {
  if id.x < arrayLength(&spheres) { hits[id.x] = u32(hierarchy_shadow_requested(EEngineWorldSphere(spheres[id.x].xyz, spheres[id.x].w))); }
}` }), entryPoint: "main" } });
    const queryGroup = device.createBindGroup({ layout: queryPipeline.getBindGroupLayout(0), entries:
      [dirty.buffer, spheres, hits].map((buffer, binding) => ({ binding, resource: { buffer } })) });
    for (const empty of [false, true]) {
      if (empty) device.queue.writeBuffer(allocation, 4, new Uint32Array([0]));
      const encoder = device.createCommandEncoder();
      dirty.encode(commandFor(encoder), { lightView: identity, clipOriginExtent: clips, cameraPosition: [0, 0, 0], generation, projectionEpoch: generation, namespace: 1 }, allocation);
      const pass = encoder.beginComputePass();
      pass.setPipeline(queryPipeline); pass.setBindGroup(0, queryGroup); pass.dispatchWorkgroups(Math.ceil(queries.length / 64)); pass.end();
      device.queue.submit([encoder.finish()]);
      const actual = await inspect(hits);
      let intersections = 0;
      queries.forEach(([x, y, _z, radius], index) => {
        const expected = !empty && pageRecords.some((page) => {
          const cell = clips[page.level][2] / (64 >> page.mip), pad = cell * 4 / 64;
          return x + radius >= page.x * cell - pad && x - radius <= (page.x + 1) * cell + pad &&
            y + radius >= page.y * cell - pad && y - radius <= (page.y + 1) * cell + pad;
        });
        if (expected) { intersections++; assert.equal(actual[index], 1, `dirty hierarchy false negative ${index}`); }
        if (empty) assert.equal(actual[index], 0, "zero dirty must reject every sphere");
      });
      reports.push({ empty, queries: queries.length, exactIntersections: intersections, conservative: true });
    }
    reports.push(await shadowLodErrorByPage(device, dirty, allocation, clips, generation, commandFor, inspect, buffer));
    return { verdict: "passed", reports };
  } finally {
    owners.reverse().forEach((owner) => owner.destroy());
    retained.forEach((resource) => resource.destroy());
  }
}
