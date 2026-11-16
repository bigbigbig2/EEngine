import "../webgpu-test-globals.mjs";
import { ChangeSignal } from "../../.test-dist/core/Signal.js";
globalThis.GPUBufferUsage ??= {
  MAP_READ: 1,
  MAP_WRITE: 2,
  COPY_SRC: 4,
  COPY_DST: 8,
  UNIFORM: 64,
  STORAGE: 128
};
const { GpuScene } = await import("../../.test-dist/gpu/GpuScene.js");

/** Host command model: staged writes execute only at submission, not preparation.
 * Completion is controlled separately so tests can exercise real fence ordering. */
export function instanceSceneFixture() {
  let lose;
  const buffers = [];
  const device = {
    limits: { maxBufferSize: 64 * 1024 * 1024, maxStorageBufferBindingSize: 64 * 1024 * 1024 },
    lost: new Promise((resolve) => {
      lose = resolve;
    }),
    queue: { onSubmittedWorkDone: () => Promise.resolve() },
    createBuffer(descriptor) {
      const buffer = {
        ...descriptor,
        bytes: new Uint8Array(descriptor.size),
        destroyed: false,
        getMappedRange() {
          return this.bytes.buffer;
        },
        unmap() {},
        destroy() {
          this.destroyed = true;
        }
      };
      buffers.push(buffer);
      return buffer;
    }
  };
  const scene = new GpuScene(device, { publicationIdentity: () => ({ slot: 1, generation: 2 }) });
  const command = () => {
    let complete, reject;
    const operations = [];
    const writes = [];
    const observers = [];
    const gpuDone = new Promise((resolve, fail) => {
      complete = resolve;
      reject = fail;
    });
    void gpuDone.catch(() => {});
    return {
      device,
      gpuDone,
      closed: false,
      writes,
      observeSubmission(observer) {
        observers.push(observer);
      },
      onBeforeFinish: new ChangeSignal(),
      onFinished: new ChangeSignal(),
      onAborted: new ChangeSignal(),
      copyBufferToBuffer(source, sourceOffset, target, targetOffset, size) {
        operations.push(() =>
          target.bytes.set(source.bytes.subarray(sourceOffset, sourceOffset + size), targetOffset)
        );
      },
      writeBuffer(target, offset, data, dataOffset, size) {
        const bytes = new Uint8Array(data, dataOffset, size).slice();
        writes.push({ target, offset, size, bytes });
        operations.push(() => target.bytes.set(bytes, offset));
      },
      finish() {
        this.onBeforeFinish.send1Checked(this);
        this.closed = true;
        for (const operation of operations) operation();
        for (const observer of observers) observer.submitted(gpuDone);
        try {
          this.onFinished.send1Checked(this);
        } catch (error) {
          for (const observer of observers) observer.failed(error);
          throw error;
        }
      },
      abort() {
        if (this.closed) return;
        this.closed = true;
        for (const observer of observers) observer.aborted(new Error("aborted"));
        this.onAborted.send2Checked(this, new Error("aborted"));
      },
      complete,
      reject
    };
  };
  return { device, scene, command, buffers, lose };
}

export function instanceSource(count, x = 0) {
  const currentTransforms = new Float32Array(count * 16);
  const boundsSpheres = new Float32Array(count * 4);
  for (let i = 0; i < count; i++) {
    currentTransforms[i * 16] = 1;
    currentTransforms[i * 16 + 5] = 1;
    currentTransforms[i * 16 + 10] = 1;
    currentTransforms[i * 16 + 15] = 1;
    currentTransforms[i * 16 + 12] = x + i;
    boundsSpheres[i * 4 + 3] = 1;
  }
  return {
    count,
    currentTransforms,
    boundsSpheres,
    geometryHandles: [{}],
    geometryIndices: new Uint32Array(count),
    materialHandles: new Uint32Array(count)
  };
}
