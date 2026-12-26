import { GraphicsContext } from "../../.test-dist/gpu/GraphicsContext.js";
import { GPUCommandContext } from "../../.test-dist/framegraph/GPUCommandContext.js";
import {
  VsmGeometryRaster,
  vsmGeometryProfile,
  prepareVsmGeometryProfile
} from "../../.test-dist/render/vsm/VsmGeometryRaster.js";
import { VSM_ATLAS_PAGE_CLEAR_WGSL } from "../../.test-dist/shaders/vsm/vsm_atlas_raster.js";
import { ShadowMeshletBounds } from "../../.test-dist/render/ShadowMeshletBounds.js";
import { GPU_FRAME_INSTANCE_STRIDE, GPU_FRAME_INSTANCE_OFFSETS } from "../../.test-dist/gpu/GpuFrameInstanceAbi.js";
import { GPU_INSTANCE_FLAGS } from "../../.test-dist/gpu/GpuInstanceAbi.js";
import { activeGeometryBankCount } from "../../.test-dist/gpu/GeometryProductBytePool.js";
import {
  HOT_CULL_CLUSTER_WORDS,
  HOT_RASTER_CLUSTER_WORDS,
  RESIDENT_AOS_STRIDE_8B,
  packHotRasterCountsFormatFlags
} from "../../.test-dist/gpu/ResidentClusterAbi.js";
import { VIEW_GEOMETRY_CONTROL_BYTES } from "../../.test-dist/gpu/ViewGeometryAbi.js";
import { AppearanceGraphBuilder } from "../../.test-dist/material/AppearanceGraph.js";
import { compileAppearanceGraph } from "../../.test-dist/material/AppearanceGraphCompiler.js";
import { lowerNativeMaterial } from "../../.test-dist/shaders/native/native_material.js";
import {
  VSM_PROJECTION_CONSTANT_BYTES,
  VSM_DIMENSIONS_WORD,
  VSM_CONTROL_WORD,
  VSM_DEPTH_RANGE_BYTE_OFFSET,
  VSM_PAGE_SIZE,
  VSM_BORDER
} from "../../.test-dist/gpu/GpuVsmProjectionAbi.js";

const check = (condition, message) => {
  if (!condition) throw new Error(message);
};
const identity = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];

// One fixture, two real feature profiles. This is not a benchmark or an image
// golden: CPU barycentrics independently predict depth/alpha at atlas texels.
export async function runVsmGeometryFixture(featureDevice, measure = false) {
  const adapter = await navigator.gpu.requestAdapter({ powerPreference: "high-performance" });
  check(adapter, "No baseline adapter");
  const baseline = await adapter.requestDevice({ requiredLimits: { maxStorageBuffersPerShaderStage: 16 } });
  const results = [];
  try {
    for (const device of [baseline, featureDevice]) {
      const resources = [];
      const graphics = new GraphicsContext(device);
      const make = (size, usage, data) => {
        const buffer = device.createBuffer({ size, usage, mappedAtCreation: !!data });
        if (data) {
          new Uint8Array(buffer.getMappedRange()).set(
            new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
          );
          buffer.unmap();
        }
        resources.push(buffer);
        return buffer;
      };
      const storage = GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC;
      const read = async (buffer) => {
        const staging = make(buffer.size, GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ);
        const encoder = device.createCommandEncoder();
        encoder.copyBufferToBuffer(buffer, 0, staging, 0, buffer.size);
        device.queue.submit([encoder.finish()]);
        await staging.mapAsync(GPUMapMode.READ);
        const value = staging.getMappedRange().slice(0);
        staging.unmap();
        return value;
      };
      // Inspect production scratch without adding COPY_SRC to the hot-path ABI.
      const storageReadModule = device.createShaderModule({
        code: `
@group(0) @binding(0) var<storage, read> source: array<u32>;
@group(0) @binding(1) var<storage, read_write> output: array<u32>;
@compute @workgroup_size(64)
fn main(@builtin(global_invocation_id) id: vec3u) {
  if id.x < arrayLength(&source) { output[id.x] = source[id.x]; }
}`
      });
      const storageReadPipeline = await device.createComputePipelineAsync({
        layout: "auto",
        compute: { module: storageReadModule, entryPoint: "main" }
      });
      const inspectStorage = async (buffer) => {
        const output = make(buffer.size, storage);
        const encoder = device.createCommandEncoder();
        const pass = encoder.beginComputePass();
        pass.setPipeline(storageReadPipeline);
        pass.setBindGroup(
          0,
          device.createBindGroup({
            layout: storageReadPipeline.getBindGroupLayout(0),
            entries: [
              { binding: 0, resource: { buffer } },
              { binding: 1, resource: { buffer: output } }
            ]
          })
        );
        pass.dispatchWorkgroups(Math.ceil(buffer.size / 256));
        pass.end();
        device.queue.submit([encoder.finish()]);
        return new Uint32Array(await read(output));
      };
      const builder = new AppearanceGraphBuilder();
      builder.output("alpha", builder.swizzle(builder.input("uv0", 2, "geometry"), [0]));
      const program = lowerNativeMaterial(compileAppearanceGraph(builder.build()));
      const directory = make(48, storage, new Uint32Array([0, 0, 0, 1, 0, 1, 0, 1, 0, 2, 0, 1]));
      const mipTexture = device.createTexture({
        size: [64, 64],
        mipLevelCount: 7,
        format: "rgba8unorm",
        usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST
      });
      resources.push(mipTexture);
      for (let mip = 0; mip < 7; mip++) {
        const axis = 64 >> mip,
          texels = new Uint8Array(axis * axis * 4).fill(Math.round((mip / 6) * 255));
        device.queue.writeTexture({ texture: mipTexture, mipLevel: mip }, texels, { bytesPerRow: axis * 4 }, [
          axis,
          axis
        ]);
      }
      const gradientProgram = {
        ...program,
        source: `
@group(3) @binding(0) var alpha_texture: texture_2d<f32>;
@group(3) @binding(1) var alpha_sampler: sampler;
struct NativeMaterialInputs {center:array<vec4f,1>,x:array<vec4f,1>,y:array<vec4f,1>,}
fn native_material_evaluate(base:u32,inputs:NativeMaterialInputs)->array<f32,1>{
 return array<f32,1>(textureSampleGrad(alpha_texture,alpha_sampler,inputs.center[0].xy*64.0,
   (inputs.x[0].xy-inputs.center[0].xy)*64.0,(inputs.y[0].xy-inputs.center[0].xy)*64.0).r);
}`
      };
      const publication = {
        rasterDirectory: directory,
        rasterConstants: make(16, storage, new Float32Array([0.35, 1, 0, 0])),
        rasterClasses: [
          { program: null, layoutEntries: [], materialEntries: [], frameInputs: new Float32Array(4) },
          {
            program,
            layoutEntries: [],
            materialEntries: [],
            frameInputs: new Float32Array(Math.max(1, program.inputCount) * 4)
          },
          {
            program: gradientProgram,
            layoutEntries: [
              { binding: 0, visibility: 2, texture: { sampleType: "float" } },
              { binding: 1, visibility: 2, sampler: { type: "filtering" } }
            ],
            materialEntries: [
              { binding: 0, resource: mipTexture.createView() },
              {
                binding: 1,
                resource: device.createSampler({
                  minFilter: "linear",
                  magFilter: "linear",
                  mipmapFilter: "nearest"
                })
              }
            ],
            frameInputs: new Float32Array(4)
          }
        ]
      };
      await prepareVsmGeometryProfile(graphics, publication, 2);
      const allInputs = new AppearanceGraphBuilder();
      let alpha;
      for (const [name, width] of [
        ["worldPosition", 3],
        ["normal", 3],
        ["tangent", 4],
        ["uv0", 2],
        ["uv1", 2],
        ["uv2", 2],
        ["vertexColor", 4]
      ]) {
        const value = allInputs.swizzle(allInputs.input(name, width, "geometry"), [0]);
        alpha = alpha === undefined ? value : allInputs.operation("add", alpha, value);
      }
      allInputs.output("alpha", alpha);
      const allProgram = lowerNativeMaterial(compileAppearanceGraph(allInputs.build()));
      await prepareVsmGeometryProfile(
        graphics,
        {
          ...publication,
          rasterClasses: [
            publication.rasterClasses[0],
            {
              ...publication.rasterClasses[1],
              program: allProgram,
              frameInputs: new Float32Array(allProgram.inputCount * 4)
            }
          ]
        },
        2
      );
      const shaderModule = device.createShaderModule({ code: VSM_ATLAS_PAGE_CLEAR_WGSL });
      const clearPipeline = await device.createRenderPipelineAsync({
        layout: "auto",
        vertex: { module: shaderModule, entryPoint: "clear_page" },
        fragment: { module: shaderModule, entryPoint: "clear_depth", targets: [] },
        primitive: { topology: "triangle-list", cullMode: "none" },
        depthStencil: { format: "depth32float", depthWriteEnabled: true, depthCompare: "always" }
      });
      // Use the same physical slot layout as the SW scratch planner. A legacy
      // 72x72 fixture cannot be flushed from the current borderless 64x64 store.
      const pageSize = VSM_PAGE_SIZE, border = VSM_BORDER,
        pitch = pageSize + border * 2, extent = pitch * 4,
        readbackRowBytes = Math.ceil(extent * 4 / 256) * 256,
        readbackRowWords = readbackRowBytes / 4;
      const query = measure && device === featureDevice ? device.createQuerySet({ type: "timestamp", count: 2 }) : null;
      const timestampBuffer = query ? make(16, GPUBufferUsage.QUERY_RESOLVE | GPUBufferUsage.COPY_SRC) : null;
      const atlas = device.createTexture({
        size: [extent, extent],
        format: "depth32float",
        usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_SRC
      });
      resources.push(atlas);
      const packed = new ArrayBuffer(VSM_PROJECTION_CONSTANT_BYTES),
        floats = new Float32Array(packed),
        words = new Uint32Array(packed);
      floats.set(identity);
      floats.set([0, 0, 64, 1 / 64], 16);
      words.set([pageSize, pageSize, border, extent], VSM_DIMENSIONS_WORD);
      words.set([7, 0, 0, 16], VSM_CONTROL_WORD);
      floats.set([0, 1, 1, 1], VSM_DEPTH_RANGE_BYTE_OFFSET / 4);
      const constants = make(
        packed.byteLength,
        GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
        new Uint8Array(packed)
      );
      const sparsePageCount = 2048;
      const allocWords = new Uint32Array(4 + sparsePageCount * 8);
      allocWords.set([
        2, 2, 0, 7,
        0, 0, 0x3f800000, 7, 11, border | (border << 16), 0, 0,
        2, 3, 0x3f800000, 7, 11, (3 * pitch + border) | (border << 16), 2, 0
      ]);
      const allocation = make(allocWords.byteLength, storage, allocWords),
        status = make(256, storage);
      const cameraWords = new Float32Array(64);
      cameraWords.set(identity, 32);
      cameraWords.set([0, 0, 2], 60);
      const camera = make(256, GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_SRC, cameraWords);
      // Geometry ABI V5 aligned AoS (Wave 2/4 3-stream ResidentClusterHeap):
      // Header (8 words): [capacity=2, cullBase=16, coldBase=32]
      // HotRasterCluster[slot 1] @ word 8..15; HotCullCluster[slot 1] @ word 24..31; ColdClusterMeta[slot 1] @ word 36..39.
      const positionStep = -8;
      const posScaleBits = new Uint32Array(new Float32Array([2 ** positionStep]).buffer)[0];
      const positions = [
        [-2.13, -1.91, 0.25],
        [5.27, -2.07, 0.25],
        [-2.09, 5.31, 0.25]
      ].map((vertex) => vertex.map((value) => Math.round(value * 2 ** -positionStep) * 2 ** positionStep));
      const RASTER_SLOT1 = HOT_RASTER_CLUSTER_WORDS; // word 8
      const CULL_BASE = 2 * HOT_RASTER_CLUSTER_WORDS; // word 16
      const CULL_SLOT1 = CULL_BASE + HOT_CULL_CLUSTER_WORDS; // word 24
      const COLD_BASE = CULL_BASE + 2 * HOT_CULL_CLUSTER_WORDS; // word 32
      const residentWords = new Uint32Array(COLD_BASE + 8);
      residentWords[0] = 2;
      residentWords[1] = CULL_BASE;
      residentWords[2] = COLD_BASE;
      residentWords.set(
        [0, 12, 24, packHotRasterCountsFormatFlags(6, 1, 11, RESIDENT_AOS_STRIDE_8B, 0, false), 0, 0, 0, posScaleBits],
        RASTER_SLOT1
      );
      const residentFloats = new Float32Array(residentWords.buffer);
      residentFloats.set([-2.13, -2.07, 0.25], CULL_SLOT1);
      residentWords[CULL_SLOT1 + 3] = 0; // cone sentinel
      residentFloats.set([5.27, 5.31, 0.25], CULL_SLOT1 + 4);
      residentWords[CULL_SLOT1 + 7] = 0xffffffff; // leaf refineGroupId
      const resident = make(residentWords.byteLength, storage, residentWords);
      // Repacked V5 AoS bank: pos (6*2 = 12 words @0), attr8B [norm, uv0] (6*2 = 12 words @12), tris (u32/tri @24).
      const payloadWords = new Uint32Array(32);
      const uvHalfs = [0, 0x00003c00, 0x3c000000, 0, 0x00003c00, 0x3c000000];
      for (let v = 0; v < 6; v++) {
        payloadWords[12 + v * 2] = 0;
        payloadWords[12 + v * 2 + 1] = uvHalfs[v];
      }
      const writePositionsV5 = (shiftX) => {
        const grid = Array.from({ length: 6 }, (_, vertex) => positions[vertex % 3].map((value, axis) =>
          Math.round((value + (axis === 0 && vertex >= 3 ? shiftX : 0)) * 2 ** -positionStep)));
        const origin = [0, 1, 2].map((axis) => Math.min(...grid.map((vertex) => vertex[axis])));
        grid.forEach((vertex, index) => {
          const offset = vertex.map((value, axis) => value - origin[axis]);
          check(offset.every((value) => value >= 0 && value <= 0xffff), "V5 fixture offsets exceed u16");
          payloadWords[index * 2] = (offset[0] | (offset[1] << 16)) >>> 0;
          payloadWords[index * 2 + 1] = offset[2] >>> 0;
        });
        origin.forEach((value, axis) => { residentWords[RASTER_SLOT1 + 4 + axis] = value >>> 0; });
        residentWords[RASTER_SLOT1 + 7] = posScaleBits;
      };
      const writeTris = (tris) => {
        for (let t = 0; t < tris.length; t++) {
          const [i0, i1, i2] = tris[t];
          payloadWords[24 + t] = (i0 | (i1 << 8) | (i2 << 16)) >>> 0;
        }
      };
      writePositionsV5(0);
      writeTris([[0, 2, 1], [3, 5, 4]]);
      const bank = make(payloadWords.byteLength, storage, payloadWords);
      const banks = Array.from({ length: activeGeometryBankCount(device) }, () => bank);
      const frameInstance = new Float32Array(6 * GPU_FRAME_INSTANCE_STRIDE / 4),
        instanceWords = new Uint32Array(frameInstance.buffer);
      const instances = make(frameInstance.byteLength, storage, frameInstance);
      const sourceCapacity = 131;
      const workWords = new Uint32Array(VIEW_GEOMETRY_CONTROL_BYTES / 4 + sourceCapacity * 2);
      workWords.set([3, 0, 7]);
      const work = make(workWords.byteLength, storage, workWords);
      const bounds = new ShadowMeshletBounds(
        device,
        {
          refs: work,
          instances,
          resident,
          capacity: { refs: sourceCapacity }
        }
      );
      await bounds.preparePipelines();
      let raster = new VsmGeometryRaster(graphics, {
        geometry: {
          completion: work,
          instances,
          residentClusters: resident,
          banks
        },
        publication,
        constants,
        allocation,
        bounds: bounds.records,
        status,
        workCapacity: 3,
        pageCapacity: 2,
        maxBytes: 2000
      });
      check(raster.plan.chunkCount === 1, "Compact source/page fixture did not fit three sources");
      const clearGroup = device.createBindGroup({
        layout: clearPipeline.getBindGroupLayout(0),
        entries: [
          { binding: 0, resource: { buffer: constants } },
          { binding: 1, resource: { buffer: allocation } }
        ]
      });
      const begin = (command, capture = false) =>
        command.beginRenderPass({
          colorAttachments: [],
          ...(capture && query ? { timestampWrites: {
            querySet: query, beginningOfPassWriteIndex: 0, endOfPassWriteIndex: 1
          } } : {}),
          depthStencilAttachment: { view: atlas.createView(), depthLoadOp: "load", depthStoreOp: "store" }
        });
      const run = async ({
        mask = false,
        mirror = false,
        backface = false,
        offpage = false,
        abort = false,
        invalid = false,
        gradient = false,
        triangles = 1,
        sourceCount = 3,
        mixedBins = false,
        noDirty = false,
        windows = 1,
        disjoint = false,
        capture = false,
        sparsePages = false
      } = {}) => {
        for (let slot = 0; slot < 6; slot++) {
          const base = slot * GPU_FRAME_INSTANCE_STRIDE / 4;
          frameInstance.set([
            mirror ? -1 : 1, 0, 0, (mirror ? 1 : 0) + (offpage ? 100 : 0),
            0, 1, 0, 0,
            0, 0, 1, 0
          ], base);
          instanceWords[base + GPU_FRAME_INSTANCE_OFFSETS.materialAndBin / 4] = slot % 3;
          instanceWords[base + GPU_FRAME_INSTANCE_OFFSETS.flags / 4] =
            3 |
            (mask ? GPU_INSTANCE_FLAGS.AlphaTested : 0) |
            (mixedBins && slot % 2 ? GPU_INSTANCE_FLAGS.DoubleSided : 0) |
            (mirror ? GPU_INSTANCE_FLAGS.MirrorHandedness : 0);
          instanceWords[base + GPU_FRAME_INSTANCE_OFFSETS.generation / 4] = 7;
          frameInstance[base + GPU_FRAME_INSTANCE_OFFSETS.conservativeScale / 4] = 1;
        }
        for (let index = 0; index < sourceCount; index++) {
          const slot = mixedBins ? index % 6 : gradient ? 2 : mask ? 1 : 0;
          if (mixedBins) {
            const at = slot * GPU_FRAME_INSTANCE_STRIDE / 4 + GPU_FRAME_INSTANCE_OFFSETS.flags / 4;
            instanceWords[at] =
              3 |
              (index % 2 ? GPU_INSTANCE_FLAGS.DoubleSided : 0) |
              (mirror ? GPU_INSTANCE_FLAGS.MirrorHandedness : 0);
          }
          workWords.set([slot, 1], VIEW_GEOMETRY_CONTROL_BYTES / 4 + index * 2);
        }
        workWords.set([sourceCount, invalid ? 1 : 0, 7], 0);
        allocWords[0] = allocWords[1] = noDirty ? 0 : sparsePages ? sparsePageCount : 2;
        device.queue.writeBuffer(allocation, 0, allocWords);
        // Light view is identity (+Z = travel = -sunDir), so sun-facing CCW
        // triangles have normal -Z ([0, 2, 1]) while +Z ([0, 1, 2]) is backfacing.
        writeTris(backface ? [[0, 1, 2], [3, 4, 5]] : [[0, 2, 1], [3, 5, 4]]);
        writePositionsV5(disjoint ? 100 : 0);
        residentWords[RASTER_SLOT1 + 3] = packHotRasterCountsFormatFlags(6, triangles, 11, RESIDENT_AOS_STRIDE_8B, 0, false);
        residentFloats.set([-2.13, -2.07, 0.25], CULL_SLOT1);
        residentFloats.set([disjoint ? 105.27 : 5.27, 5.31, 0.25], CULL_SLOT1 + 4);
        device.queue.writeBuffer(resident, 0, residentWords);
        device.queue.writeBuffer(work, 0, workWords);
        device.queue.writeBuffer(bank, 0, payloadWords);
        device.queue.writeBuffer(instances, 0, frameInstance);
        const initialize = device.createCommandEncoder();
        initialize
          .beginRenderPass({
            colorAttachments: [],
            depthStencilAttachment: {
              view: atlas.createView(),
              depthClearValue: 0.125,
              depthLoadOp: "clear",
              depthStoreOp: "store"
            }
          })
          .end();
        device.queue.submit([initialize.finish()]);
        const command = GPUCommandContext.create(graphics, "Renderer/visibility-frame");
        bounds.encode(command, identity, allocation);
        for (let window = 0; window < windows; window++) {
          raster.encode(
            command,
            camera,
            () => begin(command, capture),
            (pass, indirect) => {
              pass.setPipeline(clearPipeline);
              pass.setBindGroup(0, clearGroup);
              pass.drawIndirect(indirect, raster.plan.chunkCount * 48);
            },
            window === 0
          );
        }
        if (abort) {
          command.abort();
        } else {
          if (capture) {
            check(query && timestampBuffer && raster.plan.chunkCount === 1 && windows === 1, "Expected one measured raster pass");
            command.gpu_encoder.resolveQuerySet(query, 0, 2, timestampBuffer, 0);
          }
          command.finish();
          await command.gpuDone;
        }
        const statistics = new Uint32Array(await read(status));
        if (!abort && !invalid) {
          check(statistics[0] === 0, `Raster failed ${[...statistics.slice(0, 12)]}`);
          check(
            statistics[1] === (noDirty ? 0 : windows * Math.ceil(sourceCount / raster.plan.chunkSize)) &&
              statistics[2] === statistics[1],
            "Incomplete chunk terminal state"
          );
          check(
            statistics[7] === (offpage || noDirty ? 0 : windows * sourceCount * 6),
            "Unique source vertices were repeated per page or dirty reject failed"
          );
          check(
            statistics[8] === (offpage || noDirty ? 0 : windows * sourceCount * triangles),
            "Prepared triangle count changed"
          );
          if (disjoint) {
            // V2-W3 hw_tri_mask compacts off-page triangles out of HW instances (eliminates 2x disjoint amplification).
            check(statistics[12] === statistics[9], "hw_tri_mask compaction failed to eliminate disjoint triangle amplification");
          } else {
            check(statistics[12] === statistics[9], "Coherent source/page support added unexpected candidates");
          }
        }
        if (invalid) check(statistics[0] !== 0, "Invalid Geometry was accepted");
        const staging = make(readbackRowBytes * extent, GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ),
          encoder = device.createCommandEncoder();
        encoder.copyTextureToBuffer(
          { texture: atlas, aspect: "depth-only" },
          { buffer: staging, bytesPerRow: readbackRowBytes },
          [extent, extent]
        );
        device.queue.submit([encoder.finish()]);
        await staging.mapAsync(GPUMapMode.READ);
        const depths = new Float32Array(staging.getMappedRange());
        const bary = (x, y) => {
          if (mirror) x = 1 - x;
          x -= offpage ? 100 : 0;
          const a = positions[0],
            b = positions[1],
            c = positions[2],
            ab = [b[0] - a[0], b[1] - a[1]],
            ac = [c[0] - a[0], c[1] - a[1]],
            ap = [x - a[0], y - a[1]],
            d = ab[0] * ac[1] - ab[1] * ac[0];
          return [(ap[0] * ac[1] - ap[1] * ac[0]) / d, (ab[0] * ap[1] - ab[1] * ap[0]) / d];
        };
        for (let y = 0; y < extent; y++)
          for (let x = 0; x < extent; x++) {
            let expected = 0.125;
            const slot = x < pitch && y < pitch ? 0 : x >= 3 * pitch && y < pitch ? 3 : -1;
            if (slot >= 0 && !abort && !noDirty) {
              const lx = (x - slot * pitch + 0.5 - border) / pageSize + (slot === 3 ? 2 : 0),
                ly = (y + 0.5 - border) / pageSize;
              const [u, v] = bary(lx, ly);
              const covered =
                sourceCount > 0 &&
                !backface &&
                !offpage &&
                u >= 0 &&
                v >= 0 &&
                u + v <= 1 &&
                (!mask || gradient || u >= 0.35);
              expected = covered ? 0.75 : 0;
            }
            if (invalid && !abort) continue; // Commit rejection, not failed-frame atlas contents, is the validity contract.
            // Four clipping intersections plus raster interpolation round f32.
            // Coverage/empty/untouched remain exact; covered depth gets the
            // explicit 8-ULP forward-error bound, not an image tolerance.
            check(
              expected === 0.75
                ? Math.abs(depths[y * readbackRowWords + x] - 0.75) <= 2 ** -21
                : depths[y * readbackRowWords + x] === expected,
              `Depth ${device.features.has("clip-distances") ? "feature" : "polygon"} ${JSON.stringify({ mask, mirror, backface, offpage, abort })} ${x},${y}: ${depths[y * readbackRowWords + x]} != ${expected}`
            );
          }
        staging.unmap();
        if (!capture) return statistics;
        const ticks = new BigUint64Array(await read(timestampBuffer));
        return { rasterMs: Number(ticks[1] - ticks[0]) / 1e6, incidences: statistics[9], candidates: statistics[12] };
      };
      try {
        await run();
        await run({ mask: true });
        await run({ mirror: true });
        await run({ mask: true, mirror: true });
        await run({ backface: true });
        await run({ offpage: true });
        await run({ mask: true, gradient: true });
        await run({ mask: true, gradient: true, mirror: true });
        await run({ mask: true, windows: 2 });
        await run({ triangles: 2, disjoint: true });
        await run({ mask: true, triangles: 2, disjoint: true });
        await run({ mask: true, gradient: true, triangles: 2, disjoint: true });
        const previous = raster;
        raster = new VsmGeometryRaster(
          graphics,
          { ...previous.input, publication: { ...publication } },
          previous
        );
        check(
          raster.indirect === previous.indirect,
          "Publication rebound allocated a duplicate large scratch set"
        );
        const retirement = GPUCommandContext.create(graphics, "Renderer/visibility-frame");
        retirement.destroyAfterGpuDone(previous);
        retirement.abort();
        await device.queue.onSubmittedWorkDone();
        await run({ abort: true });
        await run();
        await run({ invalid: true });
        const chunkCount = raster.plan.chunkCount,
          scratchBytes = raster.allocatedBytes;
        raster.destroy();
        raster = new VsmGeometryRaster(graphics, { ...previous.input, maxBytes: 65536 });
        check(raster.plan.chunkCount === 1, "CSR fixture did not exercise multiple source ranges");
        await run({ triangles: 2 });
        await run({ mask: true, triangles: 2 });
        raster.destroy();
        raster = new VsmGeometryRaster(graphics, {
          ...previous.input,
          workCapacity: sourceCapacity,
          maxBytes: 2 * 1024 * 1024
        });
        check(raster.plan.chunkCount === 1, "Large bin fixture must cross multiple scan tiles in one chunk");
        const verifyBins = async () => {
          await run({ triangles: 2, sourceCount: sourceCapacity, mixedBins: true });
          const states = await inspectStorage(
            raster.scratch.buffers.find((b) => b.label === "VSM/triangle bin counts and prefixes")
          );
          const indices = await inspectStorage(
            raster.scratch.buffers.find((b) => b.label === "VSM/triangle bin indices")
          );
          const draws = await inspectStorage(raster.draws);
          const firstSource = (raster.plan.chunkCount - 1) * raster.plan.chunkSize;
          let expectedBase = 0;
          for (let bin = 0; bin < 6; bin++) {
            const sources = [];
            for (let source = firstSource; source < sourceCapacity; source++) {
              if ((source % 3) * 2 + (source % 2) === bin) sources.push(source - firstSource);
            }
            const base = expectedBase;
            expectedBase += sources.length;
            check(
              JSON.stringify([...states.slice(bin * 4, bin * 4 + 4)]) ===
                JSON.stringify([sources.length * 4, base, sources.length, 0]),
              `Bin ${bin} counts/base mismatch: ${[...states.slice(bin * 4, bin * 4 + 4)]} expected ${[sources.length * 4, base, sources.length, 0]}`
            );
            check(
              JSON.stringify([...draws.slice(((raster.plan.chunkCount - 1) * 6 + bin) * 4, ((raster.plan.chunkCount - 1) * 6 + bin + 1) * 4)]) ===
                JSON.stringify([device.features.has("clip-distances") ? 3 : 15, sources.length * 4, 0, 0]),
              `Bin ${bin} draw mismatch`
            );
            for (let rank = 0; rank < sources.length; rank++) {
              const offset = (base + rank) * 4;
              check(
                JSON.stringify([...indices.slice(offset, offset + 4)]) ===
                  JSON.stringify([sources[rank], rank * 4, (rank + 1) * 4, 0]),
                `Bin ${bin} source rank ${rank} lost/reordered`
              );
            }
          }
        };
        await verifyBins();
        const fixedRaster = [];
        if (query) {
          for (const disjoint of [false, true]) {
            const workload = { triangles: 2, sourceCount: sourceCapacity, mixedBins: true, disjoint, capture: true };
            await run(workload);
            for (let sample = 0; sample < 24; sample++) {
              fixedRaster.push({ disjoint, ...(await run(workload)) });
            }
          }
        }
        raster.destroy();
        allocWords.copyWithin(4 + (sparsePageCount - 1) * 8, 12, 20);
        for (let page = 1; page < sparsePageCount - 1; page++) {
          allocWords.set([1024, 1, 0x3f800000, 7, 9, (pitch + border) | (border << 16), 1000, 1000], 4 + page * 8);
        }
        await prepareVsmGeometryProfile(graphics, publication, sparsePageCount);
        raster = new VsmGeometryRaster(graphics, { ...previous.input, pageCapacity: sparsePageCount, maxBytes: 65536 });
        words[VSM_CONTROL_WORD + 3] = sparsePageCount;
        device.queue.writeBuffer(constants, 0, packed);
        await run({ sparsePages: true });
        await run({ sparsePages: true, mask: true, gradient: true });
        words[VSM_CONTROL_WORD + 3] = 16;
        device.queue.writeBuffer(constants, 0, packed);
        allocWords.copyWithin(12, 4 + (sparsePageCount - 1) * 8, 4 + sparsePageCount * 8);
        raster.destroy();
        raster = new VsmGeometryRaster(graphics, {
          ...previous.input,
          workCapacity: sourceCapacity,
          maxBytes: 7500
        });
        check(
          raster.plan.chunkCount > 1 &&
            raster.plan.chunkSize > 64 &&
            sourceCapacity % raster.plan.chunkSize !== 0,
          "Partial final chunk fixture must cross scan tiles"
        );
        await verifyBins();
        await run({ sourceCount: 0 });
        await run({ sourceCount: sourceCapacity, noDirty: true });
        check(
          [...(await inspectStorage(raster.draws))].every((word) => word === 0),
          "Empty frame replayed stale bundle draw arguments"
        );
        await run({ sourceCount: sourceCapacity, mixedBins: true });
        await run({ sourceCount: sourceCapacity, mixedBins: true, invalid: true });
        check(
          [...(await inspectStorage(raster.draws))].every((word) => word === 0),
          "Invalid frame replayed stale bundle draw arguments"
        );
        await run({ sourceCount: sourceCapacity, mixedBins: true });
        // SW 32-bit atomicMax micro-triangle oracle: two shared-edge micro-triangles (12x12 texels)
        // forming a tilted opaque quad + a closer 6x6 overlapping micro-triangle, verifying:
        // (1) 100% Compute SW routing (sw_incidences > 0, hw_incidences == 0),
        // (2) zero diagonal crack under 24.8 Top-Left fill rule,
        // (3) atomicMax keeps closer reverse-Z depth, and
        // (4) mirror & double-sided winding match CPU reference per texel.
        raster.destroy();
        raster = new VsmGeometryRaster(graphics, {
          ...previous.input,
          workCapacity: 4,
          pageCapacity: 2,
          maxBytes: 2 * 1024 * 1024
        });
        check(raster.swPlan.enabled && raster.swPlan.swPageCapacity === 2, "Expected SW raster enabled for 2 MiB budget");
        {
          // 6 vertices in [0.125, 0.375] world => 16x16 texels in the actual slot layout (<= 32 span & <= 256 area):
          // quad (0,2,1) & (1,2,3) at z = 0.4..0.2 (reverse-Z 0.6..0.8), plus closer tri (4,5,?) -> use 7 verts?
          // Keep 6 vertices in existing 32-word V5 block:
          // v0=(0.125, 0.125, 0.4), v1=(0.375, 0.125, 0.3), v2=(0.125, 0.375, 0.3), v3=(0.375, 0.375, 0.2)
          // Two shared-edge CW-in-Y-down front-facing triangles: (0, 2, 1) and (1, 2, 3) -> full 16x16 square!
          // Plus v4=(0.1875, 0.1875, 0.1), v5=(0.3125, 0.1875, 0.1), v6? Use (0, 2, 1), (1, 2, 3), and closer (4, 2, 5) -> 6 verts!
          const swVerts = [
            [0.125, 0.125, 0.4],
            [0.375, 0.125, 0.3],
            [0.125, 0.375, 0.3],
            [0.375, 0.375, 0.2],
            [0.1875, 0.1875, 0.1],
            [0.3125, 0.1875, 0.1]
          ].map((v) => v.map((val) => Math.round(val * 2 ** -positionStep) * 2 ** positionStep));
          const swTris = [
            [0, 2, 1],
            [1, 2, 3],
            [4, 2, 5]
          ];
          const writeSwCluster = (flipWinding) => {
            const grid = swVerts.map((v) => v.map((val) => Math.round(val * 2 ** -positionStep)));
            const origin = [0, 1, 2].map((axis) => Math.min(...grid.map((v) => v[axis])));
            grid.forEach((v, idx) => {
              payloadWords[idx * 2] = ((v[0] - origin[0]) | ((v[1] - origin[1]) << 16)) >>> 0;
              payloadWords[idx * 2 + 1] = (v[2] - origin[2]) >>> 0;
            });
            origin.forEach((val, axis) => { residentWords[RASTER_SLOT1 + 4 + axis] = val >>> 0; });
            residentWords[RASTER_SLOT1 + 7] = posScaleBits;
            residentWords[RASTER_SLOT1 + 2] = 24;
            residentWords[RASTER_SLOT1 + 3] = packHotRasterCountsFormatFlags(6, 3, 11, RESIDENT_AOS_STRIDE_8B, 0, false);
            residentFloats.set([0.125, 0.125, 0.1], CULL_SLOT1);
            residentFloats.set([0.375, 0.375, 0.4], CULL_SLOT1 + 4);
            writeTris(swTris.map(([i0, i1, i2]) => [i0, flipWinding ? i2 : i1, flipWinding ? i1 : i2]));
          };
          const evalSwCpu = (x, y, mirror, backface, doubleSided) => {
            let best = 0;
            const pxq = x * 256 + 128;
            const pyq = y * 256 + 128;
            const px = x + 0.5;
            const py = y + 0.5;
            for (const [i0, i1, i2] of swTris) {
              if (backface && !doubleSided) continue;
              const j1 = mirror ? i2 : i1;
              const j2 = mirror ? i1 : i2;
              const mapPt = (v) => [((mirror ? 1 - v[0] : v[0]) * pageSize + border), v[1] * pageSize + border, v[2]];
              let p0 = mapPt(swVerts[i0]);
              let p1 = mapPt(swVerts[j1]);
              let p2 = mapPt(swVerts[j2]);
              let det = (p1[0] - p0[0]) * (p2[1] - p0[1]) - (p1[1] - p0[1]) * (p2[0] - p0[0]);
              if (det >= 0) {
                if (!doubleSided || det === 0) continue;
                const tmp = p1; p1 = p2; p2 = tmp;
                det = -det;
              }
              const q0 = [Math.round(p0[0] * 256), Math.round(p0[1] * 256)];
              const q1 = [Math.round(p1[0] * 256), Math.round(p1[1] * 256)];
              const q2 = [Math.round(p2[0] * 256), Math.round(p2[1] * 256)];
              const edge = (qa, qb) => {
                const dx = qb[0] - qa[0], dy = qb[1] - qa[1];
                const topLeft = dy > 0 || (dy === 0 && dx < 0);
                return (pxq - qa[0]) * dy - (pyq - qa[1]) * dx + (topLeft ? 0 : -1);
              };
              if (edge(q1, q2) >= 0 && edge(q2, q0) >= 0 && edge(q0, q1) >= 0) {
                const u1x = p1[0] - p0[0], u1y = p1[1] - p0[1];
                const u2x = p2[0] - p0[0], u2y = p2[1] - p0[1];
                const apx = px - p0[0], apy = py - p0[1];
                const u = (apx * u2y - apy * u2x) / det;
                const v = (u1x * apy - u1y * apx) / det;
                const w = 1 - u - v;
                const lz = p0[2] * w + p1[2] * u + p2[2] * v;
                const rz = 1.0 - lz;
                if (rz > best) best = rz;
              }
            }
            return best;
          };
          const runSwCase = async ({ mirror = false, backface = false, doubleSided = false, fusedClear = true }) => {
            writeSwCluster(backface);
            const base = 0;
            frameInstance.set([mirror ? -1 : 1, 0, 0, mirror ? 1 : 0, 0, 1, 0, 0, 0, 0, 1, 0], base);
            instanceWords[base + GPU_FRAME_INSTANCE_OFFSETS.materialAndBin / 4] = 0; // opaque raster_class 0
            instanceWords[base + GPU_FRAME_INSTANCE_OFFSETS.flags / 4] =
              3 |
              (doubleSided ? GPU_INSTANCE_FLAGS.DoubleSided : 0) |
              (mirror ? GPU_INSTANCE_FLAGS.MirrorHandedness : 0);
            instanceWords[base + GPU_FRAME_INSTANCE_OFFSETS.generation / 4] = 7;
            frameInstance[base + GPU_FRAME_INSTANCE_OFFSETS.conservativeScale / 4] = 1;
            workWords.set([1, 0, 7], 0);
            workWords.set([0, 1], VIEW_GEOMETRY_CONTROL_BYTES / 4);
            allocWords[0] = allocWords[1] = 2;
            device.queue.writeBuffer(allocation, 0, allocWords);
            device.queue.writeBuffer(resident, 0, residentWords);
            device.queue.writeBuffer(work, 0, workWords);
            device.queue.writeBuffer(bank, 0, payloadWords);
            device.queue.writeBuffer(instances, 0, frameInstance);
            const initEnc = device.createCommandEncoder();
            initEnc.beginRenderPass({
              colorAttachments: [],
              depthStencilAttachment: {
                view: atlas.createView(),
                depthClearValue: 0.125,
                depthLoadOp: "clear",
                depthStoreOp: "store"
              }
            }).end();
            device.queue.submit([initEnc.finish()]);
            const cmd = GPUCommandContext.create(graphics, "Renderer/visibility-frame");
            bounds.encode(cmd, identity, allocation);
            raster.encode(
              cmd,
              camera,
              () => begin(cmd, false),
              (pass, indirect) => {
                pass.setPipeline(clearPipeline);
                pass.setBindGroup(0, clearGroup);
                pass.drawIndirect(indirect, raster.plan.chunkCount * 48);
              },
              true,
              undefined,
              fusedClear
            );
            cmd.finish();
            await cmd.gpuDone;
            const st = new Uint32Array(await read(status));
            check(st[0] === 0, `SW micro-tri raster failed: ${[...st.slice(0, 20)]}`);
            const expectedSw = backface && !doubleSided ? 0 : 3;
            check(
              st[18] === expectedSw && st[19] === 0,
              `Expected sw_incidences=${expectedSw}, hw_incidences=0, got sw=${st[18]} hw=${st[19]}`
            );
            const staging = make(readbackRowBytes * extent, GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ);
            const enc = device.createCommandEncoder();
            enc.copyTextureToBuffer(
              { texture: atlas, aspect: "depth-only" },
              { buffer: staging, bytesPerRow: readbackRowBytes },
              [extent, extent]
            );
            device.queue.submit([enc.finish()]);
            await staging.mapAsync(GPUMapMode.READ);
            const depths = new Float32Array(staging.getMappedRange());
            let coveredChecked = 0;
            for (let y = 0; y < extent; y++) {
              for (let x = 0; x < extent; x++) {
                const slot = x < pitch && y < pitch ? 0 : x >= 3 * pitch && y < pitch ? 3 : -1;
                const actual = depths[y * readbackRowWords + x];
                if (slot < 0) {
                  check(actual === 0.125, `SW touched untouched atlas slot at ${x},${y}: ${actual}`);
                  continue;
                }
                if (slot === 3) {
                  check(actual === 0, `SW leaked into non-overlapping page 3 at ${x},${y}: ${actual}`);
                  continue;
                }
                const expected = evalSwCpu(x, y, mirror, backface, doubleSided);
                if (expected > 0) {
                  coveredChecked++;
                  check(
                    Math.abs(actual - expected) <= 2 ** -19,
                    `SW depth mismatch (${JSON.stringify({ mirror, backface, doubleSided })}) at ${x},${y}: actual=${actual} expected=${expected}`
                  );
                } else {
                  check(
                    actual === 0,
                    `SW unexpected fill (${JSON.stringify({ mirror, backface, doubleSided })}) at ${x},${y}: actual=${actual}`
                  );
                }
              }
            }
            staging.unmap();
            if (!(backface && !doubleSided)) {
              check(coveredChecked >= 240, `Expected full 16x16 shared-edge quad coverage without cracks, got ${coveredChecked}`);
            }
          };
          await runSwCase({ fusedClear: true });
          await runSwCase({ fusedClear: false });
          await runSwCase({ mirror: true, fusedClear: true });
          await runSwCase({ backface: true, doubleSided: false, fusedClear: true });
          await runSwCase({ backface: true, doubleSided: true, fusedClear: true });
        }
        let swMicroBench;
        if (query) {
          // Real-GPU end-to-end (Compute 205 + Compute 206 + Render 199) timing on
          // 2,048 opaque meshlets x 128 micro-triangles = 262,144 triangles across 16 dirty pages.
          const benchPages = 16;
          const benchMeshlets = 2048;
          const benchQuery = device.createQuerySet({ type: "timestamp", count: 8 });
          const benchTsBuf = make(64, GPUBufferUsage.QUERY_RESOLVE | GPUBufferUsage.COPY_SRC);
          const benchAllocWords = new Uint32Array(4 + benchPages * 8);
          benchAllocWords.set([benchPages, benchPages, 0, 7]);
          for (let p = 0; p < benchPages; p++) {
            const sx = p % 4;
            const sy = Math.floor(p / 4);
            benchAllocWords.set(
              [p, p, 0x3f800000, 7, 11, (sx * pitch + border) | ((sy * pitch + border) << 16), sx, sy],
              4 + p * 8
            );
          }
          const benchAlloc = make(benchAllocWords.byteLength, storage, benchAllocWords);
          // Build an 81-vertex (9x9 grid), 128-triangle cluster in V5 format (mask 11: xy u16, normal, uv0, z u16)
          // 81 verts: xy 324B, norm 324B, uv0 324B, z 162B -> pad to 1152B, tris 384B -> total 1536B (384 u32)
          const buildGridCluster = (meshletWorldSize) => {
            const words = new Uint32Array(384);
            const dv = new DataView(words.buffer);
            const bytes = new Uint8Array(words.buffer);
            const step = -12;
            const scale = 2 ** -step;
            const coords = [];
            for (let gy = 0; gy <= 8; gy++) {
              for (let gx = 0; gx <= 8; gx++) {
                coords.push([
                  Math.round((gx / 8) * meshletWorldSize * scale),
                  Math.round((gy / 8) * meshletWorldSize * scale),
                  Math.round((0.2 + 0.05 * ((gx + gy) / 16)) * scale)
                ]);
              }
            }
            for (let i = 0; i < 81; i++) {
              dv.setUint16(i * 4, coords[i][0], true);
              dv.setUint16(i * 4 + 2, coords[i][1], true);
              dv.setUint16(972 + i * 2, coords[i][2], true);
            }
            let tOff = 1152;
            for (let gy = 0; gy < 8; gy++) {
              for (let gx = 0; gx < 8; gx++) {
                const v0 = gy * 9 + gx;
                const v1 = v0 + 1;
                const v2 = v0 + 9;
                const v3 = v2 + 1;
                // CW in Y-down light space (det < 0 => front-facing)
                bytes[tOff++] = v0; bytes[tOff++] = v2; bytes[tOff++] = v1;
                bytes[tOff++] = v1; bytes[tOff++] = v2; bytes[tOff++] = v3;
              }
            }
            const res = new Uint32Array(RESIDENT_CLUSTER_WORDS * 2);
            res[0] = 2;
            res.set([0, 0, 1152, 81 | (128 << 8), 11], RESIDENT_CLUSTER_WORDS);
            const rf = new Float32Array(res.buffer);
            rf.set([0, 0, 0.2, meshletWorldSize, meshletWorldSize, 0.25], RESIDENT_CLUSTER_WORDS + 12);
            res[RESIDENT_CLUSTER_WORDS + 20] = 0;
            res[RESIDENT_CLUSTER_WORDS + 21] = 0;
            res[RESIDENT_CLUSTER_WORDS + 22] = 0;
            res[RESIDENT_CLUSTER_WORDS + 23] = step >>> 0;
            return { words, res };
          };
          const benchInstFloats = new Float32Array((benchMeshlets * GPU_FRAME_INSTANCE_STRIDE) / 4);
          const benchInstWords = new Uint32Array(benchInstFloats.buffer);
          const benchWorkWords = new Uint32Array(VIEW_GEOMETRY_CONTROL_BYTES / 4 + benchMeshlets * 2);
          benchWorkWords.set([benchMeshlets, 0, 7], 0);
          for (let i = 0; i < benchMeshlets; i++) {
            const p = i % benchPages;
            const sx = p % 4;
            const sy = Math.floor(p / 4);
            const sub = Math.floor(i / benchPages);
            const tx = sx + 0.05 + ((sub % 8) / 8) * 0.7;
            const ty = sy + 0.05 + ((Math.floor(sub / 8) % 8) / 8) * 0.7;
            const tz = (Math.floor(sub / 64) % 4) * 0.05;
            const base = (i * GPU_FRAME_INSTANCE_STRIDE) / 4;
            benchInstWords[base + 1] = 0;
            benchInstWords[base + 2] = 3;
            benchInstFloats.set([1, 0, 0, tx, 0, 1, 0, ty, 0, 0, 1, tz], base + 16);
            benchInstFloats.set([1, 0, 0, 1], base + GPU_FRAME_INSTANCE_OFFSETS.normalX / 4);
            benchInstFloats.set([0, 1, 0], base + GPU_FRAME_INSTANCE_OFFSETS.normalY / 4);
            benchInstFloats.set([0, 0, 1, 0], base + GPU_FRAME_INSTANCE_OFFSETS.normalZ / 4);
            benchInstWords[base + GPU_FRAME_INSTANCE_OFFSETS.generation / 4] = 7;
            benchWorkWords.set([i, 1], VIEW_GEOMETRY_CONTROL_BYTES / 4 + i * 2);
          }
          const benchInstBuf = make(benchInstFloats.byteLength, storage, benchInstFloats);
          const benchWorkBuf = make(benchWorkWords.byteLength, storage, benchWorkWords);
          const benchBankBuf = make(384 * 4, storage);
          const benchResBuf = make(RESIDENT_CLUSTER_WORDS * 2 * 4, storage);
          const benchBounds = new ShadowMeshletBounds(device, {
            refs: benchWorkBuf,
            instances: benchInstBuf,
            resident: benchResBuf,
            capacity: { refs: benchMeshlets }
          });
          await benchBounds.preparePipelines();
          await prepareVsmGeometryProfile(graphics, publication, benchPages);
          const benchRaster = new VsmGeometryRaster(graphics, {
            geometry: {
              completion: benchWorkBuf,
              instances: benchInstBuf,
              residentClusters: benchResBuf,
              banks: [benchBankBuf, benchBankBuf, benchBankBuf, benchBankBuf]
            },
            publication,
            constants,
            allocation: benchAlloc,
            bounds: benchBounds.records,
            status,
            workCapacity: benchMeshlets,
            pageCapacity: benchPages,
            maxBytes: 48 * 1024 * 1024
          });
          swMicroBench = [];
          try {
            for (const [label, triTexels] of [
              ["subpixel_0.5px", 0.5],
              ["micro_2px", 2.0],
              ["small_4px", 4.0]
            ]) {
              const { words: gw, res: gr } = buildGridCluster((triTexels * 8) / 64);
              device.queue.writeBuffer(benchBankBuf, 0, gw);
              device.queue.writeBuffer(benchResBuf, 0, gr);
              const samples = [];
              for (let iter = 0; iter < 16; iter++) {
                const cmd = GPUCommandContext.create(graphics, "Renderer/visibility-frame");
                benchBounds.encode(cmd, identity, benchAlloc);
                // Instrument every compute and render pass inside benchRaster.encode with hardware timestamps
                let slotIdx = 0;
                const origCompute = cmd.gpu_encoder.beginComputePass.bind(cmd.gpu_encoder);
                cmd.gpu_encoder.beginComputePass = (desc) => {
                  const idx = slotIdx;
                  slotIdx += 2;
                  return origCompute({
                    ...desc,
                    timestampWrites: { querySet: benchQuery, beginningOfPassWriteIndex: idx, endOfPassWriteIndex: idx + 1 }
                  });
                };
                benchRaster.encode(
                  cmd,
                  camera,
                  () => {
                    const idx = slotIdx;
                    slotIdx += 2;
                    return cmd.gpu_encoder.beginRenderPass({
                      colorAttachments: [],
                      timestampWrites: { querySet: benchQuery, beginningOfPassWriteIndex: idx, endOfPassWriteIndex: idx + 1 },
                      depthStencilAttachment: { view: atlas.createView(), depthLoadOp: "load", depthStoreOp: "store" }
                    });
                  },
                  (pass, indirect) => {
                    pass.setPipeline(clearPipeline);
                    pass.setBindGroup(0, clearGroup);
                    pass.drawIndirect(indirect, benchRaster.plan.chunkCount * 48);
                  },
                  true,
                  undefined,
                  true
                );
                cmd.gpu_encoder.beginComputePass = origCompute;
                cmd.gpu_encoder.resolveQuerySet(benchQuery, 0, 6, benchTsBuf, 0);
                cmd.finish();
                await cmd.gpuDone;
                if (iter >= 4) {
                  const t = new BigUint64Array(await read(benchTsBuf));
                  const c0 = Number(t[1] - t[0]) / 1e6;
                  const c1 = Number(t[3] - t[2]) / 1e6;
                  const r0 = Number(t[5] - t[4]) / 1e6;
                  samples.push({ c0, c1, r0, total: c0 + c1 + r0 });
                }
              }
              const st = new Uint32Array(await read(status));
              const med = (arr) => {
                const s = [...arr].sort((a, b) => a - b);
                return Number(s[Math.floor(s.length / 2)].toFixed(4));
              };
              swMicroBench.push({
                label,
                swEnabled: benchRaster.swPlan.enabled,
                swIncidences: st[18],
                hwIncidences: st[19],
                computeInitMs: med(samples.map((s) => s.c0)),
                computeStreamSwMs: med(samples.map((s) => s.c1)),
                renderPassMs: med(samples.map((s) => s.r0)),
                totalGpuMs: med(samples.map((s) => s.total))
              });
            }
          } finally {
            benchRaster.destroy();
            benchBounds.destroy();
            benchQuery.destroy();
          }
        }
        results.push({
          clipDistances: device.features.has("clip-distances"),
          chunkCount,
          scratchBytes,
          opaqueMaskMirrorGutterLargeTriangle: true,
          swAtomicMaxMicroTriangles: true,
          ...(swMicroBench ? { swMicroBench } : {}),
          residentSource: true,
          coverageGradients: true,
          sharedScratchRetirement: true,
          multiSourcePageRanges: true,
          sixBinStableScan131Sources: true,
          partialFinalChunk: true,
          emptyFrameBundleRetry: true,
          abortRetry: true,
          multipleRefWindows: true,
          sourcePageFalseCandidatesRejected: true,
          invalidSource: true,
          ...(query ? { fixedRaster } : {})
        });
      } finally {
        raster.destroy();
        bounds.destroy();
        query?.destroy();
        resources.forEach((r) => r.destroy());
        graphics.destroy();
        await device.queue.onSubmittedWorkDone();
        check(graphics.resource_accounting.snapshot().totalBytes === 0, "Resident raster retained accounted resources after destruction");
      }
    }
  } finally {
    baseline.destroy();
  }
  return results;
}

export const runVsmRasterTimingGpu = (device) => runVsmGeometryFixture(device, true);
