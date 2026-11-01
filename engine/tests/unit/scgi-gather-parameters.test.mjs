import assert from "node:assert/strict";
import test from "node:test";
import "../webgpu-test-globals.mjs";
import { ScgiGather } from "../../.test-dist/render/gi/ScgiGather.js";
globalThis.GPUBufferUsage ??= { UNIFORM: 64 };

test("Gather full window domain uses one immutable upload with exact aligned parameter records", () => {
  for (const segments of [1, 3, 11]) {
    const probes = 41,
      probeBatch = 4,
      capacity = 123,
      batch = 16,
      phases = 4;
    const bound =
      segments ** 2 +
      segments * Math.ceil(probes / probeBatch) +
      (segments + phases) * Math.ceil(capacity / batch) +
      segments +
      1;
    let uploads = 0,
      allocations = 0,
      finish;
    const writes = [];
    const buffer = {};
    const owner = {
      frameParameters: new WeakMap(),
      parameterStride: 512,
      parameterCapacity: bound,
      allocation: {
        pixelsPerSegment: 128,
        screen: Array.from({ length: segments }, () => ({ ranges: { worldField: { count: 128 } } }))
      },
      estimator: {
        profile: { maximumLights: 4096 },
        input: { lights: { directionalLights: { count: 2 } }, physical: {} }
      },
      device: {
        queue: {
          writeBuffer(b, offset, data, begin, size) {
            assert.equal(b, buffer);
            uploads++;
            writes.push(new Uint32Array(data.slice(begin, begin + size)));
          }
        }
      }
    };
    const matrix = Float32Array.from({ length: 16 }, (_, i) => i + 0.125);
    const frame = {
      camera: [1, 2, 3],
      previousValid: true,
      settings: { gatherDistance: 3 },
      view: {
        camera: { viewProjectionMatrix: matrix },
        gpu_previous_camera_state: {
          camera: { viewMatrix: matrix },
          projectionMatrix: matrix,
          view_projection_matrix_inverse: matrix
        }
      },
      transaction: {
        command: {
          allocateTransientBuffer(usage, bytes) {
            allocations++;
            assert.equal(bytes, bound * 512);
            return buffer;
          },
          onBeforeFinish: {
            addOne(callback) {
              finish = callback;
            }
          }
        },
        publication: {
          extent: [1920, 1080],
          halfExtent: [960, 540],
          sampleSerial: 17,
          receiverSnapshot: { buffer: { size: 112 } },
          previousReceiverSnapshot: { buffer: { size: 224 } },
          anchors: Array.from({ length: segments }, () => ({ plan: { ranges: { anchors: { count: 128 } } } }))
        }
      }
    };
    const offsets = new Map();
    const parameters = (s, first = 0, count = 0, phase = 0, directional = 0, previous = s) => {
      const key = [s, first, count, phase, directional, previous].join("/");
      const record = ScgiGather.prototype.parameters.call(
        owner,
        frame,
        s,
        first,
        count,
        phase,
        directional,
        previous
      );
      assert.equal(record.buffer, buffer);
      assert.equal(record.offset % 512, 0);
      if (offsets.has(key)) assert.equal(record.offset, offsets.get(key));
      else offsets.set(key, record.offset);
      return record;
    };
    for (let s = 0; s < segments; s++) {
      for (let previous = 0; previous < segments; previous++) parameters(s, 0, 0, 0, 0, previous);
      for (let first = 0; first < probes; first += probeBatch)
        parameters(s, first, Math.min(probeBatch, probes - first) * 64);
      for (let first = 0; first < capacity; first += batch) parameters(s, first);
      parameters(s);
    }
    for (let first = 0; first < capacity; first += batch) {
      for (let phase = 0; phase < phases; phase++)
        parameters(0, first, 0, phase === 0 ? 0 : phase === 1 ? 1 : 2, Math.max(0, phase - 2));
    }
    assert.equal(allocations, 1);
    assert.equal(uploads, 0, "all records remain immutable CPU data until submit preparation");
    assert(offsets.size <= bound);
    const exact = parameters(segments - 1, 32, 256, 2, 1, 0);
    finish();
    assert.equal(uploads, 1);
    const u = writes[0].subarray(exact.offset / 4, exact.offset / 4 + 92);
    assert.deepEqual(
      [...u.subarray(0, 16)],
      [1920, 1080, 960, 540, (segments - 1) * 128, 128, 32, 256, 17, 1, 2, 1, 4096, 2, 1, 0]
    );
    assert.deepEqual([...u.subarray(72, 76)], [0, 128, 28, 56]);
    const f = new Float32Array(u.buffer, u.byteOffset, u.length);
    assert.deepEqual([...f.subarray(16, 19)], [1, 2, 3]);
    for (const offset of [20, 36, 52, 76])
      assert.deepEqual([...f.subarray(offset, offset + 16)], [...matrix]);
  }
});
