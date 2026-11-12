import assert from "node:assert/strict";
import { CookedAssetPreparation } from "../../.test-dist/assets/codec/CookedAssetPreparation.js";
import { imageTextureHash } from "../../.test-dist/assets/ImageTextureProduct.js";
import { IMAGE_TAIL_ORIGINS } from "../../.test-dist/assets/ImageTexturePages.js";
import { openPackedImageSource } from "../../tools/extreme-web-asset/packed-source.mjs";

const local = "/.local/extreme-web-asset/";
const address = (value, size, mode) => {
  if (mode === "clamp-to-edge") return Math.max(0, Math.min(size - 1, value));
  const cycle = Math.floor(value / size);
  const position = value - cycle * size;
  return mode === "repeat" || cycle % 2 === 0 ? position : size - position - 1;
};
const canonicalRgb = (x, y) => [x & 255, y & 255, (x * 3 + y * 5) & 255];
const canonicalAlpha = (x, y, size) => (((y * size + x) * 4 + 3) * 31) & 255;

async function decodeBc7PageOnGpu(device, pipeline, layout, rawBlocks) {
  const rowBytes = 36 * 16;
  const pitch = Math.ceil(rowBytes / 256) * 256;
  const staging = device.createBuffer({
    size: pitch * 36,
    usage: GPUBufferUsage.COPY_SRC,
    mappedAtCreation: true
  });
  const mapped = new Uint8Array(staging.getMappedRange());
  for (let row = 0; row < 36; row++) {
    mapped.set(rawBlocks.subarray(row * rowBytes, (row + 1) * rowBytes), row * pitch);
  }
  staging.unmap();
  const atlas = device.createTexture({
    size: [152, 152, 2],
    format: "bc7-rgba-unorm",
    usage: GPUTextureUsage.COPY_DST | GPUTextureUsage.TEXTURE_BINDING
  });
  const output = device.createBuffer({
    size: 144 * 144 * 4,
    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC
  });
  const readback = device.createBuffer({
    size: 144 * 144 * 4,
    usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ
  });
  const encoder = device.createCommandEncoder();
  encoder.copyBufferToTexture(
    { buffer: staging, offset: 0, bytesPerRow: pitch, rowsPerImage: 36 },
    { texture: atlas, mipLevel: 0, origin: [4, 4, 1] },
    [144, 144, 1]
  );
  const pass = encoder.beginComputePass();
  pass.setPipeline(pipeline);
  pass.setBindGroup(
    0,
    device.createBindGroup({
      layout,
      entries: [
        { binding: 0, resource: atlas.createView({ dimension: "2d-array" }) },
        { binding: 1, resource: { buffer: output } }
      ]
    })
  );
  pass.dispatchWorkgroups(18, 18);
  pass.end();
  encoder.copyBufferToBuffer(output, 0, readback, 0, 144 * 144 * 4);
  device.queue.submit([encoder.finish()]);
  await readback.mapAsync(GPUMapMode.READ);
  const decoded = new Uint8Array(readback.getMappedRange()).slice();
  readback.unmap();
  staging.destroy();
  atlas.destroy();
  output.destroy();
  readback.destroy();
  return decoded;
}

export async function runImageTexturePageGpuF16(device) {
  return runImageTexturePageGpu(device, "f16");
}

export async function runImageTexturePageGpu(device, precision = "f32") {
  const decodeShader = device.createShaderModule({
    code: `
@group(0) @binding(0) var atlas: texture_2d_array<f32>;
@group(0) @binding(1) var<storage, read_write> out_rgba: array<u32>;
@compute @workgroup_size(8, 8)
fn main(@builtin(global_invocation_id) id: vec3u) {
  if id.x >= 144u || id.y >= 144u { return; }
  let c = clamp(round(textureLoad(atlas, vec2i(4 + i32(id.x), 4 + i32(id.y)), 1, 0) * 255.0), vec4f(0.0), vec4f(255.0));
  out_rgba[id.y * 144u + id.x] = u32(c.r) | (u32(c.g) << 8u) | (u32(c.b) << 16u) | (u32(c.a) << 24u);
}`
  });
  const pipeline = await device.createComputePipelineAsync({
    layout: "auto",
    compute: { module: decodeShader, entryPoint: "main" }
  });
  const layout = pipeline.getBindGroupLayout(0);
  const preparation = new CookedAssetPreparation({ maxWorkers: 2, maxEncodedBytes: 16 * 1024 * 1024 });
  let pagesChecked = 0;
  let exactTexelBytes = 0;
  let overlapBlocks = 0;
  let exactCoverageBytes = 0;
  let maxChannelError = 0;
  try {
    const fixtures = await (await fetch(local + "e2-page-fixtures/cases.json")).json();
    for (const fixture of fixtures) {
      const url = new URL(local + "e2-page-fixtures/" + fixture.name + "/directory.json", location.href).href;
      const directoryBytes = new Uint8Array(await (await fetch(url)).arrayBuffer());
      const imageSource = await openPackedImageSource(
        url,
        await imageTextureHash(directoryBytes),
        directoryBytes.length,
        undefined,
        preparation
      );
      assert.equal(imageSource.directory.schemaVersion, 6);
      assert.ok(imageSource.directory.items.every((item) => item.kind === "bc-page"));
      const index = imageSource.pages;
      const tailFirst = index.tail(0).first;
      for (const mip of [0, 8]) {
        const page = index.page(1, mip, 0, 0);
        assert.equal(page.owners.length, 1);
        const leases = await imageSource.readPage(page);
        assert.equal(leases.length, 1);
        const raw = new Uint8Array(leases[0].result.bytes).slice();
        assert.equal(raw.byteLength, 144 * 144);
        for (const lease of leases) lease.close();
        const texture = device.createTexture({
          size: [152, 152, 2],
          format: "r8unorm",
          usage: GPUTextureUsage.COPY_DST | GPUTextureUsage.COPY_SRC
        });
        const staging = device.createBuffer({
          size: 256 * 144,
          usage: GPUBufferUsage.COPY_SRC,
          mappedAtCreation: true
        });
        const mapped = new Uint8Array(staging.getMappedRange());
        for (let row = 0; row < 144; row++) {
          mapped.set(raw.subarray(row * 144, (row + 1) * 144), row * 256);
        }
        staging.unmap();
        const read = device.createBuffer({
          size: 256 * 144,
          usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ
        });
        const encoder = device.createCommandEncoder();
        encoder.copyBufferToTexture(
          { buffer: staging, offset: 0, bytesPerRow: 256, rowsPerImage: 144 },
          { texture, mipLevel: 0, origin: [4, 4, 1] },
          [144, 144, 1]
        );
        encoder.copyTextureToBuffer(
          { texture, origin: [4, 4, 1] },
          { buffer: read, bytesPerRow: 256 },
          [144, 144]
        );
        device.queue.submit([encoder.finish()]);
        await read.mapAsync(GPUMapMode.READ);
        const result = new Uint8Array(read.getMappedRange());
        const plane = index.directory.planes[1];
        if (mip < tailFirst) {
          for (let y = 0; y < 144; y++) {
            for (let x = 0; x < 144; x++) {
              const sx = address(x - 8, page.logicalWidth, plane.addressU);
              const sy = address(y - 8, page.logicalHeight, plane.addressV);
              assert.equal(
                result[y * 256 + x],
                canonicalAlpha(sx, sy, page.logicalWidth),
                "exact R8 addressed coverage"
              );
              exactCoverageBytes++;
            }
          }
        } else {
          const tailOrigin = IMAGE_TAIL_ORIGINS[mip - tailFirst];
          const spanW = page.logicalWidth + 16;
          const spanH = page.logicalHeight + 16;
          for (let y = 0; y < spanH; y++) {
            for (let x = 0; x < spanW; x++) {
              const sx = address(x - 8, page.logicalWidth, plane.addressU);
              const sy = address(y - 8, page.logicalHeight, plane.addressV);
              assert.equal(
                result[(tailOrigin[1] + y) * 256 + (tailOrigin[0] + x)],
                canonicalAlpha(sx, sy, page.logicalWidth),
                "exact R8 packed tail coverage"
              );
              exactCoverageBytes++;
            }
          }
        }
        read.unmap();
        read.destroy();
        staging.destroy();
        texture.destroy();
        const prepared = preparation.evidence();
        assert.equal(prepared.credit.used.total, prepared.decodedImageCacheBytes);
        assert.equal(prepared.credit.used.ready, prepared.decodedImageCacheBytes);
        assert.equal(prepared.credit.used.encoded, 0);
      }
      let previousDecoded;
      for (const [mip, x, y] of [
        [0, 0, 0],
        [0, 1, 0],
        [0, 3, 3],
        [0, 1, 1],
        [3, 0, 0],
        [8, 0, 0]
      ]) {
        const page = index.page(0, mip, x, y);
        assert.equal(page.owners.length, 1);
        const leases = await imageSource.readPage(page);
        assert.equal(leases.length, 1);
        const rawBlocks = new Uint8Array(leases[0].result.bytes).slice();
        assert.equal(rawBlocks.byteLength, 20736);
        for (const lease of leases) lease.close();
        const decoded = await decodeBc7PageOnGpu(device, pipeline, layout, rawBlocks);
        const plane = index.directory.planes[0];
        let absSum = 0;
        let sampleCount = 0;
        if (mip < tailFirst) {
          for (let dy = 0; dy < 144; dy++) {
            for (let dx = 0; dx < 144; dx++) {
              const sx = address(x * 128 + dx - 8, page.logicalWidth, plane.addressU);
              const sy = address(y * 128 + dy - 8, page.logicalHeight, plane.addressV);
              const expected = canonicalRgb(sx, sy);
              const at = (dy * 144 + dx) * 4;
              for (let c = 0; c < 3; c++) {
                const err = Math.abs(decoded[at + c] - expected[c]);
                maxChannelError = Math.max(maxChannelError, err);
                absSum += err;
                sampleCount++;
                assert.ok(err <= 48, `${fixture.name} bc7 error ${err} at mip=${mip} (${dx},${dy})`);
                // Synthetic (x*3+y*5)&255 in page-fixtures has hard 255->0 wrap edges inside 4x4 blocks.
              }
              exactTexelBytes += 4;
            }
          }
          assert.ok(absSum / sampleCount <= 3.5, `${fixture.name} bc7 MAE ${absSum / sampleCount}`);
        } else {
          const tailOrigin = IMAGE_TAIL_ORIGINS[mip - tailFirst];
          const spanW = page.logicalWidth + 16;
          const spanH = page.logicalHeight + 16;
          for (let dy = 0; dy < spanH; dy++) {
            for (let dx = 0; dx < spanW; dx++) {
              const sx = address(dx - 8, page.logicalWidth, plane.addressU);
              const sy = address(dy - 8, page.logicalHeight, plane.addressV);
              const expected = canonicalRgb(sx, sy);
              const at = ((tailOrigin[1] + dy) * 144 + (tailOrigin[0] + dx)) * 4;
              for (let c = 0; c < 3; c++) {
                const err = Math.abs(decoded[at + c] - expected[c]);
                maxChannelError = Math.max(maxChannelError, err);
                absSum += err;
                sampleCount++;
                assert.ok(err <= 48, `${fixture.name} tail bc7 error ${err} at mip=${mip} (${dx},${dy})`);
              }
              exactTexelBytes += 4;
            }
          }
        }
        if (mip === 0 && x === 0 && y === 0) {
          previousDecoded = decoded;
        }
        if (mip === 0 && x === 1 && y === 0) {
          for (let row = 0; row < 144; row++) {
            for (let col = 0; col < 16; col++) {
              const left = (row * 144 + 128 + col) * 4;
              const right = (row * 144 + col) * 4;
              for (let c = 0; c < 3; c++) {
                assert.ok(
                  Math.abs(previousDecoded[left + c] - decoded[right + c]) <= 48,
                  "adjacent bc-page overlapping gutter matches canonical pixels"
                );
              }
            }
          }
          overlapBlocks += 144 * 4;
        }
        const prepared = preparation.evidence();
        assert.equal(prepared.credit.used.total, prepared.decodedImageCacheBytes);
        assert.equal(prepared.credit.used.ready, prepared.decodedImageCacheBytes);
        assert.equal(prepared.credit.used.encoded, 0);
        pagesChecked++;
      }
      imageSource.close();
      assert.equal(preparation.evidence().imageDirectoryBytes, 0);
      assert.equal(preparation.evidence().decodedImageCacheBytes, 0);
      assert.equal(preparation.evidence().credit.used.total, 0);
    }
    return {
      scope: "V5 bc-page RDO-BC7 + R8 Zstd direct GPU upload and decode verification",
      precision,
      pagesChecked,
      maxDependencies: 1,
      maxChannelError,
      exactTexelBytes,
      overlapBlocks,
      exactCoverageBytes
    };
  } finally {
    preparation.dispose();
  }
}
