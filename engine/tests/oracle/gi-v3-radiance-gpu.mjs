import assert from "node:assert/strict";
import { runGiV3VoxelGpu } from "./gi-v3-voxel-gpu.mjs";
import { GiRadianceSolver } from "../../.test-dist/render/gi/v3/GiRadianceSolver.js";
import { GiHybridQuery } from "../../.test-dist/render/gi/v3/GiHybridQuery.js";
import { GPULightCollection } from "../../.test-dist/gpu/LightDatabase.js";
import { SceneLights } from "../../.test-dist/scene/Scene.js";
import { GPUCommandContext } from "../../.test-dist/framegraph/GPUCommandContext.js";
import { ResourceAccounting } from "../../.test-dist/gpu/ResourceAccounting.js";
import { decodeFloat16 } from "../../.test-dist/core/Float16.js";
import { giRadianceFixture } from "./reference/gi-v3-radiance-fixture.mjs";
import { verifyGiRadianceMath } from "./reference/gi-v3-radiance-math.mjs";
import { GPUDatabase } from "../../.test-dist/gpu/GPUDatabase.js";
import { PhysicalEnvironmentRuntime } from "../../.test-dist/render/environment/PhysicalEnvironmentRuntime.js";
import { PhysicalEnvironmentInput } from "../../.test-dist/render/environment/PhysicalEnvironmentState.js";

export async function runGiV3RadianceGpu(device) {
  const math = await verifyGiRadianceMath(device);
  return runGiV3VoxelGpu(device, async (fixture) => {
    const { graphics, read } = fixture;
    const ledger = new ResourceAccounting(),
      lights = new GPULightCollection(graphics, new SceneLights());
    const environment = device.createTexture({
      size: [1, 1],
      format: "rgba16float",
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
    });
    device.queue.writeTexture(
      { texture: environment },
      new Uint16Array([0x3c00, 0x4000, 0x4200, 0x3c00]),
      { bytesPerRow: 8 },
      [1, 1],
    );
    let command,
      solver,
      query,
      retains = 0,
      local;
    let single, directSolver, physical, physicalSolver, cloudSolver, twoSided, sideSolver;
    const submit = async (fn) => {
      command = GPUCommandContext.create(graphics, "Renderer/visibility-frame");
      fn(command);
      command.finish();
      await command.gpuDone;
    };
    try {
      await submit((command) => lights.build(command));
      local = await giRadianceFixture(device, fixture, ledger);
      query = local.query;
      const store = local.store;
      solver = await GiRadianceSolver.create({
        query,
        lighting: {
          lightEpoch: 1,
          environmentEpoch: 1,
          lights,
          environment: environment.createView(),
          sunDirection: [0, 0, 1],
          sunIrradiance: [0, 0, 0],
          retain: () => {
            retains++;
            return { valid: true, release: () => retains-- };
          },
        },
        settings: {
          batchCapacity: 512,
          querySteps: 32,
          queryRounds: 8,
          maximumBytes: 64 * 1024 ** 2,
          deviceEpoch: 1,
          originEpoch: 1,
        },
        accounting: ledger,
      });
      command = GPUCommandContext.create(graphics, "Renderer/visibility-frame");
      solver.encode(command);
      command.abort(new Error("M4 seed abort"));
      assert.equal(solver.publishedParity, 0);
      await submit((command) => {
        solver.encode(command);
        solver.encode(command);
      });
      assert.equal(solver.completedSweeps, 0);
      const candidate = await read(solver.domains[0].values[1]);
      assert.ok(
        candidate.some((v, i) => i % 8 === 7 && v === 1),
        "ordinary direct/emission seed initialized",
      );
      const data = await read(store.data),
        attributes = await read(store.attributes);
      for (let cell = 0; cell < 512; cell++) {
        if (data[32 + cell * 8] !== 1 || data[32 + cell * 8 + 6] !== 1) continue;
        assert.equal(candidate[cell * 8 + 7], 1);
        assert.equal(
          decodeFloat16(candidate[cell * 8] & 65535),
          decodeFloat16(attributes[cell * 16 + 4] & 65535),
          "Le injected once in direct seed",
        );
      }
      for (let i = 1; i < solver.sweepChunks; i++) await submit((command) => solver.encode(command));
      assert.equal(solver.completedSweeps, 1);
      assert.equal(solver.publishedParity, 1);
      const previous = await read(solver.domains[0].values[1]);
      command=GPUCommandContext.create(graphics,"Renderer/visibility-frame");solver.encode(command);command.abort(new Error("M4 Jacobi abort"));
      assert.equal(solver.publishedParity,1);assert.equal(solver.completedSweeps,1);
      assert.deepEqual(await read(solver.domains[0].values[1]),previous,"aborted Jacobi preserves entire previous publication");
      const beforeRejected=ledger.snapshot().totalBytes;
      let capacityError;
      try {await GiRadianceSolver.create({query,lighting:solver.lighting,settings:{...solver.settings,maximumBytes:1},accounting:ledger});}
      catch(error){capacityError=error;}
      assert.ok(capacityError instanceof RangeError);assert.equal(ledger.snapshot().totalBytes,beforeRejected,"whole solver capacity rejected before allocations");
      let analyticRays = 0,
        analyticHits = 0;
      for (let i = 0; i < solver.sweepChunks; i++) {
        await submit((command) => solver.encode(command));
        if (i === 0) {
          const rayWords = await read(solver.rays),
            rf = new Float32Array(rayWords.buffer),
            surfaceWords = await read(solver.surfaces),
            sf = new Float32Array(surfaceWords.buffer),
            order = await read(solver.domains[0].schedule),
            actual = await read(solver.domains[0].values[0]);
          for (let lane = 0; lane < 512; lane++) {
            if (sf[lane * 28 + 7] === 0) continue;
            let total = 0;
            for (let r = 0; r < 3; r++) {
              const at = (lane * 3 + r) * 20,
                o = Array.from(rf.subarray(at, at + 3)),
                d = Array.from(rf.subarray(at + 4, at + 7));
              let nearest = Infinity;
              for (const z of [0, 1]) {
                if (Math.abs(d[2]) < 1e-12) continue;
                const t = (z - o[2]) / d[2],
                  x = o[0] + t * d[0],
                  y = o[1] + t * d[1];
                // top triangle is reflected in X to face downward.
                const inside = z === 0 ? x >= -1 && y >= -1 && x + y <= 0 : x <= 1 && y >= -1 && y <= x;
                if (t > 1e-5 && inside) nearest = Math.min(nearest, t);
              }
              total += Number.isFinite(nearest) ? 2 : 1;
              analyticHits += Number.isFinite(nearest) ? 1 : 0;
              analyticRays++;
            }
            const expected = 2 + (sf[lane * 28 + 12] * total) / 3,
              observed = decodeFloat16(
                actual[
                  (lane < order[0]
                    ? order[4 + lane]
                    : lane - order[0] < order[1]
                      ? order[4 + 512 + lane - order[0]]
                      : order[4 + 1024 + lane - order[0] - order[1]]) * 8
                ] & 65535,
              );
            assert.ok(
              Math.abs(observed - expected) < 0.003,
              `actual cosine ray/independent two-triangle reference ${observed}/${expected}`,
            );
          }
        }
      }
      assert.ok(
        analyticHits > 0 && analyticHits < analyticRays,
        "actual gather has both accepted transport and confirmed environment",
      );
      assert.equal(solver.completedSweeps, 2);
      const next = await read(solver.domains[0].values[0]);
      assert.ok(
        next.some((v, i) => i % 8 === 0 && decodeFloat16(v & 65535) > decodeFloat16(previous[i] & 65535)),
        "nonzero indirect bounce from previous B/sky",
      );
      assert.equal(
        (await read(solver.publications[solver.publishedParity]))[0],
        0,
        "radiance publication fault-free",
      );
      for (let i = 0; i < solver.sweepChunks; i++) await submit((command) => solver.encode(command));
      const higher = await read(solver.domains[0].values[1]);
      assert.ok(
        higher.some((v, i) => i % 8 === 0 && v !== next[i]),
        "subsequent multi-bounce Jacobi sweep changes B",
      );
      single = await giRadianceFixture(device, fixture, ledger, false);
      lights.pointLights.set(0, {
        position: [0, 0, 2],
        color: [10, 20, 30],
        distance: 0,
        radius: 0,
        flags: 0,
        near_clip_distance: 0,
        shadow_id: 0,
      });
      lights.spotLights.set(0, {
        position: [0, 0, 2],
        direction: [0, 0, -1],
        color: [2, 4, 6],
        distance: 0,
        radius: 0,
        coneCos: 0.5,
        penumbraCos: 0.8,
        flags: 0,
        near_clip_distance: 0,
        shadow_id: 0,
      });
      lights.directionalLights.set(0, {
        direction: [0, 0, -1],
        color: [1, 2, 3],
        disk_radius: 0,
        flags: 0,
        near_clip_distance: 0,
        shadow_id: 0,
      });
      await GPUDatabase.preparePipelines(graphics);
      await submit((command) => lights.database.update(command, true));
      directSolver = await GiRadianceSolver.create({
        query: single.query,
        lighting: {
          lightEpoch: 2,
          environmentEpoch: 1,
          lights,
          environment: environment.createView(),
          sunDirection: [0, 0, 1],
          sunIrradiance: [Math.PI, Math.PI * 2, Math.PI * 3],
          retain: () => {
            retains++;
            return { valid: true, release: () => retains-- };
          },
        },
        settings: {
          batchCapacity: 512,
          querySteps: 32,
          queryRounds: 8,
          maximumBytes: 64 * 1024 ** 2,
          deviceEpoch: 1,
          originEpoch: 1,
        },
        accounting: ledger,
      });
      await submit((command) => directSolver.encode(command));
      const directValues = await read(directSolver.domains[0].values[1]),
        positions = await read(directSolver.surfaces),
        pf = new Float32Array(positions.buffer);
      let checked = 0;
      for (let i = 0; i < 512; i++) {
        if (pf[i * 28 + 7] === 0) continue;
        const x = pf[i * 28],
          y = pf[i * 28 + 1],
          z = pf[i * 28 + 2],
          d = Math.hypot(x, y, 2 - z),
          c = (2 - z) / d;
        const spot = Math.max(0, Math.min(1, (c - 0.5) / 0.3)),
          atten = spot * spot * (3 - 2 * spot);
        const incident = Math.PI + 1 + (10 * c) / (d * d) + (2 * atten * c) / (d * d);
        const expected = 2 + (decodeFloat16(0x3266) * incident) / Math.PI;
        const schedule = await read(directSolver.domains[0].schedule);
        const actual = decodeFloat16(directValues[schedule[4 + i] * 8] & 65535);
        assert.ok(
          Math.abs(actual - expected) < 0.005,
          `sun/directional/point/spot direct one-time ${i}: ${actual}/${expected}`,
        );
        checked++;
      }
      assert.ok(checked > 0);
      twoSided = await giRadianceFixture(device, fixture, ledger, false, true);
      sideSolver = await GiRadianceSolver.create({
        query: twoSided.query,
        lighting: {
          lightEpoch: 5,
          environmentEpoch: 1,
          lights,
          environment: environment.createView(),
          sunDirection: [0, 0, 1],
          sunIrradiance: [Math.PI, Math.PI, Math.PI],
          retain: () => {
            retains++;
            return { valid: true, release: () => retains-- };
          },
        },
        settings: {
          batchCapacity: 512,
          querySteps: 32,
          queryRounds: 8,
          maximumBytes: 64 * 1024 ** 2,
          deviceEpoch: 1,
          originEpoch: 1,
        },
        accounting: ledger,
      });
      for (let i = 0; i < sideSolver.sweepChunks; i++) await submit((command) => sideSolver.encode(command));
      const sides = await read(twoSided.store.attachments),
        sideData = await read(twoSided.store.data),
        sideB = await read(sideSolver.domains[1].values[sideSolver.publishedParity]);
      let sidePairs = 0;
      for (let i = 0; i + 1 < sideData[2]; i += 2) {
        assert.equal(sides[i * 24 + 11], 0);
        assert.equal(sides[(i + 1) * 24 + 11], 1);
        const front = decodeFloat16(sideB[i * 8] & 65535),
          back = decodeFloat16(sideB[(i + 1) * 8] & 65535);
        assert.ok(
          front > back && Math.abs(back - 2) < 0.001,
          "thin single triangle front/back direct radiance stays separate",
        );
        sidePairs++;
      }
      assert.ok(sidePairs > 0);
      const adapter = await navigator.gpu.requestAdapter();
      assert.ok(adapter);
      assert.ok(adapter.limits.maxStorageBuffersPerShaderStage >= 16);
      const lossDevice = await adapter.requestDevice({
          requiredLimits: { maxStorageBuffersPerShaderStage: 16 },
        }),
        lossLedger = new ResourceAccounting();
      const lossFixture = await giRadianceFixture(lossDevice, fixture, lossLedger, false);
      const lossLights = new GPULightCollection(lossFixture.graphics, new SceneLights());
      let lossCommand = GPUCommandContext.create(lossFixture.graphics, "Renderer/visibility-frame");
      lossLights.build(lossCommand);
      lossCommand.finish();
      await lossCommand.gpuDone;
      const lossSky = lossDevice.createTexture({
        size: [1, 1],
        format: "rgba16float",
        usage: GPUTextureUsage.TEXTURE_BINDING,
      });
      let lossRetains = 0;
      const lossSolver = await GiRadianceSolver.create({
        query: lossFixture.query,
        lighting: {
          lightEpoch: 1,
          environmentEpoch: 1,
          lights: lossLights,
          environment: lossSky.createView(),
          sunDirection: [0, 0, 1],
          sunIrradiance: [0, 0, 0],
          retain: () => {
            lossRetains++;
            return { valid: true, release: () => lossRetains-- };
          },
        },
        settings: {
          batchCapacity: 128,
          querySteps: 16,
          queryRounds: 4,
          maximumBytes: 32 * 1024 ** 2,
          deviceEpoch: 2,
          originEpoch: 1,
        },
        accounting: lossLedger,
      });
      lossCommand = GPUCommandContext.create(lossFixture.graphics, "Renderer/visibility-frame");
      lossSolver.encode(lossCommand);
      lossCommand.finish();
      await lossCommand.gpuDone;
      lossDevice.destroy();
      await lossDevice.lost;
      await lossSolver.retire();
      await lossSolver.retire();
      await lossFixture.retire();
      lossLights.destroy();
      lossSky.destroy();
      assert.equal(lossRetains, 0);
      assert.equal(
        lossLedger.snapshot().totalBytes,
        0,
        "M4 device loss releases solver banks/schedules/query and lease",
      );
      physical = new PhysicalEnvironmentRuntime(device);
      physicalSolver = await GiRadianceSolver.create({
        query: single.query,
        lighting: {
          lightEpoch: 3,
          environmentEpoch: 2,
          lights,
          environment: environment.createView(),
          physical: { parameters: physical.parameters, luts: physical.luts, ibl: null, clouds: null },
          sunDirection: [0, 0, 1],
          sunIrradiance: [0, 0, 0],
          retain: () => {
            retains++;
            return { valid: true, release: () => retains-- };
          },
        },
        settings: {
          batchCapacity: 512,
          querySteps: 32,
          queryRounds: 8,
          maximumBytes: 64 * 1024 ** 2,
          deviceEpoch: 1,
          originEpoch: 1,
        },
        accounting: ledger,
      });
      const physicalInput = new PhysicalEnvironmentInput();
      physicalInput.weather.configure({ enabled: true, coverage: 0 });
      await physical.preparePipelines(false);
      await physical.clouds.prepare();
      command = GPUCommandContext.create(graphics, "Renderer/visibility-frame");
      const physicalSnapshot = physicalInput.snapshot(),
        generation = physical.record(command.gpu_encoder, physicalSnapshot);
      if (generation !== null)
        physical.writeParameters((buffer, data) => command.writeBuffer(buffer, 0, data, 0, data.byteLength));
      const physicalView = physical.selectView(command, physicalSnapshot, [0, 0, 0], false, {});
      command.finish();
      await command.gpuDone;
      if (generation !== null) physical.commit(generation, command.gpuDone);
      physical.commitViews(command.gpuDone);
      assert.ok(physicalView.clouds);
      cloudSolver = await GiRadianceSolver.create({
        query: single.query,
        lighting: {
          lightEpoch: 4,
          environmentEpoch: 3,
          lights,
          environment: environment.createView(),
          physical: physicalView,
          sunDirection: [0, 0, 1],
          sunIrradiance: [0, 0, 0],
          retain: () => {
            retains++;
            physical.clouds.retain(physicalView.clouds);
            return {
              valid: true,
              release: () => {
                retains--;
                physical.clouds.releaseSelection(physicalView.clouds, Promise.resolve());
              },
            };
          },
        },
        settings: {
          batchCapacity: 512,
          querySteps: 32,
          queryRounds: 8,
          maximumBytes: 64 * 1024 ** 2,
          deviceEpoch: 1,
          originEpoch: 1,
        },
        accounting: ledger,
      });
      await submit((command) => cloudSolver.encode(command));
      assert.equal(
        (await read(cloudSolver.control))[0],
        0,
        "physical atmosphere/cloud direct variant executes",
      );
      for (let i = 1; i < cloudSolver.sweepChunks; i++)
        await submit((command) => cloudSolver.encode(command));
      const timestamps = device.createQuerySet({ type: "timestamp", count: 16 }),
        resolve = device.createBuffer({
          size: 128,
          usage: GPUBufferUsage.QUERY_RESOLVE | GPUBufferUsage.COPY_SRC,
        }),
        times = device.createBuffer({ size: 128, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST });
      await submit((command) => {
        cloudSolver.encode(command, {
          querySet: timestamps,
          first: 0,
          shadows: [2, 4, 6, 8],
          gather: 10,
          hitResolve: 12,
          update: 14,
        });
        command.gpu_encoder.resolveQuerySet(timestamps, 0, 16, resolve, 0);
        command.copyBufferToBuffer(resolve, 0, times, 0, 128);
      });
      await times.mapAsync(GPUMapMode.READ);
      const ticks = new BigUint64Array(times.getMappedRange());
      const timings = Array.from({ length: 8 }, (_, i) => Number(ticks[i * 2 + 1] - ticks[i * 2]));
      times.unmap();
      times.destroy();
      resolve.destroy();
      timestamps.destroy();
      assert.ok(timings.every((v) => Number.isFinite(v) && v >= 0));
      return {
        scope: "M4 real two-plane Jacobi integration",
        math,
        analyticRays,
        analyticHits,
        directSurfaces: checked,
        ordinarySeed: true,
        abort: true,
        sweeps: solver.completedSweeps,
        refreshBound: solver.refreshBound,
        physicalCloud: true,
        sidePairs,
        deviceLoss: true,
        timingsNs: {
          total: timings[0],
          shadowQueries: timings.slice(1, 5),
          gatherQuery: timings[5],
          hitResolve: timings[6],
          update: timings[7],
        },
        retains,
      };
    } finally {
      if (command && !command.closed) command.abort();
      await physicalSolver?.retire();
      await cloudSolver?.retire();
      await sideSolver?.retire();
      await twoSided?.retire();
      physical?.destroy();
      await directSolver?.retire();
      await solver?.retire();
      await single?.retire();
      await local?.retire();
      lights.destroy();
      environment.destroy();
      assert.equal(retains, 0);
      assert.equal(ledger.snapshot().totalBytes, 0);
    }
  });
}
