import assert from "node:assert/strict";
import test from "node:test";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { prepareOfflineImage } from "../../tools/offline-image-canonical.mjs";

const sharp = createRequire(resolve(".local/offline-cook-deps/package.json"))("sharp");
test("different source image encodings/indices converge after canonical decode while transfer/mip consumers stay distinct", async () => {
  const rgba = Buffer.from([17, 33, 91, 255, 80, 71, 63, 255, 5, 9, 11, 255, 43, 51, 59, 255]);
  const encode = (level) =>
    sharp(rgba, { raw: { width: 2, height: 2, channels: 4 } })
      .png({ compressionLevel: level })
      .toBuffer();
  const a = await encode(0),
    b = await encode(9);
  assert.notDeepEqual(a, b);
  const task = {
    imageIndex: 0,
    mimeType: "image/png",
    virtual: false,
    options: { semantic: "data-rgba", exactAlpha: false }
  };
  const first = await prepareOfflineImage(task, a);
  const second = await prepareOfflineImage({ ...task, imageIndex: 19 }, b);
  assert.equal(first.canonicalAction, second.canonicalAction);
  assert.deepEqual(first.inputs, second.inputs);
  assert.deepEqual(first.inputs[0].rgba, new Uint8Array(rgba));
  const color = await prepareOfflineImage(
    { ...task, options: { ...task.options, semantic: "color-rgba" } },
    a
  );
  assert.notEqual(color.canonicalAction, first.canonicalAction);
  const exact = await prepareOfflineImage({ ...task, options: { ...task.options, exactAlpha: true } }, a);
  assert.notEqual(exact.canonicalAction, first.canonicalAction);
  assert.equal(exact.provided, true);
  assert.equal(exact.inputs.length, 2);
  assert.equal(exact.inputs[1].width, 1);
});

test("cold and cached provided mips preserve fractional alpha, normals and independent caller bytes", async () => {
  for (const semantic of ["color-rgba", "normal-xy", "data-rgb"]) {
    const width = 17;
    const height = 9;
    const rgba = Buffer.alloc(width * height * 4);
    for (let pixel = 0; pixel < width * height; pixel++) {
      rgba.set([96 + pixel % 65, 112 + pixel % 33, semantic === "normal-xy" ? 240 : pixel % 256, pixel % 256], pixel * 4);
    }
    const encoded = await sharp(rgba, { raw: { width, height, channels: 4 } }).png().toBuffer();
    const task = { mimeType: "image/png", virtual: true, options: { semantic, exactAlpha: false } };
    const cold = await prepareOfflineImage(task, encoded);
    const expected = cold.inputs.map((input) => ({ width: input.width, height: input.height, rgba: input.rgba.slice() }));
    assert.equal(cold.inputs.length, 5);
    assert.equal(cold.inputs.at(-1).width, 1);
    assert.equal(cold.inputs.at(-1).height, 1);
    if (semantic === "color-rgba") assert.deepEqual(cold.inputs[0].rgba, new Uint8Array(rgba));
    for (let index = 0; index < cold.inputs.length; index++) {
      const input = cold.inputs[index];
      assert.equal(Buffer.isBuffer(input.rgba), false);
      const independent = input.rgba.slice();
      independent[0] ^= 255;
      assert.equal(input.rgba[0], expected[index].rgba[0]);
      input.rgba.fill(0);
    }
    const cached = await prepareOfflineImage(task, encoded);
    assert.equal(cached.canonicalAction, cold.canonicalAction);
    assert.deepEqual(cached.inputs, expected);
    assert.equal(cached.canonicalToolHash, cold.canonicalToolHash);
  }
});
