import assert from "node:assert/strict";
import { SSSR_WORK_PREPARE_WGSL } from "../../.test-dist/shaders/sssr/sssr_work_prepare.js";
import { packSssrReceiver, sssrReceiverStride, SSSR_COUNT_BYTES } from "../../.test-dist/render/reflections/SssrAbi.js";
import { referenceSssrReceiver } from "./sssr-reference.mjs";
import { encodeFloat16, decodeFloat16 } from "../../.test-dist/core/Float16.js";
import {
  OCTAHEDRAL_ATLAS_WGSL,
  octahedralAtlasExtent,
  octahedralAtlasPrefilterWgsl,
  octahedralAtlasDiffuseWgsl
} from "../../.test-dist/render/environment/OctahedralAtlas.js";
import { PHYSICAL_SKY_PREFILTER_WGSL } from "../../.test-dist/shaders/physical_sky_ibl.js";
import { NATIVE_ENVIRONMENT_SAMPLE_WGSL } from "../../.test-dist/shaders/native/native_environment_sample.js";

export async function runNativePhase12Gpu(device) {
  const owned = [];
  const buffer = (size, usage, data) => {
    const value = device.createBuffer({ size, usage });
    owned.push(value);
    if (data) device.queue.writeBuffer(value, 0, data);
    return value;
  };
  const storage = (size, data) =>
    buffer(size, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST, data);
  const texture = (size, format, mips = 1) => {
    const value = device.createTexture({
      size,
      format,
      mipLevelCount: mips,
      usage:
        GPUTextureUsage.TEXTURE_BINDING |
        GPUTextureUsage.STORAGE_BINDING |
        GPUTextureUsage.COPY_DST |
        GPUTextureUsage.COPY_SRC
    });
    owned.push(value);
    return value;
  };
  const pipeline = (code, entryPoint = "main") =>
    device.createComputePipelineAsync({
      layout: "auto",
      compute: { module: device.createShaderModule({ code }), entryPoint }
    });
  const dispatch = (encoder, program, resources, width, height = 1) => {
    const pass = encoder.beginComputePass();
    pass.setPipeline(program);
    pass.setBindGroup(
      0,
      device.createBindGroup({
        layout: program.getBindGroupLayout(0),
        entries: resources.map((resource, binding) => ({ binding, resource }))
      })
    );
    pass.dispatchWorkgroups(width, height);
    pass.end();
  };
  const read = (encoder, source) => {
    const target = buffer(source.size, GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ);
    encoder.copyBufferToBuffer(source, 0, target, 0, source.size);
    return async () => {
      await target.mapAsync(GPUMapMode.READ);
      const bytes = target.getMappedRange().slice(0);
      target.unmap();
      return bytes;
    };
  };
  const results = [];
  try {
    // This fixture uploads scalar R32F depth. Adapt the input declaration only;
    // production retains the real depth attachment and the same algorithm.
    const prepare = await pipeline(SSSR_WORK_PREPARE_WGSL
      .replace("var depth: texture_depth_2d", "var depth: texture_2d<f32>")
      .replace("textureLoad(depth, vec2i(pixel), 0)", "textureLoad(depth, vec2i(pixel), 0).x"));
    for (const rate of [1, 2, 4])
      for (const lobes of [1, 2])
        for (const empty of [false, true]) {
          const width = 17,
            height = 9,
            pixels = width * height;
          const workWidth = Math.ceil(width / rate),
            workHeight = Math.ceil(height / rate);
          const packet = new Uint32Array(pixels * (sssrReceiverStride(lobes) / 4));
          const identities = new Uint32Array(pixels * 4),
            depths = new Float32Array(pixels),
            values = [];
          for (let index = 0; index < pixels; index++) {
            const flags = empty ? 0 : [0, 1, 3, lobes === 2 ? 7 : 3, lobes === 2 ? 5 : 1][index % 5];
            const nx = index % 4 === 0 ? 0.6 : 0;
            const value = [
              nx,
              0,
              Math.sqrt(1 - nx * nx),
              index % 3 === 0 ? 0.8 : 0.25,
              0,
              0,
              1,
              lobes === 2 && index % 4 !== 0 ? 0.2 : 0.8,
              0.2,
              0.1,
              0.05,
              0,
              0,
              0,
              0,
              flags
            ];
            packSssrReceiver(value, packet, index, lobes);
            values.push(referenceSssrReceiver(packet, index, lobes));
            identities.set([Math.floor(index / 3), index % 7, 0x80000000, 0xffffffff], index * 4);
            depths[index] = empty || index % 9 === 0 ? 0 : index % 3 === 0 ? 0.75 : 0.5;
          }
          const bytes = new ArrayBuffer(544),
            words = new Uint32Array(bytes),
            floats = new Float32Array(bytes);
          words.set([width, height, 0, 0]);
          floats[4] = 0.6;
          floats[18] = lobes;
          words.set([workWidth, workHeight, rate, 0], 20);
          const constants = buffer(544, GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST, bytes);
          const receiver = storage(packet.byteLength, packet),
            identity = texture([width, height], "rgba32uint");
          const depth = texture([width, height], "r32float");
          device.queue.writeTexture({ texture: depth }, depths, { bytesPerRow: width * 4 }, [width, height]);
          device.queue.writeTexture({ texture: identity }, identities, { bytesPerRow: width * 16 }, [
            width,
            height
          ]);
          const tileCountX = Math.ceil(workWidth / 8);
          const tileCount = tileCountX * Math.ceil(workHeight / 8);
          const unionBitWords = Math.max(1, Math.ceil(tileCount / 32));
          const surface = storage(workWidth * workHeight * 24),
            rays = storage(workWidth * workHeight * 8),
            counts = storage(SSSR_COUNT_BYTES),
            activeTiles = storage(tileCount * 4),
            unionTileBitsBuf = storage(unionBitWords * 4);
          const raw = texture([workWidth, workHeight], "rgba16float"),
            length = texture([workWidth, workHeight], "r32float");
          const history = texture([workWidth, workHeight], "rgba16float");
          const statistics = texture([workWidth, workHeight], "rgba16float");
          const debug = storage(workWidth * workHeight * 4),
            encoder = device.createCommandEncoder();
          dispatch(
            encoder,
            prepare,
            [
              { buffer: constants },
              { buffer: receiver },
              depth.createView(),
              identity.createView(),
              { buffer: surface },
              { buffer: rays },
              { buffer: counts },
              raw.createView(),
              length.createView(),
              { buffer: debug },
              history.createView(),
              statistics.createView(),
              { buffer: activeTiles },
              { buffer: unionTileBitsBuf }
            ],
            Math.ceil(workWidth / 8),
            Math.ceil(workHeight / 8)
          );
          const surfaceRead = read(encoder, surface),
            raysRead = read(encoder, rays),
            countsRead = read(encoder, counts),
            activeTilesRead = read(encoder, activeTiles),
            unionTileBitsRead = read(encoder, unionTileBitsBuf);
          device.queue.submit([encoder.finish()]);
          const actual = new Uint32Array(await surfaceRead()),
            actualRays = new Uint32Array(await raysRead());
          const actualCounts = new Uint32Array(await countsRead()),
            actualActiveTiles = new Uint32Array(await activeTilesRead()),
            actualUnionBits = new Uint32Array(await unionTileBitsRead()),
            expected = new Uint32Array(actual.length),
            expectedRays = [];
          const tiles = new Set();
          const unionTiles = new Set();
          let coatDemand = 0;
          const pack = (low, high) => (encodeFloat16(low) | (encodeFloat16(high) << 16)) >>> 0;
          for (let wy = 0; wy < workHeight; wy++)
            for (let wx = 0; wx < workWidth; wx++) {
              const candidates = [];
              for (let dy = 0; dy < rate; dy++)
                for (let dx = 0; dx < rate; dx++) {
                  const x = wx * rate + dx,
                    y = wy * rate + dy;
                  if (x < width && y < height) candidates.push(y * width + x);
                }
              let selected = candidates[0],
                support = 0,
                nearest = 0;
              for (const index of candidates) {
                const value = values[index],
                  flags = value[15],
                  z = depths[index];
                const demand =
                  z > 0 &&
                  (flags & 1) !== 0 &&
                  (((flags & 2) !== 0 && value[3] < floats[4]) ||
                    ((flags & 4) !== 0 && value[7] < floats[4]));
                if (!demand) continue;
                const matches = rate !== 2 ? 0 : candidates.filter(
                  (other) =>
                    identities
                      .slice(index * 4, index * 4 + 4)
                      .every((word, channel) => word === identities[other * 4 + channel]) &&
                    value
                      .slice(0, 3)
                      .reduce((sum, component, channel) => sum + component * values[other][channel], 0) > 0.9
                ).length;
                if (matches > support || (matches === support && z > nearest)) {
                  selected = index;
                  support = matches;
                  nearest = z;
                }
              }
              const index = wy * workWidth + wx,
                value = values[selected],
                flags = value[15];
              let base = value.slice(0, 4),
                coat = lobes === 2 ? value.slice(4, 8) : [...base.slice(0, 3), 1];
              if (nearest <= 0 || (flags & 3) !== 3 || base[3] >= floats[4]) base = [0, 0, 0, -1];
              if (nearest <= 0 || (flags & 5) !== 5 || coat[3] >= floats[4] || lobes < 2)
                coat = [0, 0, 0, -1];
              expected.set(
                [
                  selected,
                  new Uint32Array(new Float32Array([Math.max(nearest, 0)]).buffer)[0],
                  pack(base[0], base[1]),
                  pack(base[2], base[3]),
                  pack(coat[0], coat[1]),
                  pack(coat[2], coat[3])
                ],
                index * 6
              );
              if (base[3] >= 0) {
                expectedRays.push(index);
                tiles.add((wx >> 3) | ((wy >> 3) << 16));
                unionTiles.add((wx >> 3) | ((wy >> 3) << 16));
              }
              if (coat[3] >= 0) {
                coatDemand++;
                unionTiles.add((wx >> 3) | ((wy >> 3) << 16));
              }
            }
          assert.equal(actual.length, expected.length, "packed Surface length");
          for (let i = 0; i < expected.length; i += 6) {
            assert.equal(actual[i], expected[i], `selected pixel at work ${i / 6}`);
            assert.equal(actual[i + 1], expected[i + 1], `reverse-Z at work ${i / 6}`);
            for (let w = 2; w < 6; w++) {
              const a = actual[i + w];
              const e = expected[i + w];
              const lowDiff = Math.abs((a & 0xffff) - (e & 0xffff));
              const highDiff = Math.abs((a >>> 16) - (e >>> 16));
              assert.ok(
                lowDiff <= 1 && highDiff <= 1,
                `packed Surface guide word ${w} at work ${i / 6}: actual=0x${a.toString(16)} expected=0x${e.toString(16)}`
              );
            }
          }
          assert.deepEqual([...actualCounts], [expectedRays.length, tiles.size, coatDemand, unionTiles.size]);
          assert.deepEqual(
            Array.from({ length: actualCounts[1] }, (_, i) => actualActiveTiles[i]).sort((a, b) => a - b),
            [...tiles].sort((a, b) => a - b),
            "active tile list exact match"
          );
          const expectedUnionBits = new Uint32Array(unionBitWords);
          for (const packed of unionTiles) {
            const tx = packed & 0xffff;
            const ty = packed >>> 16;
            const flat = ty * tileCountX + tx;
            expectedUnionBits[flat >>> 5] |= 1 << (flat & 31);
          }
          assert.deepEqual([...actualUnionBits], [...expectedUnionBits], "union tile bitmask exact match");
          assert.deepEqual(
            Array.from({ length: actualCounts[0] }, (_, index) => {
              assert.equal(actualRays[index * 2 + 1], 0);
              return actualRays[index * 2];
            }).sort((left, right) => left - right),
            expectedRays
          );
          results.push({ kind: "sssr", rate, lobes, empty, pixels, rays: actualCounts[0] });
        }

    const packAtlas = await pipeline(OCTAHEDRAL_ATLAS_WGSL);
    const sampleAtlas = await pipeline(`${NATIVE_ENVIRONMENT_SAMPLE_WGSL}
@group(0) @binding(0) var original: texture_2d<f32>;
@group(0) @binding(1) var atlas: texture_2d<f32>;
@group(0) @binding(2) var filtering: sampler;
@group(0) @binding(3) var<storage, read_write> errors: array<f32>;
@compute @workgroup_size(64)
fn main(@builtin(global_invocation_id) id: vec3u) {
  if (id.x >= 1024u) { return; }
  let uv = vec2f(f32(id.x % 32u) / 31.0, f32(id.x / 32u) / 31.0);
  let direction = oct_decode(uv);
  let roughness = f32(id.x % 11u) / 10.0;
  let old = sample_native_environment(original, direction, roughness);
  let current = sample_native_environment_atlas(atlas, filtering, direction, roughness);
  errors[id.x] = max(abs(old.x-current.x), max(abs(old.y-current.y), abs(old.z-current.z)));
}`);
    const sampler = device.createSampler({ minFilter: "linear", magFilter: "linear" });
    for (const size of [1, 7, 16]) {
      const levels = Math.floor(Math.log2(size)) + 1,
        source = texture([size, size], "rgba16float", levels);
      const atlas = texture(octahedralAtlasExtent(size), "rgba16float");
      for (let mip = 0; mip < levels; mip++) {
        const extent = Math.max(1, size >> mip),
          data = new Uint16Array(extent * extent * 4);
        for (let index = 0; index < extent * extent; index++)
          data.set(
            [
              encodeFloat16(((index % extent) / extent) * 8 + mip),
              encodeFloat16((Math.floor(index / extent) / extent) * 4),
              encodeFloat16(0.3),
              encodeFloat16(1)
            ],
            index * 4
          );
        device.queue.writeTexture({ texture: source, mipLevel: mip }, data, { bytesPerRow: extent * 8 }, [
          extent,
          extent
        ]);
      }
      const encoder = device.createCommandEncoder(),
        errors = storage(4096);
      dispatch(
        encoder,
        packAtlas,
        [source.createView(), atlas.createView()],
        Math.ceil(atlas.width / 8),
        Math.ceil(atlas.height / 8)
      );
      dispatch(
        encoder,
        sampleAtlas,
        [source.createView(), atlas.createView(), sampler, { buffer: errors }],
        16
      );
      const output = read(encoder, errors);
      device.queue.submit([encoder.finish()]);
      const maximumError = Math.max(...new Float32Array(await output()));
      assert.ok(maximumError < 0.04, `bilinear fractional precision: ${maximumError}`);
      results.push({ kind: "atlas-sampling", size, directions: 1024, maximumError });
    }
    const direct = await pipeline(octahedralAtlasPrefilterWgsl(), "prefilter");
    const original = await pipeline(PHYSICAL_SKY_PREFILTER_WGSL, "prefilter");
    await pipeline(octahedralAtlasDiffuseWgsl(), "convolve_diffuse");
    const source = texture([8, 8], "rgba16float"),
      sourceData = new Uint16Array(8 * 8 * 4);
    for (let index = 0; index < 64; index++)
      sourceData.set(
        [encodeFloat16(index / 8), encodeFloat16(1), encodeFloat16(0.5), encodeFloat16(1)],
        index * 4
      );
    device.queue.writeTexture({ texture: source }, sourceData, { bytesPerRow: 64 }, [8, 8]);
    for (const roughness of [0, 0.4, 1]) {
      const params = new ArrayBuffer(16);
      new Float32Array(params)[0] = roughness;
      new Uint32Array(params).set([128, 8, 0], 1);
      const constants = buffer(16, GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST, params);
      const tile = buffer(
        16,
        GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
        new Uint32Array([8, 0, 0, 0])
      );
      const expected = texture([8, 8], "rgba16float"),
        actual = texture([10, 10], "rgba16float");
      const encoder = device.createCommandEncoder();
      dispatch(encoder, original, [{ buffer: constants }, source.createView(), expected.createView()], 1, 1);
      dispatch(
        encoder,
        direct,
        [{ buffer: constants }, source.createView(), actual.createView(), { buffer: tile }],
        2,
        2
      );
      const expectedRead = buffer(256 * 8, GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ);
      const actualRead = buffer(256 * 10, GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ);
      encoder.copyTextureToBuffer({ texture: expected }, { buffer: expectedRead, bytesPerRow: 256 }, [8, 8]);
      encoder.copyTextureToBuffer({ texture: actual }, { buffer: actualRead, bytesPerRow: 256 }, [10, 10]);
      device.queue.submit([encoder.finish()]);
      await expectedRead.mapAsync(GPUMapMode.READ);
      await actualRead.mapAsync(GPUMapMode.READ);
      const old = new Uint16Array(expectedRead.getMappedRange()),
        current = new Uint16Array(actualRead.getMappedRange());
      for (let y = 0; y < 10; y++)
        for (let x = 0; x < 10; x++) {
          const px = x - 1,
            py = y - 1;
          let fx = (px + 8) % 8,
            fy = (py + 8) % 8;
          if ((px < 0 || px >= 8) !== (py < 0 || py >= 8)) {
            fx = 7 - fx;
            fy = 7 - fy;
          }
          for (let channel = 0; channel < 4; channel++)
            assert.equal(current[y * 128 + x * 4 + channel], old[fy * 128 + fx * 4 + channel]);
        }
      expectedRead.unmap();
      actualRead.unmap();
      results.push({ kind: "atlas-direct-prefilter", roughness, exact: true });
    }

    return { passed: true, checks: results.length, results };
  } finally {
    await device.queue.onSubmittedWorkDone();
    owned.forEach((resource) => resource.destroy());
  }
}
