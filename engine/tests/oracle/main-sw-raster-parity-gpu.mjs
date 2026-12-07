import assert from "node:assert/strict";
import {
  swRasterClearWgsl,
  swRasterMergeWgsl,
  swRasterSpecAWgsl,
  swRasterSpecBWgsl
} from "../../.test-dist/shaders/view_geometry_sw_raster.js";
import { viewGeometrySelectionWgsl } from "../../.test-dist/shaders/view_geometry_selection.js";
import { nativePacketVisibilityShader } from "../../.test-dist/shaders/native/native_packet_visibility.js";
import { detectWebGpuGeometryCapabilities } from "../../.test-dist/shaders/subgroup_primitives.js";
import {
  HOT_RASTER_CLUSTER_WORDS,
  packHotRasterCountsFormatFlags
} from "../../.test-dist/gpu/ResidentClusterAbi.js";
import {
  GPU_FRAME_INSTANCE_WORDS
} from "../../.test-dist/gpu/GpuFrameInstanceAbi.js";
import { GPU_INSTANCE_FLAGS, GPU_INSTANCE_RECORD_OFFSETS } from "../../.test-dist/gpu/GpuInstanceAbi.js";
import {
  GEOMETRY_PRODUCT_GPU_ABI_VERSION_V1,
  GEOMETRY_PRODUCT_TABLE_FLAG_ACTIVE_V1
} from "../../.test-dist/gpu/GeometryProductGpuAbiV1.js";
import {
  SW_SURVIVING_TRI_BYTES,
  VIEW_GEOMETRY_DISPATCH_BYTES,
  VIEW_GEOMETRY_DISPATCH_OFFSETS
} from "../../.test-dist/gpu/ViewGeometryAbi.js";

const W = 128;
const H = 128;
const TILES_X = Math.ceil(W / 8);
const TILES_Y = Math.ceil(H / 8);
const TILE_COUNT = TILES_X * TILES_Y;
const DIRTY_VEC4_COUNT = Math.max(1, Math.ceil(TILE_COUNT / 128));
const PADDED_PIXELS = TILE_COUNT * 64;
const VIEW_GEOMETRY_KEY_MRT_BIT = 0x80000000;
const POS_SCALE = 1 / 16384;
const POS_ORIGIN = -16384;

function pixelToNdc(px, py) {
  return [(px / W) * 2 - 1, 1 - (py / H) * 2];
}

function quantizeCoord(v, origin) {
  const q = Math.round(v / POS_SCALE) - origin;
  assert.ok(q >= 0 && q <= 65535, `Vertex coord ${v} out of u16 quantize range (${q})`);
  return q;
}

class SyntheticGeometryBuilder {
  constructor() {
    this.bankWords = [];
    // Slot 0 is reserved sentinel (descriptor_slot == 0 is invalid in ViewGeometryKey).
    this.heapWords = new Array(HOT_RASTER_CLUSTER_WORDS).fill(0);
    this.nextSlot = 1;
  }

  /**
   * Adds a resident cluster whose vertices are specified directly in framebuffer pixel coords (px, py)
   * and reverse-Z depth z in (0, 1].
   */
  addPixelCluster(verticesPxZ, triangles) {
    const posWord = this.bankWords.length;
    for (const [px, py, z] of verticesPxZ) {
      const [nx, ny] = pixelToNdc(px, py);
      const qx = quantizeCoord(nx, POS_ORIGIN);
      const qy = quantizeCoord(ny, POS_ORIGIN);
      const qz = quantizeCoord(z, 0);
      this.bankWords.push((qx | (qy << 16)) >>> 0);
      this.bankWords.push(qz >>> 0);
    }
    const triWord = this.bankWords.length;
    for (const [i0, i1, i2] of triangles) {
      this.bankWords.push((i0 | (i1 << 8) | (i2 << 16)) >>> 0);
    }
    const slot = this.nextSlot++;
    const f32 = new Float32Array([POS_SCALE]);
    const scaleBits = new Uint32Array(f32.buffer)[0];
    const counts = packHotRasterCountsFormatFlags(
      verticesPxZ.length,
      triangles.length,
      0,
      0,
      0,
      false
    );
    this.heapWords.push(
      posWord >>> 0,
      0,
      triWord >>> 0,
      counts >>> 0,
      POS_ORIGIN >>> 0,
      POS_ORIGIN >>> 0,
      0,
      scaleBits >>> 0
    );
    return slot;
  }
}

function makeFrameInstances(configs) {
  const words = new Uint32Array(Math.max(1, configs.length) * GPU_FRAME_INSTANCE_WORDS);
  const floats = new Float32Array(words.buffer);
  for (let i = 0; i < configs.length; i++) {
    const cfg = configs[i];
    const base = i * GPU_FRAME_INSTANCE_WORDS;
    const sx = cfg.mirror ? -1 : 1;
    // affine0 = (sx, 0, 0, tx), affine1 = (0, 1, 0, ty), affine2 = (0, 0, 1, tz)
    floats[base + 0] = sx;
    floats[base + 3] = cfg.tx ?? 0;
    floats[base + 5] = 1;
    floats[base + 7] = cfg.ty ?? 0;
    floats[base + 10] = 1;
    floats[base + 11] = cfg.tz ?? 0;
    words[base + 12] = 0;
    words[base + 13] =
      GPU_INSTANCE_FLAGS.Active |
      (cfg.mirror ? GPU_INSTANCE_FLAGS.MirrorHandedness : 0) |
      (cfg.doubleSided ? GPU_INSTANCE_FLAGS.DoubleSided : 0);
    words[base + 14] = 1;
    floats[base + 15] = 1;
  }
  return words;
}

function identityMat4() {
  return new Float32Array([
    1, 0, 0, 0,
    0, 1, 0, 0,
    0, 0, 1, 0,
    0, 0, 0, 1
  ]);
}

function makeSwSettings(swLimit, survivingCap) {
  const buf = new ArrayBuffer(96);
  new Float32Array(buf, 0, 16).set(identityMat4());
  new Uint32Array(buf, 64, 8).set([
    W,
    H,
    TILES_X,
    PADDED_PIXELS,
    swLimit,
    survivingCap,
    65535,
    0
  ]);
  return new Uint8Array(buf);
}

function makeHwViewUniform() {
  const buf = new ArrayBuffer(160);
  const f = new Float32Array(buf);
  f.set(identityMat4(), 0);
  f.set(identityMat4(), 16);
  return new Uint8Array(buf);
}

async function readTexture2D(device, texture, bytesPerPixel, ArrayType) {
  const bpr = Math.ceil((W * bytesPerPixel) / 256) * 256;
  const staging = device.createBuffer({
    size: bpr * H,
    usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ
  });
  const enc = device.createCommandEncoder();
  enc.copyTextureToBuffer(
    { texture },
    { buffer: staging, bytesPerRow: bpr, rowsPerImage: H },
    [W, H, 1]
  );
  device.queue.submit([enc.finish()]);
  await staging.mapAsync(GPUMapMode.READ);
  const mapped = new Uint8Array(staging.getMappedRange());
  const out = new ArrayType(W * H * (bytesPerPixel / ArrayType.BYTES_PER_ELEMENT));
  const rowElems = W * (bytesPerPixel / ArrayType.BYTES_PER_ELEMENT);
  for (let y = 0; y < H; y++) {
    const src = new ArrayType(mapped.buffer, mapped.byteOffset + y * bpr, rowElems);
    out.set(src, y * rowElems);
  }
  staging.unmap();
  staging.destroy();
  return out;
}

async function readBufferU32(device, buffer, offset, count) {
  const size = Math.ceil((count * 4) / 4) * 4;
  const staging = device.createBuffer({
    size,
    usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ
  });
  const enc = device.createCommandEncoder();
  enc.copyBufferToBuffer(buffer, offset, staging, 0, size);
  device.queue.submit([enc.finish()]);
  await staging.mapAsync(GPUMapMode.READ);
  const copy = new Uint32Array(staging.getMappedRange().slice(0));
  staging.unmap();
  staging.destroy();
  return copy;
}

function keyIsEmpty(visU32, pixelIndex) {
  return visU32[pixelIndex * 2] === 0xffffffff && visU32[pixelIndex * 2 + 1] === 0xffffffff;
}

export async function runMainSwRasterParityGpu(device) {
  const caps = detectWebGpuGeometryCapabilities(device);
  assert.equal(
    caps.atomicVec2uMinMax,
    true,
    "main-sw-raster-parity requires atomic-vec2u-min-max to validate Spec A vs Spec B bit-exact parity"
  );

  const owned = [];
  const trackBuf = (desc, initial) => {
    const b = device.createBuffer(desc);
    owned.push(b);
    if (initial) device.queue.writeBuffer(b, 0, initial);
    return b;
  };
  const trackTex = (desc) => {
    const t = device.createTexture(desc);
    owned.push(t);
    return t;
  };

  try {
    // Compile all production Wave 4 + V2-W1 (128w Spec A + swDirtyTiles) pipelines under test
    const clearSpecAMod = device.createShaderModule({ code: swRasterClearWgsl(true) });
    const clearSpecAPipe = await device.createComputePipelineAsync({
      layout: "auto",
      compute: { module: clearSpecAMod, entryPoint: "clear_sw_target" }
    });
    const clearSpecBMod = device.createShaderModule({ code: swRasterClearWgsl(false) });
    const clearSpecBPipe = await device.createComputePipelineAsync({
      layout: "auto",
      compute: { module: clearSpecBMod, entryPoint: "clear_sw_target" }
    });

    const specAMod = device.createShaderModule({ code: swRasterSpecAWgsl(1) });
    const specAPipe = await device.createComputePipelineAsync({
      layout: "auto",
      compute: { module: specAMod, entryPoint: "sw_raster_64" }
    });

    const specBMod = device.createShaderModule({ code: swRasterSpecBWgsl(1, caps) });
    const specBDepthPipe = await device.createComputePipelineAsync({
      layout: "auto",
      compute: { module: specBMod, entryPoint: "sw_raster_depth_32" }
    });
    const specBPreparePipe = await device.createComputePipelineAsync({
      layout: "auto",
      compute: { module: specBMod, entryPoint: "prepare_sw_vis_32" }
    });
    const specBVisPipe = await device.createComputePipelineAsync({
      layout: "auto",
      compute: { module: specBMod, entryPoint: "sw_raster_vis_32" }
    });
    const specBOverflowPipe = await device.createComputePipelineAsync({
      layout: "auto",
      compute: { module: specBMod, entryPoint: "sw_raster_vis_overflow_32" }
    });

    const makeMergePipe = async (specA) => {
      const mod = device.createShaderModule({
        code: swRasterMergeWgsl(specA, caps.fragmentDepth)
      });
      return device.createRenderPipelineAsync({
        label: specA ? "mergeSpecA" : "mergeSpecB",
        layout: "auto",
        vertex: { module: mod, entryPoint: "sw_merge_vs" },
        fragment: {
          module: mod,
          entryPoint: "sw_merge_fs",
          targets: [{ format: "rg32uint" }, { format: "r32uint" }]
        },
        primitive: { topology: "triangle-list", cullMode: "none" },
        depthStencil: {
          format: "depth32float",
          depthWriteEnabled: true,
          depthCompare: "greater"
        }
      });
    };
    const mergeSpecAPipe = await makeMergePipe(true);
    const mergeSpecBPipe = await makeMergePipe(false);

    const makeHwPipe = async (outputMode) => {
      const shader = nativePacketVisibilityShader(
        null,
        [],
        1,
        {
          primitiveIndex: caps.primitiveIndex,
          indirectFirstInstance: true,
          immediateData: false
        },
        undefined,
        false,
        "stratified",
        "instance",
        false,
        outputMode
      );
      const mod = device.createShaderModule({ code: shader.source });
      return device.createRenderPipelineAsync({
        label: `hw-${outputMode}`,
        layout: "auto",
        vertex: { module: mod, entryPoint: shader.vertexEntryPoint },
        fragment: {
          module: mod,
          entryPoint: shader.fragmentEntryPoint,
          targets: [{ format: "rg32uint" }, { format: "r32uint" }]
        },
        primitive: { topology: "triangle-list", frontFace: "ccw", cullMode: "back" },
        depthStencil: {
          format: "depth32float",
          depthWriteEnabled: true,
          depthCompare: "greater"
        }
      });
    };
    const hwVisPipe = await makeHwPipe("visibility");
    const hwDepthIdPipe = await makeHwPipe("depth-id");

    // Helper: create fresh render targets
    const makeTargets = () => ({
      depth: trackTex({
        size: [W, H],
        format: "depth32float",
        usage:
          GPUTextureUsage.RENDER_ATTACHMENT |
          GPUTextureUsage.TEXTURE_BINDING |
          GPUTextureUsage.COPY_SRC
      }),
      vis: trackTex({
        size: [W, H],
        format: "rg32uint",
        usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC
      }),
      instId: trackTex({
        size: [W, H],
        format: "r32uint",
        usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC
      })
    });

    const swTargetBuf = trackBuf({
      size: PADDED_PIXELS * 8 + DIRTY_VEC4_COUNT * 16,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST
    });
    const swDirtyBuf = trackBuf({
      size: DIRTY_VEC4_COUNT * 16,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST
    });
    const survivingBuf = trackBuf({
      size: 16 + 4096 * SW_SURVIVING_TRI_BYTES,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST
    });
    const dispatchBuf = trackBuf({
      size: VIEW_GEOMETRY_DISPATCH_BYTES,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.INDIRECT | GPUBufferUsage.COPY_SRC
    });
    const hwViewBuf = trackBuf(
      { size: 160, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST },
      makeHwViewUniform()
    );

    const runPipeline = async ({
      builder,
      instances,
      hwRefs = [],
      swRefs = [],
      mode = "specA", // "hwOnly" | "specA" | "specB"
      survivingCap = 4096,
      recoveryHwRefs = [],
      fullResetTarget = true
    }) => {
      const bankBuf = trackBuf(
        { size: Math.max(16, builder.bankWords.length * 4), usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST },
        new Uint32Array(builder.bankWords.length ? builder.bankWords : [0, 0, 0, 0])
      );
      const heapBuf = trackBuf(
        { size: builder.heapWords.length * 4, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST },
        new Uint32Array(builder.heapWords)
      );
      const instBuf = trackBuf(
        { size: instances.byteLength, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST },
        instances
      );
      const hwData = new Uint32Array(Math.max(1, hwRefs.length) * 2);
      hwRefs.forEach(([i, d], idx) => {
        hwData[idx * 2] = i;
        hwData[idx * 2 + 1] = d;
      });
      const hwBuf = trackBuf(
        { size: hwData.byteLength, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST },
        hwData
      );
      const swData = new Uint32Array(Math.max(1, swRefs.length) * 2);
      swRefs.forEach(([i, d], idx) => {
        swData[idx * 2] = i;
        swData[idx * 2 + 1] = d;
      });
      const swBuf = trackBuf(
        { size: swData.byteLength, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST },
        swData
      );
      const binCtrl = new Uint32Array(16);
      binCtrl[0] = 0; // status OK
      binCtrl[1] = swRefs.length;
      binCtrl[2] = hwRefs.length;
      const binCtrlBuf = trackBuf(
        { size: 64, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST },
        binCtrl
      );
      const swSettingsBuf = trackBuf(
        { size: 96, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST },
        makeSwSettings(Math.max(1, swRefs.length), survivingCap)
      );

      const targets = makeTargets();
      const enc = device.createCommandEncoder();

      // Pass 1: HW render pass (clears depth=0, vis=0xffffffff, instId=0; draws hwRefs if any)
      {
        const pass = enc.beginRenderPass({
          colorAttachments: [
            {
              view: targets.vis.createView(),
              loadOp: "clear",
              storeOp: "store",
              clearValue: [0xffffffff, 0xffffffff, 0, 0]
            },
            {
              view: targets.instId.createView(),
              loadOp: "clear",
              storeOp: "store",
              clearValue: [0, 0, 0, 0]
            }
          ],
          depthStencilAttachment: {
            view: targets.depth.createView(),
            depthClearValue: 0.0,
            depthLoadOp: "clear",
            depthStoreOp: "store"
          }
        });
        if (hwRefs.length > 0) {
          pass.setPipeline(hwVisPipe);
          pass.setBindGroup(
            0,
            device.createBindGroup({
              layout: hwVisPipe.getBindGroupLayout(0),
              entries: [
                { binding: 0, resource: { buffer: hwBuf } },
                { binding: 2, resource: { buffer: heapBuf } },
                { binding: 3, resource: { buffer: instBuf } },
                { binding: 4, resource: { buffer: hwViewBuf } },
                { binding: 7, resource: { buffer: bankBuf } }
              ]
            })
          );
          pass.draw(384, hwRefs.length, 0, 0);
        }
        pass.end();
      }

      // Pass 2: SW Compute Raster + SW Merge
      if (swRefs.length > 0 && mode !== "hwOnly") {
        if (fullResetTarget) {
          enc.clearBuffer(swTargetBuf);
          enc.clearBuffer(swDirtyBuf);
        }
        const isSpecA = mode === "specA";
        const clearPipe = isSpecA ? clearSpecAPipe : clearSpecBPipe;
        const clearEntries = [
          { binding: 0, resource: { buffer: swSettingsBuf } },
          { binding: 1, resource: { buffer: swTargetBuf } },
          { binding: 2, resource: { buffer: survivingBuf } },
          ...(isSpecA ? [{ binding: 3, resource: { buffer: swDirtyBuf } }] : [])
        ];
        {
          const cp = enc.beginComputePass();
          cp.setPipeline(clearPipe);
          cp.setBindGroup(
            0,
            device.createBindGroup({
              layout: clearPipe.getBindGroupLayout(0),
              entries: clearEntries
            })
          );
          cp.dispatchWorkgroups(DIRTY_VEC4_COUNT, 1, 1);

          if (isSpecA) {
            cp.setPipeline(specAPipe);
            cp.setBindGroup(
              0,
              device.createBindGroup({
                layout: specAPipe.getBindGroupLayout(0),
                entries: [
                  { binding: 0, resource: { buffer: swSettingsBuf } },
                  { binding: 1, resource: { buffer: swBuf } },
                  { binding: 2, resource: { buffer: binCtrlBuf } },
                  { binding: 3, resource: { buffer: heapBuf } },
                  { binding: 4, resource: { buffer: instBuf } },
                  { binding: 5, resource: targets.depth.createView() },
                  { binding: 6, resource: { buffer: swTargetBuf } },
                  { binding: 7, resource: { buffer: swDirtyBuf } },
                  { binding: 8, resource: { buffer: bankBuf } }
                ]
              })
            );
            cp.dispatchWorkgroups(swRefs.length, 1, 1);
          } else {
            cp.setPipeline(specBDepthPipe);
            cp.setBindGroup(
              0,
              device.createBindGroup({
                layout: specBDepthPipe.getBindGroupLayout(0),
                entries: [
                  { binding: 0, resource: { buffer: swSettingsBuf } },
                  { binding: 1, resource: { buffer: swBuf } },
                  { binding: 2, resource: { buffer: binCtrlBuf } },
                  { binding: 3, resource: { buffer: heapBuf } },
                  { binding: 4, resource: { buffer: instBuf } },
                  { binding: 5, resource: targets.depth.createView() },
                  { binding: 6, resource: { buffer: swTargetBuf } },
                  { binding: 7, resource: { buffer: survivingBuf } },
                  { binding: 8, resource: { buffer: bankBuf } }
                ]
              })
            );
            cp.dispatchWorkgroups(swRefs.length, 1, 1);

            cp.setPipeline(specBPreparePipe);
            cp.setBindGroup(
              0,
              device.createBindGroup({
                layout: specBPreparePipe.getBindGroupLayout(0),
                entries: [
                  { binding: 0, resource: { buffer: swSettingsBuf } },
                  { binding: 2, resource: { buffer: binCtrlBuf } },
                  { binding: 7, resource: { buffer: survivingBuf } }
                ]
              })
            );
            cp.setBindGroup(
              1,
              device.createBindGroup({
                layout: specBPreparePipe.getBindGroupLayout(1),
                entries: [{ binding: 0, resource: { buffer: dispatchBuf } }]
              })
            );
            cp.dispatchWorkgroups(1, 1, 1);

            cp.setPipeline(specBVisPipe);
            cp.setBindGroup(
              0,
              device.createBindGroup({
                layout: specBVisPipe.getBindGroupLayout(0),
                entries: [
                  { binding: 0, resource: { buffer: swSettingsBuf } },
                  { binding: 6, resource: { buffer: swTargetBuf } },
                  { binding: 7, resource: { buffer: survivingBuf } }
                ]
              })
            );
            cp.dispatchWorkgroupsIndirect(dispatchBuf, VIEW_GEOMETRY_DISPATCH_OFFSETS.swVis32);

            cp.setPipeline(specBOverflowPipe);
            cp.setBindGroup(
              0,
              device.createBindGroup({
                layout: specBOverflowPipe.getBindGroupLayout(0),
                entries: [
                  { binding: 0, resource: { buffer: swSettingsBuf } },
                  { binding: 1, resource: { buffer: swBuf } },
                  { binding: 2, resource: { buffer: binCtrlBuf } },
                  { binding: 3, resource: { buffer: heapBuf } },
                  { binding: 4, resource: { buffer: instBuf } },
                  { binding: 6, resource: { buffer: swTargetBuf } },
                  { binding: 8, resource: { buffer: bankBuf } }
                ]
              })
            );
            cp.dispatchWorkgroupsIndirect(dispatchBuf, VIEW_GEOMETRY_DISPATCH_OFFSETS.swOverflow32);
          }
          cp.end();
        }

        // SW Merge Render Pass
        {
          const mergePipe = mode === "specA" ? mergeSpecAPipe : mergeSpecBPipe;
          const rp = enc.beginRenderPass({
            colorAttachments: [
              { view: targets.vis.createView(), loadOp: "load", storeOp: "store" },
              { view: targets.instId.createView(), loadOp: "load", storeOp: "store" }
            ],
            depthStencilAttachment: {
              view: targets.depth.createView(),
              depthLoadOp: "load",
              depthStoreOp: "store"
            }
          });
          rp.setPipeline(mergePipe);
          rp.setBindGroup(
            0,
            device.createBindGroup({
              layout: mergePipe.getBindGroupLayout(0),
              entries: [
                { binding: 0, resource: { buffer: swSettingsBuf } },
                { binding: 1, resource: { buffer: swBuf } },
                { binding: 2, resource: { buffer: swTargetBuf } },
                ...(isSpecA ? [{ binding: 3, resource: { buffer: swDirtyBuf } }] : [])
              ]
            })
          );
          rp.draw(3, 1, 0, 0);
          rp.end();
        }
      }

      // Optional Pass 3: Recovery Pass HW Depth+ID overwrite clearing stale SW keys
      if (recoveryHwRefs.length > 0) {
        const recData = new Uint32Array(recoveryHwRefs.length * 2);
        recoveryHwRefs.forEach(([i, d], idx) => {
          recData[idx * 2] = i;
          recData[idx * 2 + 1] = d;
        });
        const recBuf = trackBuf(
          { size: recData.byteLength, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST },
          recData
        );
        const rp = enc.beginRenderPass({
          colorAttachments: [
            { view: targets.vis.createView(), loadOp: "load", storeOp: "store" },
            { view: targets.instId.createView(), loadOp: "load", storeOp: "store" }
          ],
          depthStencilAttachment: {
            view: targets.depth.createView(),
            depthLoadOp: "load",
            depthStoreOp: "store"
          }
        });
        rp.setPipeline(hwDepthIdPipe);
        rp.setBindGroup(
          0,
          device.createBindGroup({
            layout: hwDepthIdPipe.getBindGroupLayout(0),
            entries: [
              { binding: 0, resource: { buffer: recBuf } },
              { binding: 2, resource: { buffer: heapBuf } },
              { binding: 3, resource: { buffer: instBuf } },
              { binding: 4, resource: { buffer: hwViewBuf } },
              { binding: 7, resource: { buffer: bankBuf } }
            ]
          })
        );
        rp.draw(384, recoveryHwRefs.length, 0, 0);
        rp.end();
      }

      device.queue.submit([enc.finish()]);
      const vis = await readTexture2D(device, targets.vis, 8, Uint32Array);
      const instId = await readTexture2D(device, targets.instId, 4, Uint32Array);
      const depth = await readTexture2D(device, targets.depth, 4, Float32Array);
      const survHdr = await readBufferU32(device, survivingBuf, 0, 4);
      const disp = await readBufferU32(device, dispatchBuf, 0, VIEW_GEOMETRY_DISPATCH_BYTES / 4);
      return { vis, instId, depth, survHdr, disp };
    };

    // =========================================================================
    // SUBTEST 1: Shared-diagonal micro-triangle quad (<= 32 px): 0 cracks, exact HW parity
    // =========================================================================
    const b1 = new SyntheticGeometryBuilder();
    // Tilted 24x24 micro-quad split along interior diagonal (0)-(2):
    // CCW in NDC == CW in Y-down framebuffer!
    const quadSlot = b1.addPixelCluster(
      [
        [20.25, 44.75, 0.5], // v0 bottom-left
        [44.5, 43.25, 0.55], // v1 bottom-right
        [43.75, 20.5, 0.6],  // v2 top-right
        [21.0, 21.25, 0.52]  // v3 top-left
      ],
      [
        [0, 1, 2],
        [0, 2, 3]
      ]
    );
    const inst1 = makeFrameInstances([{}]);
    const swDiag = await runPipeline({ builder: b1, instances: inst1, swRefs: [[0, quadSlot]], mode: "specA" });
    const hwDiag = await runPipeline({ builder: b1, instances: inst1, hwRefs: [[0, quadSlot]], mode: "hwOnly" });
    let diagCovered = 0;
    let diagMismatch = 0;
    let diagKeyMismatch = 0;
    for (let i = 0; i < W * H; i++) {
      const swCov = !keyIsEmpty(swDiag.vis, i);
      const hwCov = !keyIsEmpty(hwDiag.vis, i);
      if (swCov) diagCovered++;
      if (swCov !== hwCov) diagMismatch++;
      if (swCov && hwCov) {
        if (
          swDiag.vis[i * 2] !== hwDiag.vis[i * 2] ||
          swDiag.vis[i * 2 + 1] !== hwDiag.vis[i * 2 + 1] ||
          swDiag.instId[i] !== hwDiag.instId[i]
        ) {
          diagKeyMismatch++;
        }
      }
    }
    assert.ok(diagCovered > 400, `Subtest 1 expected > 400 covered micro-quad pixels, got ${diagCovered}`);
    assert.equal(diagMismatch, 0, `Subtest 1 shared-diagonal SW vs HW coverage cracks/extras: ${diagMismatch}`);
    assert.equal(diagKeyMismatch, 0, `Subtest 1 shared-diagonal SW vs HW key mismatches: ${diagKeyMismatch}`);

    // =========================================================================
    // SUBTEST 2: Adjacent SW (<= 32 px) <-> HW (> 32 px) shared-edge seam: 0 cracks
    // =========================================================================
    const b2 = new SyntheticGeometryBuilder();
    // Large HW triangle (> 32 px) on left + small SW triangle (<= 32 px) on right sharing exact diagonal (56.25, 68.5) <-> (64.75, 42.25)
    const hwSideSlot = b2.addPixelCluster(
      [
        [14.5, 72.25, 0.5],
        [56.25, 68.5, 0.55],
        [64.75, 42.25, 0.6],
        [16.0, 26.5, 0.52]
      ],
      [
        [0, 1, 2],
        [0, 2, 3]
      ]
    );
    const swSideSlot = b2.addPixelCluster(
      [
        [56.25, 68.5, 0.55],
        [82.5, 66.0, 0.58],
        [64.75, 42.25, 0.6]
      ],
      [[0, 1, 2]]
    );
    const inst2 = makeFrameInstances([{}, {}]);
    const hybridSeam = await runPipeline({
      builder: b2,
      instances: inst2,
      hwRefs: [[0, hwSideSlot]],
      swRefs: [[1, swSideSlot]],
      mode: "specA"
    });
    const refAllHwSeam = await runPipeline({
      builder: b2,
      instances: inst2,
      hwRefs: [
        [0, hwSideSlot],
        [1, swSideSlot]
      ],
      mode: "hwOnly"
    });
    let seamHwPixels = 0;
    let seamSwPixels = 0;
    let seamCoverageMismatch = 0;
    let seamKeyMismatch = 0;
    for (let i = 0; i < W * H; i++) {
      const hCov = !keyIsEmpty(hybridSeam.vis, i);
      const rCov = !keyIsEmpty(refAllHwSeam.vis, i);
      if (hCov !== rCov) seamCoverageMismatch++;
      if (hCov) {
        if (hybridSeam.instId[i] === 1) seamHwPixels++;
        if (hybridSeam.instId[i] === 2) seamSwPixels++;
        if (
          hybridSeam.vis[i * 2] !== refAllHwSeam.vis[i * 2] ||
          hybridSeam.vis[i * 2 + 1] !== refAllHwSeam.vis[i * 2 + 1]
        ) {
          seamKeyMismatch++;
        }
      }
    }
    assert.ok(seamHwPixels > 1000 && seamSwPixels > 250, `Subtest 2 seam pixel counts too small: hw=${seamHwPixels}, sw=${seamSwPixels}`);
    assert.equal(seamCoverageMismatch, 0, `Subtest 2 SW<->HW shared-edge seam cracks/extras: ${seamCoverageMismatch}`);
    assert.equal(seamKeyMismatch, 0, `Subtest 2 SW<->HW seam key mismatches: ${seamKeyMismatch}`);

    // =========================================================================
    // SUBTEST 3: Spec A (64-bit atomicStoreMax) vs Spec B (2-Pass 32-bit SwSurvivingTri32B)
    // 100% Bit-Exact parity INCLUDING coplanar equal-depth ties & mirrored/double-sided!
    // =========================================================================
    const b3 = new SyntheticGeometryBuilder();
    // Cluster 0: slanted overlapping micro-tris + coplanar base quad at z = 0.625
    const stressSlot0 = b3.addPixelCluster(
      [
        [30, 56, 0.625],
        [56, 56, 0.625],
        [56, 30, 0.625],
        [30, 30, 0.625],
        [32, 54, 0.45],
        [54, 52, 0.78],
        [44, 32, 0.60]
      ],
      [
        [0, 1, 2],
        [0, 2, 3],
        [4, 5, 6]
      ]
    );
    // Cluster 1: COPLANAR equal-depth overlapping triangle at IDENTICAL z = 0.625!
    // Because cluster 1 has higher sw_idx (sw_idx=1 > sw_idx=0), vis_payload is strictly higher
    // and MUST win deterministically in BOTH Spec A & Spec B!
    const stressSlot1 = b3.addPixelCluster(
      [
        [36, 52, 0.625],
        [58, 52, 0.625],
        [47, 34, 0.625]
      ],
      [[0, 1, 2]]
    );
    // Cluster 2: Back-wound double-sided micro-triangle at z = 0.70 (must auto-flip & survive)
    const stressSlot2 = b3.addPixelCluster(
      [
        [40, 48, 0.70],
        [46, 36, 0.70],
        [52, 48, 0.70]
      ],
      [[0, 1, 2]]
    );
    const inst3 = makeFrameInstances([{}, {}, { doubleSided: true }]);
    const swRefs3 = [
      [0, stressSlot0],
      [1, stressSlot1],
      [2, stressSlot2]
    ];
    const resSpecA = await runPipeline({ builder: b3, instances: inst3, swRefs: swRefs3, mode: "specA" });
    const resSpecB = await runPipeline({ builder: b3, instances: inst3, swRefs: swRefs3, mode: "specB", survivingCap: 4096 });

    let parityCovered = 0;
    let coplanarWinsByCluster1 = 0;
    let doubleSidedWins = 0;
    let parityVisDiff = 0;
    let parityDepthDiff = 0;
    let parityIdDiff = 0;
    const depthU32A = new Uint32Array(resSpecA.depth.buffer);
    const depthU32B = new Uint32Array(resSpecB.depth.buffer);
    for (let i = 0; i < W * H; i++) {
      if (!keyIsEmpty(resSpecA.vis, i)) {
        parityCovered++;
        if (resSpecA.instId[i] === 2) coplanarWinsByCluster1++;
        if (resSpecA.instId[i] === 3) doubleSidedWins++;
      }
      if (
        resSpecA.vis[i * 2] !== resSpecB.vis[i * 2] ||
        resSpecA.vis[i * 2 + 1] !== resSpecB.vis[i * 2 + 1]
      ) {
        parityVisDiff++;
      }
      if (depthU32A[i] !== depthU32B[i]) parityDepthDiff++;
      if (resSpecA.instId[i] !== resSpecB.instId[i]) parityIdDiff++;
    }
    assert.ok(parityCovered > 500, `Subtest 3 covered pixels too small: ${parityCovered}`);
    assert.ok(coplanarWinsByCluster1 > 40, `Subtest 3 expected > 40 coplanar equal-depth tie wins by cluster 1, got ${coplanarWinsByCluster1}`);
    assert.ok(doubleSidedWins > 30, `Subtest 3 expected > 30 double-sided wins by cluster 2, got ${doubleSidedWins}`);
    assert.equal(parityVisDiff, 0, `Subtest 3 Spec A vs Spec B VisibilityKey bit-exact mismatches: ${parityVisDiff}`);
    assert.equal(parityDepthDiff, 0, `Subtest 3 Spec A vs Spec B depth bit-exact mismatches: ${parityDepthDiff}`);
    assert.equal(parityIdDiff, 0, `Subtest 3 Spec A vs Spec B instanceId mismatches: ${parityIdDiff}`);
    assert.equal(resSpecB.survHdr[1], 0, "Subtest 3 normal Spec B must not trigger overflow");

    // =========================================================================
    // SUBTEST 4: Recovery Pass HW Depth+ID Overwrite Clearing Stale SW Keys
    // =========================================================================
    const b4 = new SyntheticGeometryBuilder();
    // Pass 1 SW micro-quad at z = 0.40 (instance 0, non-MRT VisibilityKey bit31 = 0)
    const swPass1Slot = b4.addPixelCluster(
      [
        [32, 60, 0.40],
        [60, 60, 0.40],
        [60, 32, 0.40],
        [32, 32, 0.40]
      ],
      [
        [0, 1, 2],
        [0, 2, 3]
      ]
    );
    // Recovery Pass closer HW MRT quad at z = 0.75 covering right half [46..70, 32..60] (instance 1, bit31 = 1)
    const hwRecoverySlot = b4.addPixelCluster(
      [
        [46, 60, 0.75],
        [70, 60, 0.75],
        [70, 32, 0.75],
        [46, 32, 0.75]
      ],
      [
        [0, 1, 2],
        [0, 2, 3]
      ]
    );
    const inst4 = makeFrameInstances([{}, {}]);
    const recRes = await runPipeline({
      builder: b4,
      instances: inst4,
      swRefs: [[0, swPass1Slot]],
      recoveryHwRefs: [[1, hwRecoverySlot]],
      mode: "specA"
    });
    let preservedSwPixels = 0;
    let overwrittenMrtPixels = 0;
    let staleSwKeyLeaks = 0;
    for (let y = 33; y < 59; y++) {
      for (let x = 33; x < 69; x++) {
        const i = y * W + x;
        const keyY = recRes.vis[i * 2 + 1];
        const isMrt = (keyY & VIEW_GEOMETRY_KEY_MRT_BIT) !== 0;
        if (x < 45) {
          // Pure Pass-1 SW region
          if (!keyIsEmpty(recRes.vis, i) && !isMrt && recRes.instId[i] === 1) {
            preservedSwPixels++;
          }
        } else if (x >= 47 && x < 59) {
          // Overlapped region: Recovery HW MRT MUST have overwritten depth + cleared stale SW key!
          if (isMrt && recRes.instId[i] === 2 && Math.abs(recRes.depth[i] - 0.75) < 1e-4) {
            overwrittenMrtPixels++;
          } else {
            staleSwKeyLeaks++;
          }
        }
      }
    }
    assert.ok(preservedSwPixels > 250, `Subtest 4 preserved SW pixels too small: ${preservedSwPixels}`);
    assert.ok(overwrittenMrtPixels > 250, `Subtest 4 recovery HW MRT overwritten pixels too small: ${overwrittenMrtPixels}`);
    assert.equal(staleSwKeyLeaks, 0, `Subtest 4 stale Pass-1 SW keys leaked after Recovery HW overwrite: ${staleSwKeyLeaks}`);

    // =========================================================================
    // SUBTEST 5: Spec B SwSurvivingTri32B Capacity=1 Forced Overflow Fuse -> 0 Dropped Faces
    // =========================================================================
    const resOverflow = await runPipeline({
      builder: b3,
      instances: inst3,
      swRefs: swRefs3,
      mode: "specB",
      survivingCap: 1
    });
    assert.equal(resOverflow.survHdr[1], 1, "Subtest 5 capacity=1 must trip surviving.overflow fuse");
    const visOff = VIEW_GEOMETRY_DISPATCH_OFFSETS.swVis32 / 4;
    const ovfOff = VIEW_GEOMETRY_DISPATCH_OFFSETS.swOverflow32 / 4;
    assert.equal(resOverflow.disp[visOff], 0, "Subtest 5 overflow must zero normal sw_raster_vis_32 dispatch");
    assert.equal(resOverflow.disp[ovfOff], swRefs3.length, "Subtest 5 overflow must dispatch sw_raster_vis_overflow_32 for all SW clusters");

    let ovfVisDiff = 0;
    let ovfDepthDiff = 0;
    let ovfIdDiff = 0;
    const depthU32Ovf = new Uint32Array(resOverflow.depth.buffer);
    for (let i = 0; i < W * H; i++) {
      if (
        resSpecA.vis[i * 2] !== resOverflow.vis[i * 2] ||
        resSpecA.vis[i * 2 + 1] !== resOverflow.vis[i * 2 + 1]
      ) {
        ovfVisDiff++;
      }
      if (depthU32A[i] !== depthU32Ovf[i]) ovfDepthDiff++;
      if (resSpecA.instId[i] !== resOverflow.instId[i]) ovfIdDiff++;
    }
    assert.equal(ovfVisDiff, 0, `Subtest 5 overflow fuse vs Spec A VisibilityKey mismatches: ${ovfVisDiff}`);
    assert.equal(ovfDepthDiff, 0, `Subtest 5 overflow fuse vs Spec A depth mismatches: ${ovfDepthDiff}`);
    assert.equal(ovfIdDiff, 0, `Subtest 5 overflow fuse vs Spec A instanceId mismatches: ${ovfIdDiff}`);

    // =========================================================================
    // SUBTEST 6 (V2-W1): Dirty-Tile Clear & Early-Exit Bit-Exact Parity (Spec A & Spec B)
    // =========================================================================
    const b6 = new SyntheticGeometryBuilder();
    const smallTriA = b6.addPixelCluster(
      [
        [10, 22, 0.55],
        [22, 22, 0.55],
        [16, 10, 0.55]
      ],
      [[0, 1, 2]]
    );
    const smallTriB = b6.addPixelCluster(
      [
        [84, 98, 0.65],
        [98, 98, 0.65],
        [91, 84, 0.65]
      ],
      [[0, 1, 2]]
    );
    const inst6 = makeFrameInstances([{}, {}]);
    let dirtyTileParityDiff = 0;
    for (const m of ["specA", "specB"]) {
      // Frame 1 populates swTarget + swDirtyTiles with smallTriA
      await runPipeline({ builder: b6, instances: inst6, swRefs: [[0, smallTriA]], mode: m, fullResetTarget: true });
      // Frame 2 relies solely on swDirtyTiles-driven clear_sw_target (NO clearBuffer!) and draws smallTriB
      const dirtyCleared = await runPipeline({
        builder: b6,
        instances: inst6,
        swRefs: [[1, smallTriB]],
        mode: m,
        fullResetTarget: false
      });
      // Fresh reference with full clearBuffer
      const fullCleared = await runPipeline({
        builder: b6,
        instances: inst6,
        swRefs: [[1, smallTriB]],
        mode: m,
        fullResetTarget: true
      });
      const dDirty = new Uint32Array(dirtyCleared.depth.buffer);
      const dFull = new Uint32Array(fullCleared.depth.buffer);
      for (let i = 0; i < W * H; i++) {
        if (
          dirtyCleared.vis[i * 2] !== fullCleared.vis[i * 2] ||
          dirtyCleared.vis[i * 2 + 1] !== fullCleared.vis[i * 2 + 1] ||
          dDirty[i] !== dFull[i] ||
          dirtyCleared.instId[i] !== fullCleared.instId[i]
        ) {
          dirtyTileParityDiff++;
        }
      }
    }
    assert.equal(
      dirtyTileParityDiff,
      0,
      `Subtest 6 swDirtyTiles incremental clear vs full clear mismatches: ${dirtyTileParityDiff}`
    );

    // =========================================================================
    // SUBTEST 7 (V2-W1): BVH Depth >12 Fallback Emits Leaf Without status |= 2u Blank-Screen
    // =========================================================================
    const travMod = device.createShaderModule({ code: viewGeometrySelectionWgsl() });
    const travPipe = await device.createComputePipelineAsync({
      layout: "auto",
      compute: { module: travMod, entryPoint: "traverse_deep_bvh_fallback" }
    });
    // Build a valid GeometryProductMetadataHeaderV1 + 14-level deep binary BVH chain:
    // nodes 0..12 internal -> node 13 leaf (is_group = 1, group_id = 0)
    const DEEP_LEVELS = 14;
    const PROD_OFF = 16;
    const REF_OFF = 32;
    const ASSET_OFF = 36;
    const ROOT_OFF = 68;
    const HIER_OFF = 72;
    const GROUP_OFF = HIER_OFF + DEEP_LEVELS * 12; // 240
    const LOC_OFF = GROUP_OFF + 24; // 264
    const FMT_OFF = LOC_OFF + 8; // 272
    const TOTAL_WORDS = FMT_OFF + 4; // 276
    const metaWords = new Uint32Array(TOTAL_WORDS);
    const metaFloats = new Float32Array(metaWords.buffer);
    metaWords.set([
      GEOMETRY_PRODUCT_GPU_ABI_VERSION_V1, 1, 1, TOTAL_WORDS,
      PROD_OFF, REF_OFF, ASSET_OFF, ROOT_OFF, HIER_OFF, GROUP_OFF, LOC_OFF, FMT_OFF,
      65536, 0, 0, 0
    ], 0);
    // Product table entry 0
    metaWords.set([
      1, GEOMETRY_PRODUCT_TABLE_FLAG_ACTIVE_V1,
      0, 1, 0, 1, 0, DEEP_LEVELS, 0, 1, 0, 1, 0, 1, 0, 0
    ], PROD_OFF);
    // Geometry reference 0 -> product 0, gen 1, local_asset 0
    metaWords.set([0, 1, 0, 0], REF_OFF);
    // Asset 0 (32 words): root=[0,1], hierarchy=[0,DEEP_LEVELS], group=[0,1]
    metaWords[ASSET_OFF + 18] = 0;
    metaWords[ASSET_OFF + 19] = 1;
    metaWords[ASSET_OFF + 20] = 0;
    metaWords[ASSET_OFF + 21] = DEEP_LEVELS;
    metaWords[ASSET_OFF + 22] = 0;
    metaWords[ASSET_OFF + 23] = 1;
    // Hierarchy nodes 0..13 (12 words each)
    for (let lvl = 0; lvl < DEEP_LEVELS; lvl++) {
      const b = HIER_OFF + lvl * 12;
      metaFloats[b + 3] = 1.0; // sphere radius
      metaFloats[b + 4] = -1.0; metaFloats[b + 5] = -1.0; metaFloats[b + 6] = -1.0; // bounds_min
      metaFloats[b + 7] = 1.0; metaFloats[b + 8] = 1.0; metaFloats[b + 9] = 1.0; // bounds_max
      metaFloats[b + 10] = 1e6; // huge parent_error -> forces descent
      metaWords[b + 11] =
        lvl < DEEP_LEVELS - 1
          ? ((((lvl + 1) & 0x07ffffff) << 1) | (1 << 28)) >>> 0
          : 1; // leaf group_id = 0
    }
    // Group 0 (valid effective group on page 0)
    metaWords[GROUP_OFF + 0] = 0; // page_id
    metaWords[GROUP_OFF + 1] = 0; // offset_in_page
    metaWords[GROUP_OFF + 2] = 64; // payload_bytes >= header
    metaWords[GROUP_OFF + 3] = 0x100; // GEOMETRY_GROUP_EFFECTIVE (0x100)
    // Page 0 location (resident, offset=0, gen=1, payload=64, valid non-zero descriptor slice)
    metaWords[LOC_OFF + 0] = 4; // flags bit 0 << 2
    metaWords[LOC_OFF + 1] = 0; // byte_offset
    metaWords[LOC_OFF + 2] = 1; // generation
    metaWords[LOC_OFF + 3] = 64; // payload_bytes
    metaWords[LOC_OFF + 4] = 1; // descriptor_first
    metaWords[LOC_OFF + 5] = 1; // descriptor_count
    metaWords[LOC_OFF + 6] = 1; // descriptor_generation
    const metaBuf = trackBuf(
      { size: metaWords.byteLength, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST },
      metaWords
    );
    const { packHierarchyViewUniform } = await import("../../.test-dist/render/GeometryViewUniform.js");
    const viewUniformBytes = packHierarchyViewUniform(
      {
        kind: "perspective",
        cameraPosition: [0, 0, 10],
        frustumPlanes: [
          [0, 0, 0, 100],
          [0, 0, 0, 100],
          [0, 0, 0, 100],
          [0, 0, 0, 100],
          [0, 0, 0, 100],
          [0, 0, 0, 100]
        ],
        viewportHeight: 1080,
        verticalFovRadians: Math.PI / 3,
        nearPlane: 0.1
      },
      0.001,
      1,
      1,
      1,
      false,
      65535,
      { pageDemandMaskWordCount: 4 }
    );
    const viewUniformBuf = trackBuf(
      { size: viewUniformBytes.byteLength, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST },
      viewUniformBytes
    );
    const nodeCap = 64;
    const frontierWord = nodeCap * 12;
    const selSettings = new Uint32Array(36);
    selSettings[0] = 0xffffffff; // batch_filter
    selSettings[1] = 1; // instance_count
    selSettings[2] = 64; // ref_capacity
    selSettings[3] = 0; // mode
    selSettings[8] = 1; // generation
    selSettings[28] = nodeCap; // node_capacity
    selSettings[30] = frontierWord; // frontier_word
    selSettings[31] = 65535; // max_groups_x
    const selSettingsBuf = trackBuf(
      { size: 144, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST },
      selSettings
    );
    // Tasks buffer: header[16] + overflow_0[nodeCap*4] + overflow_1[nodeCap*4] + group_tasks[nodeCap*4] + frontier[4]
    const tasksWords = new Uint32Array(16 + nodeCap * 12 + 16);
    // Seed 1 node at pass 2 (wg_src_phase = header[3] = 0, wg_pass_idx = header[4] = 2, wg_input_count = header[5] = 1)
    tasksWords[0] = 1; // ping buffer 0 count
    tasksWords[2] = 0; // group_task_count
    tasksWords[3] = 0; // wg_src_phase = 0
    tasksWords[4] = 2; // wg_pass_idx = 2 (final level-2 pass -> enables fallback_descend_deep_bvh!)
    tasksWords[5] = 1; // wg_input_count = 1
    tasksWords[16 + 0] = 0; // instance_slot = 0
    tasksWords[16 + 1] = 0; // reserved/flags = 0
    tasksWords[16 + 2] = 0; // node_index = 0 (root of 14-deep chain)
    tasksWords[16 + 3] = 0;
    tasksWords[16 + frontierWord] = 0xffffffff; // mark all 14 nodes as active frontier
    const tasksBuf = trackBuf(
      { size: tasksWords.byteLength, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC },
      tasksWords
    );
    const outSelBuf = trackBuf({
      size: 96 + 64 * 8,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC
    });
    const rejBuf = trackBuf({ size: 64, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST });
    const srcInstWords = new Uint32Array(44);
    srcInstWords[GPU_INSTANCE_RECORD_OFFSETS.geometry_generation / 4] = 1;
    const srcInstBuf = trackBuf(
      { size: srcInstWords.byteLength, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST },
      srcInstWords
    );
    const visSlotsBuf = trackBuf({ size: 16, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST });
    const frameInstOne = makeFrameInstances([{}]);
    frameInstOne[13] |= 64; // force_finest so deep chain always descends to leaf 13
    const frameInstBuf = trackBuf(
      { size: frameInstOne.byteLength, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST },
      frameInstOne
    );
    const hzbTex = trackTex({
      size: [1, 1],
      format: "r32float",
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST
    });
    const dummyDispatch = new Uint32Array(32);
    // Pass 2 reads dispatch_arguments[27] = passIdx = 2!
    dummyDispatch[27] = 2;
    const dummyDispBuf = trackBuf(
      { size: dummyDispatch.byteLength, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST },
      dummyDispatch
    );
    const dummyShadowBuf = trackBuf({ size: 528, usage: GPUBufferUsage.STORAGE });
    const dummyDemandBuf = trackBuf({ size: 128, usage: GPUBufferUsage.STORAGE });
    const dummyDemandMaskBuf = trackBuf({ size: 64, usage: GPUBufferUsage.STORAGE });
    {
      const enc = device.createCommandEncoder();
      const cp = enc.beginComputePass();
      cp.setPipeline(travPipe);
      cp.setBindGroup(
        0,
        device.createBindGroup({
          layout: travPipe.getBindGroupLayout(0),
          entries: [
            { binding: 0, resource: { buffer: viewUniformBuf } },
            { binding: 1, resource: { buffer: selSettingsBuf } },
            { binding: 2, resource: { buffer: metaBuf } },
            { binding: 4, resource: { buffer: frameInstBuf } },
            { binding: 5, resource: { buffer: tasksBuf } },
            { binding: 6, resource: { buffer: outSelBuf } },
            { binding: 7, resource: { buffer: rejBuf } },
            { binding: 8, resource: { buffer: srcInstBuf } }
          ]
        })
      );
      cp.setBindGroup(
        1,
        device.createBindGroup({
          layout: travPipe.getBindGroupLayout(1),
          entries: [
            { binding: 0, resource: hzbTex.createView() },
            { binding: 1, resource: { buffer: dummyDemandBuf } },
            { binding: 2, resource: { buffer: dummyDemandMaskBuf } },
            { binding: 3, resource: { buffer: dummyShadowBuf } }
          ]
        })
      );
      void dummyDispBuf;
      cp.dispatchWorkgroups(1, 1, 1);
      cp.end();
      device.queue.submit([enc.finish()]);
    }
    const tasksAfter = await readBufferU32(device, tasksBuf, 0, 16);
    const outCtrlAfter = await readBufferU32(device, outSelBuf, 0, 24);
    assert.equal(outCtrlAfter[1], 0, `Subtest 7 deep BVH (>12) must not poison control.status: ${outCtrlAfter[1]}`);
    assert.ok(
      outCtrlAfter[4] >= DEEP_LEVELS,
      `Subtest 7 deep BVH (>12) must traverse all ${DEEP_LEVELS} levels, got visited_nodes=${outCtrlAfter[4]}`
    );
    assert.ok(
      tasksAfter[2] >= 1,
      `Subtest 7 deep BVH (>12) fallback must emit leaf group task (>=1), got group_tasks=${tasksAfter[2]}`
    );

    return {
      passed: true,
      capabilities: caps,
      subtest1_sharedDiagonal: { covered: diagCovered, coverageMismatch: diagMismatch, keyMismatch: diagKeyMismatch },
      subtest2_swHwSeam: { hwPixels: seamHwPixels, swPixels: seamSwPixels, coverageMismatch: seamCoverageMismatch, keyMismatch: seamKeyMismatch },
      subtest3_specAVsSpecB: {
        covered: parityCovered,
        coplanarWinsByCluster1,
        doubleSidedWins,
        visDiff: parityVisDiff,
        depthDiff: parityDepthDiff,
        idDiff: parityIdDiff,
        survivingTris: resSpecB.survHdr[0]
      },
      subtest4_recoveryOverwrite: { preservedSwPixels, overwrittenMrtPixels, staleSwKeyLeaks },
      subtest5_overflowFuse: {
        overflowFlag: resOverflow.survHdr[1],
        visDispatchX: resOverflow.disp[visOff],
        overflowDispatchX: resOverflow.disp[ovfOff],
        visDiff: ovfVisDiff,
        depthDiff: ovfDepthDiff,
        idDiff: ovfIdDiff
      },
      subtest6_dirtyTileParity: { dirtyTileParityDiff },
      subtest7_deepBvhFallback: {
        levels: DEEP_LEVELS,
        controlStatus: outCtrlAfter[1],
        visitedNodes: outCtrlAfter[4],
        emittedLeafGroupTasks: tasksAfter[2],
        overflowRemaining: tasksAfter[1]
      }
    };
  } finally {
    for (const r of owned) r.destroy();
  }
}
