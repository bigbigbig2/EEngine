import "../webgpu-test-globals.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { cookImageTexture } from "../../.test-dist/assets/codec/ImageTextureCook.js";
import { ImageTexturePages } from "../../.test-dist/assets/ImageTexturePages.js";
import { VirtualTextureResidency } from "../../.test-dist/gpu/VirtualTextureResidency.js";
import { ResourceAccounting } from "../../.test-dist/gpu/ResourceAccounting.js";
import { RendererInstrumentation } from "../../.test-dist/devtools/RendererInstrumentation.js";
import { predictVirtualTextureMotion } from "../../.test-dist/gpu/VirtualTexturePrediction.js";
globalThis.GPUBufferUsage ??= { COPY_SRC: 1, COPY_DST: 2, STORAGE: 4, MAP_READ: 8, INDIRECT: 16 };
globalThis.GPUMapMode ??= { READ: 1, WRITE: 2 };
const tick = () => new Promise((resolve) => setImmediate(resolve));
function deferred() {
  let resolve;
  const promise = new Promise((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

test("UV motion prediction requires coherence, resets on reversal/cuts and stays within one tile", () => {
  let previous;
  const sample = (frame, x, time = frame * 16) => {
    const result = predictVirtualTextureMotion(previous, { frame, time, x, y: 2 }, 200);
    previous = result.motion;
    return [result.dx, result.dy];
  };
  assert.deepEqual(sample(0, 0), [0, 0]);
  assert.deepEqual(sample(4, 0.25), [0, 0]);
  assert.deepEqual(sample(8, 0.5), [1, 0]);
  assert.deepEqual(sample(12, 0.25), [0, 0], "a reversal invalidates confidence immediately");
  assert.deepEqual(sample(16, 0), [-1, 0]);
  assert.deepEqual(sample(20, 12), [0, 0], "UV discontinuities cannot become arbitrary prefetch regions");
  assert.deepEqual(sample(24, 12), [0, 0], "stationary views do not speculate");
  assert.deepEqual(sample(28, 12.25, 2000), [0, 0], "stale feedback resets motion");
});

test("central fine demand precedes same-mip peripheral IO without changing complete ancestor demand", async () => {
  const cold = await source(2048, 2048),
    f = fixture(cold),
    vt = new VirtualTextureResidency(f.graphics, { screenPriority: true, copies: 2 });
  try {
    const boot = f.command();
    vt.stage(cold, boot);
    await vt.bootstrap(cold, boot);
    boot.finish();
    boot.complete();
    await tick();
    const fine = vt.snapshot.filter((page) => page.level === 0),
      first = fine[0],
      last = fine.at(-1);
    vt.observe({
      frame: 1,
      view: 0,
      snapshot: vt.snapshot,
      wanted: [first.id, last.id],
      used: [],
      important: [last.id],
    });
    for (let frame = 2; frame < 40; frame++) {
      await tick();
      const upload = f.command();
      vt.prepareFrame(upload, frame, "");
      vt.encodeUploads(upload);
      upload.finish();
      upload.complete();
      if (first.slot !== 0xffffffff || last.slot !== 0xffffffff) break;
    }
    const earliest = cold.readBatches.find(
      (ids) => ids.includes(first.plan.owners[0]) || ids.includes(last.plan.owners[0]),
    );
    assert.ok(earliest.includes(last.plan.owners[0]), "central page goes first at equal mip");
    assert.notEqual(last.slot, 0xffffffff, "central page publishes first under a one-page upload quota");
    assert.equal(first.slot, 0xffffffff, "peripheral page remains demanded and queued");
    const expected = new Set([first, last]);
    for (const page of [first, last])
      for (const parents of page.parentLevels) for (const parent of parents) expected.add(parent);
    assert.deepEqual(new Set(vt.desired), expected, "priority cannot omit parents or peripheral demand");
    assert.equal(vt.evidence().prefetch.issued, 0, "unproven speculation is off by default");
  } finally {
    vt.destroy();
    f.graphics.instrumentation.destroy();
    await tick();
  }
});

test("speculative IO is bounded, uses lowest priority and yields to actual demand", async () => {
  const cold = await source(2048, 2048),
    f = fixture(cold);
  const vt = new VirtualTextureResidency(f.graphics, { prefetch: true });
  const gate = deferred(),
    requests = [];
  try {
    const boot = f.command();
    vt.stage(cold, boot);
    await vt.bootstrap(cold, boot);
    boot.finish();
    boot.complete();
    await tick();
    const original = cold.readPages.bind(cold);
    cold.readPages = async (ids, delivery, signal, priority) => {
      requests.push({ ids, signal, priority });
      await gate.promise;
      // Deliver even after cancellation to exercise actual late lease ownership.
      await original(ids, delivery);
    };
    const pages = vt.snapshot.filter((page) => page.level === 0).slice(0, 32);
    for (const page of pages) vt.predicted.add(page);
    vt.prefetchByteTokens = 0;
    vt.prefetchPageTokens = 0;
    vt.prefetchBudgetAt = performance.now();
    vt.pumpPrefetch();
    assert.equal(requests.length, 0, "speculation cannot bypass its byte/page rate budget");
    vt.prefetchByteTokens = 256 * 1024;
    vt.prefetchPageTokens = 32;
    vt.pumpPrefetch();
    assert.equal(requests.length, 1);
    assert.equal(requests[0].priority, 2);
    assert.ok(vt.prefetchPageTokens <= 32 - requests[0].ids.length);
    assert.ok(requests[0].ids.length <= 8);
    assert.ok([...vt.batches][0].pages.reduce((n, page) => n + page.plan.encodedBytes, 0) <= 256 * 1024);
    vt.pumpPrefetch();
    assert.equal(requests.length, 1, "at most one speculative batch");
    const wanted = vt.snapshot.find((page) => page.level === 0 && !pages.includes(page));
    const promoted = pages[0];
    vt.observe({ frame: 4, view: 0, snapshot: vt.snapshot, wanted: [wanted.id, promoted.id], used: [] });
    assert.equal(requests[0].signal.aborted, true, "actual demand preempts unrelated speculation");
    assert.ok(requests.slice(1).every((request) => request.priority === 1));
    assert.ok(
      requests.slice(1).some((request) => request.ids.includes(promoted.plan.owners[0])),
      "an actual miss cannot stay queued with speculative priority",
    );
    gate.resolve();
    await tick();
    assert.ok(pages.slice(1).every((page) => page.slot === 0xffffffff && !page.pending && !page.ready));
    assert.ok(promoted.ready, "only the new foreground owner accepts the promoted page receipt");
    assert.equal(vt.evidence().evictions, 0);
    const reset = f.command();
    vt.prepareFrame(reset, 5, "cut");
    reset.abort();
    assert.equal(vt.predicted.size, 0);
    assert.equal(vt.prediction.size, 0);
    assert.equal(vt.prefetched.size, 0);
  } finally {
    gate.resolve();
    vt.destroy();
    f.graphics.instrumentation.destroy();
    await tick();
    assert.ok(cold.leases.every((lease) => lease.closed));
  }
});
async function source(width = 1045, height = 133) {
  const inputs = [];
  for (let w = width, h = height; ; w = Math.max(1, Math.floor(w / 2)), h = Math.max(1, Math.floor(h / 2))) {
    inputs.push({ width: w, height: h, rgba: Uint8Array.from({ length: w * h * 4 }, (_, at) => at % 251) });
    if (w === 1 && h === 1) break;
  }
  const payloads = new Map();
  const { directory } = await cookImageTexture(
    {
      semantic: "scalar-r",
      quality: "high",
      mode: "virtual",
      mips: "provided",
      inputs,
      toolHash: "a".repeat(64),
      cellSize: 128,
      addressU: "repeat",
      addressV: "repeat",
    },
    {
      imageCodec: "png",
      encodeAvif: async (input) => input.rgba.slice(0, 64),
      put: async (hash, bytes) => {
        payloads.set(hash, bytes.slice());
        return hash + ".blob";
      },
    },
  );
  const pages = new ImageTexturePages({
    ...directory,
    planes: directory.planes.map((plane) => ({ ...plane, addressU: "repeat", addressV: "repeat" })),
  });
  const reads = [],
    readBatches = [],
    leases = [];
  return {
    directory: pages.directory,
    pages,
    reads,
    readBatches,
    leases,
    evidence() {
      return null;
    },
    deliveryOrder(id) {
      return id;
    },
    async readPages(itemIds, delivery, signal) {
      const ready = await this.read(itemIds, signal);
      ready.forEach((lease, index) => delivery.ready(itemIds[index], lease));
    },
    async read(itemIds, signal) {
      signal?.throwIfAborted();
      readBatches.push([...itemIds]);
      return itemIds.map((id) => {
        const item = directory.items[id];
        const backing = { refs: 1, closed: false };
        const image = { width: item.width, height: item.height, close() {} };
        const makeLease = () => {
          const lease = {
            item,
            result: { representation: "decoded-image", image },
            get closed() {
              return backing.closed;
            },
            retain() {
              backing.refs++;
              return makeLease();
            },
            close() {
              if (!this._closed) {
                this._closed = true;
                if (--backing.refs === 0) backing.closed = true;
              }
            },
            _closed: false,
          };
          leases.push(lease);
          return lease;
        };
        return makeLease();
      });
    },
    async readPage(plan, signal) {
      signal?.throwIfAborted();
      reads.push(plan);
      return this.read(plan.owners, signal);
    },
  };
}
function fixture(cold) {
  const loss = deferred();
  const textures = [];
  const graphics = {
    instrumentation: new RendererInstrumentation(),
    resource_accounting: new ResourceAccounting(),
    async prepareImageTranscoder() {
      return {
        async prepare() {},
        recordRegions(_cmd, lease) {
          lease.close();
          return "recorded";
        },
      };
    },
    device: {
      features: new Set(["texture-compression-bc"]),
      limits: {
        maxTextureDimension2D: 8192,
        maxTextureArrayLayers: 256,
        maxStorageBuffersPerShaderStage: 16,
        maxSampledTexturesPerShaderStage: 19,
        maxSamplersPerShaderStage: 16,
        maxBufferSize: 256 * 1024 ** 2,
        maxStorageBufferBindingSize: 128 * 1024 ** 2,
      },
      lost: loss.promise,
      createTexture(descriptor) {
        const texture = {
          ...descriptor,
          width: descriptor.size[0],
          height: descriptor.size[1],
          depthOrArrayLayers: descriptor.size[2],
          destroyed: false,
          createView() {
            return { texture };
          },
          destroy() {
            this.destroyed = true;
          },
        };
        if (descriptor.format === "rgba16uint") {
          texture.words = new Uint16Array(descriptor.size[0] * descriptor.size[1] * 4);
        }
        textures.push(texture);
        return texture;
      },
      createBuffer(descriptor) {
        return {
          ...descriptor,
          bytes: new ArrayBuffer(descriptor.size),
          destroyed: false,
          getMappedRange() {
            return this.bytes;
          },
          unmap() {},
          mapAsync: () => new Promise(() => {}),
          destroy() {
            this.destroyed = true;
          },
        };
      },
      createBindGroupLayout: (value) => value,
      createBindGroup: (value) => value,
      createPipelineLayout: (value) => value,
      createShaderModule: () => ({ getCompilationInfo: async () => ({ messages: [] }) }),
      createComputePipelineAsync: async () => ({}),
      queue: {
        writeBuffer() {},
        writeTexture({ texture, origin }, values, _layout, size) {
          if (!texture.words) return;
          if (!origin) {
            texture.words.set(values);
            return;
          }
          const ox = origin[0] ?? 0;
          const oy = origin[1] ?? 0;
          const width = size?.[0] ?? Math.floor(values.length / 4);
          const height = size?.[1] ?? 1;
          for (let row = 0; row < height; row++) {
            const dst = ((oy + row) * texture.width + ox) * 4;
            const src = row * width * 4;
            texture.words.set(values.subarray(src, src + width * 4), dst);
          }
        },
        onSubmittedWorkDone: async () => {},
      },
    },
  };
  const command = () => {
    const finished = [],
      aborted = [],
      before = [],
      operations = [],
      observers = [],
      done = deferred();
    const copies = [];
    return {
      device: graphics.device,
      closed: false,
      gpuDone: done.promise,
      observeSubmission(observer) {
        observers.push(observer);
      },
      copies,
      onBeforeFinish: { addOne: (fn) => before.push(fn) },
      onFinished: { addOne: (fn) => finished.push(fn) },
      onAborted: { addOne: (fn) => aborted.push(fn) },
      copyBufferToTexture(from, to, extent) {
        copies.push({ from, to, extent });
        operations.push(() => {
          if (to.texture.words) {
            const [width, height] = extent;
            const [x, y] = to.origin;
            const offset = from.offset ?? 0;
            for (let row = 0; row < height; row++) {
              const source = new Uint16Array(from.buffer.bytes, offset + row * from.bytesPerRow, width * 4);
              to.texture.words.set(source, ((y + row) * 1024 + x) * 4);
            }
          }
        });
      },
      copyBufferToBuffer() {},
      clearBuffer() {},
      gpu_encoder: {
        beginComputePass: () => ({
          setPipeline() {},
          setBindGroup() {},
          dispatchWorkgroups() {},
          dispatchWorkgroupsIndirect() {},
          end() {},
        }),
      },
      finish() {
        before.forEach((fn) => fn());
        operations.forEach((fn) => fn());
        this.closed = true;
        observers.forEach((observer) => observer.submitted(this.gpuDone));
        finished.forEach((fn) => fn());
      },
      abort() {
        this.closed = true;
        observers.forEach((observer) => observer.aborted());
        aborted.forEach((fn) => fn());
      },
      complete() {
        done.resolve();
      },
    };
  };
  return {
    graphics,
    command,
    textures,
    source: cold,
  };
}

// Structural scheduler, Baked Fallback page table, and batching checks.
test("new image VT keeps query demand fair under primary pressure", async () => {
  const cold = await source(2048, 2048);
  const f = fixture(cold);
  const vt = new VirtualTextureResidency(f.graphics, { scalarBytes: 2654208 });
  try {
    const command = f.command();
    vt.stage(cold, command);
    await vt.bootstrap(cold, command);
    command.finish();
    command.complete();
    const pages = vt.snapshot.filter((page) => page && !page.pinned);
    const primary = pages.slice(0, 256),
      query = pages.slice(256);
    const observe = (wanted, frame, low = false) =>
      vt.observe(
        { frame, view: 0, snapshot: vt.snapshot, wanted: wanted.map((page) => page.id), used: [] },
        low,
      );
    observe(primary, 1);
    observe(query, 1, true);
    assert.ok([...vt.admitted].filter((page) => query.includes(page)).length >= Math.floor(255 / 8));
    observe(primary, 2);
    assert.ok(query.every((page) => vt.desired.has(page)));
    const granted = new Set([...vt.admitted].filter((page) => query.includes(page)));
    for (let epoch = 1; epoch <= 8; epoch++) {
      observe(query, epoch * 8, true);
      for (const page of vt.admitted) if (query.includes(page)) granted.add(page);
    }
    assert.equal(granted.size, query.length);
    observe([], 80, true);
    assert.ok(primary.every((page) => vt.desired.has(page)));
  } finally {
    vt.destroy();
    f.graphics.instrumentation.destroy();
    await tick();
  }
});

test("new image VT hidden tail abort waits for its producer and retires ready leases", async () => {
  const cold = await source();
  const f = fixture(cold);
  const vt = new VirtualTextureResidency(f.graphics);
  const entered = deferred(),
    finish = deferred();
  try {
    const command = f.command();
    vt.stage(cold, command);
    const readPage = cold.readPage.bind(cold);
    cold.readPage = async (plan, signal, priority) => {
      entered.resolve();
      await finish.promise;
      return readPage(plan, signal, priority);
    };
    const pending = vt.bootstrap(cold, command);
    await entered.promise;
    command.abort();
    await tick();
    assert.equal(vt.sourceCount, 1, "a running hidden producer keeps its destination alive");
    finish.resolve();
    await assert.rejects(pending, /abort|cancel/i);
    await tick();
    await tick();
    assert.equal(vt.sourceCount, 0);
    assert.ok(cold.leases.every((lease) => lease.closed));
  } finally {
    finish.resolve();
    vt.destroy();
    f.graphics.instrumentation.destroy();
    await tick();
  }
});

test("a failed VT tail read keeps its original error even with an empty receipt slot", async () => {
  const cold = await source();
  const f = fixture(cold);
  const vt = new VirtualTextureResidency(f.graphics);
  const command = f.command();
  const failure = new Error("tail range unavailable");
  try {
    vt.stage(cold, command);
    cold.readPage = async () => { throw failure; };
    await assert.rejects(vt.bootstrap(cold, command), (error) => error === failure);
    command.abort();
    await tick();
    assert.equal(vt.sourceCount, 0);
  } finally {
    vt.destroy();
    f.graphics.instrumentation.destroy();
  }
});

test("new image VT NPOT baked fallback straddle, coalesced table propagation, and abort rollback", async () => {
  const cold = await source();
  const f = fixture(cold);
  const vt = new VirtualTextureResidency(f.graphics);
  try {
    const boot = f.command();
    const route = vt.stage(cold, boot).get(0);
    await vt.bootstrap(cold, boot);
    boot.finish();
    boot.complete();
    await tick();
    const page = vt.snapshot[route.mips[2].base + 2];
    const fineLeft = vt.snapshot[route.mips[2].base];
    const coarseLeft = vt.snapshot[route.mips[3].base];
    const tail = vt.snapshot[route.mips[5].base];
    assert.deepEqual(page.parents, [
      route.mips[3].base,
      route.mips[3].base + 1,
      route.mips[4].base,
      route.mips[5].base,
    ]);
    assert.equal(vt.table.words[page.id * 4], tail.slot);
    assert.equal(vt.table.words[page.id * 4 + 3] & 0xf, 5);
    assert.equal((vt.table.words[page.id * 4 + 3] >>> 4) & 1, 0);
    // Upload coarseLeft (mip 3, x=0): fineLeft gets direct fallback to coarseLeft (straddle=0),
    // while page (mip 2, x=2) straddles coarseLeft + coarseRight so it retains tail with straddle=1.
    vt.observe({ frame: 1, view: 0, snapshot: vt.snapshot, wanted: [coarseLeft.id], used: [] });
    await tick();
    const uploadCoarse = f.command();
    vt.prepareFrame(uploadCoarse, 2, "");
    vt.encodeUploads(uploadCoarse);
    uploadCoarse.finish();
    uploadCoarse.complete();
    await tick();
    assert.equal(vt.table.words[fineLeft.id * 4], coarseLeft.slot);
    assert.equal(vt.table.words[fineLeft.id * 4 + 3] & 0xf, 3);
    assert.equal((vt.table.words[fineLeft.id * 4 + 3] >>> 4) & 1, 0);
    assert.equal(vt.table.words[page.id * 4], tail.slot);
    assert.equal((vt.table.words[page.id * 4 + 3] >>> 4) & 1, 1);
    const shadowBeforeAbort = vt.table.words.slice();
    // Now observe fine page and verify abort rolls back slot, mappingGeneration, and tableShadow.
    vt.observe({ frame: 3, view: 0, snapshot: vt.snapshot, wanted: [page.id], used: [] });
    await tick();
    const command = f.command();
    vt.prepareFrame(command, 4, "");
    const pool = [...vt.pools.values()][0];
    const before = pool.free.length;
    const revisionBefore = vt.mappingGeneration();
    vt.encodeUploads(command);
    assert.equal(vt.mappingGeneration(command), revisionBefore + 1);
    command.abort();
    assert.equal(pool.free.length, before);
    assert.equal(vt.mappingGeneration(), revisionBefore);
    assert.equal(vt.tableShadow[page.id * 4], shadowBeforeAbort[page.id * 4]);
    assert.equal(vt.tableShadow[page.id * 4 + 3], shadowBeforeAbort[page.id * 4 + 3]);
    assert.equal(page.slot, 0xffffffff);
  } finally {
    vt.destroy();
    f.graphics.instrumentation.destroy();
    await tick();
  }
});

test("wanted differences preserve the complete ancestor oracle and reuse unchanged primary admission", async () => {
  const cold = await source();
  const f = fixture(cold);
  const vt = new VirtualTextureResidency(f.graphics);
  try {
    const boot = f.command();
    vt.stage(cold, boot);
    await vt.bootstrap(cold, boot);
    boot.finish();
    boot.complete();
    const fine = vt.snapshot.filter((page) => page && page.level === 0);
    const cases = [[fine[0], fine[1]], [fine[1]], [fine[1]], [], [fine[2], fine[0]]];
    for (let index = 0; index < cases.length; index++) {
      const pages = cases[index];
      const before = vt.evidence().demandReconciliations;
      vt.observe({
        frame: index + 1,
        view: 0,
        snapshot: vt.snapshot,
        wanted: pages.map((page) => page.id),
        used: [fine[1].id],
      });
      const expected = new Map();
      const window = new Set(cases.slice(0, index + 1).flat());
      for (const page of window)
        for (const id of [page.id, ...page.parents]) expected.set(id, (expected.get(id) ?? 0) + 1);
      assert.deepEqual(
        [...vt.primaryDemand].map(([page, refs]) => [page.id, refs]).sort((a, b) => a[0] - b[0]),
        [...expected].sort((a, b) => a[0] - b[0]),
      );
      assert.equal(fine[1].lastUsed, index + 1);
      if (index === 2) assert.equal(vt.evidence().demandReconciliations, before);
    }
    vt.observe({ frame: 35, view: 0, snapshot: vt.snapshot, wanted: [], used: [] });
    assert.equal(vt.primaryDemand.size, 0, "expired phases cannot retain stale demand forever");
  } finally {
    vt.destroy();
    f.graphics.instrumentation.destroy();
    await tick();
  }
});

test("a delivered page uploads while its sibling waits and late receipts retire after a view reset", async () => {
  const cold = await source(2048, 2048);
  const f = fixture(cold);
  const vt = new VirtualTextureResidency(f.graphics);
  const gate = deferred();
  try {
    const boot = f.command();
    vt.stage(cold, boot);
    await vt.bootstrap(cold, boot);
    boot.finish();
    boot.complete();
    const tail = vt.snapshot.find((page) => page.pinned);
    let frame = 1;
    for (let level = tail.level - 1; level >= 2; level--) {
      const coarse = vt.snapshot.filter((page) => page && page.level === level);
      vt.observe({ frame: frame++, view: 0, snapshot: vt.snapshot, wanted: coarse.map((p) => p.id), used: [] });
      await tick();
      const prepare = f.command();
      vt.prepareFrame(prepare, frame++, "");
      vt.encodeUploads(prepare);
      prepare.finish();
      prepare.complete();
    }
    // Select two pages at level 1 owned by distinct 512x512 Super-Tiles.
    const level1 = vt.snapshot.filter((page) => page && page.level === 1);
    const firstPage = level1[0];
    const secondPage = level1.find((page) => page.plan.owners[0] !== firstPage.plan.owners[0]);
    assert.ok(secondPage, "level 1 must span multiple Super-Tiles");
    const pages = [firstPage, secondPage];
    cold.readPages = async (ids, delivery, signal) => {
      const leases = await cold.read(ids, signal);
      delivery.ready(ids[0], leases[0]);
      await gate.promise;
      for (let index = 1; index < ids.length; index++) delivery.ready(ids[index], leases[index]);
    };
    vt.observe({ frame: frame++, view: 0, snapshot: vt.snapshot, wanted: pages.map((page) => page.id), used: [] });
    await tick();
    const upload = f.command();
    vt.prepareFrame(upload, frame++, "");
    vt.encodeUploads(upload);
    upload.finish();
    upload.complete();
    assert.notEqual(pages[0].slot, 0xffffffff);
    assert.equal(pages[1].slot, 0xffffffff);
    const reset = f.command();
    vt.prepareFrame(reset, frame++, "cut");
    reset.abort();
    gate.resolve();
    await tick();
    assert.equal(vt.batches.size, 0);
    assert.equal(vt.readyPages.size, 0);
    assert.ok(cold.leases.every((lease) => lease.closed));
  } finally {
    gate.resolve();
    vt.destroy();
    f.graphics.instrumentation.destroy();
    await tick();
  }
});

test("dispatched image loads survive transient feedback, batch up to 16, and cancel on a new view", async () => {
  const cold = await source(2048, 2048);
  const f = fixture(cold);
  const vt = new VirtualTextureResidency(f.graphics);
  const requests = [];
  try {
    const boot = f.command();
    vt.stage(cold, boot);
    await vt.bootstrap(cold, boot);
    boot.finish();
    boot.complete();
    const read = cold.read.bind(cold);
    cold.read = (itemIds, signal) => {
      const gate = deferred();
      requests.push({ gate, signal, itemIds });
      return gate.promise.then(() => read(itemIds, signal));
    };
    const pages = vt.snapshot.filter(
      (page) => page && !page.pinned && page.parents.every((id) => vt.snapshot[id].pinned),
    );
    assert.ok(pages.length >= 1);
    const observe = (wanted, frame) =>
      vt.observe({ frame, view: 0, snapshot: vt.snapshot, wanted: wanted.map((page) => page.id), used: [] });
    observe([pages[0]], 1);
    await tick();
    assert.equal(requests.length, 1);
    observe([], 2);
    assert.equal(requests[0].signal.aborted, false);
    assert.ok(vt.admitted.has(pages[0]), "in-flight physical reservation stays in the pool quota");
    requests[0].gate.resolve();
    await tick();
    const upload = f.command();
    vt.prepareFrame(upload, 3, "");
    vt.encodeUploads(upload);
    upload.finish();
    upload.complete();
    assert.notEqual(pages[0].slot, 0xffffffff, "completed IO becomes reusable residency");
    const next = vt.snapshot.find(
      (page) =>
        page &&
        !page.pinned &&
        page.slot === 0xffffffff &&
        page.parents.every((id) => vt.snapshot[id].slot !== 0xffffffff),
    );
    assert.ok(next);
    observe([next], 4);
    await tick();
    assert.equal(requests.length, 2);
    const moved = f.command();
    vt.prepareFrame(moved, 5, "new-view");
    assert.equal(requests[1].signal.aborted, true);
    moved.abort();
    requests[1].gate.resolve();
    await tick();
    assert.equal(vt.batches.size, 0);
  } finally {
    requests.forEach(({ gate }) => gate.resolve());
    vt.destroy();
    f.graphics.instrumentation.destroy();
    await tick();
    assert.ok(cold.leases.every((lease) => lease.closed));
  }
});

test("virtual r8 exactMode uses r8unorm staging, skips constant virtual planes, and tracks eviction/reload", async () => {
  const inputs = [];
  const exactCoverage = [];
  for (let w = 256, h = 256; ; w = Math.max(1, w >> 1), h = Math.max(1, h >> 1)) {
    inputs.push({
      width: w,
      height: h,
      rgba: Uint8Array.from({ length: w * h * 4 }, (_, at) => (at % 4 === 3 ? 255 : 42)),
    });
    exactCoverage.push({
      width: w,
      height: h,
      rgba: Uint8Array.from({ length: w * h * 4 }, (_, at) => (at % 4 === 3 ? (at >> 2) % 251 : 0)),
    });
    if (w === 1 && h === 1) break;
  }
  const payloads = new Map();
  const { directory } = await cookImageTexture(
    {
      semantic: "color-rgba",
      quality: "high",
      mode: "virtual",
      exactMode: "virtual",
      mips: "provided",
      inputs,
      exactCoverage,
      toolHash: "b".repeat(64),
      addressU: "repeat",
      addressV: "repeat",
    },
    {
      imageCodec: "png",
      encodeAvif: async (input) => input.rgba.slice(0, 64),
      put: async (hash, bytes) => {
        payloads.set(hash, bytes.slice());
        return hash + ".blob";
      },
    },
  );
  const pages = new ImageTexturePages(directory);
  const cold = {
    directory: pages.directory,
    pages,
    leases: [],
    deliveryOrder(id) {
      return id;
    },
    async readPages(itemIds, delivery, signal) {
      const ready = await this.read(itemIds, signal);
      ready.forEach((lease, index) => delivery.ready(itemIds[index], lease));
    },
    async read(itemIds, signal) {
      signal?.throwIfAborted();
      return itemIds.map((id) => {
        const item = directory.items[id];
        if (item.kind === "exact") {
          const lease = {
            item,
            result: { representation: "exact-bytes", bytes: payloads.get(item.sha256).slice().buffer },
            closed: false,
            close() {
              this.closed = true;
            },
          };
          this.leases.push(lease);
          return lease;
        }
        const backing = { refs: 1, closed: false };
        const image = { width: item.width, height: item.height, close() {} };
        const makeLease = () => {
          const lease = {
            item,
            result: { representation: "decoded-image", image },
            get closed() {
              return backing.closed;
            },
            retain() {
              backing.refs++;
              return makeLease();
            },
            close() {
              if (!this._closed) {
                this._closed = true;
                if (--backing.refs === 0) backing.closed = true;
              }
            },
            _closed: false,
          };
          this.leases.push(lease);
          return lease;
        };
        return makeLease();
      });
    },
    async readPage(plan, signal) {
      signal?.throwIfAborted();
      return this.read(plan.owners, signal);
    },
    evidence() {
      return null;
    },
  };
  const f = fixture(cold);
  // Tight scalar budget allows 1 layer (256 slots) of r8unorm; test staging + constant plane skip.
  f.graphics.device.features.delete("texture-compression-bc");
  const vt = new VirtualTextureResidency(f.graphics, { scalarBytes: 16 * 16 * 144 * 144 * 2 });
  try {
    const boot = f.command();
    const routes = vt.stage(cold, boot);
    assert.equal(routes.has(0), false, "constant virtual plane 0 has no route");
    assert.equal(routes.has(1), true, "non-constant virtual r8 plane 1 has a route");
    await vt.bootstrap(cold, boot);
    boot.finish();
    boot.complete();
    await tick();
    const route = routes.get(1);
    assert.equal(route.atlas.format, "r8unorm");
    const copy = boot.copies.find((entry) => entry.to.texture === route.atlas);
    assert.ok(copy);
    assert.equal(copy.from.bytesPerRow, 256);
    assert.equal(copy.from.rowsPerImage, 144);
    const fine = [0, 1, 2, 3].map((i) => vt.snapshot[route.mips[0].base + i]);
    vt.observe({ frame: 1, view: 0, snapshot: vt.snapshot, wanted: [fine[0].id], used: [] });
    await tick();
    const up1 = f.command();
    vt.prepareFrame(up1, 2, "");
    vt.encodeUploads(up1);
    up1.finish();
    up1.complete();
    await tick();
    assert.notEqual(fine[0].slot, 0xffffffff);
    // Frame 20 is within the 24-frame protection window (lastUsed=2, observed=20 -> 2 < 20-24 false).
    vt.observe({ frame: 20, view: 0, snapshot: vt.snapshot, wanted: [], used: [] });
    assert.equal(vt.canEvict(fine[0]), false);
    // Frame 30 expires 24-frame protection & holdWindow (2 < 30 - 24 = 6).
    vt.observe({ frame: 30, view: 0, snapshot: vt.snapshot, wanted: [], used: [] });
    assert.equal(vt.canEvict(fine[0]), true);
    // Force eviction by exhausting free slots on the r8 pool.
    const pool = [...vt.pools.values()][0];
    const savedFree = pool.free.splice(0);
    vt.observe({ frame: 31, view: 0, snapshot: vt.snapshot, wanted: [fine[1].id], used: [] });
    await tick();
    const up2 = f.command();
    vt.prepareFrame(up2, 32, "");
    vt.encodeUploads(up2);
    up2.finish();
    up2.complete();
    await tick();
    assert.equal(vt.evidence().evictions, 1);
    assert.equal(fine[0].slot, 0xffffffff);
    pool.free.push(...savedFree);
    vt.observe({ frame: 33, view: 0, snapshot: vt.snapshot, wanted: [fine[0].id], used: [] });
    await tick();
    const up3 = f.command();
    vt.prepareFrame(up3, 34, "");
    vt.encodeUploads(up3);
    up3.finish();
    up3.complete();
    await tick();
    assert.equal(vt.evidence().reloads, 1);
  } finally {
    vt.destroy();
    f.graphics.instrumentation.destroy();
    await tick();
    assert.ok(cold.leases.every((lease) => lease.closed));
  }
});

test("staging a new VT source evicts unpinned cache pages when free list is empty and only fails when all slots are pinned", async () => {
  const first = await source(2048, 2048);
  const second = await source(2048, 2048);
  const f = fixture(first);
  // 1 layer of bc4-r-unorm = 256 physical slots total.
  const vt = new VirtualTextureResidency(f.graphics, { scalarBytes: 2654208 });
  try {
    const boot1 = f.command();
    const routes1 = vt.stage(first, boot1);
    await vt.bootstrap(first, boot1);
    boot1.finish();
    boot1.complete();
    await tick();

    const pool = [...vt.pools.values()][0];
    const tailPage = vt.snapshot.find((page) => page && page.source.source === first && page.pinned);
    const fine = vt.snapshot.filter(
      (page) => page && page.source.source === first && !page.pinned && page.level === tailPage.level - 1,
    );
    // Stream one non-pinned page into the physical pool, then exhaust remaining free slots
    // to mirror a warmed-up pool during 07/07 background refinement.
    vt.observe({ frame: 1, view: 0, snapshot: vt.snapshot, wanted: [fine[0].id], used: [] });
    for (let frame = 2; frame < 20 && fine[0].slot === 0xffffffff; frame++) {
      await tick();
      const up = f.command();
      vt.prepareFrame(up, frame, "");
      vt.encodeUploads(up);
      up.finish();
      up.complete();
    }
    await tick();
    assert.notEqual(fine[0].slot, 0xffffffff, "fine page must be resident before pool fills");
    const savedFree = pool.free.splice(0);
    assert.equal(pool.free.length, 0);

    // Background staging must succeed by evicting the unpinned fine page and updating GPU table immediately.
    const boot2 = f.command();
    const routes2 = vt.stage(second, boot2);
    assert.ok(routes2.size > 0);
    assert.equal(fine[0].slot, 0xffffffff, "unpinned resident page must be evicted to make room for new pinned tail");
    assert.equal(vt.evidence().evictions, 1);
    const tableTex = f.textures.find((t) => t.format === "rgba16uint");
    assert.equal(
      tableTex.words[fine[0].id * 4],
      tailPage.slot,
      "evicted page GPU table entry must immediately point to its pinned tail fallback",
    );
    await vt.bootstrap(second, boot2);
    boot2.finish();
    boot2.complete();
    await tick();

    // Now every remaining non-pinned slot is gone (pool.free is empty and only 2 pinned tails occupy owners).
    // Staging a third source must fail atomically with the exact protected-tails RangeError.
    const third = await source(2048, 2048);
    const boot3 = f.command();
    assert.throws(
      () => vt.stage(third, boot3),
      /VT protected tails exceed physical pool capacity/,
      "must still throw atomically when zero free or evictable slots remain",
    );
    boot3.abort();
    pool.free.push(...savedFree);
    assert.ok(routes1.size > 0);
  } finally {
    vt.destroy();
    f.graphics.instrumentation.destroy();
    await tick();
    assert.ok(first.leases.every((lease) => lease.closed));
    assert.ok(second.leases.every((lease) => lease.closed));
  }
});
