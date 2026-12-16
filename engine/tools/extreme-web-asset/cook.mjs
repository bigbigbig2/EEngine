import { nativeToolPath, NATIVE_BC_ENCODER_PATH } from "../native-tool-paths.mjs";
import { spawn } from "node:child_process";
import { availableParallelism } from "node:os";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, open, readFile, rm, writeFile, rename, stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { encodeExactMask } from "../exact-mask-transport.mjs";
import { createImagePayloadWriter } from "../image-payloads.mjs";
import { deflateSync, zstdCompressSync } from "node:zlib";
import { cookImageTexture, cookPbrMaterialMicroNtc } from "../../.test-dist/assets/codec/ImageTextureCook.js";
import { validateImageAvif } from "../../.test-dist/assets/codec/ImageTextureAvif.js";
import { avifSpeedForProfile, bcPageAnchors, bcPageProfile, nativeAvifArguments, qualityAnchors } from "./native-profiles.mjs";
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
  const encoder = nativeToolPath(build.binaries["avifenc.exe"].path);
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
  const encoder = NATIVE_BC_ENCODER_PATH;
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
  buffer[41] = bcAnchor.zstdLevel ?? 9;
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
  if (bytes.byteLength < 20 || bytes.readUInt32LE(0) !== BC_RESULT_MAGIC || bytes.readUInt32LE(4) !== 2) {
    throw new Error("Unsupported BcPageEncoder result header");
  }
  const count = bytes.readUInt32LE(8);
  const encodeMs = bytes.readDoubleLE(12);
  if (bytes.byteLength !== 20 + count * 56) {
    throw new Error("BcPageEncoder result extent mismatch");
  }
  const outputs = new Array(count);
  for (let i = 0; i < count; i++) {
    const at = 20 + i * 56;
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
      sha256: Buffer.from(bytes.subarray(at + 16, at + 48)).toString("hex"),
      offset: Number(bytes.readBigUInt64LE(at + 48))
    };
  }
  return { encodeMs, outputs };
}

async function hasBcEncoderBinary() {
  try {
    await stat(NATIVE_BC_ENCODER_PATH);
    await stat(NATIVE_BC_ENCODER_PATH + ".json");
    return true;
  } catch {
    return false;
  }
}

export async function nativeCook(
  request,
  output,
  candidate,
  execution = {}
) {
  const cookProfile = execution.profile ?? "ship";
  candidate ??= { quality: qualityAnchors[request.quality], speed: avifSpeedForProfile(cookProfile) };
  const virtual = request.mode === "virtual" || request.exactMode === "virtual";
  const requestedVirtualCodec =
    execution.virtualCodec ?? process.env.EENGINE_VIRTUAL_CODEC ?? "auto";
  if (!["auto", "bc-page", "avif", "ntc-guided-bc"].includes(requestedVirtualCodec)) {
    throw new RangeError(`Unsupported virtual codec: ${requestedVirtualCodec}`);
  }
  // Single-plane `nativeCook` honors Guardrail 2: non-3-plane single textures route cleanly to `bc-page`.
  const useBcPage =
    request.mode === "virtual" &&
    (requestedVirtualCodec === "bc-page" ||
      requestedVirtualCodec === "ntc-guided-bc" ||
      (requestedVirtualCodec === "auto" && (await hasBcEncoderBinary())));
  const normalized = {
    ...request,
    ...(virtual ? {
      addressU: request.coverageProfile?.addressU ?? request.addressU ?? "clamp-to-edge",
      addressV: request.coverageProfile?.addressV ?? request.addressV ?? "clamp-to-edge"
    } : {})
  };
  request = Object.fromEntries(Object.entries(normalized).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0));
  const bcAnchor = useBcPage ? bcPageProfile(request.quality, cookProfile) : undefined;
  const bcEncoder = useBcPage ? await (bcEncoderIdentity ??= prepareBcEncoder()) : undefined;
  const avifEncoder = useBcPage ? undefined : await (encoderIdentity ??= prepareAvifEncoder());
  const toolHash = hash(
    Buffer.from(
      JSON.stringify(
        useBcPage
          ? {
              bc: bcEncoder.tools,
              bcAnchor,
              virtualCodec: "bc-page"
            }
          : {
              avif: avifEncoder.tools,
              candidate,
              superTileVt: true
            }
      )
    )
  );
  await mkdir(output, { recursive: true });
  const invocations = [];
  const payloadWriter = await createImagePayloadWriter(output);
  const publishBlob = async (identity, readPayload) => payloadWriter.put(identity, await readPayload());
  try {
  // Single-threaded avifenc (-j 1) with per-worker process parallelism achieves
  // linear scaling across all CPU cores without libaom tile-threading overhead
  // (e.g. 4 workers x 3 concurrent -j 1 = 12/12 threads instead of 8/12).
  const workerThreadBudget = execution.bcThreads ?? Math.max(2, Math.floor(availableParallelism() / 2));
  const avifThreads = Math.max(1, Number(process.env.EENGINE_AVIF_THREADS ?? 1));
  const concurrency = Number(
    process.env.EENGINE_AVIF_CONCURRENCY ??
      Math.max(1, Math.min(8, Math.floor(workerThreadBudget / avifThreads)))
  );
  const store = new AssetCompilerStore(DEFAULT_ASSET_COMPILER_STORE);
  const result = await cookImageTexture(
    { ...request, toolHash },
    {
      encodeConcurrency: concurrency,
      async encodeExact(input) {
        return encodeExactMask(input);
      },
      ...(useBcPage
        ? {
            async encodeBcPlane(spec) {
              const mipHashes = spec.inputs.map((mip) => hash(mip.rgba));
              const action = await store.action(
                {
                  stage: "bc-page-plane-v1",
                  tools: { bcEncoder: toolHash },
                  target: spec.target,
                  recipe: {
                    width: spec.width,
                    height: spec.height,
                    mipCount: spec.mipCount,
                    tailFirst: spec.tailFirst,
                    addressU: spec.addressU,
                    addressV: spec.addressV,
                    perceptual: spec.perceptual,
                    constants: spec.constants,
                    bcAnchor
                  },
                  inputs: mipHashes,
                  dependencies: []
                },
                async (work) => {
                  const mipsPath = join(work, "mips.rgba");
                  const jobPath = join(work, "job.bin");
                  const resultPath = join(work, "result.bin");
                  const offsets = [];
                  let cursor = 0;
                  const fh = await open(mipsPath, "w");
                  try {
                    for (const mip of spec.inputs) {
                      offsets.push(cursor);
                      await fh.write(mip.rgba, 0, mip.rgba.byteLength, cursor);
                      cursor += mip.rgba.byteLength;
                    }
                  } finally {
                    await fh.close();
                  }
                  const jobBuf = buildBcJobBuffer(spec, bcAnchor, mipsPath, offsets, workerThreadBudget);
                  await writeFile(jobPath, jobBuf);
                  const started = performance.now();
                  const run = await runBoundedBinary(
                    bcEncoder.encoder,
                    [jobPath, work, resultPath],
                    "Native BC Page"
                  );
                  const invocation = {
                    argv: [bcEncoder.encoder, jobPath, work, resultPath],
                    status: run.status,
                    stdout: run.stdout,
                    stderr: run.stderr,
                    encoderMs: performance.now() - started
                  };
                  await writeFile(join(work, "command.json"), JSON.stringify(invocation, null, 2));
                  if (run.status !== 0) {
                    throw new Error(`Native BC Page failed: ${run.stderr}`);
                  }
                  const parsed = parseBcResultBuffer(await readFile(resultPath));
                  return {
                    files: ["result.bin", "pages.bin", "command.json"],
                    value: { invocation, encodeMs: parsed.encodeMs }
                  };
                }
              );
              const resultOut = action.outputs.find((entry) => entry.name === "result.bin");
              const pagesOut = action.outputs.find((entry) => entry.name === "pages.bin");
              if (!resultOut || !pagesOut) {
                throw new Error("Encoded BC page plane action is missing result or pages blob");
              }
              const resultBytes = await store.readBlob(resultOut.id, resultOut.bytes);
              const pagesBytes = await store.readBlob(pagesOut.id, pagesOut.bytes);
              const parsed = parseBcResultBuffer(Buffer.from(resultBytes));
              const published = new Set();
              for (const entry of parsed.outputs) {
                if (published.has(entry.sha256)) continue;
                published.add(entry.sha256);
                await publishBlob(entry.sha256, async () =>
                  pagesBytes.subarray(entry.offset, entry.offset + entry.bytes)
                );
              }
              invocations.push({ ...action.value.invocation, cacheHit: action.reused });
              return parsed.outputs.map(({ offset: _offset, ...page }) => page);
            }
          }
        : {}),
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
              String(avifThreads),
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
      async put(identity, bytes, kind) {
        return publishBlob(identity, async () => bytes);
      }
    }
  );
  await payloadWriter.finish();
  await writeFile(join(output, "commands.json"), JSON.stringify(invocations, null, 2));
  const temporary = join(output, `directory-${randomUUID()}.tmp`);
  await writeFile(temporary, result.bytes, { flag: "wx" });
  await rename(temporary, join(output, "directory.json"));
  return result;
  } finally {
    await payloadWriter.close();
  }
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
    chunk("IDAT", deflateSync(rows, { level: 1 })),
    chunk("IEND", Buffer.alloc(0))
  ]);
}

/**
 * Offline 3-plane PBR `TV-MicroNTC + Guided-BC7` release cooker with automatic RDO dual-gate
 * fallback to `bc-page` (shares one CAS MNTC payload across all 3 aligned directories).
 */
export async function nativeCookPbrMaterialMicroNtc(request, output, execution = {}) {
  await mkdir(output, { recursive: true });
  const payloadWriter = await createImagePayloadWriter(output);
  try {
    const toolHash =
      request.toolHash ??
      hash(Buffer.from(JSON.stringify({ codec: "ntc-guided-bc-v1", quality: request.quality ?? "high" })));
    const result = await cookPbrMaterialMicroNtc(
      {
        cookProfile: execution.cookProfile ?? (execution.profile === "dev" ? "dev" : "release"),
        materialExclusive: request.materialExclusive ?? true,
        hasExactCoveragePlane: request.hasExactCoveragePlane ?? false,
        hasHdrEmissive: request.hasHdrEmissive ?? false,
        quality: request.quality ?? "high",
        toolHash,
        addressU: request.addressU,
        addressV: request.addressV,
        baseColor: request.baseColor,
        normal: request.normal,
        orm: request.orm,
        baseColorSemantic: request.baseColorSemantic,
        normalSemantic: request.normalSemantic,
        ormSemantic: request.ormSemantic,
        trainingSteps: request.trainingSteps
      },
      {
        compressZstd(raw) {
          return new Uint8Array(zstdCompressSync(raw));
        },
        async put(id, bytes) {
          await payloadWriter.put(id, bytes);
          return id;
        },
        async encodeAvif(input) {
          return new Uint8Array(encodePng(input));
        },
        imageCodec: "png"
      }
    );
    await payloadWriter.flush();
    return result;
  } finally {
    await payloadWriter.close();
  }
}
