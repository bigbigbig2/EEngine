import assert from "node:assert/strict";
import { runGiV3VoxelGpu } from "./gi-v3-voxel-gpu.mjs";
import { GiHybridQuery } from "../../.test-dist/render/gi/v3/GiHybridQuery.js";
import { GI_QUERY_ABI as ABI } from "../../.test-dist/render/gi/v3/GiQueryAbi.js";
import { GPUCommandContext } from "../../.test-dist/framegraph/GPUCommandContext.js";
import { ResourceAccounting } from "../../.test-dist/gpu/ResourceAccounting.js";
import { verifyGiField } from "./reference/gi-v3-field.mjs";
import { verifyGiSpatial } from "./reference/gi-v3-spatial.mjs";

export async function runGiV3QueryGpu(device) {
  const independentField = await verifyGiField(device);
  return runGiV3VoxelGpu(device, async (fixture) => {
    const {
      graphics,
      source,
      snapshot,
      store,
      maskStore,
      alphaStore,
      vtTable,
      feedback,
      feedbackLayout,
      read,
    } = fixture;
    const accounting = new ResourceAccounting();
    const owners = [],
      buffers = [];
    let command;
    const submit = async (encode) => {
      command = GPUCommandContext.create(graphics, "Renderer/visibility-frame");
      encode(command);
      command.finish();
      await command.gpuDone;
    };
    const allocate = (size, usage) => {
      const buffer = device.createBuffer({ size, usage });
      buffers.push(buffer);
      return buffer;
    };
    const epoch = { device: 1, origin: 1, light: 1, environment: 1, camera: 0 };
    const querySets = [];
    const timed = async (encode) => {
      const querySet = device.createQuerySet({ type: "timestamp", count: 2 });
      querySets.push(querySet);
      const resolve = allocate(16, GPUBufferUsage.QUERY_RESOLVE | GPUBufferUsage.COPY_SRC);
      const staging = allocate(16, GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST);
      await submit((command) => {
        encode(command, { querySet, first: 0 });
        command.gpu_encoder.resolveQuerySet(querySet, 0, 2, resolve, 0);
        command.copyBufferToBuffer(resolve, 0, staging, 0, 16);
      });
      await staging.mapAsync(GPUMapMode.READ);
      const ticks = new BigUint64Array(staging.getMappedRange());
      const ns = Number(ticks[1] - ticks[0]);
      staging.unmap();
      return ns;
    };
    const rays = [
      { o: [-0.753, -0.761, -0.2], d: [0, 0, 1], max: 0.5, status: ABI.status.exactHit, t: 0.2 },
      { o: [-0.75, -0.75, 0.2], d: [0, 0, -1], max: 0.5, status: ABI.status.exactHit, t: 0.18 },
      { o: [-0.75, -0.75, 1.1], d: [0, 0, -1], max: 0.3, status: ABI.status.voxelHit, t: 0.1 },
      { o: [0, 0, -0.2], d: [0, 0, 1], max: 1.0, status: ABI.status.miss },
      { o: [-0.75, -0.75, -0.2], d: [0, 0, 0], max: 1, status: ABI.status.fault },
      { o: [2, 2, 2], d: [0, 0, 1], max: 10, status: ABI.status.miss },
      { o: [-0.75, -0.75, -0.4], d: [0, 0, 1], max: 0.5, status: ABI.status.exactHit, t: 0.4 },
      { o: [0, 0, 0.5], d: [1, 1, 1], max: 0.1, status: ABI.status.miss },
      { o: [-0.75, -0.75, -0.2], d: [-0, 0, 1], max: 0.1, status: ABI.status.miss },
    ];
    const input = allocate(rays.length * ABI.inputBytes, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST);
    const bytes = new ArrayBuffer(input.size),
      numbers = new Float32Array(bytes);
    rays.forEach((ray, i) => {
      numbers.set([...ray.o, 0, ...ray.d, ray.max], i * 20);
    });
    device.queue.writeBuffer(input, 0, bytes);
    try {
      const query = await GiHybridQuery.create({
        source: snapshot,
        windows: [{ begin: 0, store }],
        maximumBytes: 8 * 1024 ** 2,
        diagnostics: true,
        diagnosticEnableDistance: true,
        accounting,
      });
      owners.push(query);
      const fieldNs = await timed((command, timing) => query.encode(command, timing));
      const batch = await query.prepareBatch(
        input,
        {
          rayCount: rays.length,
          queueCapacity: rays.length,
          stepsPerRound: 32,
          rounds: 8,
          epoch,
          maximumBytes: 8 * 1024 ** 2,
        },
        accounting,
      );
      owners.unshift(batch);
      await submit((command) => batch.encode(command));
      const states = await read(batch.states),
        values = new Float32Array(states.buffer);
      rays.forEach((ray, i) => {
        assert.equal(states[i * 32 + 24], ray.status, `hybrid status ray=${i}`);
        if (ray.t !== undefined) {
          assert.ok(Math.abs(values[i * 32 + 28] - ray.t) < 2e-5, `nearest hit ray=${i}`);
        }
      });
      const field = await read(query.distance),
        distance = new Float32Array(field.buffer);
      const cells = await read(store.data);
      let positive = 0;
      for (let cell = 0; cell < 512; cell++) {
        const coord = [cell % 8, Math.floor(cell / 8) % 8, Math.floor(cell / 64)];
        const p = coord.map((v) => -1.2 + 0.3 * (v + 0.5));
        p[2] += 0.9;
        let truth = Infinity;
        for (let seed = 0; seed < 512; seed++) {
          if (cells[32 + seed * 8] === 0) {
            continue;
          }
          const low = [seed % 8, Math.floor(seed / 8) % 8, Math.floor(seed / 64)].map((v) => -1.2 + 0.3 * v);
          low[2] += 0.9;
          truth = Math.min(truth, Math.hypot(...p.map((v, a) => Math.max(low[a] - v, 0, v - low[a] - 0.3))));
        }
        assert.ok(distance[cell] <= truth, `independent occupied box lower bound cell=${cell}`);
        if (distance[cell] > 0) {
          positive++;
        }
      }
      const masked = await GiHybridQuery.create({
        source: snapshot,
        windows: [{ begin: 0, store: maskStore }],
        maximumBytes: 8 * 1024 ** 2,
        accounting,
      });
      owners.push(masked);
      await submit((command) => masked.encode(command));
      const maskBatch = await masked.prepareBatch(
        input,
        {
          rayCount: rays.length,
          queueCapacity: rays.length,
          stepsPerRound: 32,
          rounds: 8,
          epoch,
          maximumBytes: 8 * 1024 ** 2,
        },
        accounting,
      );
      owners.unshift(maskBatch);
      await submit((command) => maskBatch.encode(command));
      const maskResult = await read(maskBatch.states),
        maskFloats = new Float32Array(maskResult.buffer);
      assert.equal(maskResult[24], ABI.status.exactHit);
      assert.ok(Math.abs(maskFloats[28] - 0.22) < 2e-5, "MASK continuation remains nearest accepted");
      const prepare = async (query, patches = {}, inputBuffer = input) => {
        const batch = await query.prepareBatch(
          inputBuffer,
          {
            rayCount: rays.length,
            queueCapacity: rays.length,
            stepsPerRound: 1,
            rounds: 1,
            epoch,
            maximumBytes: 8 * 1024 ** 2,
            ...patches,
          },
          accounting,
        );
        owners.unshift(batch);
        return batch;
      };
      const randomCount = 128;
      const randomInput = allocate(
        randomCount * ABI.inputBytes,
        GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
      );
      const randomFloats = new Float32Array(randomCount * 20);
      const randomTruth = [];
      let randomSeed = 0x67ba;
      const random = () => {
        randomSeed = (Math.imul(randomSeed, 1664525) + 1013904223) >>> 0;
        return randomSeed / 2 ** 32;
      };
      for (let i = 0; i < randomCount; i++) {
        const origin = [
          Math.fround((random() - 0.5) * 2.2),
          Math.fround((random() - 0.5) * 2.2),
          Math.fround(i % 2 ? 0.2 : -0.2),
        ];
        const direction = [
          Math.fround((random() - 0.5) * 0.3),
          Math.fround((random() - 0.5) * 0.3),
          i % 2 ? -1 : 1,
        ];
        randomFloats.set([...origin, 0, ...direction, 0.5], i * 20);
        let nearest = Infinity;
        // Independent analytic wall/aperture union, no production DDA/triangle helper.
        for (const z of [0, 0.02]) {
          const t = (z - origin[2]) / direction[2];
          const x = origin[0] + direction[0] * t,
            y = origin[1] + direction[1] * t;
          if (
            t >= 0 &&
            t <= 0.5 &&
            Math.abs(x) <= 1 &&
            Math.abs(y) <= 1 &&
            !(Math.abs(x) < 1 / 6 && Math.abs(y) < 1 / 3)
          ) {
            nearest = Math.min(nearest, t);
          }
        }
        randomTruth.push(nearest);
      }
      device.queue.writeBuffer(randomInput, 0, randomFloats);
      const randomBatch = await prepare(
        query,
        { rayCount: randomCount, queueCapacity: randomCount, stepsPerRound: 32, rounds: 8 },
        randomInput,
      );
      await submit((command) => randomBatch.encode(command));
      const randomStates = await read(randomBatch.states),
        randomValues = new Float32Array(randomStates.buffer);
      randomTruth.forEach((truth, i) => {
        assert.equal(
          randomStates[i * 32 + 24],
          Number.isFinite(truth) ? ABI.status.exactHit : ABI.status.miss,
          `independent wall ray=${i}`,
        );
        if (Number.isFinite(truth)) {
          assert.ok(Math.abs(randomValues[i * 32 + 28] - truth) < 2e-5, `independent wall nearest ray=${i}`);
        }
      });
      const alphaQuery = await GiHybridQuery.create({
        source: snapshot,
        windows: [{ begin: 0, store: alphaStore }],
        maximumBytes: 8 * 1024 ** 2,
        accounting,
      });
      owners.push(alphaQuery);
      await submit((command) => alphaQuery.encode(command));
      const alphaBatch = await prepare(alphaQuery, { stepsPerRound: 32, rounds: 8 });
      device.queue.writeTexture({ texture: vtTable }, new Uint32Array([0, 0]), { bytesPerRow: 8 }, [1, 1]);
      await submit((command) => alphaBatch.encode(command));
      assert.equal(
        (await read(alphaBatch.states))[24],
        ABI.status.missing,
        "evicted native alpha VT is Unknown at the closest intersected surface",
      );
      assert.ok((await read(feedback))[feedbackLayout.wanted] & 1, "query coverage requests missing VT");
      device.queue.writeTexture({ texture: vtTable }, new Uint32Array([0, 1]), { bytesPerRow: 8 }, [1, 1]);
      const recoveredAlpha = await prepare(alphaQuery, { stepsPerRound: 32, rounds: 8 });
      await submit((command) => recoveredAlpha.encode(command));
      assert.equal(
        (await read(recoveredAlpha.states))[24],
        ABI.status.exactHit,
        "native coverage recovers after page publication",
      );
      const beforeReservation = query.allocatedBytes;
      const releaseReservation = query.reserveBatch(8 * 1024 ** 2 - beforeReservation);
      let admissionError;
      try {
        await prepare(query);
      } catch (error) {
        admissionError = error;
      }
      assert.ok(admissionError instanceof RangeError && /owner admission/.test(admissionError.message));
      releaseReservation();
      assert.equal(
        query.allocatedBytes,
        beforeReservation,
        "failed batch admission does not leak reservation",
      );
      const continued = await prepare(query);
      await submit((command) => continued.encode(command));
      const first = await read(continued.states);
      assert.ok(
        first.some((value, i) => i % 32 === 24 && value === ABI.status.budget),
        "step exhaustion is resumable, never sky",
      );
      command = GPUCommandContext.create(graphics, "Renderer/visibility-frame");
      continued.encode(command);
      command.abort(new Error("M3 resume abort"));
      const abortedState = await read(continued.states);
      assert.deepEqual(abortedState, first, "aborted resume does not advance submitted continuation");
      command = GPUCommandContext.create(graphics, "Renderer/visibility-frame");
      let epochRejected = false;
      try {
        continued.encode(command, { ...epoch, light: 2 });
      } catch {
        epochRejected = true;
      }
      assert.equal(epochRejected, true);
      command.abort();
      for (let i = 0; i < 16; i++) {
        await submit((command) => continued.encode(command));
      }
      const final = await read(continued.states);
      rays.forEach((ray, i) => {
        assert.equal(final[i * 32 + 24], states[i * 32 + 24], "continued semantic status");
        if (ray.t !== undefined) {
          assert.equal(final[i * 32 + 28], states[i * 32 + 28], "continued exact hit t");
        }
      });
      const screen = await prepare(query, { epoch: { ...epoch, camera: 7 } });
      await submit((command) => screen.encode(command));
      command = GPUCommandContext.create(graphics, "Renderer/visibility-frame");
      let screenRejected = false;
      try {
        screen.encode(command);
      } catch {
        screenRejected = true;
      }
      assert.equal(screenRejected, true, "screen rays never resume into a later camera frame");
      command.abort();
      const overflow = await prepare(query, { queueCapacity: 1 });
      await submit((command) => overflow.encode(command));
      const overflowState = await read(overflow.states);
      for (let i = 0; i < rays.length; i++) {
        assert.equal(
          overflowState[i * 32 + 24],
          ABI.status.overflow,
          "queue overflow rejects the whole cohort",
        );
      }
      const missing = await GiHybridQuery.create({
        source: snapshot,
        windows: [],
        maximumBytes: 8 * 1024 ** 2,
        accounting,
      });
      owners.push(missing);
      await submit((command) => missing.encode(command));
      const missingBatch = await prepare(missing, { stepsPerRound: 32, rounds: 4 });
      await submit((command) => missingBatch.encode(command));
      assert.equal(
        (await read(missingBatch.states))[24],
        ABI.status.missing,
        "unbuilt geometry cannot become empty",
      );
      command = GPUCommandContext.create(graphics, "Renderer/visibility-frame");
      const staleQuery = await GiHybridQuery.create({
        source: snapshot,
        windows: [{ begin: 0, store }],
        maximumBytes: 8 * 1024 ** 2,
        accounting,
      });
      owners.push(staleQuery);
      command.uploadRegions([
        {
          destination: store.data,
          destinationOffset: 16,
          bytes: new Uint8Array(new Uint32Array([0]).buffer),
        },
      ]);
      staleQuery.encode(command);
      command.uploadRegions([
        {
          destination: store.data,
          destinationOffset: 16,
          bytes: new Uint8Array(new Uint32Array([snapshot.generation]).buffer),
        },
      ]);
      command.finish();
      await command.gpuDone;
      const staleBatch = await prepare(staleQuery, { stepsPerRound: 32, rounds: 4 });
      await submit((command) => staleBatch.encode(command));
      assert.equal((await read(staleBatch.states))[24], ABI.status.stale);
      const outsideInput = allocate(input.size, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST);
      const outsideBytes = bytes.slice(0),
        outsideFloats = new Float32Array(outsideBytes);
      outsideFloats.set([0, -0.753, 0.01, 0, 1, 0, 0, 0.1]);
      device.queue.writeBuffer(outsideInput, 0, outsideBytes);
      command = GPUCommandContext.create(graphics, "Renderer/visibility-frame");
      const outsideQuery = await GiHybridQuery.create({
        source: snapshot,
        windows: [{ begin: 0, store }],
        maximumBytes: 8 * 1024 ** 2,
        accounting,
      });
      owners.push(outsideQuery);
      outsideQuery.encode(command);
      command.uploadRegions([
        {
          destination: outsideQuery.nodes,
          destinationOffset: 0,
          bytes: new Uint8Array(new Float32Array([-0.5]).buffer),
        },
        {
          destination: outsideQuery.nodes,
          destinationOffset: 16,
          bytes: new Uint8Array(new Float32Array([-0.1]).buffer),
        },
      ]);
      command.finish();
      await command.gpuDone;
      const outsideBatch = await prepare(outsideQuery, { stepsPerRound: 32, rounds: 4 }, outsideInput);
      await submit((command) => outsideBatch.encode(command));
      assert.equal(
        (await read(outsideBatch.states))[24],
        ABI.status.outside,
        "uncovered ray inside complete scene bounds is Unknown, not sky",
      );
      const rejected = await GiHybridQuery.create({
        source: snapshot,
        windows: [{ begin: 0, store }],
        maximumBytes: 8 * 1024 ** 2,
        accounting,
      });
      owners.push(rejected);
      command = GPUCommandContext.create(graphics, "Renderer/visibility-frame");
      const savedControl = await read(snapshot.control);
      command.uploadRegions([
        {
          destination: snapshot.control,
          destinationOffset: 0,
          bytes: new Uint8Array(new Uint32Array([1, 0, 0, 0, 0]).buffer),
        },
      ]);
      rejected.encode(command);
      command.uploadRegions([
        {
          destination: snapshot.control,
          destinationOffset: 0,
          bytes: new Uint8Array(savedControl.buffer, 0, 20),
        },
      ]);
      command.finish();
      await command.gpuDone;
      const rejectedBatch = await prepare(rejected, { stepsPerRound: 32, rounds: 4 });
      await submit((command) => rejectedBatch.encode(command));
      assert.equal(
        (await read(rejectedBatch.states))[24],
        ABI.status.fault,
        "capacity fault never publishes a partial miss",
      );
      // Exact self exclusion preserves the next surface in the same instance.
      const selfInput = allocate(input.size, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST);
      const selfBytes = bytes.slice(0),
        selfWords = new Uint32Array(selfBytes);
      const attachments = await read(store.attachments);
      const hitAttachment = states[26],
        at = hitAttachment * 24;
      selfWords.set(attachments.subarray(at, at + 4), 8);
      selfWords.set(attachments.subarray(at + 4, at + 8), 12);
      selfWords.set([states[27], new Uint32Array(new Float32Array([0.205]).buffer)[0], 1, 0], 16);
      device.queue.writeBuffer(selfInput, 0, selfBytes);
      const selfBatch = await prepare(query, { stepsPerRound: 32, rounds: 8 }, selfInput);
      await submit((command) => selfBatch.encode(command));
      const selfState = await read(selfBatch.states);
      assert.equal(selfState[24], ABI.status.exactHit);
      assert.ok(
        Math.abs(new Float32Array(selfState.buffer)[28] - 0.22) < 2e-5,
        "self rejects one primitive-side, not its instance",
      );

      const baseline = await GiHybridQuery.create({
        source: snapshot,
        windows: [{ begin: 0, store }],
        diagnostics: true,
        maximumBytes: 8 * 1024 ** 2,
        accounting,
      });
      owners.push(baseline);
      const baselineBuildNs = await timed((command, timing) => baseline.encode(command, timing));
      const baseBatch = await prepare(baseline, { stepsPerRound: 32, rounds: 8 });
      const baseNs = await timed((command, timing) => baseBatch.encode(command, epoch, timing));
      const fieldBatch = await prepare(query, { stepsPerRound: 32, rounds: 8 });
      const fieldQueryNs = await timed((command, timing) => fieldBatch.encode(command, epoch, timing));
      const baseStates = await read(baseBatch.states),
        fieldStates = await read(fieldBatch.states);
      assert.deepEqual(fieldStates, baseStates, "diagnostic distance disable changes no result/locator/side");
      // A one-cell sparse occupancy probe using an actual fixture cell. This
      // isolates distance/DDA cost; it is not a full-scene coverage claim.
      const geometryWords = await read(store.data);
      const sparseWords = geometryWords.slice();
      for (let cell = 0; cell < 512; cell++) {
        const at = 32 + cell * 8;
        if (cell !== 64) {
          sparseWords[at] = 0;
        }
      }
      const sparseQueries = [];
      command = GPUCommandContext.create(graphics, "Renderer/visibility-frame");
      command.uploadRegions([
        { destination: store.data, destinationOffset: 0, bytes: new Uint8Array(sparseWords.buffer) },
      ]);
      for (const disabled of [false, true]) {
        const query = await GiHybridQuery.create({
          source: snapshot,
          windows: [{ begin: 0, store }],
          diagnosticEnableDistance: !disabled,
          diagnostics: true,
          maximumBytes: 8 * 1024 ** 2,
          accounting,
        });
        owners.push(query);
        query.encode(command);
        sparseQueries.push(query);
      }
      command.uploadRegions([
        { destination: store.data, destinationOffset: 0, bytes: new Uint8Array(geometryWords.buffer) },
      ]);
      command.finish();
      await command.gpuDone;
      const workCount = 4096,
        sparseInput = allocate(workCount * ABI.inputBytes, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST);
      const sparseInputBytes = new Float32Array(workCount * 20);
      for (let i = 0; i < workCount; i++) {
        sparseInputBytes.set([-0.45, -0.45 + (i % 31) * 0.001, 0.45, 0, 1, 0.1, 0.05, 0.35], i * 20);
      }
      device.queue.writeBuffer(sparseInput, 0, sparseInputBytes);
      const sparseBatches = [];
      for (const query of sparseQueries) {
        const batch = await query.prepareBatch(
          sparseInput,
          {
            rayCount: workCount,
            queueCapacity: workCount,
            stepsPerRound: 32,
            rounds: 2,
            epoch,
            maximumBytes: 8 * 1024 ** 2,
          },
          accounting,
        );
        owners.unshift(batch);
        sparseBatches.push(batch);
      }
      await submit((command) => sparseBatches.forEach((batch) => batch.encode(command)));
      const sparseResults = await read(sparseBatches[0].states),
        plainResults = await read(sparseBatches[1].states);
      assert.deepEqual(sparseResults, plainResults, "sparse distance steps agree with DDA");
      const sparseCounters = await read(sparseBatches[0].control),
        plainCounters = await read(sparseBatches[1].control);
      assert.ok(
        sparseCounters[4] > 0 && sparseCounters[3] < plainCounters[3],
        "nonzero actual distance jumps save cell work",
      );
      const samples = [[], []];
      for (let repeat = 0; repeat < 7; repeat++) {
        for (const index of repeat % 2 ? [1, 0] : [0, 1]) {
          samples[index].push(
            await timed((command, timing) => {
              // Reset the same submitted buffers to replay the frozen ray cohort;
              // production resumes Budget rays and never restarts valid results.
              sparseBatches[index].started = false;
              sparseBatches[index].encode(command, epoch, timing);
            }),
          );
        }
      }
      const sparseCost = {
        distanceNs: samples[0],
        ddaNs: samples[1],
        steps: sparseCounters[3],
        ddaSteps: plainCounters[3],
        skipped: sparseCounters[4],
      };
      const spatial = await verifyGiSpatial(device, fixture, accounting);
      return {
        independentField,
        spatial,
        rays: rays.length,
        independentRays: randomCount,
        nativeAlphaMissingAndRecovery: true,
        ownerAdmission: true,
        positiveBounds: positive,
        maskContinuation: true,
        continuation: true,
        overflow: true,
        self: true,
        missingAndStale: true,
        sparseCost,
        timingsNs: {
          field: fieldNs,
          masksOnly: baselineBuildNs,
          distanceQuery: fieldQueryNs,
          ddaQuery: baseNs,
        },
        counters: Array.from((await read(fieldBatch.control)).subarray(0, 9)),
      };
    } finally {
      if (command && !command.closed) {
        command.abort();
      }
      for (const owner of owners) {
        await owner.retire();
      }
      for (const buffer of buffers) {
        buffer.destroy();
      }
      for (const querySet of querySets) {
        querySet.destroy();
      }
      assert.equal(accounting.snapshot().totalBytes, 0, "all query/candidate/queue resources retire");
    }
  });
}
