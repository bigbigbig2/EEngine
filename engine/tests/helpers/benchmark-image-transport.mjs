// P2 candidate experiment, never imported by runtime or release compilation.
// Upstream basisu v2.50 (pin in docs/porting/renderer.md) must be built first.
import { readFile, writeFile, mkdir } from "node:fs/promises";
import { resolve, join } from "node:path";
import { spawnSync } from "node:child_process";
import { zstdCompressSync, zstdDecompressSync, constants } from "node:zlib";
import { createHash } from "node:crypto";
import assert from "node:assert/strict";
import { nativeCook, encodePng } from "../../tools/extreme-web-asset/cook.mjs";
import { prepareOfflineImage } from "../../tools/offline-image-canonical.mjs";
import { cookImageTexture } from "../../.test-dist/assets/codec/ImageTextureCook.js";
import { createOfflineEvaluator } from "../../tools/extreme-web-asset/evaluation-host.mjs";
import { donorRelativeAccept } from "../../tools/extreme-web-asset/search.mjs";
import { basisCandidateWasm } from "./basis-candidate-wasm.mjs";
import { cookImageTexture as cookPng } from "../../tools/extreme-web-asset/evaluation-input.mjs";

const root = resolve(".local/extreme-web-asset/p2-image-transport");
const basis = resolve(
  process.argv[2]?.startsWith("--")
    ? ".local/p2-research/basis"
    : (process.argv[2] ?? ".local/p2-research/basis")
);
const exe = join(basis, "bin/basisu.exe");
const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");
const binaryHash = hash(await readFile(exe));
const decoder = await basisCandidateWasm(
  join(basis, "python/basisu_py/wasm/basisu_transcoder_module_st.wasm")
);
const zstd = (bytes) =>
  zstdCompressSync(bytes, {
    params: {
      [constants.ZSTD_c_compressionLevel]: 19,
      [constants.ZSTD_c_checksumFlag]: 1,
      [constants.ZSTD_c_windowLog]: 19
    }
  });
const run = (args) => {
  const start = performance.now();
  const result = spawnSync(exe, [...args, "-no_status_output", "-no_multithreading"], {
    encoding: "utf8",
    windowsHide: true
  });
  if (result.status) throw new Error(result.stdout + result.stderr);
  return performance.now() - start;
};
// Restartable experiments authenticate both the complete argv and every input
// before reusing an expensive native encode. Runtime never sees this cache.
async function cachedRun(args, input, output) {
  const key = hash(JSON.stringify({ binaryHash, args, input: hash(await readFile(input)) }));
  try {
    const receipt = JSON.parse(await readFile(output + ".receipt.json"));
    if (receipt.key === key && receipt.output === hash(await readFile(output))) return receipt.ms;
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  const ms = run(args);
  await writeFile(
    output + ".receipt.json",
    JSON.stringify({ key, output: hash(await readFile(output)), ms })
  );
  return ms;
}
const ddsBlocks = (bytes) => {
  assert.equal(bytes.toString("ascii", 0, 4), "DDS ");
  return bytes.subarray(bytes.toString("ascii", 84, 88) === "DX10" ? 148 : 128);
};
await mkdir(root, { recursive: true });
const fixtures = [];
for (const semantic of ["color-rgba", "normal-xy", "data-rg", "scalar-r"]) {
  const width = 64,
    height = 64,
    rgba = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y++)
    for (let x = 0; x < width; x++)
      rgba.set(
        semantic === "normal-xy"
          ? [110 + (x % 16), 120 + (y % 16), 252, 255]
          : [
              64 + ((x * 3 + y) % 128),
              48 + ((y * 2 + x) % 160),
              (x * y) % 240,
              x % 16 < 5 ? 0 : x % 16 < 8 ? 73 : 255
            ],
        (y * width + x) * 4
      );
  fixtures.push({ name: semantic, semantic, encoded: encodePng({ width, height, rgba }), mode: "resident" });
}
// Real repository image, full source resolution. No Zorah, no scene reduction.
const glb = await readFile(
  "examples/integrated/dungeon-warkarma-texture-compression/assets/dungeon_warkarma.glb"
);
const jsonBytes = glb.readUInt32LE(12),
  doc = JSON.parse(glb.toString("utf8", 20, 20 + jsonBytes));
const image = doc.images[0],
  bv = doc.bufferViews[image.bufferView],
  bin = 28 + jsonBytes;
fixtures.push({
  name: "dungeon-image0",
  semantic: "color-rgb",
  encoded: glb.subarray(bin + (bv.byteOffset ?? 0), bin + (bv.byteOffset ?? 0) + bv.byteLength),
  mimeType: image.mimeType,
  mode: "virtual"
});
fixtures.push({
  name: "dungeon-metallic-roughness",
  semantic: "data-rgba",
  channelMask: 6,
  encoded: glb.subarray(bin + (bv.byteOffset ?? 0), bin + (bv.byteOffset ?? 0) + bv.byteLength),
  mimeType: image.mimeType,
  mode: "virtual"
});
const rgba = Uint8Array.from({ length: 131 * 67 * 4 }, (_, i) =>
  i % 4 === 3 ? (i % 44 < 16 ? 0 : 255) : (i * 13 + (i >> 7)) & 255
);
fixtures.push({
  name: "npot-vt",
  semantic: "color-rgba",
  encoded: encodePng({ width: 131, height: 67, rgba }),
  mode: "virtual"
});

const evaluator = await createOfflineEvaluator();
const results = [];
const selectedFixture = process.argv.find((arg) => arg.startsWith("--fixture="))?.slice(10);
const selectedCodec = process.argv.find((arg) => arg.startsWith("--codec="))?.slice(8);
const resultPath = join(
  root,
  `results${selectedFixture ? `-${selectedFixture}` : ""}${selectedCodec ? `-${selectedCodec}` : ""}.json`
);
async function checkpoint() {
  await writeFile(
    resultPath,
    JSON.stringify(
      {
        basisRevision: "073eb6a0a34a23d77e75e54f41dcd9653a52da83",
        binaryHash,
        moduleBytes: decoder.moduleBytes,
        coldMs: decoder.coldMs,
        environment: await evaluator.identity(),
        results
      },
      null,
      2
    ) + "\n"
  );
}
try {
  for (const fixture of fixtures.filter((entry) => !selectedFixture || entry.name === selectedFixture)) {
    const directory = join(root, fixture.name);
    await mkdir(directory, { recursive: true });
    const prepared = await prepareOfflineImage(
      {
        mimeType: fixture.mimeType ?? "image/png",
        virtual: true,
        options: { semantic: fixture.semantic, exactAlpha: fixture.semantic === "color-rgba" }
      },
      fixture.encoded
    );
    const request = {
      semantic: prepared.semantic,
      quality: "high",
      mode: fixture.mode,
      mips: "provided",
      inputs: prepared.inputs,
      canonicalToolHash: prepared.canonicalToolHash,
      cellSize: 512,
      ...(fixture.channelMask ? { channelMask: fixture.channelMask } : {}),
      ...(fixture.semantic === "data-rg"
        ? { channelMask: 3 }
        : fixture.semantic === "scalar-r"
          ? { channelMask: 1 }
          : {}),
      ...(fixture.semantic === "color-rgba" ? { exactCoverage: prepared.inputs } : {}),
      addressU: "clamp-to-edge",
      addressV: "clamp-to-edge"
    };
    const product = await nativeCook(request, directory);
    const donor = await evaluator.evaluate({ product, directory, canonical: request });
    const delivery = await evaluator.delivery({ product, directory });
    const pngDirectory = join(directory, "png");
    const pngProduct = await cookPng(request, pngDirectory);
    const png = {
      encodedBytes: pngProduct.directory.items.reduce((sum, item) => sum + item.bytes, 0),
      evaluation: await evaluator.evaluate({
        product: pngProduct,
        directory: pngDirectory,
        canonical: request
      }),
      delivery: await evaluator.delivery({ product: pngProduct, directory: pngDirectory })
    };
    png.high = donorRelativeAccept(png.evaluation, donor, request.semantic);
    console.log(
      JSON.stringify({ fixture: fixture.name, codec: "png", encodedBytes: png.encodedBytes, high: png.high })
    );
    const captured = new Map();
    const canonicalProduct = await cookImageTexture(
      { ...request, toolHash: hash(Buffer.from("p2-capture")) },
      {
        imageCodec: "png",
        encodeAvif: async (input) => {
          const png = encodePng(input);
          captured.set(hash(png), input);
          return png;
        },
        put: async () => "unused"
      }
    );
    const owners = [];
    for (const item of canonicalProduct.directory.items) {
      const plane = canonicalProduct.directory.planes[item.plane];
      if (item.kind === "exact") {
        const input = request.inputs[item.mip],
          bytes = new Uint8Array(item.width * item.height);
        for (let y = 0; y < item.height; y++)
          for (let x = 0; x < item.width; x++)
            bytes[y * item.width + x] = input.rgba[((item.y + y) * input.width + item.x + x) * 4 + 3];
        owners.push({ ...item, semantic: "exact-r", format: "r8unorm", bytes });
      } else if (plane.mode === "virtual") {
        const input = request.inputs[item.mip];
        for (let y = item.y; y < item.y + item.height; y += 128)
          for (let x = item.x; x < item.x + item.width; x += 128) {
            const rgba = new Uint8Array(144 * 144 * 4);
            for (let oy = 0; oy < 144; oy++)
              for (let ox = 0; ox < 144; ox++) {
                const sx = Math.max(0, Math.min(input.width - 1, x + ox - 8)),
                  sy = Math.max(0, Math.min(input.height - 1, y + oy - 8));
                const source = input.rgba.subarray(
                  (sy * input.width + sx) * 4,
                  (sy * input.width + sx) * 4 + 4
                );
                rgba.set(
                  fixture.channelMask === 6 ? [source[1], source[2], 0, 255] : source,
                  (oy * 144 + ox) * 4
                );
              }
            owners.push({
              ...item,
              x: x - 8,
              y: y - 8,
              width: 144,
              height: 144,
              semantic: plane.semantic,
              rgba
            });
          }
      } else owners.push({ ...item, semantic: plane.semantic, rgba: captured.get(item.sha256).rgba });
    }
    const fixtureResults = {
      name: fixture.name,
      width: request.inputs[0].width,
      height: request.inputs[0].height,
      inputHash: hash(fixture.encoded),
      donor,
      delivery,
      png,
      avifBytes: product.directory.items.reduce((s, i) => s + i.bytes, 0),
      candidates: []
    };
    results.push(fixtureResults);
    for (const codec of ["bc-zstd", "uastc-zstd", "xubc7", "xuastc"].filter(
      (codec) => !selectedCodec || codec === selectedCodec
    )) {
      const entries = [];
      let encodedBytes = 0,
        uploadBytes = 0,
        encodeMs = 0,
        decodeMs = 0,
        heapBytes = 0,
        unsupported = null;
      const ownerCosts = [];
      for (let index = 0; index < owners.length; index++) {
        const encodedBefore = encodedBytes,
          decodeBefore = decodeMs;
        const owner = owners[index],
          stem = `${codec}-${index}`,
          blockPath = join(directory, `${stem}.blocks`);
        const format =
          owner.semantic === "normal-xy" || owner.semantic === "data-rg"
            ? "BC5"
            : owner.semantic === "scalar-r"
              ? "BC4"
              : "BC7";
        let blocks, transport;
        if (owner.semantic === "exact-r") {
          blocks = owner.bytes;
          encodedBytes += Math.min(blocks.length, zstd(blocks).length);
          const packed = zstd(blocks);
          transport =
            packed.length < blocks.length
              ? { codec: "zstd", bytes: packed }
              : { codec: "raw", bytes: blocks };
        } else {
          const png = join(directory, `owner-${index}.png`);
          await writeFile(png, encodePng(owner));
          const output = join(directory, `${stem}.${codec === "bc-zstd" ? "dds" : "ktx2"}`);
          const transfer = owner.semantic.startsWith("color-") ? "-srgb" : "-linear";
          const args =
            codec === "bc-zstd"
              ? ["-dds", "-dds_format", format, "-dds_bc7e_scalar_level", "6"]
              : codec === "uastc-zstd"
                ? ["-uastc", "-uastc_level", "4"]
                : codec === "xubc7"
                  ? [
                      "-xubc7",
                      "-quality",
                      "100",
                      "-xubc7_rdo_level",
                      "0",
                      "-xubc7_bc7e_scalar_level",
                      "6",
                      "-xubc7_num_stripes",
                      "1"
                    ]
                  : ["-xuastc_ldr_4x4", "-effort", "6", "-xyd"];
          encodeMs += await cachedRun([png, ...args, transfer, "-output_file", output], png, output);
          const encoded = await readFile(output);
          if (codec === "bc-zstd") {
            blocks = ddsBlocks(encoded);
            const packed = zstd(blocks),
              start = performance.now();
            assert.deepEqual(zstdDecompressSync(packed), blocks);
            decodeMs += performance.now() - start;
            encodedBytes += Math.min(blocks.length, packed.length);
            transport =
              packed.length < blocks.length
                ? { codec: "zstd", bytes: packed }
                : { codec: "raw", bytes: blocks };
          } else {
            encodedBytes += encoded.length;
            try {
              const decoded = decoder.decode(encoded, owner.width, owner.height, format);
              blocks = decoded.bytes;
              decodeMs += decoded.ms;
              heapBytes = Math.max(heapBytes, decoded.heapBytes);
              const native = join(directory, `${stem}-native.dds`);
              await cachedRun([output, "-export_dds", format, "-output_file", native], output, native);
              assert.deepEqual(
                Buffer.from(blocks),
                ddsBlocks(await readFile(native)),
                "Native/WASM BC identity"
              );
            } catch (error) {
              unsupported = error.message;
              break;
            }
          }
        }
        await writeFile(blockPath, blocks);
        if (transport) await writeFile(join(directory, `${stem}.transport`), transport.bytes);
        uploadBytes += blocks.length;
        ownerCosts.push({
          mip: owner.mip,
          kind: owner.kind,
          encodedBytes: encodedBytes - encodedBefore,
          decodeMs: decodeMs - decodeBefore,
          uploadBytes: blocks.length
        });
        entries.push({
          uri: `${stem}.blocks`,
          hash: hash(blocks),
          width: owner.width,
          height: owner.height,
          plane: owner.plane,
          mip: owner.mip,
          x: owner.x,
          y: owner.y,
          semantic: owner.semantic,
          format:
            owner.semantic === "exact-r"
              ? "r8unorm"
              : format === "BC4"
                ? "bc4-r-unorm"
                : format === "BC5"
                  ? "bc5-rg-unorm"
                  : owner.semantic.startsWith("color-")
                    ? "bc7-rgba-unorm-srgb"
                    : "bc7-rgba-unorm",
          channelMap: canonicalProduct.directory.channelMap,
          channelMask: canonicalProduct.directory.channelMask,
          ...(transport
            ? {
                transportUri: `${stem}.transport`,
                transportHash: hash(transport.bytes),
                transportCodec: transport.codec,
                decodedBytes: blocks.length
              }
            : {})
        });
      }
      const manifest = `${codec}.json`;
      await writeFile(join(directory, manifest), JSON.stringify(entries));
      const evaluation = unsupported
        ? null
        : await evaluator.evaluate({ product, directory, canonical: request, candidateBlocks: manifest });
      const directDelivery =
        codec === "bc-zstd" && !unsupported
          ? await evaluator.delivery({ product, directory, candidateBlocks: manifest })
          : null;
      fixtureResults.candidates.push({
        codec,
        encodedBytes,
        uploadBytes,
        encodeMs,
        decodeMs,
        heapBytes,
        ownerCosts,
        unsupported,
        evaluation,
        delivery: directDelivery,
        high: evaluation ? donorRelativeAccept(evaluation, donor, request.semantic) : false
      });
      console.log(
        JSON.stringify({
          fixture: fixture.name,
          codec,
          encodedBytes,
          unsupported,
          high: fixtureResults.candidates.at(-1).high
        })
      );
      await checkpoint();
    }
    const direct = fixtureResults.candidates.find((candidate) => candidate.codec === "bc-zstd");
    if (direct && !direct.unsupported) {
      // Match the production protected VT tail (largest level <=64), not an
      // arbitrary four-level subset which would undercount bootstrap cost.
      const tailMip =
        fixture.mode === "virtual"
          ? Math.max(0, Math.ceil(Math.log2(Math.max(fixtureResults.width, fixtureResults.height) / 64)))
          : Math.max(0, canonicalProduct.directory.mipCount - 4);
      const evaluation = await evaluator.evaluate({
        product,
        directory,
        canonical: request,
        candidateBlocks: "bc-zstd.json",
        hybridTailMip: tailMip
      });
      fixtureResults.hybrid = {
        tailMip,
        encodedBytes:
          direct.ownerCosts
            .filter((owner) => owner.mip >= tailMip)
            .reduce((sum, owner) => sum + owner.encodedBytes, 0) +
          product.directory.items
            .filter((item) => item.mip < tailMip)
            .reduce((sum, item) => sum + item.bytes, 0),
        tailDecodeMs: direct.ownerCosts
          .filter((owner) => owner.mip >= tailMip)
          .reduce((sum, owner) => sum + owner.decodeMs, 0),
        delivery: await evaluator.deliveryHybrid({
          product,
          directory,
          candidateBlocks: "bc-zstd.json",
          tailMip
        }),
        evaluation,
        high: donorRelativeAccept(evaluation, donor, request.semantic),
        tailPerMipHigh:
          evaluation.perMip && donor.perMip
            ? Object.entries(evaluation.perMip)
                .filter(([mip]) => Number(mip) >= tailMip)
                .every(([mip, candidate]) =>
                  donorRelativeAccept(candidate, donor.perMip[mip], request.semantic)
                )
            : null
      };
    }
    await checkpoint();
  }
} finally {
  await evaluator.close();
}
