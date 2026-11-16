import { GpuScene } from "../../.test-dist/gpu/GpuScene.js";
import { GeometryQueryInstanceSnapshot } from "../../.test-dist/gpu/GeometryQueryInstanceSnapshot.js";
import { ChangeSignal } from "../../.test-dist/core/Signal.js";
import { WORLD_INSTANCE_OFFSETS as FIELD } from "../../.test-dist/gpu/WorldInstanceAbi.js";

/** Actual publication kernels and real command ordering, with independently
 * authored expectations. No renderer, assets, cook or scene parameters. */
export async function verifyWorldInstancePublication(device) {
  const scene = new GpuScene(device, { publicationIdentity: () => ({ slot: 1, generation: 2 }) });
  const command = () => {
    const encoder = device.createCommandEncoder();
    const owned = [],
      observers = [];
    let resolve, reject;
    const gpuDone = new Promise((done, fail) => {
      resolve = done;
      reject = fail;
    });
    void gpuDone.catch(() => {});
    return {
      device,
      gpuDone,
      gpu_encoder: encoder,
      closed: false,
      onBeforeFinish: new ChangeSignal(),
      onFinished: new ChangeSignal(),
      observeSubmission(observer) {
        observers.push(observer);
      },
      allocateTransientBuffer(usage, size) {
        const buffer = device.createBuffer({ usage: usage | GPUBufferUsage.COPY_DST, size });
        owned.push(buffer);
        return buffer;
      },
      beginComputePass(descriptor) {
        return encoder.beginComputePass(descriptor);
      },
      copyBufferToBuffer(...args) {
        encoder.copyBufferToBuffer(...args);
      },
      writeBuffer(target, offset, data, at, size) {
        const staging = device.createBuffer({ size, usage: GPUBufferUsage.COPY_SRC, mappedAtCreation: true });
        new Uint8Array(staging.getMappedRange()).set(new Uint8Array(data, at, size));
        staging.unmap();
        owned.push(staging);
        encoder.copyBufferToBuffer(staging, 0, target, offset, size);
      },
      async finish() {
        this.onBeforeFinish.send1Checked(this);
        device.queue.submit([encoder.finish()]);
        this.closed = true;
        const fence = device.queue.onSubmittedWorkDone();
        for (const observer of observers) observer.submitted(fence);
        this.onFinished.send1Checked(this);
        try {
          await fence;
          resolve();
        } catch (error) {
          reject(error);
          throw error;
        } finally {
          for (const buffer of owned) buffer.destroy();
        }
      },
      abort() {
        this.closed = true;
        for (const observer of observers) observer.aborted(Error("oracle cancellation"));
        for (const buffer of owned) buffer.destroy();
        resolve();
      }
    };
  };
  const source = (count, x) => {
    const transforms = new Float32Array(count * 16),
      bounds = new Float32Array(count * 4);
    for (let row = 0; row < count; row++) {
      transforms.set(
        [row % 2 ? -2 : 1, 0, 0, 0, 0.2, 1.5, 0, 0, 0, 0.1, 0.75, 0, x + row, 0, 0, 1],
        row * 16
      );
      bounds.set([0, 0, 0, 1], row * 4);
    }
    return {
      count,
      currentTransforms: transforms,
      boundsSpheres: bounds,
      geometryHandles: [{}],
      geometryIndices: new Uint32Array(count),
      materialHandles: new Uint32Array(count)
    };
  };
  const read = async (buffer) => {
    const copy = device.createBuffer({
      size: buffer.size,
      usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST
    });
    try {
      const encoder = device.createCommandEncoder();
      encoder.copyBufferToBuffer(buffer, 0, copy, 0, buffer.size);
      device.queue.submit([encoder.finish()]);
      await copy.mapAsync(GPUMapMode.READ);
      return new Uint32Array(copy.getMappedRange().slice(0));
    } finally {
      copy.destroy();
    }
  };
  const value = (words, slot, offset) =>
    new DataView(words.buffer).getFloat32(256 + slot * 256 + offset, true);
  const check = (condition, message) => {
    if (!condition) throw Error(message);
  };
  const snapshots = [];
  try {
    const first = command(),
      a = scene.instantiate(source(3, 10), first);
    scene.encodeDerived(first);
    await first.finish();
    const second = command(),
      b = scene.instantiate(source(2, 100), second);
    scene.encodeDerived(second);
    await second.finish();
    const aSlots = scene.domain(a).physicalSlots.slice(),
      bSlots = scene.domain(b).physicalSlots.slice();
    const before = await read(scene.bindings().instances);
    for (let row = 0; row < 3; row++) {
      check(value(before, aSlots[row], FIELD.currentAffine + 12) === 10 + row, "publication transform");
      check(
        Math.abs(value(before, aSlots[row], FIELD.normal + 12) - (row % 2 ? -2 : 1) * 1.125) < 1e-6,
        "publication derived determinant"
      );
    }
    const patch = () => ({
      frameId: 1,
      transforms: { indices: Uint32Array.of(1), transforms: source(1, 42).currentTransforms }
    });
    const aborted = command();
    scene.patch(a, patch(), aborted);
    scene.encodeDerived(aborted);
    aborted.abort();
    check(
      (await read(scene.bindings().instances)).every((word, i) => word === before[i]),
      "abort changed GPU facts"
    );
    const changed = command();
    scene.patch(a, patch(), changed);
    scene.encodeDerived(changed);
    await changed.finish();
    const after = await read(scene.bindings().instances);
    check(value(after, aSlots[1], FIELD.currentAffine + 12) === 42, "sparse transform scatter");
    for (let row = 0; row < 2; row++)
      check(value(after, bSlots[row], FIELD.currentAffine + 12) === 100 + row, "cross-world overwrite");
    const copy = command();
    for (const handle of [a, b]) {
      const snapshot = new GeometryQueryInstanceSnapshot(device, scene, handle);
      snapshots.push(snapshot);
      snapshot.encode(copy);
    }
    await copy.finish();
    const captured = await Promise.all(snapshots.map((snapshot) => read(snapshot.sourceSnapshot)));
    check(
      [10, 42, 12].every((x, row) => new Float32Array(captured[0].buffer)[64 + row * 32 + 11] === x),
      "complete World A Query domain"
    );
    check(
      [100, 101].every((x, row) => new Float32Array(captured[1].buffer)[64 + row * 32 + 11] === x),
      "complete World B Query domain"
    );
    const removed = command();
    scene.remove(a, Uint32Array.of(0), removed);
    await removed.finish();
    const domain = scene.domain(a),
      current = await read(scene.bindings().instances);
    check(
      current.subarray(64 + aSlots[0] * 64, 64 + (aSlots[0] + 1) * 64).every((word) => word === 0),
      "retired lineage not cleared"
    );
    for (let row = 0; row < domain.count; row++)
      check(domain.physicalSlots[row] !== aSlots[0], "retired slot is absent from active membership");
    check(
      (await read(snapshots[0].sourceSnapshot)).every((word, i) => word === captured[0][i]),
      "snapshot changed after removal"
    );
    return {
      passed: true,
      worlds: 2,
      instances: 5,
      abortRetry: true,
      sparseMotion: true,
      completeQuery: true,
      retiredSlotRemoved: true
    };
  } finally {
    await device.queue.onSubmittedWorkDone();
    for (const snapshot of snapshots) snapshot.destroy();
    scene.destroy();
  }
}
