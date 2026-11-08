import { spawn } from "node:child_process";
import { availableParallelism } from "node:os";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, writeFile, rename, unlink } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { encodeExactMask } from "../exact-mask-transport.mjs";
import { deflateSync } from "node:zlib";
import { cookImageTexture } from "../../.test-dist/assets/codec/ImageTextureCook.js";
import { validateImageAvif } from "../../.test-dist/assets/codec/ImageTextureAvif.js";
import { nativeAvifArguments, qualityAnchors } from "./native-profiles.mjs";
import { AssetCompilerStore, DEFAULT_ASSET_COMPILER_STORE } from "../asset-compiler-store.mjs";

const root = fileURLToPath(new URL("../../../", import.meta.url));
const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");
let encoderIdentity;
async function prepareEncoder() {
  const build = JSON.parse(await readFile(join(root, ".local/extreme-web-asset/native-build.json"), "utf8"));
  const encoder = join(root, build.binaries["avifenc.exe"].path);
  if (hash(await readFile(encoder)) !== build.binaries["avifenc.exe"].sha256)
    throw new Error("AVIF encoder identity changed");
  return {
    encoder,
    tools: {
      encoder: build.binaries["avifenc.exe"].sha256,
      profiles: hash(await readFile(new URL("./native-profiles.mjs", import.meta.url))),
      cooker: hash(
        await readFile(new URL("../../.test-dist/assets/codec/ImageTextureCook.js", import.meta.url))
      ),
      nativeGlue: hash(await readFile(fileURLToPath(import.meta.url))),
      exactMask: hash(await readFile(new URL("../exact-mask-transport.mjs", import.meta.url)))
    }
  };
}

export async function nativeCook(
  request,
  output,
  candidate = { quality: qualityAnchors[request.quality], speed: 4 }
) {
  const { encoder, tools } = await (encoderIdentity ??= prepareEncoder());
  const toolHash = hash(Buffer.from(JSON.stringify({ ...tools, candidate })));
  await mkdir(output, { recursive: true });
  // Native Windows codecs may not support long paths under product hash directories.
  const working = join(
    process.env.EENGINE_IMAGE_WORK_ROOT
      ? resolve(process.env.EENGINE_IMAGE_WORK_ROOT)
      : join(root, ".local/extreme-web-asset/native-tmp"),
    randomUUID()
  );
  await mkdir(working, { recursive: true });
  const invocations = [];
  const payloadWrites = new Map();
  const concurrency = Number(
    process.env.EENGINE_AVIF_CONCURRENCY ?? Math.min(8, Math.max(1, Math.floor(availableParallelism() / 2)))
  );
  const store = new AssetCompilerStore(DEFAULT_ASSET_COMPILER_STORE);
  const result = await cookImageTexture(
    { ...request, toolHash },
    {
      encodeConcurrency: concurrency,
      async encodeExact(input) {
        return encodeExactMask(input);
      },
      async encodeAvif(input, semantic, quality) {
        const key = hash(input.rgba);
        const action = await store.action(
          {
            stage: "avif-encode-v1",
            tools: { encoder: toolHash },
            target: semantic,
            recipe: {
              quality: candidate.quality,
              speed: candidate.speed,
              width: input.width,
              height: input.height
            },
            inputs: [key],
            dependencies: []
          },
          async (work) => {
            const began = performance.now();
            const png = join(work, "input.png"),
              avif = join(work, "image.avif");
            const args = [
              ...nativeAvifArguments(semantic, candidate.quality, candidate.speed),
              "-j",
              "2",
              png,
              avif
            ];
            await writeFile(png, encodePng(input));
            const pngMs = performance.now() - began;
            const encoderStarted = performance.now();
            const run = await new Promise((accept, reject) => {
              const child = spawn(encoder, args, { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
              let stdout = "",
                stderr = "";
              let failure;
              const append = (kind, bytes) => {
                if (failure) return;
                if (kind === "stdout") stdout += bytes;
                else stderr += bytes;
                if (stdout.length + stderr.length > 4 * 1024 * 1024) {
                  failure = new Error("Native AVIF diagnostic output exceeded capacity");
                  child.kill();
                }
              };
              child.stdout.on("data", (bytes) => append("stdout", bytes));
              child.stderr.on("data", (bytes) => append("stderr", bytes));
              child.once("error", (error) => {
                failure = error;
              });
              child.once("close", (status) =>
                failure ? reject(failure) : accept({ status, stdout, stderr })
              );
            });
            const invocation = {
              argv: [encoder, ...args],
              status: run.status,
              stdout: run.stdout,
              stderr: run.stderr,
              pngMs,
              encoderMs: performance.now() - encoderStarted
            };
            await writeFile(join(work, "command.json"), JSON.stringify(invocation, null, 2));
            if (run.status !== 0) throw new Error(`Native AVIF failed: ${run.stderr}`);
            const bytes = new Uint8Array(await readFile(avif));
            validateImageAvif(bytes, { ...input }, semantic);
            return { files: ["image.avif", "command.json"], value: { invocation } };
          }
        );
        const image = action.outputs.find((output) => output.name === "image.avif");
        if (!image || image.bytes > 8 * 1024 ** 2) throw new Error("Encoded AVIF action exceeds capacity");
        const bytes = new Uint8Array(await store.readBlob(image.id, image.bytes));
        validateImageAvif(bytes, input, semantic);
        invocations.push({ ...action.value.invocation, cacheHit: action.reused });
        return bytes;
      },
      async put(identity, bytes, kind) {
        const name = `${identity}.blob`;
        let pending = payloadWrites.get(name);
        if (!pending) {
          pending = (async () => {
            const path = join(output, name);
            try {
              const existing = await readFile(path);
              if (hash(existing) !== identity) throw new Error("Immutable image payload conflict");
              return;
            } catch (error) {
              if (error.code !== "ENOENT") throw error;
            }
            const temporary = `${path}.${randomUUID()}.tmp`;
            await writeFile(temporary, bytes, { flag: "wx" });
            await rename(temporary, path);
          })();
          payloadWrites.set(name, pending);
        }
        await pending;
        return name;
      }
    }
  );
  await writeFile(join(working, "commands.json"), JSON.stringify(invocations, null, 2));
  await writeFile(join(output, "commands.json"), JSON.stringify(invocations, null, 2));
  const temporary = join(output, `directory-${randomUUID()}.tmp`);
  await writeFile(temporary, result.bytes, { flag: "wx" });
  await rename(temporary, join(output, "directory.json"));
  return result;
}

function crc32(bytes) {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
  }
  return (crc ^ 0xffffffff) >>> 0;
}
function chunk(type, data) {
  const header = Buffer.alloc(8),
    tail = Buffer.alloc(4);
  header.writeUInt32BE(data.length);
  header.write(type, 4);
  tail.writeUInt32BE(crc32(Buffer.concat([header.subarray(4), data])));
  return Buffer.concat([header, data, tail]);
}
export function encodePng({ width, height, rgba }) {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  header[9] = 6;
  const rows = Buffer.alloc(height * (width * 4 + 1));
  for (let row = 0; row < height; row++)
    rows.set(rgba.subarray(row * width * 4, (row + 1) * width * 4), row * (width * 4 + 1) + 1);
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk("IHDR", header),
    chunk("IDAT", deflateSync(rows)),
    chunk("IEND", Buffer.alloc(0))
  ]);
}
