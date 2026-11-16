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
    limits: {
      maxBufferSize: 64 * 1024 * 1024,
      maxStorageBufferBindingSize: 64 * 1024 * 1024,
      maxComputeWorkgroupsPerDimension: 65535
    },
    lost: new Promise((resolve) => {
      lose = (reason) => {
        for (const buffer of buffers) buffer.destroy();
        resolve(reason);
      };
    }),
    queue: { onSubmittedWorkDone: () => Promise.resolve() },
    createShaderModule(descriptor) {
      return descriptor;
    },
    createComputePipeline(descriptor) {
      return {
        ...descriptor,
        getBindGroupLayout() {
          return {};
        }
      };
    },
    createBindGroup(descriptor) {
      return descriptor;
    },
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
    const transient = [];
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
      allocateTransientBuffer(usage, size) {
        const buffer = device.createBuffer({ usage, size });
        transient.push(buffer);
        return buffer;
      },
      beginComputePass() {
        let pipeline, group;
        return {
          setPipeline(value) {
            pipeline = value;
          },
          setBindGroup(_index, value) {
            group = value;
          },
          dispatchWorkgroups() {
            const selected = pipeline,
              bindings = group.entries.map((entry) => entry.resource.buffer);
            operations.push(() => {
              const words = bindings.map((buffer) => new Uint32Array(buffer.bytes.buffer));
              if (selected.label === "World/transactional row scatter") {
                const [input, output] = words;
                for (let row = 0; row < input[0]; row++) {
                  const mode = input[1],
                    width = mode === 1 ? 5 : mode === 2 ? 27 : mode === 4 ? 1 : 45;
                  const at = 4 + row * width,
                    slot = input[at],
                    base = 64 + slot * 64;
                  if (mode === 1) {
                    output.set(input.subarray(at + 1, at + 5), base + 12);
                  } else if (mode === 2) {
                    output.set(input.subarray(at + 1, at + 25), base + 16);
                    output[base + 5] = input[at + 25];
                    output[base + 8] = input[at + 26];
                  } else if (mode === 4) {
                    output.fill(0, base, base + 64);
                    const bounds = output[1] + slot * 8;
                    output.fill(0, bounds, bounds + 8);
                  } else {
                    const record = input.subarray(at + 1, at + 45);
                    output.set(record.subarray(0, 4), base);
                    output.set([record[11], record[40], record[42], record[43], record[41]], base + 4);
                    output.set(record.subarray(16, 40), base + 16);
                    output.set(record.subarray(8, 16), output[1] + slot * 8);
                  }
                }
              } else if (selected.label === "World/complete Query snapshot") {
                const [source, slots, target] = words;
                for (let ordinal = 0; ordinal < target[0]; ordinal++) {
                  const slot = slots[ordinal],
                    from = 64 + slot * 64,
                    to = 64 + ordinal * 32;
                  target.set(
                    [
                      source[from],
                      source[from + 1],
                      source[from + 2],
                      source[from + 4],
                      source[from + 5],
                      source[from + 6],
                      source[from + 7],
                      0
                    ],
                    to
                  );
                  target.set(source.subarray(from + 16, from + 28), to + 8);
                  const bounds = source[1] + slot * 8;
                  target.set(source.subarray(bounds, bounds + 8), to + 20);
                  target.set(source.subarray(from + 12, from + 16), to + 28);
                }
              }
            });
          },
          end() {}
        };
      },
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
        for (const buffer of transient) buffer.destroy();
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
        for (const buffer of transient) buffer.destroy();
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
