import assert from "node:assert/strict";
import test from "node:test";
import { cookImageTexture } from "../../.test-dist/assets/codec/ImageTextureCook.js";
import {
  ImageTexturePages,
  imagePageSource,
  assertImageTailLevel
} from "../../.test-dist/assets/ImageTexturePages.js";

async function product(width, height, cellSize, addressU, addressV) {
  const inputs = [];
  for (let mip = 0; mip <= Math.floor(Math.log2(Math.max(width, height))); mip++) {
    const w = Math.max(1, Math.floor(width / 2 ** mip));
    const h = Math.max(1, Math.floor(height / 2 ** mip));
    inputs.push({
      width: w,
      height: h,
      rgba: Uint8Array.from({ length: w * h * 4 }, (_, at) => (at % 4 === 3 ? 255 : 32 + ((at + mip) % 197)))
    });
  }
  const directory = (
    await cookImageTexture(
      {
        semantic: "data-rgb",
        quality: "high",
        mode: "virtual",
        mips: "provided",
        inputs,
        cellSize,
        addressU,
        addressV,
        toolHash: "a".repeat(64)
      },
      {
        imageCodec: "png",
        encodeAvif: async (input) => input.rgba.slice(0, 64),
        put: async (hash) => `${hash}.blob`
      }
    )
  ).directory;
  return { ...directory, planes: directory.planes.map((plane) => ({ ...plane, addressU, addressV })) };
}

test("super-tile index covers every NPOT page coordinate and packed tail domain", async () => {
  let checked = 0;
  for (const [w, h, cell] of [
    [385, 385, 128],
    [513, 259, 256],
    [513, 385, 512],
    [2, 1, 128]
  ]) {
    for (const u of ["repeat", "mirror-repeat", "clamp-to-edge"]) {
      for (const v of ["repeat", "mirror-repeat", "clamp-to-edge"]) {
        const directory = await product(w, h, cell, u, v);
        const pages = new ImageTexturePages(directory);
        const tailFirst = pages.tail(0).first;
        for (let mip = 0; mip < directory.mipCount; mip++) {
          const width = Math.max(1, Math.floor(w / 2 ** mip));
          const height = Math.max(1, Math.floor(h / 2 ** mip));
          for (const x of new Set([0, Math.ceil(width / 128) - 1])) {
            for (const y of new Set([0, Math.ceil(height / 128) - 1])) {
              const plan = pages.page(0, mip, x, y);
              assert.equal(plan.owners.length, 1);
              const item = directory.items[plan.owners[0]];
              assert.equal(item.kind, "image");
              if (mip < tailFirst) {
                assert.equal(item.mip, mip);
                assert.equal(item.x, Math.floor(x / 4) * 512);
                assert.equal(item.y, Math.floor(y / 4) * 512);
                assert.equal(plan.srcX, x * 128 - item.x);
                assert.equal(plan.srcY, y * 128 - item.y);
                assert.ok(plan.srcX + 144 <= item.width);
                assert.ok(plan.srcY + 144 <= item.height);
              } else {
                assert.equal(item.mip, tailFirst);
                assert.equal(item.x, 0);
                assert.equal(item.y, 0);
                assert.equal(item.width, 144);
                assert.equal(item.height, 144);
                assert.equal(plan.srcX, 0);
                assert.equal(plan.srcY, 0);
              }
              assert.equal(plan.decodedBytes, item.decodedBytes);
              assert.equal(plan.encodedBytes, item.bytes);
              assert.equal(imagePageSource(plan), pages.directory);
              checked++;
            }
          }
        }
      }
    }
  }
  assert.ok(checked > 300);
});

test("index admission precedes allocation; caller mutation and forged plans cannot change issued domain", async () => {
  const directory = await product(385, 385, 128, "repeat", "repeat");
  assert.throws(() => new ImageTexturePages(directory, 4), /capacity/);
  const pages = new ImageTexturePages(directory);
  directory.items[0].x = 100;
  assert.equal(pages.directory.items[0].x, 0);
  assert.throws(() => pages.page(0, 100, 0, 0));
  assert.throws(() => pages.page(0, 0, 4, 0));
  assert.throws(() => imagePageSource({ ...pages.page(0, 0, 0, 0) }), /not issued/);
});

test("protected tail preserves every canonical mip in one block-aligned nonoverlapping 144 slot", async () => {
  for (const [width, height] of [
    [385, 385],
    [513, 1],
    [64, 64],
    [2, 1],
    [129, 65]
  ]) {
    const pages = new ImageTexturePages(await product(width, height, 128, "repeat", "mirror-repeat"));
    const tail = pages.tail(0);
    assert.equal(tail.first + tail.levels.length, pages.directory.mipCount);
    const written = new Uint8Array(144 * 144);
    for (const [index, level] of tail.levels.entries()) {
      assertImageTailLevel(level);
      assert.equal(level.page.mip, tail.first + index);
      assert.equal(level.origin[0] % 4, 0);
      assert.equal(level.origin[1] % 4, 0);
      assert.ok(level.width >= level.page.logicalWidth + 16);
      assert.ok(level.height >= level.page.logicalHeight + 16);
      assert.ok(level.origin[0] + level.width <= 144);
      assert.ok(level.origin[1] + level.height <= 144);
      for (let y = level.origin[1]; y < level.origin[1] + level.height; y++) {
        for (let x = level.origin[0]; x < level.origin[0] + level.width; x++) {
          assert.equal(written[y * 144 + x], 0, "tail levels must not overwrite another mip/gutter");
          written[y * 144 + x] = 1;
        }
      }
    }
    assert.throws(() => assertImageTailLevel({ ...tail.levels[0] }), /not issued/);
  }
});
