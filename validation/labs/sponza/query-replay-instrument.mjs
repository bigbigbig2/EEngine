// Diagnostic-only: compare batch sizes against identical frozen production rays.
import { ScgiQueryExecution as ReplayBatch } from "/@fs/__ROOT__/engine/src/render/gi/ScgiQueryExecution.ts";
import { GPUCommandContext as ReplayCommand } from "/@fs/__ROOT__/engine/src/framegraph/GPUCommandContext.ts";
import { ScgiEstimator as ReplayEstimator } from "/@fs/__ROOT__/engine/src/render/gi/ScgiEstimator.ts";

window.sponzaQueryReplay = async (options = {}) => {
  const device = renderer.device,
    resources = [],
    batches = [];
  const allocate = (
    label,
    size,
    usage = GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST
  ) => {
    const buffer = device.createBuffer({ label: "Sponza replay/" + label, size, usage });
    resources.push(buffer);
    return buffer;
  };
  const download = async (buffer, size = buffer.size) => {
    const staging = allocate("readback", size, GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST);
    const command = ReplayCommand.create(renderer.graphics, "GraphicsContext/one-shot-maintenance");
    command.copyBufferToBuffer(buffer, 0, staging, 0, size);
    command.finish();
    await staging.mapAsync(GPUMapMode.READ);
    const words = new Uint32Array(staging.getMappedRange()).slice();
    staging.unmap();
    return words;
  };
  const originalEstimator = ReplayEstimator.prototype.encode;
  const originalQuery = ReplayBatch.prototype.encode;
  let frozen,
    capturing = false,
    windowIndex = 0;
  ReplayEstimator.prototype.encode = function (transaction, ...args) {
    if (!frozen) {
      const capacity = this.plan.profile.updates * this.profile.hemisphereSamples;
      frozen = {
        estimator: this,
        capacity,
        window: this.profile.batchRays,
        rays: allocate("frozen rays", capacity * 48),
        counts: allocate("frozen counts", Math.ceil(capacity / this.profile.batchRays) * 4),
        expected: allocate("production results", capacity * 32),
        expectedHits: allocate("production native hits", capacity * 96)
      };
      capturing = true;
    }
    try {
      return originalEstimator.call(this, transaction, ...args);
    } finally {
      capturing = false;
    }
  };
  ReplayBatch.prototype.encode = function (command) {
    if (!capturing || this !== frozen.estimator.closest) return originalQuery.call(this, command);
    const offset = windowIndex++ * frozen.window;
    command.copyBufferToBuffer(frozen.estimator.buffer, 24, frozen.counts, (offset / frozen.window) * 4, 4);
    command.copyBufferToBuffer(this.input.batch, 0, frozen.rays, offset * 48, frozen.window * 48);
    originalQuery.call(this, command);
    command.copyBufferToBuffer(
      this.input.batch,
      this.input.resultByteOffset,
      frozen.expected,
      offset * 32,
      frozen.window * 32
    );
    command.copyBufferToBuffer(this.input.output, 0, frozen.expectedHits, offset * 96, frozen.window * 96);
  };
  try {
    try {
      await window.sponzaDemo.frames(1);
    } finally {
      ReplayEstimator.prototype.encode = originalEstimator;
      ReplayBatch.prototype.encode = originalQuery;
    }
    if (!frozen) throw new Error("No production estimator captured");
    await device.queue.onSubmittedWorkDone();
    const counts = await download(frozen.counts);
    const rayCount = counts.reduce((sum, count) => sum + count, 0);
    // Production windows must form one dense, complete flattened ray domain.
    for (let index = 0; index < counts.length; index++) {
      if (counts[index] !== Math.max(0, Math.min(frozen.window, rayCount - index * frozen.window))) {
        throw new Error("Frozen production ray windows are not a dense prefix");
      }
    }
    const source = frozen.estimator.closest;
    const expected = await download(frozen.expected, rayCount * 32);
    const expectedHits = await download(frozen.expectedHits, rayCount * 96);
    const feedback = allocate(
      "isolated VT feedback",
      source.scene.virtualTextures.queryFeedbackBuffers[0].size
    );
    const runners = [];
    for (const size of options.sizes ?? [1024, 8192]) {
      const batch = allocate("batch " + size, size * 80);
      const hits = allocate("hits " + size, size * 96);
      const count = allocate("count " + size, 4);
      const results = allocate("results " + size, frozen.capacity * 32);
      const nativeHits = allocate("native hits " + size, frozen.capacity * 96);
      const query = await ReplayBatch.create(device, source.scene, {
        ...source.input,
        batch,
        output: hits,
        rayCount: size,
        resultByteOffset: size * 48,
        count: { buffer: count, byteOffset: 0 },
        feedback,
        diagnostics: options.diagnostics === true
      });
      batches.push(query);
      const routeCounters = query.routeCounters
        ? allocate("route counters " + size, Math.ceil(rayCount / size) * query.routeCounters.size)
        : null;
      runners.push({ size, batch, hits, count, results, nativeHits, query, routeCounters });
    }
    const samples = [];
    const execute = async (runner, iteration) => {
      const command = ReplayCommand.create(renderer.graphics, "GraphicsContext/one-shot-maintenance");
      const windows = Math.ceil(rayCount / runner.size);
      const queries = device.createQuerySet({ type: "timestamp", count: windows * 2 });
      const resolved = allocate(
        "timestamps",
        windows * 16,
        GPUBufferUsage.QUERY_RESOLVE | GPUBufferUsage.COPY_SRC
      );
      const read = allocate(
        "timestamp read",
        resolved.size,
        GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST
      );
      const encoder = command.gpu_encoder;
      const begin = encoder.beginComputePass.bind(encoder);
      let firstPass = true,
        pair = 0;
      encoder.beginComputePass = (descriptor = {}) => {
        const timestampWrites = { querySet: queries };
        if (firstPass) {
          timestampWrites.beginningOfPassWriteIndex = pair * 2;
          firstPass = false;
        }
        if (descriptor.label === "SCGI/query final status")
          timestampWrites.endOfPassWriteIndex = pair * 2 + 1;
        return begin(
          timestampWrites.beginningOfPassWriteIndex !== undefined ||
            timestampWrites.endOfPassWriteIndex !== undefined
            ? { ...descriptor, timestampWrites }
            : descriptor
        );
      };
      const start = performance.now();
      for (let offset = 0; offset < rayCount; offset += runner.size) {
        const lanes = Math.min(runner.size, rayCount - offset);
        command.writeBuffer(runner.count, 0, new Uint32Array([lanes]).buffer, 0, 4);
        command.copyBufferToBuffer(frozen.rays, offset * 48, runner.batch, 0, lanes * 48);
        firstPass = true;
        runner.query.encode(command);
        if (runner.routeCounters) {
          command.copyBufferToBuffer(
            runner.query.routeCounters,
            0,
            runner.routeCounters,
            (offset / runner.size) * runner.query.routeCounters.size,
            runner.query.routeCounters.size
          );
        }
        command.copyBufferToBuffer(runner.batch, runner.size * 48, runner.results, offset * 32, lanes * 32);
        command.copyBufferToBuffer(runner.hits, 0, runner.nativeHits, offset * 96, lanes * 96);
        pair++;
      }
      encoder.resolveQuerySet(queries, 0, windows * 2, resolved, 0);
      encoder.copyBufferToBuffer(resolved, 0, read, 0, resolved.size);
      command.finish();
      const encodeMs = performance.now() - start;
      await command.gpuDone;
      await read.mapAsync(GPUMapMode.READ);
      const timestamps = new BigUint64Array(read.getMappedRange());
      let gpuMs = 0;
      for (let index = 0; index < windows; index++)
        gpuMs += Number(timestamps[index * 2 + 1] - timestamps[index * 2]) / 1e6;
      read.unmap();
      queries.destroy();
      samples.push({ size: runner.size, iteration, windows, gpuMs, encodeMs });
    };
    for (let iteration = 0; iteration < 8; iteration++) {
      for (const runner of iteration % 2 ? [...runners].reverse() : runners) await execute(runner, iteration);
    }
    const comparisons = [];
    const traversal = [];
    for (const runner of runners) {
      const actual = await download(runner.results, rayCount * 32);
      const hits = await download(runner.nativeHits, rayCount * 96);
      let resultMismatches = 0,
        hitMismatches = 0,
        hitRays = 0;
      for (let lane = 0; lane < actual.length; lane++)
        resultMismatches += Number(actual[lane] !== expected[lane]);
      for (let ray = 0; ray < rayCount; ray++) {
        if (expected[ray * 8 + 3] !== 0) continue;
        hitRays++;
        for (let word = 0; word < 24; word++)
          hitMismatches += Number(hits[ray * 24 + word] !== expectedHits[ray * 24 + word]);
      }
      comparisons.push({ size: runner.size, resultMismatches, hitMismatches, hitRays });
      if (runner.routeCounters) {
        const words = await download(runner.routeCounters);
        const routes = [];
        for (let row = 0; row < words.length; row += 8) {
          routes.push({
            routed: words[row],
            nodes: words[row + 1],
            triangles: words[row + 2],
            coverage: words[row + 3],
            groups: words[row + 4],
            active: words[row + 7]
          });
        }
        const totals = Object.fromEntries(
          ["routed", "nodes", "triangles", "coverage"].map((key) => [
            key,
            routes.reduce((sum, route) => sum + route[key], 0)
          ])
        );
        if (traversal.length && JSON.stringify(totals) !== JSON.stringify(traversal[0].totals)) {
          throw new Error("Frozen query batch sizes execute different traversal work");
        }
        traversal.push({ size: runner.size, routes, totals });
      }
      if (resultMismatches || hitMismatches)
        throw new Error("Frozen query replay output differs: " + JSON.stringify(comparisons));
    }
    return {
      rayCount,
      capacity: frozen.capacity,
      counts: [...counts],
      samples,
      comparisons,
      traversal,
      scene: {
        queryBytes: source.scene.byteLength,
        shards: source.scene.geometries.length,
        arenas: source.scene.arenas.length,
        routes: source.scene.arenas.map((arena) => arena.routes.length),
        materialBins: source.scene.materials.bins.length
      },
      scope:
        "Identical frozen closest-query inputs and full Native material/coverage; not shadow queries or a renderer speed claim"
    };
  } finally {
    await device.queue.onSubmittedWorkDone();
    for (const batch of batches) batch.destroy();
    for (const buffer of resources) buffer.destroy();
  }
};
