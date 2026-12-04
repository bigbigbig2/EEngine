import { NATIVE_RESAMPLER_PATH } from "./native-tool-paths.mjs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import {
  actionKey,
  contentHash as hash
} from "./asset-compiler-store.mjs";
import { importCanonicalKtx } from "../.test-dist/assets/codec/ImageTextureKtxImport.js";
import { imageMipCount } from "../.test-dist/assets/ImageTextureProduct.js";
import { resampleOfflineMipChain } from "./offline-image-resample.mjs";

const root = fileURLToPath(new URL("../../", import.meta.url));
const executable = NATIVE_RESAMPLER_PATH;
const json = async (path) => JSON.parse(await readFile(path, "utf8"));
let cachedSharp;
let cachedSelfHash;
let cachedMipContractHash;
let cachedWrapperHash;
let cachedFilterBuild;

function loadSharp() {
  if (!cachedSharp) {
    cachedSharp = createRequire(resolve(root, ".local/offline-cook-deps/package.json"))("sharp");
  }
  return cachedSharp;
}

async function verifiedFilterBuild() {
  if (!cachedFilterBuild) {
    const build = await json(executable + ".json");
    if (build.binaryHash !== hash(await readFile(executable))) {
      throw new Error("Offline canonical resampler build identity mismatch");
    }
    cachedFilterBuild = build;
  }
  return cachedFilterBuild;
}

/**
 * Streaming in-memory canonical source decode.
 * Uncompressed RGBA8 frames are transient intermediates and are never persisted
 * to the global CAS (eliminating ~6.4 GiB of raw pixel bloat on Bistro).
 */
async function decodeOfflineCanonical(task, encoded) {
  const color = task.options.semantic.startsWith("color-");
  let inputs;
  let canonicalToolHash = null;
  if (task.mimeType === "image/ktx2") {
    const resources = {};
    inputs = await importCanonicalKtx(
      encoded.buffer.slice(encoded.byteOffset, encoded.byteOffset + encoded.byteLength),
      color,
      async (url) => {
        const bytes = await readFile(url);
        resources[url.pathname] = hash(bytes);
        return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
      }
    );
    canonicalToolHash = hash(
      JSON.stringify({
        resources,
        wrapper: hash(
          await readFile(new URL("../.test-dist/assets/codec/ImageTextureKtxImport.js", import.meta.url))
        )
      })
    );
  } else {
    if (!["image/png", "image/jpeg", "image/webp", "image/avif"].includes(task.mimeType)) {
      throw new Error(`Unsupported offline image decoder: ${task.mimeType}`);
    }
    const sharp = loadSharp();
    let decoder = sharp(encoded).rotate();
    if (color) {
      decoder = decoder.toColourspace("srgb");
    }
    const { data, info } = await decoder.ensureAlpha().raw().toBuffer({ resolveWithObject: true });
    if (info.channels !== 4) {
      throw new Error("Canonical image must have straight RGBA");
    }
    // Always expose an independent Uint8Array (not a Node Buffer).
    const rgba = new Uint8Array(data.byteLength);
    rgba.set(data);
    inputs = [{ width: info.width, height: info.height, rgba }];
  }
  const mips = inputs.map((mip, index) => ({
    name: `mip-${index}.rgba`,
    width: mip.width,
    height: mip.height,
    sha256: hash(mip.rgba)
  }));
  return { inputs, mips, canonicalToolHash };
}

/**
 * Base level of the canonical decode: straight RGBA in source orientation, sRGB for color semantics.
 * No mip filtering; the mesh SDF alpha coverage (offline-mask-coverage.mjs) reads it.
 */
export async function decodeOfflineImageBase(task, encoded) {
  const decoded = await decodeOfflineCanonical(task, encoded);
  return decoded.inputs[0];
}

export async function prepareOfflineImage(task, encoded) {
  const decoded = await decodeOfflineCanonical(task, encoded);
  const inputs = decoded.inputs;
  const base = inputs[0];
  const semantic = task.options.semantic;
  const color = semantic.startsWith("color-");
  const needsFilter =
    task.virtual ||
    task.options.exactAlpha ||
    semantic === "normal-xy" ||
    semantic === "moment-xyz" ||
    inputs.length > 1 ||
    Math.max(base.width, base.height) > 2048;
  const filterBuild = needsFilter ? await verifiedFilterBuild() : null;
  let canonicalToolHash = decoded.canonicalToolHash;

  if (task.options.colorEncoding === "premultiplied-linear-v1") {
    if (!color || inputs.length !== 1) {
      throw new Error("Premultiplied import requires one straight color source");
    }
    const decode = (value) => (value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4);
    const encode = (value) => (value <= 0.0031308 ? value * 12.92 : 1.055 * value ** (1 / 2.4) - 0.055);
    for (let at = 0; at < base.rgba.length; at += 4) {
      const alpha = base.rgba[at + 3] / 255;
      for (let channel = 0; channel < 3; channel++) {
        base.rgba[at + channel] = Math.round(255 * encode(decode(base.rgba[at + channel] / 255) * alpha));
      }
    }
  }

  if (semantic === "normal-xy") {
    for (const mip of inputs) {
      for (let at = 0; at < mip.rgba.length; at += 4) {
        const x = (mip.rgba[at] * 2) / 255 - 1;
        const y = (mip.rgba[at + 1] * 2) / 255 - 1;
        const z = Math.max(0, (mip.rgba[at + 2] * 2) / 255 - 1);
        const length = Math.hypot(x, y, z);
        if (length <= 1e-12) {
          mip.rgba[at] = 128;
          mip.rgba[at + 1] = 128;
          mip.rgba[at + 2] = 255;
        } else {
          mip.rgba[at] = Math.round(((x / length) * 0.5 + 0.5) * 255);
          mip.rgba[at + 1] = Math.round(((y / length) * 0.5 + 0.5) * 255);
          mip.rgba[at + 2] = Math.round(((z / length) * 0.5 + 0.5) * 255);
        }
        mip.rgba[at + 3] = 255;
      }
    }
  }

  const provided =
    task.virtual ||
    task.options.exactAlpha ||
    semantic === "moment-xyz" ||
    inputs.length > 1 ||
    Math.max(base.width, base.height) > 2048;

  cachedSelfHash ??= hash(await readFile(fileURLToPath(import.meta.url)));
  cachedMipContractHash ??= hash(
    await readFile(new URL("../.test-dist/assets/ImageTextureProduct.js", import.meta.url))
  );
  cachedWrapperHash ??= hash(await readFile(new URL("./offline-image-resample.mjs", import.meta.url)));

  if (provided) {
    const activeFilter = filterBuild ?? (await verifiedFilterBuild());
    canonicalToolHash = hash(
      JSON.stringify({
        filterBuild: activeFilter,
        sourceImport: canonicalToolHash ?? null,
        wrapper: cachedWrapperHash
      })
    );
    const previous = inputs.at(-1);
    if (inputs.length < imageMipCount(base.width, base.height)) {
      // Ephemeral ASCII temp directory ensures native resampler works even when
      // the repository path contains non-ASCII characters and leaves zero CAS bloat.
      const scratch = await mkdtemp(join(tmpdir(), "eengine-resample-"));
      try {
        inputs.push(...resampleOfflineMipChain(executable, scratch, previous, color, semantic === "normal-xy"));
      } finally {
        await rm(scratch, { recursive: true, force: true });
      }
    }
  }

  // Provided XY chains retain the canonical normal direction at each level.
  if (provided && semantic === "normal-xy") {
    for (const input of inputs) {
      for (let i = 0; i < input.rgba.length; i += 4) {
        const x = (input.rgba[i] * 2) / 255 - 1;
        const y = (input.rgba[i + 1] * 2) / 255 - 1;
        const z = Math.max(0, (input.rgba[i + 2] * 2) / 255 - 1);
        const length = Math.hypot(x, y, z);
        if (length <= 1e-12) {
          input.rgba[i] = 128;
          input.rgba[i + 1] = 128;
        } else {
          input.rgba[i] = Math.round(((x / length) * 0.5 + 0.5) * 255);
          input.rgba[i + 1] = Math.round(((y / length) * 0.5 + 0.5) * 255);
        }
        input.rgba[i + 2] = 0;
        input.rgba[i + 3] = 255;
      }
    }
  }

  const canonicalAction = actionKey({
    schema: "eengine-action-v1",
    stage: "image-canonical-mips-v2",
    tools: {
      filterBuild,
      canonicalMips: cachedSelfHash,
      mipContract: cachedMipContractHash,
      wrapper: cachedWrapperHash
    },
    recipe: {
      semantic,
      virtual: task.virtual,
      exactAlpha: task.options.exactAlpha,
      colorEncoding: task.options.colorEncoding ?? null
    },
    inputs: decoded.mips.map((mip) => ({
      width: mip.width,
      height: mip.height,
      blob: mip.sha256
    })),
    dependencies: []
  });

  return {
    inputs,
    mips: inputs.map((mip, index) => ({
      name: `mip-${index}.rgba`,
      width: mip.width,
      height: mip.height
    })),
    semantic,
    provided,
    canonicalToolHash: canonicalToolHash ?? undefined,
    canonicalAction
  };
}
