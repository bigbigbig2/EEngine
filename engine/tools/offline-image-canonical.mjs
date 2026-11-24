import { NATIVE_RESAMPLER_PATH } from "./native-tool-paths.mjs";
import { readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import {
  AssetCompilerStore,
  DEFAULT_ASSET_COMPILER_STORE,
  contentHash as hash
} from "./asset-compiler-store.mjs";
import { importCanonicalKtx } from "../.test-dist/assets/codec/ImageTextureKtxImport.js";
import { imageMipCount } from "../.test-dist/assets/ImageTextureProduct.js";
import { resampleOfflineMipChain } from "./offline-image-resample.mjs";

const root = fileURLToPath(new URL("../../", import.meta.url));
const executable = NATIVE_RESAMPLER_PATH;
const json = async (path) => JSON.parse(await readFile(path, "utf8"));
const store = new AssetCompilerStore(DEFAULT_ASSET_COMPILER_STORE);

async function storeMips(work, inputs) {
  const files = [],
    mips = [];
  for (let index = 0; index < inputs.length; index++) {
    const name = `mip-${index}.rgba`,
      mip = inputs[index];
    await writeFile(join(work, name), mip.rgba);
    files.push(name);
    mips.push({ name, width: mip.width, height: mip.height });
  }
  return { files, mips };
}
async function readMips(action) {
  const inputs = [];
  for (const mip of action.value.mips) {
    const blob = action.outputs.find((output) => output.name === mip.name);
    // Canonical images can exceed the metadata reader's 64MiB bound (e.g.
    // 8K RGBA). Keep their existing image domain, with an explicit per-read
    // limit matching the native resampler's 16K-square maximum working input.
    const expected = mip.width * mip.height * 4;
    if (!Number.isSafeInteger(expected) || blob.bytes !== expected)
      throw new Error("Canonical mip domain mismatch");
    const bytes = await store.readBlob(blob.id, blob.bytes, { maxBytes: 1024 ** 3 });
    const rgba = new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    if (rgba.length !== mip.width * mip.height * 4) throw new Error("Canonical mip domain mismatch");
    inputs.push({ width: mip.width, height: mip.height, rgba });
  }
  return inputs;
}

/** The cached source decode shared by every consumer of one encoded image (same action identity as before). */
async function decodeOfflineCanonical(task, encoded) {
  const decoderFiles =
    task.mimeType === "image/ktx2"
      ? [
          "../.test-dist/assets/codec/ImageTextureKtxImport.js",
          "../.test-dist/assets/codec/vendor/image-ktx/source.json",
          "../.test-dist/assets/codec/vendor/image-ktx/ktx_pc.js",
          "../.test-dist/assets/codec/vendor/image-ktx/ktx_pc.wasm",
          "../.test-dist/assets/codec/vendor/image-import/source.json",
          "../.test-dist/assets/codec/vendor/image-import/image_decode.js",
          "../.test-dist/assets/codec/vendor/image-import/image_decode.wasm"
        ]
      : [];
  const tools = { canonicalImport: hash(await readFile(fileURLToPath(import.meta.url))) };
  for (const name of decoderFiles) tools[name] = hash(await readFile(new URL(name, import.meta.url)));
  if (task.mimeType !== "image/ktx2")
    tools.sharp = createRequire(resolve(root, ".local/offline-cook-deps/package.json"))("sharp").versions;
  const decoded = await store.action(
    {
      stage: "image-canonical-decode-v1",
      tools,
      recipe: { mime: task.mimeType, color: task.options.semantic.startsWith("color-") },
      inputs: [hash(encoded)],
      dependencies: []
    },
    async (work) => {
      const color = task.options.semantic.startsWith("color-");
      // Source orientation is applied before canonical extraction. Color ICC is
      // converted to sRGB; linear material channels are not gamma-adjusted.
      let inputs, canonicalToolHash;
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
        if (!["image/png", "image/jpeg", "image/webp"].includes(task.mimeType))
          throw new Error(`Unsupported offline image decoder: ${task.mimeType}`);
        const require = createRequire(resolve(root, ".local/offline-cook-deps/package.json"));
        const sharp = require("sharp");
        let decoder = sharp(encoded).rotate();
        if (color) decoder = decoder.toColourspace("srgb");
        const { data, info } = await decoder.ensureAlpha().raw().toBuffer({ resolveWithObject: true });
        if (info.channels !== 4) throw new Error("Canonical image must have straight RGBA");
        inputs = [{ width: info.width, height: info.height, rgba: new Uint8Array(data.buffer, data.byteOffset, data.byteLength) }];
      }

      const stored = await storeMips(work, inputs);
      return {
        files: stored.files,
        value: { mips: stored.mips, canonicalToolHash: canonicalToolHash ?? null }
      };
    }
  );
  return decoded;
}

/**
 * Base level of the canonical decode: straight RGBA in source orientation, sRGB for color semantics.
 * No mip filtering; the mesh SDF alpha coverage (offline-mask-coverage.mjs) reads it.
 */
export async function decodeOfflineImageBase(task, encoded) {
  const decoded = await decodeOfflineCanonical(task, encoded);
  return (await readMips({ ...decoded, value: { ...decoded.value, mips: [decoded.value.mips[0]] } }))[0];
}

export async function prepareOfflineImage(task, encoded) {
  const decoded = await decodeOfflineCanonical(task, encoded);
  const baseMip = decoded.value.mips[0];
  const needsFilter =
    task.virtual ||
    task.options.exactAlpha ||
    task.options.semantic === "normal-xy" ||
    task.options.semantic === "moment-xyz" ||
    decoded.value.mips.length > 1 ||
    Math.max(baseMip.width, baseMip.height) > 2048;
  const filterBuild = needsFilter ? await json(executable + ".json") : null;
  if (filterBuild && filterBuild.binaryHash !== hash(await readFile(executable)))
    throw new Error("Canonical filter binary mismatch");
  let producedInputs;
  const filtered = await store.action(
    {
      stage: "image-canonical-mips-v1",
      tools: {
        filterBuild,
        canonicalMips: hash(await readFile(fileURLToPath(import.meta.url))),
        mipContract: hash(
          await readFile(new URL("../.test-dist/assets/ImageTextureProduct.js", import.meta.url))
        ),
        wrapper: hash(await readFile(new URL("./offline-image-resample.mjs", import.meta.url)))
      },
      recipe: { semantic: task.options.semantic, virtual: task.virtual, exactAlpha: task.options.exactAlpha, colorEncoding: task.options.colorEncoding ?? null },
      inputs: decoded.value.mips.map((mip) => ({
        width: mip.width,
        height: mip.height,
        blob: decoded.outputs.find((output) => output.name === mip.name).id
      })),
      dependencies: []
    },
    async (work) => {
      const color = task.options.semantic.startsWith("color-");
      const inputs = await readMips(decoded);
      let canonicalToolHash = decoded.value.canonicalToolHash;
      const base = inputs[0];
      if (task.options.colorEncoding === "premultiplied-linear-v1") {
        if (!color || inputs.length !== 1) throw new Error("Premultiplied import requires one straight color source");
        const decode = value => value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
        const encode = value => value <= 0.0031308 ? value * 12.92 : 1.055 * value ** (1 / 2.4) - 0.055;
        for (let at = 0; at < base.rgba.length; at += 4) {
          const alpha = base.rgba[at + 3] / 255;
          for (let channel = 0; channel < 3; channel++) {
            base.rgba[at + channel] = Math.round(255 * encode(decode(base.rgba[at + channel] / 255) * alpha));
          }
        }
      }
      const semantic = task.options.semantic;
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
      if (provided) {
        const scratch = work;
        const filterBuild = await json(executable + ".json");
        if (filterBuild.binaryHash !== hash(await readFile(executable))) {
          throw new Error("Offline canonical resampler build identity mismatch");
        }
        canonicalToolHash = hash(
          JSON.stringify({
            filterBuild,
            sourceImport: canonicalToolHash ?? null,
            wrapper: hash(await readFile(new URL("./offline-image-resample.mjs", import.meta.url)))
          })
        );
        const previous = inputs.at(-1);
        if (inputs.length < imageMipCount(base.width, base.height)) {
          inputs.push(...resampleOfflineMipChain(executable, scratch, previous, color, semantic === "normal-xy"));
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

      const modifiedInPlace =
        semantic === "normal-xy" || task.options.colorEncoding === "premultiplied-linear-v1";
      if (!provided && !modifiedInPlace) {
        producedInputs = inputs;
        return {
          files: [],
          references: decoded.outputs,
          value: {
            mips: decoded.value.mips,
            semantic,
            provided,
            canonicalToolHash: canonicalToolHash ?? null
          }
        };
      }
      const stored = await storeMips(work, inputs);
      producedInputs = inputs;
      return {
        files: stored.files,
        value: { mips: stored.mips, semantic, provided, canonicalToolHash: canonicalToolHash ?? null }
      };
    }
  );
  return {
    inputs: producedInputs ?? await readMips(filtered),
    ...filtered.value,
    canonicalToolHash: filtered.value.canonicalToolHash ?? undefined,
    canonicalAction: filtered.key
  };
}
