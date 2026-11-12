import { spawn } from "node:child_process";
import { availableParallelism } from "node:os";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, open, readFile, rm, writeFile, rename } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { encodeExactMask } from "../exact-mask-transport.mjs";
import { deflateSync } from "node:zlib";
import { cookImageTexture } from "../../.test-dist/assets/codec/ImageTextureCook.js";
import { validateImageAvif } from "../../.test-dist/assets/codec/ImageTextureAvif.js";
import { bcPageAnchors, nativeAvifArguments, qualityAnchors } from "./native-profiles.mjs";
import { AssetCompilerStore, DEFAULT_ASSET_COMPILER_STORE } from "../asset-compiler-store.mjs";

const root = fileURLToPath(new URL("../../../", import.meta.url));
const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");
const BC_JOB_MAGIC = 0x424a4342;
const BC_RESULT_MAGIC = 0x53524342;
const BC_TARGETS = {
  "bc7-rgb": 0,
  "bc7-rgba": 1,
  "bc5-rg": 2,
  "bc4-r": 3,
  r8: 4
};
const BC_ADDRESS = {
  "clamp-to-edge": 0,
  repeat: 1,
  "mirror-repeat": 2
};
const BC_CODEC = {
  2: "raw",
  3: "zstd"
};

let encoderIdentity;
let bcEncoderIdentity;
let commonToolHashes;

async function prepareCommonToolHashes() {
  return {
    profiles: hash(await readFile(new URL("./native-profiles.mjs", import.meta.url))),
    cooker: hash(
      await readFile(new URL("../../.test-dist/assets/codec/ImageTextureCook.js", import.meta.url))
    ),
    nativeGlue: hash(await readFile(fileURLToPath(import.meta.url))),
    exactMask: hash(await readFile(new URL("../exact-mask-transport.mjs", import.meta.url)))
  };
}

async function prepareAvifEncoder() {
  const build = JSON.parse(await readFile(join(root, ".local/extreme-web-asset/native-build.json"), "utf8"));
  const encoder = join(root, build.binaries["avifenc.exe"].path);
  if (hash(await readFile(encoder)) !== build.binaries["avifenc.exe"].sha256)
    throw new Error("AVIF encoder identity changed");
  const common = await (commonToolHashes ??= prepareCommonToolHashes());
  return {
    encoder,
    tools: {
      encoder: build.binaries["avifenc.exe"].sha256,
      ...common
    }
  };
}

async function prepareBcEncoder() {
  const encoder = join(root, ".local", "bin", "eengine-bc-encoder.exe");
  const manifest = JSON.parse(await readFile(encoder + ".json", "utf8"));
  if (hash(await readFile(encoder)) !== manifest.binarySha256)
    throw new Error("Native BC encoder identity changed");
  const common = await (commonToolHashes ??= prepareCommonToolHashes());
  return {
    encoder,
    tools: {
      bcEncoder: manifest.binarySha256,
      ...common
    }
  };
}

function runBoundedBinary(executable, args, label) {
  return new Promise((accept, reject) => {
    const child = spawn(executable, args, { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "",
      stderr = "";
    let failure;
    const append = (kind, bytes) => {
      if (failure) return;
      if (kind === "stdout") stdout += bytes;
      else stderr += bytes;
      if (stdout.length + stderr.length > 4 * 1024 * 1024) {
        failure = new Error(`${label} diagnostic output exceeded capacity`);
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
}

function buildBcJobBuffer(spec, bcAnchor, mipsPath, offsets, threads) {
  const targetCode = BC_TARGETS[spec.target];
  const addrU = BC_ADDRESS[spec.addressU];
  const addrV = BC_ADDRESS[spec.addressV];
  if (targetCode === undefined || addrU === undefined || addrV === undefined) {
    throw new Error("Unsupported BC page cook target or address mode");
  }
  const pathBytes = Buffer.from(mipsPath, "utf8");
  const headerBytes = 60;
  const entryBytes = 20 + pathBytes.length;
  const buffer = Buffer.alloc(headerBytes + spec.mipCount * entryBytes);
  buffer.writeUInt32LE(BC_JOB_MAGIC, 0);
  buffer.writeUInt32LE(1, 4);
  buffer.writeUInt32LE(spec.width, 8);
  buffer.writeUInt32LE(spec.height, 12);
  buffer.writeUInt32LE(spec.mipCount, 16);
  buffer.writeUInt32LE(spec.tailFirst, 20);
  buffer[24] = targetCode;
  buffer[25] = addrU;
  buffer[26] = addrV;
  buffer[27] = bcAnchor.uber;
  buffer.writeFloatLE(bcAnchor.lambda, 28);
  buffer.writeUInt32LE(bcAnchor.lookbackBytes, 32);
  buffer.writeUInt32LE(threads, 36);
  buffer[40] = spec.perceptual ? 1 : 0;
  for (let i = 0; i < 4; i++) {
    const value = spec.constants[i];
    buffer.writeInt32LE(value === null || value === undefined ? -1 : value, 44 + i * 4);
  }
  for (let m = 0; m < spec.mipCount; m++) {
    const at = headerBytes + m * entryBytes;
    const mip = spec.inputs[m];
    buffer.writeUInt32LE(mip.width, at);
    buffer.writeUInt32LE(mip.height, at + 4);
    buffer.writeBigUInt64LE(BigInt(offsets[m]), at + 8);
    buffer.writeUInt32LE(pathBytes.length, at + 16);
    pathBytes.copy(buffer, at + 20);
  }
  return buffer;
}

function parseBcResultBuffer(bytes) {
  if (bytes.byteLength < 20 || bytes.readUInt32LE(0) !== BC_RESULT_MAGIC || bytes.readUInt32LE(4) !== 1) {
    throw new Error("Unsupported BcPageEncoder result header");
  }
  const count = bytes.readUInt32LE(8);
  const encodeMs = bytes.readDoubleLE(12);
  if (bytes.byteLength !== 20 + count * 48) {
    throw new Error("BcPageEncoder result extent mismatch");
  }
  const outputs = new Array(count);
  for (let i = 0; i < count; i++) {
    const at = 20 + i * 48;
    const codec = BC_CODEC[bytes[at + 6]];
    if (!codec) {
      throw new Error("BcPageEncoder output codec out of range");
    }
    outputs[i] = {
      mip: bytes.readUInt16LE(at),
      x: bytes.readUInt16LE(at + 2),
      y: bytes.readUInt16LE(at + 4),
      codec,
      bytes: bytes.readUInt32LE(at + 8),
      decodedBytes: bytes.readUInt32LE(at + 12),
      sha256: Buffer.from(bytes.subarray(at + 16, at + 48)).toString("hex")
    };
  }
  return { encodeMs, outputs };
}

export async function nativeCook(
  request,
  output,
  candidate = { quality: qualityAnchors[request.quality], speed: 4 }
) {
  const virtual = request.mode === "virtual" || request.exactMode === "virtual";
  const residentAvif = request.mode === "resident";
  const bcEncoder = virtual ? await (bcEncoderIdentity ??= prepareBcEncoder()) : null;
  const avifEncoder = residentAvif ? await (encoderIdentity ??= prepareAvifEncoder()) : null;
  const bcCandidate = bcPageAnchors[request.quality];
  if (virtual && !bcCandidate) {
    throw new Error(`Unsupported virtual BC page quality tier: ${request.quality}`);
  }
  const toolHash = hash(
    Buffer.from(
      JSON.stringify({
        ...(avifEncoder ? { avif: avifEncoder.tools, candidate } : {}),
        ...(bcEncoder ? { bc: bcEncoder.tools, bcCandidate } : {})
      })
    )
  );
  await mkdir(output, { recursive: true });
  const invocations = [];
  const payloadWrites = new Map();
  const publishBlob = (identity, readPayload) => {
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
        const bytes = await readPayload();
        if (hash(bytes) !== identity) throw new Error("Immutable image payload digest mismatch");
        const temporary = `${path}.${randomUUID()}.tmp`;
        await writeFile(temporary, bytes, { flag: "wx" });
        await rename(temporary, path);
      })();
      payloadWrites.set(name, pending);
    }
    return pending.then(() => name);
  };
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
        const { encoder } = await (encoderIdentity ??= prepareAvifEncoder());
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
            const run = await runBoundedBinary(encoder, args, "Native AVIF");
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
      async encodeBcPlane(spec) {
        const { encoder } = bcEncoder ?? (await (bcEncoderIdentity ??= prepareBcEncoder()));
        const anchor = bcPageAnchors[spec.quality];
        if (!anchor) throw new Error(`Unsupported virtual BC quality tier: ${spec.quality}`);
        const threads = Number(process.env.EENGINE_BC_THREADS ?? 0);
        if (!Number.isInteger(threads) || threads < 0 || threads > 64) {
          throw new RangeError("EENGINE_BC_THREADS must be an integer in 0..64");
        }
        const inputHashes = spec.inputs.map((input) => ({
          width: input.width,
          height: input.height,
          sha256: hash(input.rgba)
        }));
        const action = await store.action(
          {
            stage: "bc-page-encode-v1",
            tools: { bcEncoder: toolHash, version: 1 },
            target: spec.target,
            recipe: {
              width: spec.width,
              height: spec.height,
              mipCount: spec.mipCount,
              tailFirst: spec.tailFirst,
              addressU: spec.addressU,
              addressV: spec.addressV,
              quality: spec.quality,
              perceptual: spec.perceptual,
              constants: spec.constants,
              uber: anchor.uber,
              lambda: anchor.lambda,
              lookbackBytes: anchor.lookbackBytes
            },
            inputs: inputHashes,
            dependencies: []
          },
          async (work) => {
            const mipsPath = join(work, "mips.rgba");
            const jobPath = join(work, "job.bin");
            const blobsDir = join(work, "blobs");
            const resultPath = join(work, "result.bin");
            const pagesPath = join(work, "pages.bin");
            await mkdir(blobsDir, { recursive: true });
            const offsets = new Array(spec.inputs.length);
            const mipsFile = await open(mipsPath, "wx");
            try {
              let cursor = 0;
              for (let m = 0; m < spec.inputs.length; m++) {
                offsets[m] = cursor;
                const rgba = spec.inputs[m].rgba;
                let written = 0;
                while (written < rgba.byteLength) {
                  const part = await mipsFile.write(rgba, written, rgba.byteLength - written, cursor + written);
                  if (!part.bytesWritten) throw new Error("Short mip RGBA write");
                  written += part.bytesWritten;
                }
                cursor += rgba.byteLength;
              }
            } finally {
              await mipsFile.close();
            }
            await writeFile(jobPath, buildBcJobBuffer(spec, anchor, mipsPath, offsets, threads));
            const encoderStarted = performance.now();
            const run = await runBoundedBinary(encoder, [jobPath, blobsDir, resultPath], "Native BC encoder");
            const encoderMs = performance.now() - encoderStarted;
            if (run.status !== 0) {
              throw new Error(`Native BC encoder failed (${run.status}): ${run.stderr || run.stdout}`);
            }
            const resultBytes = await readFile(resultPath);
            const { encodeMs, outputs } = parseBcResultBuffer(resultBytes);
            const pagesFile = await open(pagesPath, "wx");
            const packed = new Set();
            let pagesBytes = 0;
            try {
              for (const item of outputs) {
                if (packed.has(item.sha256)) continue;
                packed.add(item.sha256);
                const blob = await readFile(join(blobsDir, `${item.sha256}.blob`));
                if (blob.byteLength !== item.bytes || hash(blob) !== item.sha256) {
                  throw new Error("Native BC encoder emitted corrupt blob");
                }
                let written = 0;
                while (written < blob.byteLength) {
                  const part = await pagesFile.write(
                    blob,
                    written,
                    blob.byteLength - written,
                    pagesBytes + written
                  );
                  if (!part.bytesWritten) throw new Error("Short packed BC pages write");
                  written += part.bytesWritten;
                }
                pagesBytes += blob.byteLength;
              }
            } finally {
              await pagesFile.close();
            }
            await rm(mipsPath, { force: true });
            await rm(jobPath, { force: true });
            await rm(blobsDir, { recursive: true, force: true });
            return {
              files: ["pages.bin", "result.bin"],
              value: {
                encodeMs,
                encoderMs,
                outputCount: outputs.length,
                uniqueBlobs: packed.size,
                pagesBytes,
                invocation: {
                  argv: [encoder, spec.target, spec.quality, `${spec.width}x${spec.height}`],
                  status: run.status,
                  stdout: run.stdout,
                  stderr: run.stderr,
                  encodeMs,
                  encoderMs
                }
              }
            };
          }
        );
        const resultOut = action.outputs.find((entry) => entry.name === "result.bin");
        const pagesOut = action.outputs.find((entry) => entry.name === "pages.bin");
        if (!resultOut || !pagesOut) throw new Error("BC page encode action is missing packed outputs");
        const resultBytes = await store.readBlob(resultOut.id, resultOut.bytes);
        const { outputs } = parseBcResultBuffer(resultBytes);
        const pagesSource = await store.extent(pagesOut.id, pagesOut.bytes);
        const pagesHandle = await open(pagesSource.path, "r");
        try {
          let cursor = 0;
          const seen = new Set();
          for (const item of outputs) {
            if (seen.has(item.sha256)) continue;
            seen.add(item.sha256);
            const blobOffset = cursor;
            cursor += item.bytes;
            await publishBlob(item.sha256, async () => {
              const buf = Buffer.allocUnsafe(item.bytes);
              let used = 0;
              while (used < item.bytes) {
                const part = await pagesHandle.read(buf, used, item.bytes - used, Number(pagesSource.offset) + blobOffset + used);
                if (!part.bytesRead) throw new Error("Short read from packed BC pages");
                used += part.bytesRead;
              }
              return buf;
            });
          }
          if (cursor !== pagesOut.bytes) throw new Error("Packed BC pages extent mismatch");
        } finally {
          await pagesHandle.close();
        }
        invocations.push({ ...action.value.invocation, cacheHit: action.reused });
        return outputs;
      },
      async put(identity, bytes, kind) {
        return publishBlob(identity, async () => bytes);
      }
    }
  );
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
