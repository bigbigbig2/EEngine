import assert from "node:assert/strict";
import { countGiEncoding } from "./reference/gi-v3-encoding.mjs";
import { giScreenWgsl, GI_SCREEN_DEPTH_WGSL } from "../../.test-dist/shaders/gi_screen.js";
import { runGiV3VoxelGpu } from "./gi-v3-voxel-gpu.mjs";
import { GiRadianceSolver } from "../../.test-dist/render/gi/v3/GiRadianceSolver.js";
import { GI_SCREEN_ABI } from "../../.test-dist/render/gi/v3/GiScreenAbi.js";
import { GiView } from "../../.test-dist/render/gi/v3/GiView.js";
import { GPULightCollection } from "../../.test-dist/gpu/LightDatabase.js";
import { SceneLights } from "../../.test-dist/scene/Scene.js";
import { GPUCommandContext } from "../../.test-dist/framegraph/GPUCommandContext.js";
import { ResourceAccounting } from "../../.test-dist/gpu/ResourceAccounting.js";
import { decodeFloat16 } from "../../.test-dist/core/Float16.js";
import { giRadianceFixture } from "./reference/gi-v3-radiance-fixture.mjs";
import { verifyGiScreenMath, verifyGiNearestDecision } from "./reference/gi-v3-screen-math.mjs";
import { FrameGraph, FrameGraphContext } from "../../.test-dist/framegraph/FrameGraph.js";
import { giScreenFixture } from "./reference/gi-v3-screen-fixture.mjs";

const guideWords = GI_SCREEN_ABI.guideBytes / 4;

async function readTexture(device, texture) {
  const bytes = texture.format === "r32float" ? 4 : 8,
    row = Math.ceil((texture.width * bytes) / 256) * 256;
  const buffer = device.createBuffer({
    size: row * texture.height,
    usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
  });
  const encoder = device.createCommandEncoder();
  encoder.copyTextureToBuffer({ texture }, { buffer, bytesPerRow: row }, [texture.width, texture.height]);
  device.queue.submit([encoder.finish()]);
  await buffer.mapAsync(GPUMapMode.READ);
  const data = new Uint8Array(buffer.getMappedRange()),
    output = [];
  for (let y = 0; y < texture.height; y++) {
    const values =
      texture.format === "r32float"
        ? new Float32Array(data.buffer, y * row, texture.width)
        : new Uint16Array(data.buffer, y * row, texture.width * 4);
    output.push(...Array.from(values, (v) => (texture.format === "r32float" ? v : decodeFloat16(v))));
  }
  buffer.unmap();
  buffer.destroy();
  return output;
}
export async function runGiV3ScreenGpu(device) {
  for (const [physical, clouds] of [
    [false, false],
    [true, false],
    [true, true],
  ]) {
    const module = device.createShaderModule({
      label: "GI V3 M5 compile",
      code: giScreenWgsl(physical, clouds),
    });
    const info = await module.getCompilationInfo();
    const errors = info.messages.filter((message) => message.type === "error");
    assert.equal(errors.length, 0, JSON.stringify(errors.map((e) => ({ line: e.lineNum, text: e.message }))));
  }
  const module = device.createShaderModule({ code: GI_SCREEN_DEPTH_WGSL });
  assert.equal((await module.getCompilationInfo()).messages.filter((m) => m.type === "error").length, 0);
  return runGiV3VoxelGpu(device, async (fixture) => {
    const ledger = new ResourceAccounting(),
      local = await giRadianceFixture(device, fixture, ledger);
    const lights = new GPULightCollection(local.graphics, new SceneLights());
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
    let solver, screen, view, secondScreen, secondView, worldScreen, worldView, command;
    const submit = async (fn) => {
      command = GPUCommandContext.create(local.graphics, "Renderer/visibility-frame");
      fn(command);
      command.finish();
      await command.gpuDone;
    };
    try {
      await submit((command) => lights.build(command));
      solver = await GiRadianceSolver.create({
        query: local.query,
        lighting: {
          lightEpoch: 1,
          environmentEpoch: 1,
          lights,
          environment: environment.createView(),
          sunDirection: [0, 0, 1],
          sunIrradiance: [0, 0, 0],
          retain: () => ({ valid: true, release() {} }),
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
      for (let i = 0; i < solver.sweepChunks; i++) await submit((command) => solver.encode(command));
      screen = await giScreenFixture(device, 17, 19, ledger);
      view = await GiView.create({
        guide: screen.guide,
        solver,
        depth: screen.depth,
        settings: { maximumBytes: 16 * 1024 ** 2, batchProbes: 16, querySteps: 32, queryRounds: 8 },
        accounting: ledger,
      });
      const beforeRejected = ledger.snapshot().totalBytes;
      let rejected;
      try {
        await GiView.create({
          guide: screen.guide,
          solver,
          depth: screen.depth,
          settings: { maximumBytes: 1, batchProbes: 16, querySteps: 32, queryRounds: 8 },
          accounting: ledger,
        });
      } catch (error) {
        rejected = error;
      }
      assert.ok(rejected instanceof RangeError);
      assert.equal(ledger.snapshot().totalBytes, beforeRejected, "capacity refused without allocations");
      const frame = {
        camera: screen.camera,
        viewProjection: screen.vp,
        near: 0.1,
        cameraEpoch: 1,
        seconds: 1 / 60,
      };
      command = GPUCommandContext.create(local.graphics, "Renderer/visibility-frame");
      view.encode(command, frame);
      command.abort(new Error("M5 frame abort"));
      assert.equal(view.submittedFrames, 0);
      await submit((command) => {
        view.encode(command, frame);
        screen.shade(command, view.output, view.outgoingCandidate);
      });
      const d = await readTexture(device, view.output),
        guide = await fixture.read(screen.guide.guides[view.readIndex]);
      assert.equal(d.length, 17 * 19 * 4);
      assert.equal(d[3], 0, "background is explicitly invalid");
      const gf = new Float32Array(guide.buffer);
      let maxError = 0;
      for (let pixel = 1; pixel < 17 * 19; pixel++) {
        assert.ok(gf[pixel * guideWords + 3] > 0, "guide complete winner domain");
        assert.equal(d[pixel * 4 + 3], 1, `D valid ${pixel}`);
        for (let c = 0; c < 3; c++) {
          assert.ok(Number.isFinite(d[pixel * 4 + c]));
          maxError = Math.max(maxError, Math.abs(d[pixel * 4 + c] - (c + 1)));
        }
      }
      assert.ok(maxError < 0.3, `36 ray constant environment quadrature ${maxError}`);
      const queue = await fixture.read(view.receiverQueue);
      assert.ok(queue[0] > 0, "tiny isolated receiver gets supplementary rays");
      const outgoing = await fixture.read(view.outgoing[view.readIndex]);
      const of = new Float32Array(outgoing.buffer);
      for (let c = 0; c < 3; c++)
        assert.ok(
          Math.abs(of[4 + c] - ([0.1, 0.2, 0.3][c] + d[4 + c] * [0.4, 0.5, 0.6][c])) < 1e-5,
          "native outgoing scene-linear once",
        );
      assert.equal(of[7], 1);
      const decodeNormal = (word) => {
        let x = Math.max(-1, ((word << 16) >> 16) / 32767),
          y = Math.max(-1, (word >> 16) / 32767),
          z = 1 - Math.abs(x) - Math.abs(y);
        if (z < 0) {
          const ox = x;
          x = (1 - Math.abs(y)) * (ox >= 0 ? 1 : -1);
          y = (1 - Math.abs(ox)) * (y >= 0 ? 1 : -1);
        }
        const norm = Math.hypot(x, y, z);
        return [x / norm, y / norm, z / norm];
      };
      const shadingNormal = decodeNormal(guide[18 * guideWords + 5]),
        geometricNormal = decodeNormal(guide[18 * guideWords + 4]);
      assert.ok(
        Math.abs(shadingNormal[0] - 0.6) < 1e-4 && Math.abs(shadingNormal[2] - 0.8) < 1e-4,
        "real sampled mip0 normal projection",
      );
      assert.ok(
        Math.abs(geometricNormal[0]) < 1e-4 && geometricNormal[2] > 0.999,
        "geometric rejection normal stays separate",
      );
      const mirrored = decodeNormal(guide[screen.tiny * guideWords + 5]);
      assert.ok(
        mirrored[0] < -0.59 && mirrored[2] > 0.79,
        "negative scale and tangent handedness preserve actual normal map",
      );
      const hdr = await readTexture(device, screen.hdr);
      const sourceColor = [0, 1, 2].map((c) => [0.1, 0.2, 0.3][c] + d[4 + c] * [0.4, 0.5, 0.6][c] * 0.35);
      const matrix = [
        [0.627404, 0.329282, 0.0433136],
        [0.069097, 0.91954, 0.0113612],
        [0.0163916, 0.0880132, 0.895595],
      ];
      for (let c = 0; c < 3; c++)
        assert.ok(
          Math.abs(hdr[4 + c] - matrix[c].reduce((sum, v, i) => sum + v * sourceColor[i], 0)) < 0.001,
          "actual Native HDR has one material visibility, no extra pi/IBL/screen AO",
        );
      const firstParity = view.readIndex;
      command = GPUCommandContext.create(local.graphics, "Renderer/visibility-frame");
      view.encode(command, frame);
      command.abort(new Error("M5 history abort"));
      assert.equal(view.readIndex, firstParity);
      assert.deepEqual(await fixture.read(screen.guide.guides[firstParity]), guide,
        "abort leaves the previous Guide generation intact");
      await submit((command) => {
        view.encode(command, frame);
        screen.shade(command, view.output, view.outgoingCandidate, 2);
      });
      assert.equal(view.submittedFrames, 2);
      assert.notEqual(view.readIndex, firstParity);
      const second = await readTexture(device, view.output);
      const exposedHdr = await readTexture(device, screen.hdr);
      const expectedExposed = [0, 1, 2].map(
        (c) => [0.1, 0.2, 0.3][c] + second[4 + c] * [0.4, 0.5, 0.6][c] * 0.35,
      );
      for (let c = 0; c < 3; c++)
        assert.ok(
          Math.abs(exposedHdr[4 + c] - 2 * matrix[c].reduce((sum, v, i) => sum + v * expectedExposed[i], 0)) <
            0.002,
          "preExposure changes HDR exactly once without scaling scene-linear D/outgoing",
        );

      assert.ok(second.every(Number.isFinite));
      const math = await verifyGiScreenMath(
        device,
        { ...screen, guideIndex: view.readIndex, nearest: view.nearest, historyOutgoing: view.outgoing[view.readIndex] },
        fixture.read,
      );
      await submit((command) => {
        screen.move(command, 0.2, 0.1);
        view.encode(command, { ...frame, viewProjection: screen.vp });
        screen.shade(command, view.output, view.outgoingCandidate);
      });
      const movedGuide = new Float32Array((await fixture.read(screen.guide.guides[view.readIndex])).buffer);
      assert.ok(
        Math.abs(movedGuide[18 * guideWords + 8] + 0.025) < 2e-5,
        "camera and rigid current-minus-previous motion",
      );
      assert.ok(Math.abs(movedGuide[18 * guideWords + 10] - 2) < 1e-5, "expected previous positive depth");
      await submit((command) => {
        screen.changeTinyIdentity(command);
        view.encode(command, { ...frame, cameraEpoch: 2, reset: true });
        screen.shade(command, view.output, view.outgoingCandidate);
      });
      const resetGuide = await fixture.read(screen.guide.guides[view.readIndex]);
      assert.equal(resetGuide[18 * guideWords + 7], 0, "camera cut invalidates previous-camera guide");
      // Different odd extent and actual mip1 material normal. Both Views share
      // one solver; releasing the first never releases the world cache.
      secondScreen = await giScreenFixture(device, 19, 21, ledger, { uvScale: 1000, coat: true });
      secondView = await GiView.create({
        guide: secondScreen.guide,
        solver,
        depth: secondScreen.depth,
        settings: { maximumBytes: 16 * 1024 ** 2, batchProbes: 32, querySteps: 32, queryRounds: 8 },
        accounting: ledger,
      });
      const secondFrame = {
        camera: secondScreen.camera,
        viewProjection: secondScreen.vp,
        near: 0.1,
        cameraEpoch: 1,
        seconds: 1 / 60,
      };
      await submit((command) => {
        solver.encode(command);
        view.encode(command, frame);
        secondView.encode(command, secondFrame);
        secondScreen.shade(command, secondView.output, secondView.outgoingCandidate);
      });
      const lodGuide = await fixture.read(secondScreen.guide.guides[secondView.readIndex]),
        lodNormal = decodeNormal(lodGuide[20 * guideWords + 5]);
      assert.ok(
        Math.abs(lodNormal[0]) < 1e-4 &&
          Math.abs(lodNormal[1] - 0.6) < 1e-4 &&
          Math.abs(lodNormal[2] - 0.8) < 1e-4,
        `native CXY footprint selects real mip1 ${JSON.stringify(lodNormal)}`,
      );
      const secondD = await readTexture(device, secondView.output),
        secondOutgoing = new Float32Array(
          (await fixture.read(secondView.outgoing[secondView.readIndex])).buffer,
        );
      const point = new Float32Array(lodGuide.buffer);
      const px = point[20 * guideWords],
        py = point[20 * guideWords + 1],
        pz = point[20 * guideWords + 2];
      const ndotv = (6 - pz) / Math.hypot(px, py, 6 - pz),
        coat = 0.7 * (0.04 + 0.96 * Math.pow(1 - ndotv, 5)),
        attenuation = 1 - coat;
      for (let c = 0; c < 3; c++)
        assert.ok(
          Math.abs(
            secondOutgoing[20 * 4 + c] -
              ([0.1, 0.2, 0.3][c] + secondD[20 * 4 + c] * [0.4, 0.5, 0.6][c] * attenuation),
          ) < 0.005,
          "same native clearcoat attenuation in outgoing",
        );
      await view.retire();
      view = null;
      await screen.retire();
      screen = null;
      assert.ok(solver.valid, "View resize/release preserves shared World B");
      await submit((command) => {
        command.clearBuffer(secondView.outgoing[secondView.readIndex]);
        const graph = new FrameGraph("M5 explicit closure");
        const imported = (name, value) => graph.import_resource(name, { kind: "imported" }, value);
        const products = secondView.addToGraph(graph, command, secondFrame, {
          visibility: imported("winner", secondScreen.guide.input.visibility),
          depth: imported("depth", secondScreen.depth),
          transforms: imported("transforms", secondScreen.instances),
          world: [imported("B publication", solver.publications[solver.publishedParity])],
        });
        const native = graph.add("M5 actual Native consumer", {}, () =>
          secondScreen.shade(command, secondView.output, secondView.outgoingCandidate),
        );
        native.read(products.diffuse);
        native.write(products.outgoing);
        native.make_side_effect();
        graph.execute(new FrameGraphContext({ device, encoder: command.gpu_encoder }));
        assert.equal(
          graph.evidence().executablePasses,
          2,
          "graph retains producer and single Native consumer",
        );
      });
      const timestamps = device.createQuerySet({ type: "timestamp", count: 2 });
      const resolved = device.createBuffer({
        size: 16,
        usage: GPUBufferUsage.QUERY_RESOLVE | GPUBufferUsage.COPY_SRC,
      });
      const times = device.createBuffer({
        size: 16,
        usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST,
      });
      const viewGpuSamplesNs = [], viewEncodeSamplesMs = [];
      let viewCommands;
      const measure = async () => {
        let cpuMs;
        await submit((command) => {
          const start = performance.now();
          secondView.encode(command, secondFrame, { querySet: timestamps, first: 0 });
          cpuMs = performance.now() - start;
          command.gpu_encoder.resolveQuerySet(timestamps, 0, 2, resolved, 0);
          command.gpu_encoder.copyBufferToBuffer(resolved, 0, times, 0, 16);
        });
        await times.mapAsync(GPUMapMode.READ);
        const values = new BigUint64Array(times.getMappedRange());
        const gpuNs = Number(values[1] - values[0]);
        times.unmap();
        assert.ok(gpuNs > 0, "real complete View timing is available");
        return [gpuNs, cpuMs];
      };
      for (let i = 0; i < 20; i++) {
        const [gpuNs, cpuMs] = await measure();
        if (i >= 5) {
          viewGpuSamplesNs.push(gpuNs);
          viewEncodeSamplesMs.push(cpuMs);
        }
      }
      await submit((command) => {
        viewCommands = countGiEncoding(command, () => secondView.encode(command, secondFrame));
      });
      times.destroy();
      resolved.destroy();
      timestamps.destroy();
      worldScreen = await giScreenFixture(device, 5, 3, ledger, { planeZ: 0.5 });
      worldView = await GiView.create({
        guide: worldScreen.guide,
        solver,
        depth: worldScreen.depth,
        settings: { maximumBytes: 16 * 1024 ** 2, batchProbes: 16, querySteps: 32, queryRounds: 8 },
        accounting: ledger,
      });
      const worldFrame = {
        camera: worldScreen.camera,
        viewProjection: worldScreen.vp,
        near: 0.1,
        cameraEpoch: 1,
        seconds: 1 / 60,
      };
      await submit((command) => {
        worldView.encode(command, worldFrame);
        worldScreen.shade(command, worldView.output, worldView.outgoingCandidate);
      });
      const actualHits = await fixture.read(worldView.batch.states),
        actualTraced = new Float32Array((await fixture.read(worldView.traced)).buffer);
      let worldHitCount = 0;
      for (let i = 0; i < actualHits.length / 32; i++)
        if (actualHits[i * 32 + 24] === 1 || actualHits[i * 32 + 24] === 2) {
          worldHitCount++;
          assert.equal(actualTraced[i * 8 + 3], 1, "actual M3 hit resolves initialized published world B");
        }
      assert.ok(worldHitCount > 0, "screen closure reads actual world surface radiance");
      const published = await fixture.read(solver.publications[solver.publishedParity]);
      await submit((command) => {
        command.uploadRegions([
          {
            destination: solver.publications[solver.publishedParity],
            destinationOffset: 0,
            bytes: new Uint8Array(new Uint32Array([1]).buffer),
          },
        ]);
        worldView.encode(command, { ...worldFrame, reset: true });
      });
      const unknown = await readTexture(device, worldView.output),
        unknownControl = await fixture.read(worldView.receiverQueue);
      assert.ok(unknownControl[3] > 0, "rejected ray cohort is explicit");
      for (let pixel = 0; pixel < 15; pixel++)
        assert.equal(unknown[pixel * 4 + 3], 0, "faulted world publication never becomes sky or valid black");
      await worldView.retire();
      worldView = null;
      const receiverBudget = 4;
      worldView = await GiView.create({
        guide: worldScreen.guide, solver, depth: worldScreen.depth, accounting: ledger,
        settings: { maximumBytes: 16 * 1024 ** 2, batchProbes: receiverBudget, querySteps: 32, queryRounds: 8 },
      });
      const selectedReceivers = [], receiverSlices = [];
      const receiverFrames = Math.ceil(unknownControl[0] / receiverBudget);
      assert.ok(receiverFrames > 1, "the faulted publication exercises deferred receiver work");
      for (let slice = 0; slice < receiverFrames; slice++) {
        if (slice === 1) {
          command = GPUCommandContext.create(local.graphics, "Renderer/visibility-frame");
          worldView.encode(command, worldFrame);
          command.abort(new Error("M5 receiver cursor abort"));
          assert.equal(worldView.submittedFrames, 1);
        }
        await submit((command) => worldView.encode(command, worldFrame));
        const state = await fixture.read(worldView.receiverQueue);
        assert.equal(state[0], unknownControl[0], "full receiver set is retained every frame");
        assert.equal(state[4], receiverBudget);
        assert.equal(state[5], state[0] - state[4]);
        const start = GI_SCREEN_ABI.receiverHeaderBytes / 4;
        const selected = Array.from(state.subarray(start, start + state[4]));
        assert.equal(new Set(selected).size, receiverBudget);
        selectedReceivers.push(...selected);
        receiverSlices.push(selected);
      }
      const receiverGuides = new Float32Array((await fixture.read(worldScreen.guide.guides[worldView.readIndex])).buffer);
      const expectedReceivers = Array.from({ length: 15 }, (_, pixel) => pixel)
        .filter((pixel) => receiverGuides[pixel * guideWords + 3] > 0);
      assert.deepEqual(selectedReceivers.slice(0, expectedReceivers.length), expectedReceivers,
        "stable receiver candidates are selected exactly once before wrap, including after abort");
      await submit((command) => worldView.encode(command, { ...worldFrame, cameraEpoch: 2, reset: true }));
      const resetReceivers = await fixture.read(worldView.receiverQueue);
      const receiverStart = GI_SCREEN_ABI.receiverHeaderBytes / 4;
      assert.deepEqual(Array.from(resetReceivers.subarray(receiverStart, receiverStart + receiverBudget)), receiverSlices[0]);
      await submit((command) =>
        command.uploadRegions([
          {
            destination: solver.publications[solver.publishedParity],
            destinationOffset: 0,
            bytes: new Uint8Array(published.buffer),
          },
        ]),
      );
      await worldView.retire();
      worldView = null;
      await worldScreen.retire();
      worldScreen = null;
      const compact = await giScreenFixture(device, 17, 19, ledger, { compact: true });
      try {
        await submit((command) => compact.guide.encode(command, 0, compact.camera));
        const rows = new Float32Array((await fixture.read(compact.guide.guides[0])).buffer);
        for (let pixel = 1; pixel < 323; pixel++)
          assert.ok(
            rows[pixel * guideWords + 3] > 0,
            `compact native bins preserve every winner including second BindingSet ${pixel}`,
          );
      } finally {
        await compact.retire();
      }
      const adapter = await navigator.gpu.requestAdapter();
      assert.ok(adapter);
      const lossDevice = await adapter.requestDevice({
        requiredLimits: { maxStorageBuffersPerShaderStage: 16 },
      });
      const lossLedger = new ResourceAccounting();
      const lossLocal = await giRadianceFixture(lossDevice, fixture, lossLedger, false);
      const lossLights = new GPULightCollection(lossLocal.graphics, new SceneLights());
      const lossSky = lossDevice.createTexture({
        size: [1, 1],
        format: "rgba16float",
        usage: GPUTextureUsage.TEXTURE_BINDING,
      });
      let lossCommand = GPUCommandContext.create(lossLocal.graphics, "Renderer/visibility-frame");
      lossLights.build(lossCommand);
      lossCommand.finish();
      await lossCommand.gpuDone;
      const lossSolver = await GiRadianceSolver.create({
        query: lossLocal.query,
        lighting: {
          lightEpoch: 1,
          environmentEpoch: 1,
          lights: lossLights,
          environment: lossSky.createView(),
          sunDirection: [0, 0, 1],
          sunIrradiance: [0, 0, 0],
          retain: () => ({ valid: true, release() {} }),
        },
        settings: {
          batchCapacity: 512,
          querySteps: 32,
          queryRounds: 8,
          maximumBytes: 64 * 1024 ** 2,
          deviceEpoch: 1,
          originEpoch: 1,
        },
        accounting: lossLedger,
      });
      for (let i = 0; i < lossSolver.sweepChunks; i++) {
        lossCommand = GPUCommandContext.create(lossLocal.graphics, "Renderer/visibility-frame");
        lossSolver.encode(lossCommand);
        lossCommand.finish();
        await lossCommand.gpuDone;
      }
      const lossScreen = await giScreenFixture(lossDevice, 5, 3, lossLedger);
      const lossView = await GiView.create({
        guide: lossScreen.guide,
        solver: lossSolver,
        depth: lossScreen.depth,
        settings: { maximumBytes: 16 * 1024 ** 2, batchProbes: 16, querySteps: 32, queryRounds: 8 },
        accounting: lossLedger,
      });
      lossCommand = GPUCommandContext.create(lossLocal.graphics, "Renderer/visibility-frame");
      lossView.encode(lossCommand, {
        camera: lossScreen.camera,
        viewProjection: lossScreen.vp,
        near: 0.1,
        cameraEpoch: 1,
        seconds: 1 / 60,
      });
      lossCommand.finish();
      await lossCommand.gpuDone;
      lossDevice.destroy();
      await lossDevice.lost;
      await lossView.retire();
      await lossView.retire();
      await lossScreen.retire(true);
      await lossSolver.retire();
      lossLights.destroy();
      lossSky.destroy();
      await lossLocal.retire();
      assert.equal(
        lossLedger.snapshot().totalBytes,
        0,
        "M5 device loss retires guide/View/B with late callbacks",
      );
      const nearestDecision = await verifyGiNearestDecision(device, fixture.read);
      return {
        math,
        nearestDecision,
        compiled: true,
        pixels: 17 * 19,
        constantEnvironmentMaximumError: maxError,
        supplementary: queue[0],
        submittedFrames: 5,
        twoViews: true,
        resize: true,
        motion: true,
        normalMip0And1: true,
        graph: true,
        compactBins: true,
        invalidPreviousFallback: true,
        deviceLoss: true,
        ownedViewBytes: secondView.allocatedBytes + secondScreen.guide.byteLength,
        unknownCohort: true,
        receiverBudget: { budget: receiverBudget, candidates: expectedReceivers.length, slices: receiverSlices },
        worldHitCount,
        viewGpuSamplesNs,
        viewEncodeSamplesMs,
        viewCommands,
        peakBytes: ledger.snapshot().peakBytes,
      };
    } finally {
      if (command && !command.closed) command.abort();
      await view?.retire();
      await secondView?.retire();
      await worldView?.retire();
      await worldScreen?.retire();
      await screen?.retire();
      await secondScreen?.retire();
      await solver?.retire();
      lights.destroy();
      environment.destroy();
      await local.retire();
      assert.equal(ledger.snapshot().totalBytes, 0, "M5 ownership retires completely");
    }
  });
}
