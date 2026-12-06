import assert from "node:assert/strict";
import { HZB_REDUCE_COMPUTE_WGSL, HZB_SPD_PARAMS_BYTES, HZB_WORKGROUP_SIZE } from "../../.test-dist/shaders/hzb_reduce.js";
import { HZB_FOOTPRINT_WGSL } from "../../.test-dist/shaders/hzb_footprint.js";
import { buildHzbReference } from "../../.test-dist/render/HzbReference.js";

/** Lossless rg32float 2-Pass SPD reduction bit-exact parity + NPOT/clear-hole GPU queries. */
export async function runConservativeHzbGpuOracle(device) {
  const resources = [];
  const texture = (d) => {
    const t = device.createTexture(d);
    resources.push(t);
    return t;
  };
  const buffer = (d) => {
    const b = device.createBuffer(d);
    resources.push(b);
    return b;
  };
  try {
    // 1. Verify 2-Pass SPD rg32float reduction on odd NPOT resolution against HzbReference bit-for-bit.
    const srcW = 131,
      srcH = 97;
    const rawDepth = new Float32Array(srcW * srcH);
    for (let y = 0; y < srcH; y++) {
      for (let x = 0; x < srcW; x++) {
        const i = y * srcW + x;
        rawDepth[i] = ((x * 37 + y * 53 + (x ^ y) * 11) % 997) / 997;
      }
    }
    rawDepth[0] = 0;
    rawDepth[srcW - 1] = 1;
    rawDepth[(srcH - 1) * srcW + (srcW - 1)] = 0;
    const refLevels = buildHzbReference(rawDepth, srcW, srcH);
    const srcRg = new Float32Array(srcW * srcH * 2);
    for (let i = 0; i < srcW * srcH; i++) {
      srcRg[i * 2] = rawDepth[i];
      srcRg[i * 2 + 1] = rawDepth[i];
    }
    const source = texture({
      size: [srcW, srcH],
      format: "rg32float",
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
    });
    device.queue.writeTexture({ texture: source }, srcRg, { bytesPerRow: srcW * 8 }, [srcW, srcH]);
    const spdTarget = texture({
      size: [refLevels[0].width, refLevels[0].height],
      mipLevelCount: refLevels.length,
      format: "rg32float",
      usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_SRC,
    });
    const dummies = [0, 1, 2].map(() =>
      texture({ size: [1, 1], format: "rg32float", usage: GPUTextureUsage.STORAGE_BINDING })
    );
    const layout = device.createBindGroupLayout({
      entries: [
        { binding: 0, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "unfilterable-float" } },
        { binding: 1, visibility: GPUShaderStage.COMPUTE, storageTexture: { access: "write-only", format: "rg32float" } },
        { binding: 2, visibility: GPUShaderStage.COMPUTE, storageTexture: { access: "write-only", format: "rg32float" } },
        { binding: 3, visibility: GPUShaderStage.COMPUTE, storageTexture: { access: "write-only", format: "rg32float" } },
        { binding: 4, visibility: GPUShaderStage.COMPUTE, storageTexture: { access: "write-only", format: "rg32float" } },
        { binding: 5, visibility: GPUShaderStage.COMPUTE, buffer: { type: "uniform" } },
      ],
    });
    const pipeline = device.createComputePipeline({
      layout: device.createPipelineLayout({ bindGroupLayouts: [layout] }),
      compute: { module: device.createShaderModule({ code: HZB_REDUCE_COMPUTE_WGSL }), entryPoint: "main" },
    });
    const dispatchCount = Math.ceil(refLevels.length / 4);
    const paramBuffers = [];
    const encoder = device.createCommandEncoder();
    for (let d = 0; d < dispatchCount; d++) {
      const baseMip = d * 4;
      const batchCount = Math.min(4, refLevels.length - baseMip);
      const inW = d === 0 ? srcW : refLevels[baseMip - 1].width;
      const inH = d === 0 ? srcH : refLevels[baseMip - 1].height;
      const mip0W = refLevels[baseMip].width;
      const mip0H = refLevels[baseMip].height;
      const pb = buffer({ size: HZB_SPD_PARAMS_BYTES, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
      paramBuffers.push(pb);
      device.queue.writeBuffer(pb, 0, new Uint32Array([0, 0, inW, inH, mip0W, mip0H, batchCount, 0]));
      const pass = encoder.beginComputePass();
      pass.setPipeline(pipeline);
      pass.setBindGroup(
        0,
        device.createBindGroup({
          layout,
          entries: [
            {
              binding: 0,
              resource:
                d === 0
                  ? source.createView()
                  : spdTarget.createView({ baseMipLevel: baseMip - 1, mipLevelCount: 1 }),
            },
            { binding: 1, resource: spdTarget.createView({ baseMipLevel: baseMip, mipLevelCount: 1 }) },
            {
              binding: 2,
              resource:
                batchCount > 1
                  ? spdTarget.createView({ baseMipLevel: baseMip + 1, mipLevelCount: 1 })
                  : dummies[0].createView(),
            },
            {
              binding: 3,
              resource:
                batchCount > 2
                  ? spdTarget.createView({ baseMipLevel: baseMip + 2, mipLevelCount: 1 })
                  : dummies[1].createView(),
            },
            {
              binding: 4,
              resource:
                batchCount > 3
                  ? spdTarget.createView({ baseMipLevel: baseMip + 3, mipLevelCount: 1 })
                  : dummies[2].createView(),
            },
            { binding: 5, resource: { buffer: pb } },
          ],
        })
      );
      pass.dispatchWorkgroups(Math.ceil(mip0W / HZB_WORKGROUP_SIZE), Math.ceil(mip0H / HZB_WORKGROUP_SIZE));
      pass.end();
    }
    const readbacks = refLevels.map((lvl, mipLevel) => {
      const bpr = Math.ceil((lvl.width * 8) / 256) * 256;
      const rb = buffer({ size: bpr * lvl.height, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
      encoder.copyTextureToBuffer({ texture: spdTarget, mipLevel }, { buffer: rb, bytesPerRow: bpr }, [
        lvl.width,
        lvl.height,
      ]);
      return { lvl, bpr, rb, mipLevel };
    });
    device.queue.submit([encoder.finish()]);
    let spdTexelsChecked = 0;
    for (const { lvl, bpr, rb, mipLevel } of readbacks) {
      await rb.mapAsync(GPUMapMode.READ);
      const mapped = new Float32Array(rb.getMappedRange());
      const rowFloats = bpr / 4;
      for (let y = 0; y < lvl.height; y++) {
        for (let x = 0; x < lvl.width; x++) {
          const gotMin = mapped[y * rowFloats + x * 2];
          const gotMax = mapped[y * rowFloats + x * 2 + 1];
          const refIdx = (y * lvl.width + x) * 2;
          const refMin = lvl.minMax[refIdx];
          const refMax = lvl.minMax[refIdx + 1];
          assert.equal(gotMin, refMin, `SPD mip ${mipLevel} (${x},${y}) min mismatch: ${gotMin} vs ${refMin}`);
          assert.equal(gotMax, refMax, `SPD mip ${mipLevel} (${x},${y}) max mismatch: ${gotMax} vs ${refMax}`);
          spdTexelsChecked++;
        }
      }
      rb.unmap();
    }
    const count = spdTexelsChecked;

    const sw = 15,
      sh = 11,
      depth = new Float32Array(sw * sh).fill(0.75);
    depth[5 * sw + 7] = 0;
    depth[14] = 0;
    depth[10 * sw] = 0;
    const levels = buildHzbReference(depth, sw, sh);
    const pyramid = texture({
      size: [levels[0].width, levels[0].height],
      mipLevelCount: levels.length,
      format: "rg32float",
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
    });
    levels.forEach((l, mipLevel) =>
      device.queue.writeTexture({ texture: pyramid, mipLevel }, l.minMax, { bytesPerRow: l.width * 8 }, [
        l.width,
        l.height,
      ]),
    );
    const rects = [];
    for (let y0 = 0; y0 < 8; y0++)
      for (let x0 = 0; x0 < 8; x0++)
        for (let y1 = y0 + 1; y1 <= 8; y1++)
          for (let x1 = x0 + 1; x1 <= 8; x1++) rects.push([x0 / 8, y0 / 8, x1 / 8, y1 / 8]);
    const input = buffer({
      size: rects.length * 16,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
    });
    device.queue.writeBuffer(input, 0, new Float32Array(rects.flat()));
    const out = buffer({ size: rects.length * 4, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC });
    const readQueries = buffer({
      size: rects.length * 4,
      usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST,
    });
    const queryLayout = device.createBindGroupLayout({
      entries: [
        { binding: 0, visibility: 4, texture: { sampleType: "unfilterable-float" } },
        { binding: 1, visibility: 4, buffer: { type: "read-only-storage" } },
        { binding: 2, visibility: 4, buffer: { type: "storage" } },
      ],
    });
    const query = device.createComputePipeline({
      layout: device.createPipelineLayout({ bindGroupLayouts: [queryLayout] }),
      compute: {
        entryPoint: "main",
        module: device.createShaderModule({
          code:
            HZB_FOOTPRINT_WGSL +
            `
      @group(0) @binding(0) var hzb:texture_2d<f32>;
      @group(0) @binding(1) var<storage,read> rects:array<vec4f>;
      @group(0) @binding(2) var<storage,read_write> values:array<f32>;
      @compute @workgroup_size(64) fn main(@builtin(global_invocation_id) id:vec3u){
        if(id.x<arrayLength(&rects)){let r=rects[id.x];values[id.x]=hzb_footprint_min_depth(hzb,r.xy,r.zw);}
      }`,
        }),
      },
    });
    const command = device.createCommandEncoder(),
      compute = command.beginComputePass();
    compute.setPipeline(query);
    compute.setBindGroup(
      0,
      device.createBindGroup({
        layout: queryLayout,
        entries: [
          { binding: 0, resource: pyramid.createView() },
          { binding: 1, resource: { buffer: input } },
          { binding: 2, resource: { buffer: out } },
        ],
      }),
    );
    compute.dispatchWorkgroups(Math.ceil(rects.length / 64));
    compute.end();
    command.copyBufferToBuffer(out, 0, readQueries, 0, out.size);
    device.queue.submit([command.finish()]);
    await readQueries.mapAsync(GPUMapMode.READ);
    const queries = new Float32Array(readQueries.getMappedRange());
    for (let i = 0; i < rects.length; i++) {
      const r = rects[i];
      let minimum = 1;
      for (let y = Math.floor(r[1] * sh); y < Math.ceil(r[3] * sh); y++)
        for (let x = Math.floor(r[0] * sw); x < Math.ceil(r[2] * sw); x++)
          minimum = Math.min(minimum, depth[y * sw + x]);
      assert.ok(queries[i] <= minimum, `NPOT footprint misses clear texel: ${r}`);
    }
    readQueries.unmap();
    return { halfBoundaryCases: count, footprintCases: rects.length };
  } finally {
    for (const resource of resources) resource.destroy();
  }
}
