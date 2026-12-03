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
import { RESIDENT_CLUSTER_WORDS } from "../../.test-dist/gpu/ResidentClusterAbi.js";
import { VIEW_GEOMETRY_CONTROL_BYTES } from "../../.test-dist/gpu/ViewGeometryAbi.js";
import { AppearanceGraphBuilder } from "../../.test-dist/material/AppearanceGraph.js";
import { compileAppearanceGraph } from "../../.test-dist/material/AppearanceGraphCompiler.js";
import { lowerNativeMaterial } from "../../.test-dist/shaders/native/native_material.js";
import {
  VSM_PROJECTION_CONSTANT_BYTES,
  VSM_DIMENSIONS_WORD,
  VSM_CONTROL_WORD,
  VSM_DEPTH_RANGE_BYTE_OFFSET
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
      const extent = 288,
        pitch = 72;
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
      words.set([64, 64, 4, extent], VSM_DIMENSIONS_WORD);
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
        0, 0, 0x3f800000, 7, 11, 4 | (4 << 16), 0, 0,
        2, 3, 0x3f800000, 7, 11, (3 * pitch + 4) | (4 << 16), 2, 0
      ]);
      const allocation = make(allocWords.byteLength, storage, allocWords),
        status = make(256, storage);
      const cameraWords = new Float32Array(64);
      cameraWords.set(identity, 32);
      cameraWords.set([0, 0, 2], 60);
      const camera = make(256, GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_SRC, cameraWords);
      // Geometry ABI V5 positions: integer origin + u16 offsets at step 2^-8;
      // the independent reference uses the same exactly representable values.
      const positionStep = -8;
      const positions = [
        [-2.13, -1.91, 0.25],
        [5.27, -2.07, 0.25],
        [-2.09, 5.31, 0.25]
      ].map((vertex) => vertex.map((value) => Math.round(value * 2 ** -positionStep) * 2 ** positionStep));
      const residentWords = new Uint32Array(RESIDENT_CLUSTER_WORDS * 2);
      residentWords[0] = 2;
      residentWords.set([0, 0, 120, 6 | (1 << 8), 11], RESIDENT_CLUSTER_WORDS);
      const residentFloats = new Float32Array(residentWords.buffer);
      residentFloats.set([-2.13, -2.07, 0.25, 5.27, 5.31, 0.25], RESIDENT_CLUSTER_WORDS + 12);
      const resident = make(residentWords.byteLength, storage, residentWords);
      // V5 block (6 vertices, mask 11): u16 xy @0, oct normal @24, uv0 @48, u16 z @72.
      const payloadWords = new Uint32Array(32);
      const payloadView = new DataView(payloadWords.buffer);
      payloadWords.set([0, 0x00003c00, 0x3c000000, 0, 0x00003c00, 0x3c000000], 12);
      const payloadBytes = new Uint8Array(payloadWords.buffer);
      const writePositionsV5 = (shiftX) => {
        const grid = Array.from({ length: 6 }, (_, vertex) => positions[vertex % 3].map((value, axis) =>
          Math.round((value + (axis === 0 && vertex >= 3 ? shiftX : 0)) * 2 ** -positionStep)));
        const origin = [0, 1, 2].map((axis) => Math.min(...grid.map((vertex) => vertex[axis])));
        grid.forEach((vertex, index) => {
          const offset = vertex.map((value, axis) => value - origin[axis]);
          check(offset.every((value) => value >= 0 && value <= 0xffff), "V5 fixture offsets exceed u16");
          payloadView.setUint16(index * 4, offset[0], true);
          payloadView.setUint16(index * 4 + 2, offset[1], true);
          payloadView.setUint16(72 + index * 2, offset[2], true);
        });
        origin.forEach((value, axis) => { residentWords[RESIDENT_CLUSTER_WORDS + 20 + axis] = value >>> 0; });
        residentWords[RESIDENT_CLUSTER_WORDS + 23] = positionStep >>> 0;
      };
      writePositionsV5(0);
      payloadBytes.set([0, 2, 1, 3, 5, 4], 120);
      const bank = make(payloadWords.byteLength, storage, payloadWords);
      const banks = [bank, bank, bank, bank];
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
          instanceWords[base + 1] = slot % 3;
          instanceWords[base + 2] = 3 | (mask ? 8 : 0) | (mixedBins && slot % 2 ? 16 : 0);
          frameInstance.set([mirror ? -1 : 1, 0, 0, (mirror ? 1 : 0) + (offpage ? 100 : 0),
            0, 1, 0, 0, 0, 0, 1, 0], base + 16);
          frameInstance.set([1, 0, 0, mirror ? -1 : 1], base + GPU_FRAME_INSTANCE_OFFSETS.normalX / 4);
          frameInstance.set([0, 1, 0], base + GPU_FRAME_INSTANCE_OFFSETS.normalY / 4);
          frameInstance.set([0, 0, 1, 0], base + GPU_FRAME_INSTANCE_OFFSETS.normalZ / 4);
          instanceWords[base + GPU_FRAME_INSTANCE_OFFSETS.generation / 4] = 7;
        }
        for (let index = 0; index < sourceCount; index++) {
          const slot = mixedBins ? index % 6 : gradient ? 2 : mask ? 1 : 0;
          if (mixedBins) {
            const at = slot * GPU_FRAME_INSTANCE_STRIDE / 4 + 2;
            instanceWords[at] = 3 | (index % 2 ? 16 : 0);
          }
          workWords.set([slot, 1], VIEW_GEOMETRY_CONTROL_BYTES / 4 + index * 2);
        }
        workWords.set([sourceCount, invalid ? 1 : 0, 7], 0);
        allocWords[0] = allocWords[1] = noDirty ? 0 : sparsePages ? sparsePageCount : 2;
        device.queue.writeBuffer(allocation, 0, allocWords);
        // Light view is identity (+Z = travel = -sunDir), so sun-facing CCW
        // triangles have normal -Z ([0, 2, 1]) while +Z ([0, 1, 2]) is backfacing.
        payloadBytes.set(backface ? [0, 1, 2, 3, 4, 5] : [0, 2, 1, 3, 5, 4], 120);
        writePositionsV5(disjoint ? 100 : 0);
        residentWords[RESIDENT_CLUSTER_WORDS + 3] = 6 | (triangles << 8);
        residentFloats[RESIDENT_CLUSTER_WORDS + 15] = disjoint ? 105.27 : 5.27;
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
            check(statistics[12] === statistics[9] * 2, "Disjoint triangle candidate amplification was not counted");
          } else {
            check(statistics[12] === statistics[9], "Coherent source/page support added unexpected candidates");
          }
        }
        if (invalid) check(statistics[0] !== 0, "Invalid Geometry was accepted");
        const staging = make(1280 * extent, GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ),
          encoder = device.createCommandEncoder();
        encoder.copyTextureToBuffer(
          { texture: atlas, aspect: "depth-only" },
          { buffer: staging, bytesPerRow: 1280 },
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
              const lx = (x - slot * pitch + 0.5 - 4) / 64 + (slot === 3 ? 2 : 0),
                ly = (y + 0.5 - 4) / 64;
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
                ? Math.abs(depths[y * 320 + x] - 0.75) <= 2 ** -21
                : depths[y * 320 + x] === expected,
              `Depth ${device.features.has("clip-distances") ? "feature" : "polygon"} ${JSON.stringify({ mask, mirror, backface, offpage, abort })} ${x},${y}: ${depths[y * 320 + x]} != ${expected}`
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
          allocWords.set([1024, 1, 0x3f800000, 7, 9, (pitch + 4) | (4 << 16), 1000, 1000], 4 + page * 8);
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
        results.push({
          clipDistances: device.features.has("clip-distances"),
          chunkCount,
          scratchBytes,
          opaqueMaskMirrorGutterLargeTriangle: true,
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
