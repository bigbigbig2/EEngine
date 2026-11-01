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
