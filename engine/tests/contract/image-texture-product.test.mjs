import assert from "node:assert/strict";
import test from "node:test";
import { readFile } from "node:fs/promises";
import { cookImageTexture } from "../../.test-dist/assets/codec/ImageTextureCook.js";
import {
  validateImageTextureDirectory,
  readImageTextureDirectory,
  writeImageTextureDirectory
} from "../../.test-dist/assets/ImageTextureProduct.js";
import { validateImageAvif } from "../../.test-dist/assets/codec/ImageTextureAvif.js";
import { BUILTIN_MIT_IMAGE_KERNELS } from "../../.test-dist/gpu/ImageTextureTranscoder.js";
import { DIRECTXTEX_BC7_WGSL, BETSY_BC4_WGSL, BETSY_BC5_WGSL } from "../../.test-dist/shaders/gpu_bc_encoder/index.js";
import { AssetWorkerPool } from "../../.test-dist/assets/codec/AssetWorkerPool.js";

const hash = "a".repeat(64);
test("bounded parallel canonical encoding preserves serial product bytes and settles siblings on failure", async () => {
  const inputs = [];
  for (let width = 1024; width >= 1; width /= 2) {
    const rgba = new Uint8Array(width * width * 4);
    for (let at = 0; at < rgba.length; at++) rgba[at] = (at + Math.floor(at / 512)) % 256;
    inputs.push({ width, height: width, rgba });
  }
  const request = {
    semantic: "data-rgb",
    quality: "high",
    mode: "virtual",
    mips: "provided",
    toolHash: hash,
    cellSize: 512,
    inputs
  };
  let active = 0,
    peak = 0;
  const sink = {
    imageCodec: "png",
    async encodeAvif(input) {
      peak = Math.max(peak, ++active);
      await new Promise((resolve) => setTimeout(resolve, 2 + ((input.rgba[0] ?? 0) % 3)));
      active--;
      return input.rgba.slice(0, 256);
    },
    async put(identity) {
      return `${identity}.blob`;
    }
  };
  const serial = await cookImageTexture(request, sink);
  peak = 0;
  const parallel = await cookImageTexture(request, { ...sink, encodeConcurrency: 4 });
  assert.equal(peak, 4);
  assert.equal(active, 0);
  assert.deepEqual(parallel.bytes, serial.bytes);
  assert.deepEqual(parallel.directory, serial.directory);
  let calls = 0;
  await assert.rejects(
    cookImageTexture(request, {
      ...sink,
      encodeConcurrency: 4,
      async encodeAvif(input, semantic, quality) {
        calls++;
        if (calls === 1) throw new Error("injected encode failure");
        return sink.encodeAvif(input, semantic, quality);
      }
    }),
    /injected encode failure/
  );
  assert.equal(active, 0);
  assert.equal(calls, 4);
  await assert.rejects(cookImageTexture(request, { ...sink, encodeConcurrency: 17 }), /concurrency/);
});
test("canonical tool identity invalidates a source recipe without changing decoded content identity", async () => {
  const request = {
    semantic: "data-rgb",
    quality: "high",
    mode: "resident",
    mips: "runtime",
    toolHash: hash,
    inputs: [{ width: 1, height: 1, rgba: new Uint8Array([10, 20, 30, 255]) }]
  };
  const sink = { encodeAvif: async () => new Uint8Array([1]), put: async () => "image.avif" };
  const first = await cookImageTexture({ ...request, canonicalToolHash: "b".repeat(64) }, sink);
  const second = await cookImageTexture({ ...request, canonicalToolHash: "c".repeat(64) }, sink);
  assert.notEqual(first.directory.recipe, second.directory.recipe);
  assert.equal(first.directory.sourceRevision, second.directory.sourceRevision);
  await assert.rejects(cookImageTexture({ ...request, canonicalToolHash: "invalid" }, sink));
});
const base = {
  schemaVersion: 6,
  sourceRevision: hash,
  recipe: hash,
  width: 4,
  height: 4,
  mipCount: 3,
  quality: "high",
  planes: [
    {
      semantic: "normal-xy",
      mode: "resident",
      mips: "runtime",
      target: "bc5-rg",
      addressU: "repeat",
      addressV: "clamp-to-edge",
      alphaScales: [],
      constants: [null, null, 0, 255]
    }
  ],
  items: [
    {
      id: 0,
      plane: 0,
      mip: 0,
      x: 0,
      y: 0,
      width: 4,
      height: 4,
      kind: "image",
      codec: "avif",
      bytes: 100,
      decodedBytes: 64,
      sha256: hash
    }
  ]
};
test("schema6 OEIM binary roundtrip; rejects schema 5, holes, overlap, padding, u64 wrap, and wrong semantic target", () => {
  const encoded = writeImageTextureDirectory(base);
  assert.equal(new DataView(encoded.buffer, encoded.byteOffset, encoded.byteLength).getUint32(0, true), 0x4d49454f);
  assert.equal(new DataView(encoded.buffer, encoded.byteOffset, encoded.byteLength).getUint32(4, true), 6);
  assert.deepEqual(readImageTextureDirectory(encoded), base);
  const virtualDir = {
    schemaVersion: 6,
    sourceRevision: hash,
    recipe: hash,
    width: 129,
    height: 129,
    mipCount: 8,
    quality: "high",
    planes: [
      {
        semantic: "color-rgb",
        mode: "virtual",
        mips: "provided",
        target: "bc7-rgb",
        addressU: "repeat",
        addressV: "mirror-repeat",
        alphaScales: [],
        constants: [null, null, null, 255]
      }
    ],
    items: [
      { id: 0, plane: 0, mip: 0, x: 0, y: 0, width: 272, height: 272, kind: "image", codec: "avif", bytes: 4200, decodedBytes: 272 * 272 * 4, sha256: hash },
      { id: 1, plane: 0, mip: 1, x: 0, y: 0, width: 144, height: 144, kind: "image", codec: "avif", bytes: 1800, decodedBytes: 144 * 144 * 4, sha256: hash }
    ]
  };
  assert.deepEqual(readImageTextureDirectory(writeImageTextureDirectory(virtualDir)), virtualDir);
  assert.throws(() => validateImageTextureDirectory({ ...virtualDir, items: virtualDir.items.slice(0, 1) }), /tail/);
  assert.throws(
    () => validateImageTextureDirectory({ ...virtualDir, items: [virtualDir.items[0], virtualDir.items[0]] }),
    /item IDs|grid/
  );
  for (const mutate of [
    (d) => (d.schemaVersion = 5),
    (d) => (d.schemaVersion = 3),
    (d) => (d.planes[0].target = "bc7-rgb"),
    (d) => (d.planes[0].constants[2] = 1),
    (d) => (d.items[0].offset = "18446744073709551616"),
    (d) => (d.items[0].width = 2),
    (d) => (d.items[0].decodedBytes = 1),
    (d) => d.items.push({ ...d.items[0], id: 1 })
  ]) {
    const d = structuredClone(base);
    mutate(d);
    assert.throws(() => validateImageTextureDirectory(d));
  }
});
test("canonical normal reads original XYZ simultaneously, scalar extracts actual channel, moment rejects generated mip", async () => {
  const seen = [];
  const sink = {
    encodeAvif: async (input) => {
      seen.push(input.rgba.slice());
      return new Uint8Array([1]);
    },
    put: async () => "image.avif"
  };
  const normal = await cookImageTexture(
    {
      semantic: "normal-xy",
      quality: "high",
      mode: "resident",
      mips: "runtime",
      toolHash: hash,
      inputs: [{ width: 1, height: 1, rgba: new Uint8Array([180, 160, 240, 255]) }]
    },
    sink
  );
  const [x, y, z] = [180, 160, 240].map((v) => (v * 2) / 255 - 1),
    len = Math.hypot(x, y, z);
  assert.deepEqual(normal.directory.planes[0].constants, [
    Math.round(((x / len) * 0.5 + 0.5) * 255),
    Math.round(((y / len) * 0.5 + 0.5) * 255),
    0,
    255
  ]);
  assert.equal(normal.directory.planes[0].target, "bc5-rg");
  const scalar = await cookImageTexture(
    {
      semantic: "scalar-r",
      quality: "extreme",
      mode: "resident",
      mips: "runtime",
      toolHash: hash,
      scalarChannel: 2,
      inputs: [{ width: 1, height: 1, rgba: new Uint8Array([2, 17, 231, 20]) }]
    },
    sink
  );
  assert.deepEqual(scalar.directory.planes[0].constants, [231, 231, 231, 255]);
  assert.equal(scalar.directory.items.length, 0);
  await assert.rejects(
    cookImageTexture(
      {
        semantic: "moment-xyz",
        quality: "high",
        mode: "resident",
        mips: "runtime",
        toolHash: hash,
        inputs: [{ width: 1, height: 1, rgba: new Uint8Array([1, 2, 3, 255]) }]
      },
      sink
    )
  );
});
test("provided canonical owner domains split without overlap; exact coverage byte extraction", async () => {
  const payloads = [];
  const inputs = [];
  for (let w = 256; w >= 1; w /= 2) {
    const rgba = new Uint8Array(w * 4);
    for (let i = 0; i < rgba.length; i += 4) rgba.set([(i / 4) % 255, 2, 3, (i / 4) % 256], i);
    inputs.push({ width: w, height: 1, rgba });
  }
  const result = await cookImageTexture(
    {
      semantic: "data-rgb",
      quality: "high",
      mode: "virtual",
      mips: "provided",
      cellSize: 128,
      toolHash: hash,
      inputs,
      exactCoverage: inputs
    },
    {
      imageCodec: "png",
      encodeAvif: async (input) => input.rgba.slice(0, 128),
      put: async (h, b, k) => {
        payloads.push({ bytes: b, kind: k });
        return h;
      }
    }
  );
  validateImageTextureDirectory(result.directory);
  const mip0 = result.directory.items.filter((i) => i.mip === 0 && i.plane === 0);
  assert.equal(mip0.length, 1);
  assert.ok(mip0.every((i) => i.kind === "image" && i.width === 272 && i.height === 144));
  assert.equal(result.directory.planes[1].mode, "resident");
  assert.deepEqual(
    [...payloads.find((p) => p.kind === "exact").bytes],
    Array.from({ length: 256 }, (_, i) => i)
  );
});
test("native generated AVIF metadata is admitted; malformed size, CICP and transform rejected", async () => {
  const path = new URL("../../../.local/extreme-web-asset/e1-fixtures/normal-xy-high/", import.meta.url);
  const rawDir = await readFile(new URL("directory.json", path));
  const d = rawDir[0] === 0x7b ? JSON.parse(rawDir.toString("utf8")) : readImageTextureDirectory(new Uint8Array(rawDir));
  const item = d.items[0];
  const { readImagePayload } = await import("../../tools/image-payloads.mjs");
  const { fileURLToPath } = await import("node:url");
  const bytes = new Uint8Array(await readImagePayload(fileURLToPath(path), item.sha256));
  validateImageAvif(bytes, item, "normal-xy");
  // Larger legal pictures can select a different AV1 level without changing 444/depth/profile.
  const largerLevel = bytes.slice();
  for (let offset = 0; offset < largerLevel.length - 8; offset++) {
    if (String.fromCharCode(...largerLevel.subarray(offset, offset + 4)) === "av1C") {
      largerLevel[offset + 5] = (largerLevel[offset + 5] & 0xe0) | 8;
    }
  }
  validateImageAvif(largerLevel, item, "normal-xy");
  const wrong = bytes.slice();
  wrong[0] = 255;
  assert.throws(() => validateImageAvif(wrong, item, "normal-xy"));
  assert.throws(() => validateImageAvif(bytes, { ...item, width: item.width + 1 }, "normal-xy"));
  assert.throws(() => validateImageAvif(bytes, item, "color-rgb"));
});
test("built-in MIT GPU BC kernels cover all BC7/BC5/BC4 modes; late retired pool receipt discarded", async () => {
  assert.equal(BUILTIN_MIT_IMAGE_KERNELS.scope, "builtin-mit");
  for (const fn of ["TryMode456CS", "TryMode137CS", "TryMode02CS", "EncodeBlockCS", "block_package0", "block_package7"]) {
    assert.ok(DIRECTXTEX_BC7_WGSL.includes(fn), `missing DirectXTex BC7 ${fn}`);
  }
  assert.ok(BETSY_BC4_WGSL.includes("encode_bc4"));
  assert.ok(BETSY_BC5_WGSL.includes("encode_bc5"));
  let worker,
    closed = 0;
  const pool = new AssetWorkerPool({
    maxWorkers: 1,
    maxInFlightEstimatedBytes: 1024,
    createWorker: () => (worker = { postMessage() {}, terminate() {} }),
    discardResult: () => closed++
  });
  const signal = new AbortController();
  const job = pool.submit({
    request: {},
    transfer: [],
    estimatedPeakBytes: 1,
    priority: 0,
    signal: signal.signal
  });
  await new Promise((resolve) => setTimeout(resolve, 0));
  signal.abort();
  await assert.rejects(job);
  worker.onmessage({ data: { late: true } });
  assert.equal(closed, 1);
  assert.equal(pool.evidence().inFlightEstimatedBytes, 0);
  pool.dispose();
});
test("provided XY and XYZ/moment inputs are never renormalized by the cooker", async () => {
  const seen = [];
  const sink = {
    encodeAvif: async (input) => {
      seen.push([...input.rgba]);
      return new Uint8Array([1]);
    },
    put: async () => "image.avif"
  };
  const constants = [];
  for (const semantic of ["normal-xy", "moment-xyz"]) {
    const result = await cookImageTexture(
      {
        semantic,
        quality: "high",
        mode: "resident",
        mips: "provided",
        toolHash: hash,
        inputs: [
          { width: 1, height: 1, rgba: new Uint8Array([140, 145, semantic === "normal-xy" ? 0 : 160, 255]) }
        ]
      },
      sink
    );
    constants.push(result.directory.planes[0].constants);
  }
  assert.deepEqual(seen, [], "whole-plane constants need no encoder call");
  assert.deepEqual(constants, [
    [140, 145, 0, 255],
    [140, 145, 160, 255]
  ]);
});
test("virtual plane prefers encodeBcPlane when available and produces valid schema6 bc-page directory", async () => {
  const inputs = [];
  for (let size = 256; size >= 1; size /= 2) {
    const rgba = new Uint8Array(size * size * 4);
    for (let i = 0; i < rgba.length; i += 4) {
      rgba[i] = (i * 3) & 255;
      rgba[i + 1] = (i * 7) & 255;
      rgba[i + 2] = (i * 11) & 255;
      rgba[i + 3] = 255;
    }
    inputs.push({ width: size, height: size, rgba });
  }
  let avifCalls = 0;
  let bcSpec = null;
  const result = await cookImageTexture(
    {
      semantic: "color-rgb",
      quality: "high",
      mode: "virtual",
      mips: "provided",
      toolHash: hash,
      addressU: "repeat",
      addressV: "repeat",
      inputs
    },
    {
      async encodeAvif() {
        avifCalls++;
        return new Uint8Array([1]);
      },
      async encodeBcPlane(spec) {
        bcSpec = spec;
        const out = [];
        for (let m = 0; m < spec.tailFirst; m++) {
          const mw = spec.inputs[m].width;
          const mh = spec.inputs[m].height;
          for (let y = 0; y < mh; y += 128) {
            for (let x = 0; x < mw; x += 128) {
              out.push({
                mip: m,
                x,
                y,
                codec: "zstd",
                bytes: 4096,
                decodedBytes: 20736,
                sha256: hash
              });
            }
          }
        }
        out.push({
          mip: spec.tailFirst,
          x: 0,
          y: 0,
          codec: "raw",
          bytes: 20736,
          decodedBytes: 20736,
          sha256: hash
        });
        return out;
      },
      async put(id) {
        return `${id}.blob`;
      }
    }
  );
  assert.equal(avifCalls, 0, "bc-page path must bypass AVIF encoding");
  assert.ok(bcSpec && bcSpec.target === "bc7-rgb" && bcSpec.perceptual === true);
  validateImageTextureDirectory(result.directory);
  assert.equal(result.directory.items.length, 6, "256x256: 4 mip0 + 1 mip1 + 1 tail = 6 bc-page items");
  assert.ok(result.directory.items.every((it) => it.kind === "bc-page" && it.width === 144 && it.height === 144));
  assert.deepEqual(readImageTextureDirectory(writeImageTextureDirectory(result.directory)), result.directory);
});
