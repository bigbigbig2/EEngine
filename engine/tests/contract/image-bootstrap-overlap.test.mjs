import test from "node:test";
import assert from "node:assert/strict";
import { TextureResidency } from "../../.test-dist/gpu/TextureResidency.js";
import { ChangeSignal } from "../../.test-dist/core/Signal.js";

function fixture(read, count = 4) {
  const device = {
    features: new Set(["texture-compression-bc"]),
    limits: { maxSampledTexturesPerShaderStage: 16, maxSamplersPerShaderStage: 16 }
  };
  const owner = new TextureResidency({ device });
  owner.prepare = async () => undefined;
  const command = { device, closed: false, onAborted: new ChangeSignal(), onFinished: new ChangeSignal() };
  const closed = [],
    recorded = [];
  let prepared = false;
  owner.transcoder = {
    async prepare() {
      await Promise.resolve();
      prepared = true;
    },
    record() {
      assert.equal(prepared, true, "pipeline preparation precedes recording");
      return "recorded";
    }
  };
  const materials = Array.from({ length: count }, (_, id) => {
    const material = {};
    const source = {
      directory: {
        planes: [{ mode: "resident", target: "bc7-rgb", mips: "runtime", constants: [null, null, null, 255] }],
        items: [{ id, plane: 0, x: 0, y: 0 }]
      },
      async read(ids, signal) {
        await read(id, signal);
        return [
          {
            close() {
              closed.push(id);
            }
          }
        ];
      }
    };
    const layout = { plane: 0, levels: [{ mip: 0 }], bytesPerLayer: 16 };
    const entry = {
      staging: command,
      product: { source, planes: [layout] },
      planes: [{ layout, segment: { texture: {} }, layer: id }]
    };
    owner.materials.set(material, { entries: [entry] });
    return material;
  });
  let tail = Promise.resolve();
  owner.publications.set(materials, new Map(owner.materials));
  const batch = (record) => {
    const next = tail.then(async () => {
      recorded.push(1);
      record({});
    });
    tail = next;
    return next;
  };
  return { owner, command, materials, closed, recorded, batch };
}

test("resident bootstrap bounds concurrent reads and retains every fragment through GPU recording", async () => {
  let active = 0,
    peak = 0;
  const f = fixture(async () => {
    peak = Math.max(peak, ++active);
    await new Promise((resolve) => setTimeout(resolve, 5));
    active--;
  }, 12);
  await f.owner.uploadImages(f.materials, f.command, f.batch);
  assert.equal(peak, 8);
  assert.equal(active, 0);
  assert.equal(f.recorded.length, 12);
  assert.deepEqual(f.closed.sort((left, right) => left - right), Array.from({ length: 12 }, (_, id) => id));
  assert.equal(f.owner.mipUploads, 12);
  // Reusing preparation never schedules the same mandatory item twice.
  await f.owner.uploadImages(f.materials, f.command, f.batch);
  assert.equal(f.recorded.length, 12);
});

test("a failed bootstrap aborts its sibling and waits for cleanup before reporting failure", async () => {
  const visited = [];
  let siblingSettled = false;
  const f = fixture(async (id, signal) => {
    visited.push(id);
    if (id === 0) throw new Error("bad image");
    await new Promise((resolve) => setTimeout(resolve, 5));
    siblingSettled = true;
    signal.throwIfAborted();
  });
  await assert.rejects(f.owner.uploadImages(f.materials, f.command, f.batch), /bad image/);
  assert.equal(siblingSettled, true);
  assert.deepEqual(visited, [0, 1, 2, 3]);
  assert.equal(f.recorded.length, 0);
});

test("late sibling input is released without recording after another reader fails", async () => {
  const f = fixture(async (id) => {
    if (id === 0) throw new Error("bad image");
    await new Promise((resolve) => setTimeout(resolve, 5));
  });
  await assert.rejects(f.owner.uploadImages(f.materials, f.command, f.batch), /bad image/);
  assert.deepEqual(f.closed.sort(), [1, 2, 3]);
  assert.equal(f.recorded.length, 0);
});
