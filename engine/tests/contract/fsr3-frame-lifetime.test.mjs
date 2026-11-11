import assert from "node:assert/strict";
import test from "node:test";
import { Fsr3UpscalerRuntime } from "../../.test-dist/render/passes/fsr3/Fsr3UpscalerRuntime.js";
import { FrameGraph } from "../../.test-dist/framegraph/FrameGraph.js";
import { ResourceAccounting } from "../../.test-dist/gpu/ResourceAccounting.js";

globalThis.GPUShaderStage = { COMPUTE: 1 };
globalThis.GPUBufferUsage = { UNIFORM: 1, COPY_DST: 2, STORAGE: 4 };
globalThis.GPUTextureUsage = { TEXTURE_BINDING: 1, STORAGE_BINDING: 2, COPY_DST: 4 };

function harness() {
  const writes = [];
  const textures = [];
  const device = {
    lost: new Promise(() => {}),
    limits: { maxTextureDimension2D: 8192, maxStorageBufferBindingSize: 1 << 27, maxBufferSize: 1 << 28 },
    queue: { writeBuffer() {}, writeTexture() {} },
    createShaderModule: () => ({}),
    createBindGroupLayout: () => ({}),
    createPipelineLayout: () => ({}),
    createComputePipeline: () => ({}),
    createSampler: () => ({}),
    createBuffer: () => ({ destroy() {} }),
    createTexture: (descriptor) => {
      const texture = {
        label: descriptor.label,
        width: descriptor.size[0],
        height: descriptor.size[1],
        format: descriptor.format,
        destroyed: false,
        destroy() {
          this.destroyed = true;
        },
      };
      textures.push(texture);
      return texture;
    },
  };
  const command = {
    writeBuffer(_buffer, _offset, data) {
      writes.push(new DataView(data));
    },
  };
  return { device, command, writes, textures };
}

const frame = {
  renderWidth: 640,
  renderHeight: 360,
  outputWidth: 1280,
  outputHeight: 720,
  jitter: [0.5, -0.25],
  cameraNear: 0.1,
  cameraFar: 1000,
  cameraFovY: Math.PI / 3,
  cameraInfiniteFar: true,
  frameTimeMs: 16.67,
  reset: true,
};

test("foliage history is consumer-bound, transactional, and advances only on commit", async () => {
  const h = harness();
  const accounting = new ResourceAccounting();
  const runtime = new Fsr3UpscalerRuntime(h.device, accounting);
  runtime.prepareFrame(h.command, frame);
  const without = runtime.allocatedBytes;
  runtime.commit(Promise.resolve());
  const generation = runtime.generation;
  runtime.prepareFrame(h.command, { ...frame, reset: false, foliage: true });
  assert.equal(runtime.allocatedBytes, 2 * without - (160 + 17) + frame.renderWidth * frame.renderHeight * 16);
  assert.equal(runtime.preparedFrameIndex, 0);
  runtime.abort();
  assert.equal(runtime.generation, generation);
  assert.equal(runtime.allocatedBytes, without);
  runtime.prepareFrame(h.command, { ...frame, reset: false, foliage: true });
  runtime.commit(Promise.resolve());
  await Promise.resolve();
  assert.equal(runtime.allocatedBytes, without + frame.renderWidth * frame.renderHeight * 16);
  runtime.prepareFrame(h.command, { ...frame, reset: false, foliage: true });
  assert.equal(runtime.preparedFrameIndex, 1);
  runtime.abort();
  runtime.prepareFrame(h.command, { ...frame, reset: false, foliage: true });
  assert.equal(runtime.preparedFrameIndex, 1);
  runtime.abort();
  runtime.destroy();
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(accounting.snapshot().totalBytes, 0);
});

test("upscale allocation upload failure rolls back physical ledger; last-use fence owns domain release", async () => {
  const h = harness();
  const accounting = new ResourceAccounting();
  const runtime = new Fsr3UpscalerRuntime(h.device, accounting);
  const permanent = runtime.allocatedBytes;
  h.device.queue.writeTexture = () => {
    throw new Error("history upload rejected");
  };
  assert.throws(() => runtime.prepareFrame(h.command, frame), /history upload rejected/);
  runtime.abort();
  assert.equal(accounting.snapshot().totalBytes, permanent);
  h.device.queue.writeTexture = () => {};
  runtime.prepareFrame(h.command, frame);
  let complete;
  const fence = new Promise((resolve) => {
    complete = resolve;
  });
  runtime.commit(fence);
  const total = runtime.allocatedBytes;
  assert.equal(accounting.snapshot().totalBytes, total);
  runtime.releaseHistory();
  assert.equal(accounting.snapshot().retiredBytes, total - permanent);
  runtime.prepareFrame(h.command, frame);
  assert.equal(accounting.snapshot().totalBytes, 2 * total - permanent);
  runtime.abort();
  runtime.destroy();
  assert.equal(accounting.snapshot().totalBytes, total);
  complete();
  await fence;
  await Promise.resolve();
  assert.equal(accounting.snapshot().totalBytes, 0);
});

test("Native AA retains the same FSR3 histories across ordinary frames; resize abort preserves roles", () => {
  const h = harness();
  const runtime = new Fsr3UpscalerRuntime(h.device);
  const native = { ...frame, renderWidth: frame.outputWidth, renderHeight: frame.outputHeight };
  runtime.prepareFrame(h.command, native);
  runtime.commit(Promise.resolve());
  assert.equal(runtime.policy, "fsr3");
  assert.equal(runtime.canRetainHistory(1280, 720, 1280, 720), true);
  const role = runtime.readIndex;
  const generation = runtime.generation;
  const count = h.textures.length;
  runtime.prepareFrame(h.command, { ...native, reset: false });
  assert.equal(runtime.generation, generation);
  assert.equal(h.textures.length, count, "Native AA must not reallocate or reset each frame");
  assert.equal(h.writes.at(-1).getFloat32(124, true), 1);
  runtime.commit(Promise.resolve());
  runtime.prepareFrame(h.command, { ...frame, reset: false });
  runtime.abort();
  assert.equal(runtime.readIndex, 1 - role);
  assert.equal(runtime.generation, generation);
  runtime.releaseHistory();
  assert.equal(runtime.policy, null);
  runtime.destroy();
});

test("FSR3 frame constants follow camera jitter and retain history across ordinary frames", () => {
  const h = harness();
  const fsr3 = new Fsr3UpscalerRuntime(h.device);
  fsr3.prepareFrame(h.command, frame);
  fsr3.assertPreparedFrame(640, 360, 1280, 720);
  assert.throws(() => fsr3.assertPreparedFrame(800, 360, 1280, 720), /prepared frame/);
  assert.equal(fsr3.generation, 1);
  assert.equal(h.writes[0].getFloat32(64, true), 0.5);
  assert.equal(h.writes[0].getFloat32(68, true), -0.25);
  assert.equal(h.writes[0].getFloat32(124, true), 0);
  fsr3.commit(Promise.resolve());
  fsr3.prepareFrame(h.command, { ...frame, jitter: [-0.5, 0.25], reset: false });
  assert.equal(fsr3.generation, 1);
  assert.equal(h.writes[1].getFloat32(72, true), 0.5);
  assert.equal(h.writes[1].getFloat32(76, true), -0.25);
  assert.ok(Math.abs(h.writes[1].getFloat32(96, true) - 1 / 640) < 1e-9);
  // The GPU ratio pass replaces this neutral CPU placeholder before FSR3 reads it.
  assert.equal(h.writes[1].getFloat32(116, true), 1);
  assert.equal(h.writes[1].getFloat32(124, true), 1);
  fsr3.invalidate();
  fsr3.prepareFrame(h.command, { ...frame, reset: true });
  assert.equal(fsr3.generation, 2);
  assert.equal(h.writes[2].getFloat32(124, true), 0);
  fsr3.commit(Promise.resolve());
  fsr3.destroy();
});

test("FSR3 finite inverted depth reconstructs the camera near and far planes", () => {
  const h = harness();
  const fsr3 = new Fsr3UpscalerRuntime(h.device);
  fsr3.prepareFrame(h.command, { ...frame, cameraInfiniteFar: false });
  const constants = h.writes[0];
  const x = constants.getFloat32(48, true);
  const y = constants.getFloat32(52, true);
  assert.ok(Math.abs(y / (1 - x) - frame.cameraNear) < 1e-5);
  assert.ok(Math.abs(y / (0 - x) - frame.cameraFar) < 1e-3);
  fsr3.commit(Promise.resolve());
  fsr3.destroy();
});

test("FSR3 graph roles follow the prepared frame and retired histories wait for GPU completion", async () => {
  const h = harness();
  const fsr3 = new Fsr3UpscalerRuntime(h.device);
  fsr3.prepareFrame(h.command, frame);
  const graph = new FrameGraph("fsr3-history-binding");
  const imported = (name) => graph.import_resource(name, { kind: "imported", label: name }, {});
  const resolvers = new Map();
  const output = fsr3.addToGraph(
    graph,
    {
      color: imported("color"),
      depth: imported("depth"),
      motion: imported("motion"),
      reactiveMask: imported("reactive"),
      validityMask: imported("validity"),
      transparencyMask: imported("final-TC"),
      preExposure: imported("pre-exposure"),
      priorExposure: imported("prior-exposure"),
      width: 640,
      height: 360,
      outputWidth: 1280,
      outputHeight: 720,
    },
    (name, resolve) => {
      resolvers.set(name, resolve);
      return resolve(fsr3);
    },
  );
  const present = graph.add("test/consume reconstructed color", {}, () => {});
  present.read(output);
  present.make_side_effect();
  const dump = graph.compile().dump();
  const executable = dump.executablePassOrder.map((id) => dump.passes[id].name);
  for (const stage of [
    "FSR3/GPU pre-exposure ratio",
    "FSR3/Prepare Inputs",
    "FSR3/Luma SPD source",
    "FSR3/Shading SPD source",
    "FSR3/Shading Change",
    "FSR3/Prepare Reactivity",
    "FSR3/Luma Instability",
    "FSR3/Accumulate",
    "FSR3/RCAS",
    "test/consume reconstructed color",
  ]) {
    assert.ok(executable.includes(stage), stage);
  }
  assert.ok(executable.indexOf("FSR3/GPU pre-exposure ratio") < executable.indexOf("FSR3/Prepare Inputs"));
  assert.equal(dump.resources.find((entry) => entry.name === "FSR3/previous color").imported, true);
  assert.equal(dump.resources.find((entry) => entry.name === "FSR3/current color").imported, true);
  assert.equal(
    dump.resources.some((entry) => entry.name === "FSR3/upscaled color"),
    false,
  );
  const tc = dump.resources.find((entry) => entry.name === "final-TC").logicalSlot;
  const reactivity = dump.passes.find((entry) => entry.name === "FSR3/Prepare Reactivity");
  assert.ok(reactivity.reads.includes(tc), "real T&C input is independent of reactive/validity");
  const accumulate = dump.passes.find((entry) => entry.name === "FSR3/Accumulate");
  const rcas = dump.passes.find((entry) => entry.name === "FSR3/RCAS");
  const writtenColor = accumulate.writes[0];
  assert.equal(accumulate.writes.length, 1);
  assert.ok(rcas.reads.includes(writtenColor));
  assert.ok(rcas.dependencies.includes(accumulate.id));
  assert.ok(executable.indexOf("FSR3/Accumulate") < executable.indexOf("FSR3/RCAS"));
  // Same physical imported history, different logical version. Reading the
  // original version would have no dependency on this frame's writer.
  const originalColor = dump.resources.find((entry) => entry.name === "FSR3/current color").logicalSlot;
  assert.notEqual(writtenColor, originalColor);
  assert.equal(rcas.reads.includes(originalColor), false);
  const read = resolvers.get("FSR3/previous color");
  const write = resolvers.get("FSR3/current color");
  assert.ok(read && write);
  const firstRead = read(fsr3);
  const firstWrite = write(fsr3);
  let finishGpu;
  const gpuDone = new Promise((resolve) => {
    finishGpu = resolve;
  });
  fsr3.commit(gpuDone);
  fsr3.prepareFrame(h.command, { ...frame, reset: false });
  fsr3.assertPreparedFrame(640, 360, 1280, 720);
  assert.equal(read(fsr3), firstWrite);
  assert.equal(write(fsr3), firstRead);
  fsr3.commit(gpuDone);
  fsr3.prepareFrame(h.command, { ...frame, reset: true });
  assert.equal(firstRead.destroyed, false);
  assert.equal(firstWrite.destroyed, false);
  assert.notEqual(read(fsr3), firstRead);
  finishGpu();
  await gpuDone;
  await Promise.resolve();
  // Preparing a reset is a candidate, not permission to retire committed history.
  assert.equal(firstRead.destroyed, false);
  assert.equal(firstWrite.destroyed, false);
  fsr3.commit(Promise.resolve());
  await Promise.resolve();
  assert.equal(firstRead.destroyed, true);
  assert.equal(firstWrite.destroyed, true);
  fsr3.invalidate();
  fsr3.destroy();
});

test("FSR3 ordinary and resize abort restore committed history roles and jitter for retry", () => {
  const h = harness();
  const fsr3 = new Fsr3UpscalerRuntime(h.device);
  fsr3.prepareFrame(h.command, frame);
  fsr3.commit(Promise.resolve());
  const committed = h.textures.filter((texture) => texture.label?.startsWith("FSR3/color/"));
  const role = fsr3.readIndex;
  fsr3.prepareFrame(h.command, { ...frame, renderWidth: 800, outputWidth: 1600, reset: false });
  assert.equal(fsr3.generation, 2);
  const candidates = h.textures.filter(
    (texture) => texture.label?.startsWith("FSR3/color/") && !committed.includes(texture),
  );
  fsr3.abort();
  assert.equal(fsr3.generation, 1);
  assert.equal(fsr3.readIndex, role);
  assert.ok(committed.every((texture) => !texture.destroyed));
  assert.ok(candidates.every((texture) => texture.destroyed));
  assert.equal(fsr3.canRetainHistory(640, 360, 1280, 720), true);
  fsr3.prepareFrame(h.command, { ...frame, reset: false });
  fsr3.abort();
  assert.equal(fsr3.readIndex, role);
  fsr3.prepareFrame(h.command, { ...frame, reset: false });
  assert.equal(h.writes.at(-1).getFloat32(124, true), 1);
  assert.equal(h.writes.at(-1).getFloat32(72, true), 0.5);
  fsr3.commit(Promise.resolve());
  fsr3.destroy();
});

test("FSR3 physical accounting includes candidates and fence-retired histories", async () => {
  const h = harness();
  const fsr3 = new Fsr3UpscalerRuntime(h.device);
  const bytes = (f) => 16 * f.outputWidth * f.outputHeight + 22 * f.renderWidth * f.renderHeight + 32;
  const permanent = 177;
  assert.equal(fsr3.allocatedBytes, permanent);
  let finish;
  const fence = new Promise((resolve) => {
    finish = resolve;
  });
  fsr3.prepareFrame(h.command, frame);
  fsr3.commit(fence);
  assert.equal(fsr3.allocatedBytes, permanent + bytes(frame));
  const resized = { ...frame, renderWidth: 800, outputWidth: 1600, reset: false };
  fsr3.prepareFrame(h.command, resized);
  assert.equal(fsr3.allocatedBytes, permanent + bytes(frame) + bytes(resized));
  fsr3.abort();
  assert.equal(fsr3.allocatedBytes, permanent + bytes(frame));
  fsr3.prepareFrame(h.command, resized);
  fsr3.commit(fence);
  assert.equal(fsr3.allocatedBytes, permanent + bytes(frame) + bytes(resized));
  fsr3.destroy();
  assert.equal(fsr3.allocatedBytes, permanent + bytes(frame) + bytes(resized));
  finish();
  await fence;
  await Promise.resolve();
  assert.equal(fsr3.allocatedBytes, 0);
});
