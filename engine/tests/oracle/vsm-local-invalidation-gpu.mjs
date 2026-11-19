import { GraphicsContext } from "../../.test-dist/gpu/GraphicsContext.js";
import { FrameGraph } from "../../.test-dist/framegraph/FrameGraph.js";
import { GPUCommandContext } from "../../.test-dist/framegraph/GPUCommandContext.js";
import { packGpuInstanceRecords, GPU_INSTANCE_FLAGS } from "../../.test-dist/gpu/GpuInstanceAbi.js";
import { VsmDepthBoundsPass } from "../../.test-dist/render/vsm/VsmDepthBoundsPass.js";
import { VsmGeneration } from "../../.test-dist/render/vsm/VsmGeneration.js";
import { VsmInvalidationPass } from "../../.test-dist/render/vsm/VsmInvalidationPass.js";
import { VsmResources } from "../../.test-dist/render/vsm/VsmResources.js";
import { negotiateVsmCapabilities } from "../../.test-dist/render/vsm/VsmCapabilities.js";
import { vsmWorldPageEntryIndex, VSM_STORED_MIPS } from "../../.test-dist/render/vsm/VsmPageState.js";

const check = (condition, message) => {
  if (!condition) throw new Error(message);
};
const identity = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];

export async function runVsmLocalInvalidationGpuOracle(device) {
  const graphics = new GraphicsContext(device);
  const resources = VsmResources.create(device, negotiateVsmCapabilities(device));
  const bounds = new VsmDepthBoundsPass(device);
  await bounds.preparePipelines();
  const invalidation = new VsmInvalidationPass(device);
  await invalidation.preparePipelines();
  const generations = new VsmGeneration();
  const retained = [];
  const make = (size, usage) => {
    const buffer = device.createBuffer({ size, usage });
    retained.push(buffer);
    return buffer;
  };
  const instances = make(132 * 176, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST);
  const activeSlots = make(132 * 4, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST);
  device.queue.writeBuffer(
    activeSlots,
    0,
    Uint32Array.from({ length: 132 }, (_, i) => i)
  );
  const inspect = async (source) => {
    const staging = make(source.size, GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ);
    const encoder = device.createCommandEncoder();
    encoder.copyBufferToBuffer(source, 0, staging, 0, source.size);
    device.queue.submit([encoder.finish()]);
    await staging.mapAsync(GPUMapMode.READ);
    const copy = staging.getMappedRange().slice(0);
    staging.unmap();
    return copy;
  };
  const caster = (x, asset = 0) => ({
    geometryRecordIndex: asset + 40,
    geometryGeneration: 0xfedcba98,
    productTableSlot: 3,
    materialHandle: 0xf0000001,
    flags: GPU_INSTANCE_FLAGS.Active | GPU_INSTANCE_FLAGS.CastsShadow | GPU_INSTANCE_FLAGS.VirtualGeometry,
    debugId: 0,
    boundsSphere: [0, 0, 0, 1],
    boundsMin: [-0.1, -0.1, -0.1],
    boundsMax: [0.1, 0.1, 0.1],
    currentObjectToWorld: [...identity.slice(0, 12), x, 0.5, 0, 1],
    previousObjectToWorld: identity
  });
  let records = [
    caster(0.5),
    caster(6.5, 1),
    { ...caster(30.5, 2), boundsMin: [-1, -1, -10], boundsMax: [1, 1, 10] }
  ];
  /** Proven per-asset changed regions for the residency-influence path. The
   * oracle drains them exactly like the production damage owner. */
  let pendingInfluences = [];
  const source = {
    publicationActive: true,
    productTableSlot: 3,
    productGeneration: 0xfedcba98,
    assetReferenceBegin: 40,
    assetContentRevisions: new Uint32Array([7, 8, 9]),
    residencyInfluences() {
      return pendingInfluences;
    },
    acknowledgeResidencyInfluences(changes) {
      if (changes === pendingInfluences) pendingInfluences = [];
    }
  };
  const scene = {};
  let revision = 0;
  let sourceRevision = 0;
  let width = 32;
  let receiverDeferral = false;
  let filterMode = "stable-pcf";
  let currentState;
  const clips = Array.from({ length: resources.capabilities.clipLevels }, (_, i) => [
    -64,
    -64,
    128 * 2 ** i,
    1
  ]);
  const frame = () => ({
    lightView: identity,
    cameraPosition: [0, 0, 0],
    clipOriginExtent: clips,
    generation: currentState.generation,
    projectionEpoch: currentState.projectionEpoch,
    namespace: resources.namespace,
    settings: { filterMode }
  });
  const submit = async ({ abort = false, coverage = false, reset = false, residencyOnly = false,
    unchangedSource = false,
    slots = Uint32Array.from({ length: records.length }, (_, index) => index) } = {}) => {
    if (reset) generations.invalidate();
    device.queue.writeBuffer(instances, 0, packGpuInstanceRecords(records));
    if (slots.length) device.queue.writeBuffer(activeSlots, 0, slots);
    const input = {
      deviceEpoch: 1,
      scene,
      sceneRevision: 1,
      casterRevision: residencyOnly ? revision : ++revision,
      sourceRevision: unchangedSource ? sourceRevision : ++sourceRevision,
      coverageChanged: coverage,
      sunDirection: [0, 0, 1],
      cameraCut: false,
      clipOriginExtent: clips,
      width,
      height: 32
    };
    currentState = generations.prepare(input);
    const graph = new FrameGraph("VSM local invalidation production oracle");
    const command = GPUCommandContext.create(graphics, "Renderer/visibility-frame");
    command.onFinished.addOne(() => generations.commit(currentState));
    command.onAborted.addOne(() => generations.abort());
    bounds.prepareFrame(slots, command, currentState, source);
    const contentVersion = invalidation.addToGraph(graph, { resources, frame: frame(), state: currentState });
    const result = bounds.addToGraph(graph, {
      resources,
      frame: frame(),
      state: currentState,
      contentVersion,
      instances: graph.import_resource("instances", { kind: "imported" }, instances),
      activeSlots: graph.import_resource("active slots", { kind: "imported" }, activeSlots),
      instanceCount: slots.length,
      deferReceiverDepth: receiverDeferral
    });
    const consumer = graph.add("oracle depth consumer", {}, () => {});
    consumer.read(result.depthRange);
    consumer.make_side_effect();
    command.encodeGraph(graph);
    if (abort) {
      const done = command.gpuDone.catch((error) => check(String(error).includes("P5 abort"), String(error)));
      command.abort(new Error("P5 abort"));
      await done;
    } else {
      command.finish();
      await command.gpuDone;
    }
    return new Float32Array(await inspect(resources.depthRange)).slice(0, 4);
  };
  const caps = resources.capabilities;
  // All negotiated clips and stored mips; negative world coordinates and
  // a neighbour touched ONLY by the four-texel gutter.
  const coordinates = [];
  for (let level = 0; level < caps.clipLevels; level++)
    for (const mip of VSM_STORED_MIPS) {
      for (const x of [-1, 0, 1, 6]) coordinates.push({ level, mip, x, y: 0 });
    }
  const seed = () => {
    const pages = new Uint32Array(caps.virtualEntryCount * 12);
    const metas = new Uint32Array(caps.residentSlots * 8);
    // The largest-mip torus has only four entries: skip duplicate addresses.
    const used = new Set();
    let slot = 0;
    for (const c of coordinates) {
      const index = vsmWorldPageEntryIndex(c.level, c.mip, c.x, c.y, caps.virtualPagesPerAxis);
      if (used.has(index)) continue;
      used.add(index);
      c.index = index;
      c.slot = slot;
      pages.set(
        [
          slot % caps.atlasPagesPerAxis,
          Math.floor(slot / caps.atlasPagesPerAxis),
          c.mip,
          13,
          currentState.generation,
          5,
          123,
          currentState.projectionEpoch,
          c.x >>> 0,
          0,
          resources.namespace,
          0
        ],
        index * 12
      );
      metas.set([index, c.mip, 17, 13, currentState.generation, slot, 0, 0], slot * 8);
      slot++;
    }
    device.queue.writeBuffer(resources.getBuffer("descriptorMutations"), 0, new Uint32Array(resources.getBuffer("descriptorMutations").size / 4));
    device.queue.writeBuffer(resources.pageTable, 0, pages);
    device.queue.writeBuffer(resources.metaTable, 0, metas);
    return coordinates.filter((c) => c.index !== undefined);
  };
  const cornerXY = (record) => {
    const points = [];
    for (let mask = 0; mask < 8; mask++) {
      const p = record.boundsMin.map((low, a) => (mask & (1 << a) ? record.boundsMax[a] : low));
      const m = record.currentObjectToWorld;
      points.push([
        m[0] * p[0] + m[4] * p[1] + m[8] * p[2] + m[12],
        m[1] * p[0] + m[5] * p[1] + m[9] * p[2] + m[13]
      ]);
    }
    return [
      Math.min(...points.map((p) => p[0])),
      Math.min(...points.map((p) => p[1])),
      Math.max(...points.map((p) => p[0])),
      Math.max(...points.map((p) => p[1]))
    ];
  };
  const verifyCoverage = async () => {
    const actual = new Uint32Array(await inspect(resources.getBuffer("spatialCoverage")));
    const words = Math.ceil(caps.virtualEntryCount / 32);
    const expected = new Uint32Array(actual.length);
    for (const record of records) {
      if ((record.flags & (GPU_INSTANCE_FLAGS.Active | GPU_INSTANCE_FLAGS.CastsShadow)) !==
        (GPU_INSTANCE_FLAGS.Active | GPU_INSTANCE_FLAGS.CastsShadow) || (record.flags & GPU_INSTANCE_FLAGS.Transparent)) continue;
      const bounds = cornerXY(record);
      for (let level = 0; level < clips.length; level++) for (const mip of [0, 5]) {
        const clip = clips[level];
        const axis = Math.max(1, caps.virtualPagesPerAxis >> mip);
        const pageWorld = clip[2] / axis;
        const texel = pageWorld / caps.pageSize;
        const finePage = clip[2] / caps.virtualPagesPerAxis;
        const fineMinimum = clip.slice(0, 2).map((value) => Math.floor((value + clip[2] * 0.5) / finePage) - caps.virtualPagesPerAxis / 2);
        const window = mip === 5 ? fineMinimum.map((value) => Math.floor(value / 32)) : fineMinimum;
        const lastWindow = mip === 5 ? fineMinimum.map((value) => Math.floor((value + caps.virtualPagesPerAxis - 1) / 32)) : window.map((value) => value + axis - 1);
        const supportTexel = mip === 0 ? Math.max(texel, clips[Math.min(level + 1, clips.length - 1)][2] / (caps.virtualPagesPerAxis * caps.pageSize)) : texel;
        const spacing = 0.015 + (supportTexel - 0.00390625) * (0.035 - 0.015) / (0.022949219 - 0.00390625);
        for (const filter of [false, true]) {
          const support = filter ? Math.max(1, Math.max(spacing * 0.5, supportTexel * 3) + supportTexel * 2) : 0;
          const margin = [0, 1].map((axis) => (Math.max(Math.abs(bounds[axis]), Math.abs(bounds[axis + 2])) + 1) * 0.000004 + texel * 2 + support);
          const low = [0, 1].map((axis) => Math.max(window[axis], Math.floor((bounds[axis] - margin[axis]) / pageWorld)));
          const high = [0, 1].map((axis) => Math.min(lastWindow[axis], Math.floor((bounds[axis + 2] + margin[axis]) / pageWorld)));
          for (let row = low[1]; row <= high[1]; row++) for (let column = low[0]; column <= high[0]; column++) {
            const page = vsmWorldPageEntryIndex(level, mip, column, row, caps.virtualPagesPerAxis);
            expected[4 + (filter ? words : 0) + (page >>> 5)] |= 1 << (page & 31);
          }
        }
      }
    }
    const mismatch = actual.findIndex((value, index) => value !== expected[index]);
    check(mismatch < 0, `VSM spatial coverage differs at word ${mismatch}: ${actual[mismatch]} != ${expected[mismatch]}`);
  };
  let assertions = 0;
  let knownPages = 0;
  const compare = async (seeded, damaged) => {
    const pages = new Uint32Array(await inspect(resources.pageTable));
    const metas = new Uint32Array(await inspect(resources.metaTable));
    const mutations = new Uint32Array(await inspect(resources.getBuffer("descriptorMutations")));
    const dirtyOffset = 4 + Math.ceil(caps.virtualEntryCount / 32);
    let dirtyPages = 0;
    for (const c of seeded) {
      const world = clips[c.level][2] / Math.max(1, caps.virtualPagesPerAxis >> c.mip);
      const gutter = (world * caps.border) / caps.pageSize;
      const low = [c.x * world - gutter, c.y * world - gutter];
      const high = [(c.x + 1) * world + gutter, (c.y + 1) * world + gutter];
      const dirty = damaged.some(
        (b) => b[2] >= low[0] && b[3] >= low[1] && b[0] <= high[0] && b[1] <= high[1]
      );
      dirtyPages += Number(dirty);
      check(pages[c.index * 12 + 3] === (dirty ? 11 : 13), `incorrect dirty/ready ${JSON.stringify(c)}`);
      check(metas[c.slot * 8 + 3] === (dirty ? 11 : 13), "meta ready must agree");
      check(((mutations[dirtyOffset + (c.slot >>> 5)] >>> (c.slot & 31)) & 1) === Number(dirty), "dirty scheduler membership differs");
      check(
        pages[c.index * 12 + 6] === 123 && pages[c.index * 12 + 4] === currentState.generation,
        "content invalidation cannot replace identity or content version"
      );
      assertions += 3;
    }
    knownPages = seeded.length;
    return dirtyPages;
  };
  try {
    const initial = await submit();
    await verifyCoverage();
    const casterBounds = new Float32Array(await inspect(resources.depthRange)).slice(4, 8);
    check(casterBounds[0] < 0.4 && casterBounds[1] < -0.5 &&
      casterBounds[2] > 31.5 && casterBounds[3] > 1.5, "caster XY union failed to enclose all authored bounds");
    const seeded = seed();
    const previous = records[0];
    records[0] = caster(1.5);
    const moved = await submit();
    await verifyCoverage();
    check(
      [...moved].every((v, i) => v === initial[i]),
      "enclosed movement changed depth encoding"
    );
    check(
      !currentState.fullInvalidate && !currentState.temporalInvalidate,
      "normal caster motion advanced global epoch/history"
    );
    await compare(seeded, [cornerXY(previous), cornerXY(records[0])]);

    const beforeGutter = records[0];
    records[0] = {
      ...caster(-0.02),
      boundsMin: [-0.001, -0.001, -0.001],
      boundsMax: [0.001, 0.001, 0.001]
    };
    seed();
    await submit();
    await compare(seeded, [cornerXY(beforeGutter), cornerXY(records[0])]);
    const gutterCaster = records[0];
    check(cornerXY(gutterCaster)[2] < 0, "gutter fixture must stay outside page 0 interior");
    const gutterSeed = seed();
    source.assetContentRevisions[0]++;
    await submit();
    await compare(gutterSeed, [cornerXY(gutterCaster)]);
    const gutterPages = new Uint32Array(await inspect(resources.pageTable));
    const pageZero = gutterSeed.find((c) => c.level === 0 && c.mip === 0 && c.x === 0);
    check((gutterPages[pageZero.index * 12 + 3] & 2) !== 0, "gutter-only neighbour must be dirty");

    seed();
    source.assetContentRevisions[1] = 0xfffffffe;
    await submit();
    await compare(seeded, [cornerXY(records[1])]);
    seed();
    source.publicationActive = false;
    await submit();
    await compare(seeded, records.map(cornerXY));
    source.publicationActive = true;
    await submit();

    seed();
    const old = records[0];
    records[0] = {
      ...old,
      currentObjectToWorld: [-2, 0.25, 0, 0, 0.5, 3, 0, 0, 0, 0, -1, 0, -0.001, 0.5, 0, 1]
    };
    await submit();
    await compare(seeded, [cornerXY(old), cornerXY(records[0])]);
    await verifyCoverage();
    seed();
    const removed = records[0];
    records[0] = { ...removed, flags: GPU_INSTANCE_FLAGS.Active };
    await submit();
    await compare(seeded, [cornerXY(removed)]);
    await verifyCoverage();

    const readyCaster = caster(0.5);
    records[0] = readyCaster;
    await submit();
    seed();
    records[0] = { ...readyCaster, flags: readyCaster.flags | GPU_INSTANCE_FLAGS.GeometryPending };
    await submit();
    await compare(seeded, [cornerXY(readyCaster)]);
    seed();
    records[0] = caster(0.5);
    await submit();
    await compare(seeded, [cornerXY(readyCaster)]);
    seed();
    const kept = await submit({ slots: new Uint32Array([2, 1]), abort: true });
    check(kept.every((value, index) => value === initial[index]), "aborted physical removal changed depth encoding");
    await compare(seeded, []);
    const pruned = await submit({ slots: new Uint32Array([2, 1]) });
    check(pruned.every((value, index) => value === initial[index]), "enclosed physical removal reset the depth encoding");
    const physicalRemovalDirtyPages = await compare(seeded, [cornerXY(records[0])]);
    seed();
    const added = await submit({ slots: new Uint32Array([1, 0, 2]) });
    check(added.every((value, index) => value === initial[index]), "enclosed physical addition reset the depth encoding");
    const physicalAdditionDirtyPages = await compare(seeded, [cornerXY(records[0])]);
    seed();
    await submit();
    await compare(seeded, []);

    records[1] = { ...records[1], flags: records[1].flags | GPU_INSTANCE_FLAGS.AlphaTested };
    await submit();
    seed();
    await submit({ coverage: true });
    await compare(seeded, [cornerXY(records[1])]);
    seed();
    records[1] = { ...records[1], materialHandle: 0xffffffff };
    await submit();
    await compare(seeded, [cornerXY(records[1])]);

    seed();
    const beforeAbort = records[1];
    const priorCoverage = new Uint32Array(await inspect(resources.getBuffer("spatialCoverage")));
    records[1] = { ...beforeAbort, currentObjectToWorld: [...identity.slice(0, 12), -2.5, 0.5, 0, 1] };
    await submit({ abort: true });
    await compare(seeded, []);
    const abortedCoverage = new Uint32Array(await inspect(resources.getBuffer("spatialCoverage")));
    check(abortedCoverage.every((value, index) => value === priorCoverage[index]), "aborted spatial publication changed submitted coverage");
    await submit();
    await compare(seeded, [cornerXY(beforeAbort), cornerXY(records[1])]);
    await verifyCoverage();

    const inactive = { ...caster(0.5), flags: GPU_INSTANCE_FLAGS.Active };
    records.push(...Array.from({ length: 62 }, () => inactive));
    records[64] = caster(6.5, 1);
    await submit();
    seed();
    const compacted = await submit({ slots: Uint32Array.from({ length: 64 }, (_, index) => index) });
    check(compacted.every((value, index) => value === initial[index]), "cross-workgroup removal reset the depth encoding");
    await compare(seeded, [cornerXY(records[64])]);

    seed();
    const priorDepthMaximum = initial[1];
    const outsideDepth = priorDepthMaximum + 20;
    records[64] = { ...records[2], currentObjectToWorld: [...identity.slice(0, 12), 30.5, 0.5, outsideDepth, 1] };
    const expanded = await submit();
    check(
      expanded[1] > outsideDepth + 9 && expanded[0] === initial[0],
      "expanded depth must retain old minimum and include new caster"
    );
    const allPages = new Uint32Array(await inspect(resources.pageTable));
    check(
      seeded.every((c) => allPages[c.index * 12 + 3] === 11),
      "new caster expanded depth but left cached content ready"
    );

    records[2] = records[64];
    records.length = 3;
    await submit();
    seed();
    const saved = records;
    records = Array.from({ length: 132 }, () => caster(0.5));
    await submit({ abort: true });
    records = saved;
    await submit();
    await compare(seeded, []);
    width = 64;
    await submit();
    check(!currentState.fullInvalidate && currentState.resized, "resize changed projection content identity");
    await submit({ reset: true });
    check(currentState.fullInvalidate, "explicit reset cannot use local damage");

    // A proven residency influence tightens damage to the changed region.
    // Unproven / fallback relations keep conservative whole-instance damage.
    const wide = { ...caster(0.5), boundsMin: [-8, -3, -1], boundsMax: [8, 3, 1] };
    records = [wide];
    await submit();
    const tightenSeed = seed();
    source.assetContentRevisions[0]++;
    pendingInfluences = [
      {
        assetIndex: 0,
        min: [-0.4, -0.4, -1],
        max: [0.4, 0.4, 1],
        revision: source.assetContentRevisions[0]
      }
    ];
    await submit();
    const tightenedPages = new Uint32Array(await inspect(resources.pageTable));
    const tightInside = tightenSeed.find((c) => c.level === 0 && c.mip === 0 && c.x === 0 && c.y === 0);
    check(
      (tightenedPages[tightInside.index * 12 + 3] & 2) !== 0,
      "page inside the proven influence must be dirty"
    );
    const tightOutside = tightenSeed.find((c) => c.level === 0 && c.mip === 0 && c.x === 1 && c.y === 0);
    check(
      (tightenedPages[tightOutside.index * 12 + 3] & 2) === 0,
      "page outside the proven influence must stay ready"
    );

    // Unproven influence (empty) falls back to whole-instance damage.
    seed();
    source.assetContentRevisions[0]++;
    pendingInfluences = [];
    await submit();
    const fallbackPages = new Uint32Array(await inspect(resources.pageTable));
    check((fallbackPages[tightInside.index * 12 + 3] & 2) !== 0, "fallback damage marks inside page dirty");
    assertions += 3;

    const contribution = (min, max, fullAsset = false) => ({
      assetIndex: 0,
      min,
      max,
      fullAsset,
      revision: source.assetContentRevisions[0]
    });
    seed();
    source.assetContentRevisions[0]++;
    const outsideCenter = ((tightOutside.x + 0.5) * clips[0][2]) / caps.virtualPagesPerAxis;
    pendingInfluences = [
      contribution([-0.4, -0.4, -1], [0.4, 0.4, 1]),
      contribution([outsideCenter - 0.4, -0.4, -1], [outsideCenter + 0.4, 0.4, 1])
    ];
    const beforeResidencyDepth = await inspect(resources.depthRange);
    await submit({ abort: true, residencyOnly: true });
    check(pendingInfluences.length === 2, "abort consumed unpublished influence records");
    await submit({ residencyOnly: true });
    check(!currentState.rebuildDepthRange, "pure residency rebuilt the authored depth range");
    check(
      [...new Uint32Array(await inspect(resources.depthRange))].every(
        (value, index) => value === new Uint32Array(beforeResidencyDepth)[index]
      ),
      "pure residency changed depth encoding"
    );
    const unionPages = new Uint32Array(await inspect(resources.pageTable));
    check((unionPages[tightInside.index * 12 + 3] & 2) !== 0, "first page influence was overwritten");
    check((unionPages[tightOutside.index * 12 + 3] & 2) !== 0, "second page influence was omitted");
    seed();
    source.assetContentRevisions[0]++;
    pendingInfluences = [
      contribution([0, 0, 0], [0, 0, 0], true),
      contribution([-0.4, -0.4, -1], [0.4, 0.4, 1])
    ];
    await submit({ residencyOnly: true });
    const mixedPages = new Uint32Array(await inspect(resources.pageTable));
    check((mixedPages[tightOutside.index * 12 + 3] & 2) !== 0, "tight subset hid a whole-asset fallback");
    assertions += 6;

    receiverDeferral = true;
    filterMode = "point";
    const atDepth = (record, depth) => ({ ...record,
      currentObjectToWorld: [...record.currentObjectToWorld.slice(0, 14), depth, 1] });
    const receiver = atDepth({ ...caster(0.5), flags: GPU_INSTANCE_FLAGS.Active | GPU_INSTANCE_FLAGS.ReceivesShadow }, -4000);
    const staticRange = atDepth(caster(30.5, 2), -4100);
    const changing = atDepth(caster(0.5), 400);
    records = [changing, receiver, staticRange];
    await submit({ reset: true });
    seed();
    const page = seeded.find(({ level, mip, x }) => level === 0 && mip === 0 && x === 0);
    const debtPage = async () => new Uint32Array(await inspect(resources.pageTable)).slice(page.index * 12, (page.index + 1) * 12);
    records[0] = atDepth(changing, 500);
    await submit({ abort: true });
    check((await debtPage())[11] === 0, "aborted receiver proof leaked damage debt");
    await submit();
    const firstDebt = await debtPage();
    check(firstDebt[3] === 13 && firstDebt[11] !== 0, "covered fine page did not retain bounded debt");
    records[0] = atDepth(changing, 300);
    await submit();
    const nearDebt = await debtPage();
    check(nearDebt[3] === 13 && nearDebt[11] < firstDebt[11], "closer old/new damage did not accumulate");
    records[1] = atDepth(receiver, 299);
    await submit({ abort: true });
    check((await debtPage())[11] === nearDebt[11], "aborted receiver change consumed debt");
    await submit();
    const repaid = await debtPage();
    check(repaid[3] === 11 && repaid[11] === 0, "receiver-domain change did not revoke deferred shadow before consumption");
    records[1] = receiver;
    await submit();
    seed();
    records[0] = atDepth(changing, 250);
    await submit();
    check((await debtPage())[11] !== 0, "fixture failed to rebuild debt before filter transition");
    filterMode = "soft-pcss";
    await submit({ residencyOnly: true, unchangedSource: true });
    const pcss = await debtPage();
    check(pcss[3] === 11 && pcss[11] === 0, "PCSS inherited unsupported depth debt");
    filterMode = "stable-pcf";
    await submit({ residencyOnly: true, unchangedSource: true });
    seed();
    records[0] = atDepth(changing, 200);
    await submit();
    const pcf = await debtPage();
    check(pcf[3] === 13 && pcf[11] !== 0, "within-gutter PCF did not preserve proven fine-page debt");
    receiverDeferral = false;
    await submit({ residencyOnly: true, unchangedSource: true });
    const disabled = await debtPage();
    check(disabled[3] === 11 && disabled[11] === 0, "unsupported consumer inherited PCF debt");
    receiverDeferral = true;
    await submit({ residencyOnly: true, unchangedSource: true });
    seed();
    records[0] = atDepth(changing, 150);
    await submit();
    check((await debtPage())[11] !== 0, "fixture failed to remake debt before epoch reset");
    await submit({ reset: true });
    const resetPage = await debtPage();
    check(resetPage[3] === 0 && resetPage[11] === 0, "retired projection identity retained debt");
    assertions += 11;
    return {
      assertions,
      clips: caps.clipLevels,
      mips: VSM_STORED_MIPS.length,
      initial: [...initial],
      expanded: [...expanded],
      oldNew: "passed",
      physicalAddRemoveReorderAndAbort: "passed",
      physicalTopologyDirtyPages: { fullReset: knownPages, removed: physicalRemovalDirtyPages, added: physicalAdditionDirtyPages },
      productAssetStamps: "passed",
      mask: "passed",
      abortResizeRetry: "passed",
      tightenedInfluence: "passed",
      receiverDepthDebt: "passed"
    };
  } finally {
    await device.queue.onSubmittedWorkDone();
    bounds.destroy();
    invalidation.destroy();
    resources.destroy();
    graphics.destroy();
    for (const buffer of retained) buffer.destroy();
  }
}
