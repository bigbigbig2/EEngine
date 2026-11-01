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

const root = resolve(".local/extreme-web-asset/p2-image-transport");
const basis = resolve(
  process.argv[2]?.startsWith("--")
    ? ".local/p2-research/basis"
    : (process.argv[2] ?? ".local/p2-research/basis")
);
const exe = join(basis, "bin/basisu.exe");
const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");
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
const glb = await readFile("examples/assets/three/rendering-lab/dungeon_warkarma.glb");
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
                rgba.set(
                  input.rgba.subarray((sy * input.width + sx) * 4, (sy * input.width + sx) * 4 + 4),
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
      avifBytes: product.directory.items.reduce((s, i) => s + i.bytes, 0),
      candidates: []
    };
    for (const codec of ["bc-zstd", "uastc-zstd", "xubc7", "xuastc"]) {
      const entries = [];
      let encodedBytes = 0,
        uploadBytes = 0,
        encodeMs = 0,
        decodeMs = 0,
        heapBytes = 0,
        unsupported = null;
      for (let index = 0; index < owners.length; index++) {
        const owner = owners[index],
          stem = `${codec}-${index}`,
          blockPath = join(directory, `${stem}.blocks`);
        const format =
          owner.semantic === "normal-xy" || owner.semantic === "data-rg"
            ? "BC5"
            : owner.semantic === "scalar-r"
              ? "BC4"
              : "BC7";
        let blocks;
        if (owner.semantic === "exact-r") {
          blocks = owner.bytes;
          encodedBytes += Math.min(blocks.length, zstd(blocks).length);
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
          encodeMs += run([png, ...args, transfer, "-output_file", output]);
          const encoded = await readFile(output);
          if (codec === "bc-zstd") {
            blocks = ddsBlocks(encoded);
            const packed = zstd(blocks),
              start = performance.now();
            assert.deepEqual(zstdDecompressSync(packed), blocks);
            decodeMs += performance.now() - start;
            encodedBytes += Math.min(blocks.length, packed.length);
          } else {
            encodedBytes += encoded.length;
            try {
              const decoded = decoder.decode(encoded, owner.width, owner.height, format);
              blocks = decoded.bytes;
              decodeMs += decoded.ms;
              heapBytes = Math.max(heapBytes, decoded.heapBytes);
              const native = join(directory, `${stem}-native.dds`);
              run([output, "-export_dds", format, "-output_file", native]);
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
        uploadBytes += blocks.length;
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
          channelMask: canonicalProduct.directory.channelMask
        });
      }
      const manifest = `${codec}.json`;
      await writeFile(join(directory, manifest), JSON.stringify(entries));
      const evaluation = unsupported
        ? null
        : await evaluator.evaluate({ product, directory, canonical: request, candidateBlocks: manifest });
      fixtureResults.candidates.push({
        codec,
        encodedBytes,
        uploadBytes,
        encodeMs,
        decodeMs,
        heapBytes,
        unsupported,
        evaluation,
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
    }
    results.push(fixtureResults);
    await writeFile(
      join(root, selectedFixture ? `results-${selectedFixture}.json` : "results.json"),
      JSON.stringify(
        {
          basisRevision: "073eb6a0a34a23d77e75e54f41dcd9653a52da83",
          binaryHash: hash(await readFile(exe)),
          moduleBytes: decoder.moduleBytes,
          coldMs: decoder.coldMs,
          environment: await evaluator.identity(),
          results
        },
        null,
        2
      )
    );
  }
} finally {
  await evaluator.close();
}
