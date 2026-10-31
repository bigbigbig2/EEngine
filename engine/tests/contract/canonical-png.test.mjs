import assert from "node:assert/strict";
import test from "node:test";
import { deflateSync, inflateSync } from "node:zlib";
import { encodeCanonicalPng, importImageTexture } from "../../.test-dist/assets/codec/ImageTextureImport.js";
import { cookImageTexture } from "../../.test-dist/assets/codec/ImageTextureCook.js";
import {
  IMAGE_TEXTURE_LIMITS,
  validateImageTextureDirectory
} from "../../.test-dist/assets/ImageTextureProduct.js";

function decodeUpPng(bytes, width, height) {
  assert.deepEqual([...bytes.subarray(0, 8)], [137, 80, 78, 71, 13, 10, 26, 10]);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const payloads = [];
  for (let offset = 8; offset < bytes.length; ) {
    const size = view.getUint32(offset);
    const name = String.fromCharCode(...bytes.subarray(offset + 4, offset + 8));
    if (name === "IHDR") {
      assert.equal(view.getUint32(offset + 8), width);
      assert.equal(view.getUint32(offset + 12), height);
      assert.equal(bytes[offset + 16], 8);
      assert.equal(bytes[offset + 17], 6);
    }
    if (name === "IDAT") payloads.push(bytes.subarray(offset + 8, offset + 8 + size));
    offset += size + 12;
  }
  const rows = inflateSync(Buffer.concat(payloads));
  const stride = width * 4;
  assert.equal(rows.length, (stride + 1) * height);
  const pixels = new Uint8Array(width * height * 4);
  for (let row = 0; row < height; row++) {
    assert.equal(rows[row * (stride + 1)], 2);
    for (let column = 0; column < stride; column++) {
      const at = row * stride + column;
      pixels[at] = (rows[row * (stride + 1) + 1 + column] + (row ? pixels[at - stride] : 0)) & 255;
    }
  }
  return pixels;
}

test("canonical PNG Up prediction preserves straight alpha, byte wrap and NPOT rows", async () => {
  for (const [width, height] of [
    [1, 1],
    [7, 5]
  ]) {
    const rgba = Uint8Array.from({ length: width * height * 4 }, (_, index) => (index * 149) & 255);
    for (let pixel = 0; pixel < width * height; pixel++) {
      rgba[pixel * 4 + 3] = [0, 1, 127, 255][pixel % 4];
    }
    rgba[0] = 231;
    rgba[1] = 19;
    rgba[2] = 83;
    const original = rgba.slice();
    const encoded = await encodeCanonicalPng({ width, height, rgba });
    assert.deepEqual(decodeUpPng(encoded, width, height), original);
    assert.deepEqual(rgba, original, "prediction must not mutate its canonical source");
  }
});

test("complete 2048-square Web import fits the unchanged item cap without changing pixels or mips", async () => {
  const width = 2048;
  const height = 2048;
  const stride = width * 4;
  const rgba = new Uint8Array(width * height * 4);
  let random = 0x51c0ffee;
  const next = () => {
    random ^= random << 13;
    random ^= random >>> 17;
    random ^= random << 5;
    return random >>> 0;
  };
  for (let at = 0; at < rgba.length; at++) {
    rgba[at] = at % 4 === 3 ? 255 : at < stride ? next() & 255 : rgba[at - stride] + (next() & 1);
  }
  const unfiltered = new Uint8Array((stride + 1) * height);
  for (let row = 0; row < height; row++) {
    unfiltered.set(rgba.subarray(row * stride, (row + 1) * stride), row * (stride + 1) + 1);
  }
  assert.ok(
    deflateSync(unfiltered).length > IMAGE_TEXTURE_LIMITS.imageBytes,
    "the original filter-None representation must reproduce the capacity failure"
  );
  const result = await importImageTexture({
    version: 5,
    session: "canonical-capacity",
    task: 1,
    input: rgba.buffer,
    width,
    height,
    semantic: "data-rgb",
    exactAlpha: false,
    addressU: "repeat",
    addressV: "repeat"
  });
  assert.equal(result.ok, true, result.message);
  validateImageTextureDirectory(result.directory);
  assert.equal(result.directory.items.length, 1);
  assert.equal(result.directory.planes[0].mips, "runtime");
  const item = result.directory.items[0];
  assert.deepEqual([item.width, item.height, item.decodedBytes], [width, height, rgba.length]);
  assert.ok(item.bytes <= IMAGE_TEXTURE_LIMITS.imageBytes);
  const payload = new Uint8Array(result.payloads.get(item.sha256));
  assert.equal(payload.length, item.bytes);
  assert.deepEqual(decodeUpPng(payload, width, height), rgba);
});

test("incompressible encoded items still reject before persistence at the same 4 MiB cap", async () => {
  let writes = 0;
  await assert.rejects(
    cookImageTexture(
      {
        semantic: "data-rgb",
        quality: "high",
        mode: "resident",
        mips: "runtime",
        inputs: [{ width: 1, height: 1, rgba: new Uint8Array([1, 2, 3, 255]) }],
        toolHash: "a".repeat(64)
      },
      {
        imageCodec: "png",
        encodeAvif: async () => new Uint8Array(IMAGE_TEXTURE_LIMITS.imageBytes + 1),
        put: async () => {
          writes++;
          return "oversize.png";
        }
      }
    ),
    /encoded\/item capacity/
  );
  assert.equal(IMAGE_TEXTURE_LIMITS.imageBytes, 4 * 1024 * 1024);
  assert.equal(writes, 0);
});
