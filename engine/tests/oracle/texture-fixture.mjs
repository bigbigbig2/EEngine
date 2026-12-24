import { cookImageTexture } from "../../.test-dist/assets/codec/ImageTextureCook.js";
import { encodeCanonicalPng } from "../../.test-dist/assets/codec/ImageTextureImport.js";
import { CookedAssetPreparation } from "../../.test-dist/assets/codec/CookedAssetPreparation.js";
import { ImageTextureSource } from "../../.test-dist/assets/ImageTextureSource.js";
import { imageTextureHash } from "../../.test-dist/assets/ImageTextureProduct.js";
import { Texture } from "../../.test-dist/texture/Texture.js";
import { BUILTIN_MIT_IMAGE_KERNELS, ImageTextureTranscoder } from "../../.test-dist/gpu/ImageTextureTranscoder.js";
import { GPUCommandContext } from "../../.test-dist/framegraph/GPUCommandContext.js";

const deviceKernels = new WeakMap();
const fixtureOwners = new WeakMap();

export async function evaluationImageKernels() {
  return BUILTIN_MIT_IMAGE_KERNELS;
}

/** Diagnostic composition only; production uses GraphicsContext's sole owner. */
export async function prepareFixtureImageEncoding(graphics) {
  if (graphics.prepareImageTranscoder) return;
  let pending = deviceKernels.get(graphics.device);
  if (!pending) {
    pending = evaluationImageKernels().then((kernels) => ImageTextureTranscoder.create(graphics.device, kernels));
    deviceKernels.set(graphics.device, pending);
  }
  const transcoder = await pending;
  graphics.prepareImageTranscoder = async () => transcoder;
}

export async function fixtureImageBatch(graphics, record) {
  const command = GPUCommandContext.create(graphics, "Renderer/hidden-image-batch");
  try {
    record(command);
    command.finish();
    await command.gpuDone;
  } catch (error) {
    if (!command.closed) command.abort(error);
    throw error;
  }
}

export function releaseFixtureTexture(texture) {
  const preparation = fixtureOwners.get(texture);
  if (preparation) {
    texture.image_source.close();
    preparation.dispose();
    fixtureOwners.delete(texture);
  }
}

const semantics = {
  "base-color-srgb": "color-rgba", "emissive-srgb": "color-rgb",
  "normal-linear": "moment-xyz", "orm-linear": "data-rgb", "occlusion-linear": "data-rgb"
};

function encodeTestBcPage(input, target) {
  const w = input.width;
  const h = input.height;
  const rgba = input.rgba;
  if (target === "r8") {
    const out = new Uint8Array(w * h);
    for (let i = 0; i < out.length; i++) out[i] = rgba[i * 4 + 3];
    return { codec: "raw", bytes: out };
  }
  const bxCount = w >> 2;
  const byCount = h >> 2;
  const blockBytes = target === "bc4-r" ? 8 : 16;
  const out = new Uint8Array(bxCount * byCount * blockBytes);
  const writeBits = (dst, dstOffset, bitPos, value, bitCount) => {
    for (let b = 0; b < bitCount; b++) {
      if ((value >>> b) & 1) {
        const pos = bitPos + b;
        dst[dstOffset + (pos >> 3)] |= 1 << (pos & 7);
      }
    }
    return bitPos + bitCount;
  };
  for (let by = 0; by < byCount; by++) {
    for (let bx = 0; bx < bxCount; bx++) {
      const at = (by * bxCount + bx) * blockBytes;
      const px = ((by * 4) * w + (bx * 4)) * 4;
      const r = rgba[px];
      const g = rgba[px + 1];
      const b = rgba[px + 2];
      const a = rgba[px + 3];
      if (target === "bc4-r") {
        out[at] = r;
        out[at + 1] = r;
      } else if (target === "bc5-rg") {
        out[at] = r;
        out[at + 1] = r;
        out[at + 8] = g;
        out[at + 9] = g;
      } else {
        let bit = writeBits(out, at, 0, 0x40, 7);
        for (const c of [r, r, g, g, b, b, a, a]) bit = writeBits(out, at, bit, c >>> 1, 7);
        bit = writeBits(out, at, bit, r & 1, 1);
        writeBits(out, at, bit, r & 1, 1);
      }
    }
  }
  return { codec: "raw", bytes: out };
}

/** Authored mips become lossless image items, never CPU BC blocks. Only the
 * cold producer is injected; source registration, Worker decode, ready leases
 * and GPU encoding remain production code. Dispose after the final GPU fence. */
export async function fixtureImageSource(semantic, inputs, { exactAlpha = false, virtual = false, preencoded = false } = {}) {
  const payloads = new Map();
  const result = await cookImageTexture({
    semantic, inputs, quality: "high", mode: virtual ? "virtual" : "resident",
    mips: "provided", exactCoverage: exactAlpha ? inputs : undefined,
    addressU: "repeat", addressV: "repeat", cellSize: 128,
    toolHash: await imageTextureHash(new TextEncoder().encode("oracle-lossless-png-v1"))
  }, {
    imageCodec: "png", encodeAvif: encodeCanonicalPng,
    ...(preencoded ? { async encodeBcPlane({ width, height, tailFirst, target }) {
      const result = [];
      // A fixed nonzero block grid covers every page and packed tail; varying the
      // color by mip makes an incorrect tail/child choice visible in a real sample.
      for (let mip = 0; mip <= tailFirst; mip++) {
        const w = Math.max(1, width >> mip);
        const h = Math.max(1, height >> mip);
        for (let y = 0; y < h; y += 128) {
          for (let x = 0; x < w; x += 128) {
            const rgba = new Uint8Array(144 * 144 * 4);
            for (let i = 0; i < rgba.length; i += 4) rgba.set([82 + mip * 30, 126, 168, 254], i);
            const { bytes } = encodeTestBcPage({ width: 144, height: 144, rgba }, target);
            const sha256 = await imageTextureHash(bytes);
            payloads.set(sha256, bytes.buffer);
            result.push({ mip, x, y, codec: "raw", bytes: bytes.byteLength, decodedBytes: bytes.byteLength, sha256 });
          }
        }
      }
      return result;
    } } : {}),
    async put(hash, bytes, kind) {
      payloads.set(hash, bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength));
      return hash + (kind === "exact" ? ".bin" : ".png");
    }
  });
  const preparation = new CookedAssetPreparation({ maxWorkers: 1 });
  preparation.importImage = async () => ({ directory: result.directory, payloads, decodeMs: 0, release() {} });
  try {
    const { source } = await ImageTextureSource.importWeb({
      input: new ArrayBuffer(1), width: inputs[0].width, height: inputs[0].height,
      semantic, exactAlpha,
      addressU: result.directory.planes[0].addressU,
      addressV: result.directory.planes[0].addressV
    }, undefined, preparation);
    return { source, preparation };
  } catch (error) {
    preparation.dispose();
    throw error;
  }
}

export async function fixtureTexture(semantic, mips, exactAlpha = false) {
  const inputs = mips.map((mip) => ({ width: mip.logicalWidth, height: mip.logicalHeight, rgba: mip.payload }));
  const fixture = await fixtureImageSource(semantics[semantic] ?? semantic, inputs, { exactAlpha });
  const texture = Texture.fromImageSource(fixture.source);
  fixtureOwners.set(texture, fixture.preparation);
  return texture;
}

export async function authoredTexture(semantic, texel, extent = 16) {
  const mips = Array.from({ length: Math.log2(extent) + 1 }, (_, level) => {
    const size = extent >> level;
    const payload = new Uint8Array(size * size * 4);
    for (let y = 0; y < size; y++) {
      for (let x = 0; x < size; x++) {
        payload.set(texel(x, y, size), (y * size + x) * 4);
      }
    }
    return {
      level,
      logicalWidth: size,
      logicalHeight: size,
      physicalWidth: size,
      physicalHeight: size,
      payload
    };
  });
  return fixtureTexture(semantic, mips, semantic === "base-color-srgb");
}

export async function sourceFixture(semantic = "scalar-r") {
  const inputs = [];
  for (let size = 256; ; size = Math.max(1, Math.floor(size / 2))) {
    const rgba = new Uint8Array(size * size * 4);
    for (let y = 0; y < size; y++) {
      for (let x = 0; x < size; x++) {
        const value = size <= 64 ? 32 : 224;
        rgba.set([value, value, value, 255], (y * size + x) * 4);
      }
    }
    inputs.push({ width: size, height: size, rgba });
    if (size === 1) break;
  }
  return fixtureImageSource(semantic, inputs, { virtual: true });
}
