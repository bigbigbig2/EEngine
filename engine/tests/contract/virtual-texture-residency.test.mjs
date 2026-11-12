import "../webgpu-test-globals.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { cookImageTexture } from "../../.test-dist/assets/codec/ImageTextureCook.js";
import { ImageTexturePages } from "../../.test-dist/assets/ImageTexturePages.js";
import { VirtualTextureResidency } from "../../.test-dist/gpu/VirtualTextureResidency.js";
import { ResourceAccounting } from "../../.test-dist/gpu/ResourceAccounting.js";
import { RendererInstrumentation } from "../../.test-dist/devtools/RendererInstrumentation.js";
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
      addressV: "repeat"
    },
    {
      encodeBcPage: async (input, target) => ({
        codec: "raw",
        bytes: input.rgba.slice(0, target === "bc4-r" ? 10368 : 20736)
      }),
      put: async (hash, bytes) => {
        payloads.set(hash, bytes.slice());
        return hash + ".blob";
      }
    }
  );
  const pages = new ImageTexturePages({
    ...directory,
    planes: directory.planes.map((plane) => ({ ...plane, addressU: "repeat", addressV: "repeat" }))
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
    async read(itemIds, signal) {
      signal?.throwIfAborted();
      readBatches.push([...itemIds]);
      return itemIds.map((id) => {
        const item = directory.items[id];
        const bytes = payloads.get(item.sha256).slice().buffer;
        const lease = {
          item,
          result: { representation: "exact-bytes", bytes },
          closed: false,
          close() {
            this.closed = true;
          }
        };
        leases.push(lease);
        return lease;
      });
    },
    async readPage(plan, signal) {
      signal?.throwIfAborted();
      reads.push(plan);
      return this.read(plan.owners, signal);
    }
  };
}
function fixture(cold) {
  const loss = deferred();
  const textures = [];
  const graphics = {
    instrumentation: new RendererInstrumentation(),
    resource_accounting: new ResourceAccounting(),
    device: {
      features: new Set(["texture-compression-bc"]),
      limits: {
        maxTextureDimension2D: 8192,
        maxTextureArrayLayers: 256,
        maxStorageBuffersPerShaderStage: 16,
        maxSampledTexturesPerShaderStage: 19,
        maxSamplersPerShaderStage: 16,
        maxBufferSize: 256 * 1024 ** 2,
        maxStorageBufferBindingSize: 128 * 1024 ** 2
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
          }
        };
        if (descriptor.format === "rg32uint") {
          texture.words = new Uint32Array(descriptor.size[0] * descriptor.size[1] * 2);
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
          }
        };
      },
      createBindGroupLayout: (value) => value,
      createBindGroup: (value) => value,
      createPipelineLayout: (value) => value,
      createShaderModule: () => ({ getCompilationInfo: async () => ({ messages: [] }) }),
      createComputePipelineAsync: async () => ({}),
      queue: {
        writeBuffer() {},
        writeTexture({ texture }, values) {
          texture.words?.set(values);
        },
        onSubmittedWorkDone: async () => {}
      }
    }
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
              const source = new Uint32Array(from.buffer.bytes, offset + row * from.bytesPerRow, width * 2);
              to.texture.words.set(source, ((y + row) * 1024 + x) * 2);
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
          end() {}
        })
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
      }
    };
  };
  return {
    graphics,
    command,
    textures,
    source: cold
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
        low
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
      route.mips[5].base
    ]);
    assert.equal(vt.table.words[page.id * 2], tail.slot);
    assert.equal((vt.table.words[page.id * 2 + 1] >>> 24) & 0x7f, 5);
    assert.equal(vt.table.words[page.id * 2 + 1] >>> 31, 0);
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
    assert.equal(vt.table.words[fineLeft.id * 2], coarseLeft.slot);
    assert.equal((vt.table.words[fineLeft.id * 2 + 1] >>> 24) & 0x7f, 3);
    assert.equal(vt.table.words[fineLeft.id * 2 + 1] >>> 31, 0);
    assert.equal(vt.table.words[page.id * 2], tail.slot);
    assert.equal(vt.table.words[page.id * 2 + 1] >>> 31, 1);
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
    assert.equal(vt.tableShadow[page.id * 2], shadowBeforeAbort[page.id * 2]);
    assert.equal(vt.tableShadow[page.id * 2 + 1], shadowBeforeAbort[page.id * 2 + 1]);
    assert.equal(page.slot, 0xffffffff);
  } finally {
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
      (page) => page && !page.pinned && page.parents.every((id) => vt.snapshot[id].pinned)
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
        page.parents.every((id) => vt.snapshot[id].slot !== 0xffffffff)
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
      rgba: Uint8Array.from({ length: w * h * 4 }, (_, at) => (at % 4 === 3 ? 255 : 42))
    });
    exactCoverage.push({
      width: w,
      height: h,
      rgba: Uint8Array.from({ length: w * h * 4 }, (_, at) => (at % 4 === 3 ? (at >> 2) % 251 : 0))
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
      addressV: "repeat"
    },
    {
      encodeBcPage: async (input, target) => {
        const bytes =
          target === "r8"
            ? Uint8Array.from({ length: 144 * 144 }, (_, i) => input.rgba[i * 4 + 3])
            : input.rgba.slice(0, 20736);
        return { codec: "raw", bytes };
      },
      put: async (hash, bytes) => {
        payloads.set(hash, bytes.slice());
        return hash + ".blob";
      }
    }
  );
  const pages = new ImageTexturePages(directory);
  const cold = {
    directory: pages.directory,
    pages,
    leases: [],
    async read(itemIds, signal) {
      signal?.throwIfAborted();
      return itemIds.map((id) => {
        const item = directory.items[id];
        const lease = {
          item,
          result: { representation: "exact-bytes", bytes: payloads.get(item.sha256).slice().buffer },
          closed: false,
          close() {
            this.closed = true;
          }
        };
        this.leases.push(lease);
        return lease;
      });
    },
    async readPage(plan, signal) {
      signal?.throwIfAborted();
      return this.read(plan.owners, signal);
    },
    evidence() {
      return null;
    }
  };
  const f = fixture(cold);
  // Tight scalar budget allows 1 layer (256 slots) of r8unorm; test staging + constant plane skip.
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
    // Frame 4 is within the 6-frame protection window (lastUsed=2, observed=4 -> 2 < 4-6 false).
    vt.observe({ frame: 4, view: 0, snapshot: vt.snapshot, wanted: [], used: [] });
    assert.equal(vt.canEvict(fine[0]), false);
    // Frame 10 expires protection (2 < 10 - 6 = 4).
    vt.observe({ frame: 10, view: 0, snapshot: vt.snapshot, wanted: [], used: [] });
    assert.equal(vt.canEvict(fine[0]), true);
    // Force eviction by exhausting free slots on the r8 pool.
    const pool = [...vt.pools.values()][0];
    const savedFree = pool.free.splice(0);
    vt.observe({ frame: 11, view: 0, snapshot: vt.snapshot, wanted: [fine[1].id], used: [] });
    await tick();
    const up2 = f.command();
    vt.prepareFrame(up2, 12, "");
    vt.encodeUploads(up2);
    up2.finish();
    up2.complete();
    await tick();
    assert.equal(vt.evidence().evictions, 1);
    assert.equal(fine[0].slot, 0xffffffff);
    pool.free.push(...savedFree);
    vt.observe({ frame: 13, view: 0, snapshot: vt.snapshot, wanted: [fine[0].id], used: [] });
    await tick();
    const up3 = f.command();
    vt.prepareFrame(up3, 14, "");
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
