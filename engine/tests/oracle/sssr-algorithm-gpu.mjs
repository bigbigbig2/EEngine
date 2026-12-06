import { SssrRuntime } from "../../.test-dist/render/reflections/SssrRuntime.js";
import {
  SCREEN_SPACE_REFLECTIONS_DEFAULT_SETTINGS,
  resolveScreenSpaceReflectionsSettings
} from "../../.test-dist/render/reflections/ScreenSpaceReflectionsSettings.js";
import {
  packSssrReceiver,
  sssrReceiverStride,
  SSSR_COUNT_BYTES,
  SSSR_INDIRECT_ARGS_BYTES,
  SSSR_PREPARE_ARGS_OFFSET
} from "../../.test-dist/render/reflections/SssrAbi.js";
import { encodeFloat16, decodeFloat16 } from "../../.test-dist/core/Float16.js";
import { SSSR_INTERSECT_WGSL } from "../../.test-dist/shaders/sssr/sssr_intersect.js";
import { NATIVE_TEMPORAL_SEED_FORMAT, packTemporalSeedCpu } from "../../.test-dist/gpu/FinalPixelAbi.js";
import { FULLSCREEN_TRIANGLE_VERTEX_WGSL } from "../../.test-dist/shaders/fullscreen_triangle.js";

const check = (condition, message) => {
  if (!condition) throw new Error(message);
};
const M = [0.627404, 0.069097, 0.0163916, 0.329282, 0.91954, 0.0880132, 0.0433136, 0.0113612, 0.895595];
const multiply = (rgb) => [0, 1, 2].map((r) => M[r] * rgb[0] + M[r + 3] * rgb[1] + M[r + 6] * rgb[2]);
const I = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
const settings = resolveScreenSpaceReflectionsSettings(SCREEN_SPACE_REFLECTIONS_DEFAULT_SETTINGS, {
  enabled: true
});

export async function runSssrAlgorithmGpuOracle(device) {
  const errors = [];
  device.addEventListener("uncapturederror", (event) => errors.push(event.error.message));
  const runtime = await SssrRuntime.create(device);
  const results = [];
  const resources = [];
  const buffer = (name, size, usage, data) => {
    const value = device.createBuffer({ label: name, size, usage });
    resources.push(value);
    if (data) device.queue.writeBuffer(value, 0, data);
    return value;
  };
  const texture = (name, width, height, format, data, channels = 4) => {
    const value = device.createTexture({
      label: name,
      size: [width, height],
      format,
      usage:
        GPUTextureUsage.TEXTURE_BINDING |
        GPUTextureUsage.COPY_DST |
        GPUTextureUsage.COPY_SRC |
        (format === "depth32float" ? GPUTextureUsage.RENDER_ATTACHMENT : 0)
    });
    resources.push(value);
    if (data)
      device.queue.writeTexture(
        { texture: value },
        data,
        { bytesPerRow: width * channels * data.BYTES_PER_ELEMENT },
        [width, height]
      );
    return value;
  };
  const readbacks = [];
  const observeTexture = (encoder, tex, name, mip = 0) => {
    const width = Math.max(1, tex.width >> mip),
      height = Math.max(1, tex.height >> mip);
    const bpp = tex.format === "rgba16float" ? 8 : ["r16float", "rg8unorm"].includes(tex.format) ? 2 : 4;
    const pitch = Math.ceil((width * bpp) / 256) * 256;
    const read = buffer(name, pitch * height, GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ);
    encoder.copyTextureToBuffer({ texture: tex, mipLevel: mip }, { buffer: read, bytesPerRow: pitch }, [
      width,
      height
    ]);
    const item = { name, buffer: read, width, height, bpp, pitch, format: tex.format };
    readbacks.push(item);
    return item;
  };
  const observeBuffer = (encoder, source, size, name) => {
    const read = buffer(name, size, GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ);
    encoder.copyBufferToBuffer(source, 0, read, 0, size);
    const item = { name, buffer: read, size };
    readbacks.push(item);
    return item;
  };
  const decode = async (item) => {
    await item.buffer.mapAsync(GPUMapMode.READ);
    const copy = item.buffer.getMappedRange().slice(0);
    item.buffer.unmap();
    if (item.size) return new Uint32Array(copy);
    const values = [];
    const view = new DataView(copy);
    const half = item.format.endsWith("16float");
    for (let y = 0; y < item.height; y++) {
      for (let x = 0; x < item.width * item.bpp; x += item.format === "rg8unorm" ? 1 : half ? 2 : 4) {
        values.push(
          item.format === "rg8unorm"
            ? view.getUint8(y * item.pitch + x) / 255
            : half
              ? decodeFloat16(view.getUint16(y * item.pitch + x, true))
              : view.getFloat32(y * item.pitch + x, true)
        );
      }
    }
    return values;
  };
  const depthPipeline = await device.createRenderPipelineAsync({
    layout: "auto",
    vertex: {
      module: device.createShaderModule({ code: FULLSCREEN_TRIANGLE_VERTEX_WGSL }),
      entryPoint: "main"
    },
    fragment: {
      module: device.createShaderModule({
        code: `@group(0) @binding(0) var source: texture_2d<f32>;
      @fragment fn main(@builtin(position) position: vec4f) -> @builtin(frag_depth) f32 { return textureLoad(source, vec2i(position.xy), 0).x; }`
      }),
      entryPoint: "main",
      targets: []
    },
    depthStencil: { format: "depth32float", depthWriteEnabled: true, depthCompare: "always" }
  });
  const makeFixture = (width, height, exposure = 1, bothLobes = true, variation = false) => {
    const pixels = width * height;
    const packet = new Uint32Array(pixels * (sssrReceiverStride(2) / 4));
    const env = [2, 1, 0.5];
    const response = [0.25, 0.2, 0.1, bothLobes ? 0.04 : 0];
    const baseline709 = env.map((v, c) => v * (response[c] + response[3]) * exposure);
    const baseline = multiply(baseline709);
    for (let i = 0; i < pixels; i++) {
      const x = i % width,
        y = Math.floor(i / width);
      const nx = variation ? Math.sin(x * 0.5) * 0.2 : 0;
      const ny = variation ? Math.cos(y * 0.4) * 0.1 : 0;
      const selected = !variation || (x < 12 && i % 11 !== 0);
      packSssrReceiver(
        [
          nx,
          ny,
          Math.sqrt(1 - nx * nx - ny * ny),
          selected ? 0.04 : 0.6,
          nx * 0.7,
          0.2,
          Math.sqrt(0.96 - nx * nx * 0.49),
          selected ? 0.09 : 0.6,
          ...(selected ? response : [0, 0, 0, 0]),
          ...(selected ? baseline : [0, 0, 0]),
          selected ? (bothLobes ? 7 : 3) : 1
        ],
        packet,
        i
      );
    }
    const halfPixels = (rgb) => {
      const values = new Uint16Array(pixels * 4);
      for (let i = 0; i < pixels; i++) values.set([...rgb.map(encodeFloat16), encodeFloat16(1)], i * 4);
      return values;
    };
    const seedData = new Uint32Array(pixels * 2);
    const responseData = new Uint8Array(pixels * 4);
    const identityData = new Uint32Array(pixels * 4);
    for (let i = 0; i < pixels; i++) {
      seedData.set(packTemporalSeedCpu(0, 0, 2), i * 2);
      responseData.set([0, 255, 0, 0], i * 4);
      identityData.set([1, 2, 3, 4], i * 4);
    }
    // RH orthographic reverse-Z: view z=-2 -> depth 0.5. The inverse and
    // projection are a true pair, including the source +Y-down UV mapping.
    const projection = I.slice();
    projection[10] = 0.25;
    projection[14] = 1;
    const inverseProjection = I.slice();
    inverseProjection[10] = 4;
    inverseProjection[14] = -4;
    const input = {
      lobeCount: 2,
      width,
      height,
      receivers: buffer(
        "oracle/receiver",
        packet.byteLength,
        GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
        packet
      ),
      depth: texture("oracle/final reverse depth", width, height, "depth32float"),
      opaqueRadiance: texture(
        "oracle/pre SSR opaque",
        width,
        height,
        "rgba16float",
        halfPixels(multiply([4 * exposure, 2 * exposure, exposure]))
      ),
      environment: texture(
        "oracle/native oct environment",
        variation ? 8 : 1,
        variation ? 8 : 1,
        "rgba16float",
        variation
          ? new Uint16Array(
              Array.from({ length: 64 }, (_, i) =>
                [
                  0.25 + (i % 8) * 0.3,
                  0.3 + Math.floor(i / 8) * 0.2,
                  0.2 + ((i % 8) ^ Math.floor(i / 8)) * 0.1,
                  1
                ].map(encodeFloat16)
              ).flat()
            )
          : new Uint16Array([...env.map(encodeFloat16), encodeFloat16(1)])
      ),
      seed: texture("oracle/current Seed", width, height, NATIVE_TEMPORAL_SEED_FORMAT, seedData, 2),
      response: texture("oracle/current response", width, height, "rgba8unorm", responseData),
      identity: texture("oracle/full current identity", width, height, "rgba32uint", identityData),
      previousIdentity: texture("oracle/full previous identity", width, height, "rgba32uint", identityData),
      currentExposure: buffer(
        "oracle/GPU P",
        32,
        GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
        new Float32Array([exposure])
      ),
      previousExposure: buffer(
        "oracle/GPU prior P",
        32,
        GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
        new Float32Array([exposure])
      ),
      camera: {
        projection,
        inverseProjection,
        view: I,
        inverseView: I,
        inverseViewProjection: inverseProjection,
        viewProjection: projection
      },
      settings,
      diagnostic: {
        mode: "hit-confidence",
        lobe: 0,
        buffer: buffer(
          "oracle/real diagnostic consumer",
          pixels * 4,
          GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST
        )
      }
    };
    const depthData = new Float32Array(pixels).fill(0.5);
    const uploadDepth = texture("oracle/independent depth plane", width, height, "r32float", depthData, 1);
    const encoder = device.createCommandEncoder();
    const pass = encoder.beginRenderPass({
      colorAttachments: [],
      depthStencilAttachment: {
        view: input.depth.createView(),
        depthLoadOp: "clear",
        depthStoreOp: "store",
        depthClearValue: 0
      }
    });
    pass.setPipeline(depthPipeline);
    pass.setBindGroup(
      0,
      device.createBindGroup({
        layout: depthPipeline.getBindGroupLayout(0),
        entries: [{ binding: 0, resource: uploadDepth.createView() }]
      })
    );
    pass.draw(3);
    pass.end();
    device.queue.submit([encoder.finish()]);
    return { input, packet, baseline, response, env, exposure };
  };

  const runFrame = async (fixture, reset = false) => {
    check(runtime.prepare({ ...fixture.input, reset }), "admitted fixture");
    const products = runtime.frame;
    const set = runtime.pending.set;
    const write = runtime.pending.write;
    const encoder = device.createCommandEncoder();
    runtime.encode(encoder);
    const signal = observeTexture(encoder, products.base, "base");
    const output = observeTexture(encoder, products.output, "output");
    const stats = observeTexture(encoder, products.baseStatistics, "statistics");
    const counters = observeBuffer(encoder, products.counts, 8, "counts");
    const indirect = observeBuffer(encoder, products.args, SSSR_INDIRECT_ARGS_BYTES, "indirect args");
    const surface = observeBuffer(encoder, set.surfaces[write], products.capacity.workPixels * 24, "surface");
    device.queue.submit([encoder.finish()]);
    runtime.commit(device.queue.onSubmittedWorkDone());
    await device.queue.onSubmittedWorkDone();
    return {
      products,
      signal: await decode(signal),
      output: await decode(output),
      stats: await decode(stats),
      counts: await decode(counters),
      indirect: await decode(indirect),
      surface: await decode(surface)
    };
  };
  const near = (actual, expected, name) =>
    check(
      Math.abs(actual - expected) <= Math.max(0.003, Math.abs(expected) * 0.004),
      `${name}: ${actual} expected ${expected}`
    );
  const runFunctionOracles = async () => {
    const fixture = makeFixture(33, 17);
    fixture.input.settings = resolveScreenSpaceReflectionsSettings(settings, {
      reflectionResolution: "full-rate"
    });
    const depths = new Float32Array(33 * 17);
    for (let y = 0; y < 17; y++)
      for (let x = 0; x < 33; x++) {
        depths[y * 33 + x] = y === 16 ? 0.6 : x === 32 ? 0.7 : x === 16 ? 0.8 : x < 24 ? 0.5 : 0;
      }
    const depthUpload = texture("oracle/thin NPOT volumes", 33, 17, "r32float", depths, 1);
    const init = device.createCommandEncoder();
    const raster = init.beginRenderPass({
      colorAttachments: [],
      depthStencilAttachment: {
        view: fixture.input.depth.createView(),
        depthLoadOp: "clear",
        depthStoreOp: "store",
        depthClearValue: 0
      }
    });
    raster.setPipeline(depthPipeline);
    raster.setBindGroup(
      0,
      device.createBindGroup({
        layout: depthPipeline.getBindGroupLayout(0),
        entries: [{ binding: 0, resource: depthUpload.createView() }]
      })
    );
    raster.draw(3);
    raster.end();
    device.queue.submit([init.finish()]);
    check(runtime.prepare({ ...fixture.input, reset: true }), "function fixture admitted");
    const encoder = device.createCommandEncoder();
    runtime.encode(encoder);
    const products = runtime.frame;
    const queries = [];
    const views = [
      [0, 0, 1],
      [0.3, 0.2, Math.sqrt(0.87)],
      [0.999, 0, Math.sqrt(1 - 0.999 ** 2)]
    ];
    for (const view of views)
      for (const alpha of [0, 0.0016, 0.25, 1]) {
        queries.push([...view, alpha, 0.17, 0.73, 0, 0]);
        queries.push([...view, alpha, 0.81, 0.13, 0, 0]);
      }
    const marchCases = [
      [0.1, 0.3, 0.9, 1, 0.5, 0, -1, 1],
      [0.9, 0.5, 0.95, 1, 0.099, 0, -0.25, 1],
      [0.1, 0.91, 0.9, 1, 0.5, 0.07, -0.6, 1],
      [0.1, 0.5, 0.9, 1, 0.9, 0, -0.01, 1],
      [0.1, 0.5, 0.9, 1, 0.7, 0, 0.5, 1],
      [0.1, 0.3, 0.9, -1, 0.5, 0, -1, 1],
      [0.1, 0.5, 0.5001, 1, 0.9, 0, -0.8, 1],
      [0.05, 0.5, 0.95, 1, 0.9, 0, -0.5, 1]
    ].map((v) => [...new Float32Array(v)]);
    const marchStart = queries.length;
    queries.push(...marchCases);
    queries.push([70000, 0, 0, 0, 0, 0, 0, 2]);
    const endpointStart = queries.length;
    queries.push(
      [1.5, 0.5, 0.5, 0, 0, 0, -2, 3],
      [0.5, 0.5, 0.5, 0, 0, 0, -2, 3],
      [0.5, 0.5, 0.5, 0, 0, 0, -2, 4]
    );
    const queryData = new Float32Array(queries.flat());
    const queryBuffer = buffer(
      "oracle/independent queries",
      queryData.byteLength,
      GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
      queryData
    );
    const resultBuffer = buffer(
      "oracle/function results",
      queries.length * 32,
      GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC
    );
    const limitedResult = buffer(
      "oracle/budget results",
      queries.length * 32,
      GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC
    );
    const hitPacket = fixture.packet.slice();
    for (let p = 0; p < 33 * 17; p++)
      packSssrReceiver([-1, 0, 0, 0.04, -1, 0, 0, 0.09, 0.25, 0.2, 0.1, 0.04, 0, 0, 0, 7], hitPacket, p);
    const hitReceivers = buffer(
      "oracle/front-facing hit normals",
      hitPacket.byteLength,
      GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
      hitPacket
    );
    const shader = device.createShaderModule({
      code: `${SSSR_INTERSECT_WGSL}
struct FunctionQuery { a: vec4f, b: vec4f, }
@group(1) @binding(8) var<storage, read> queries: array<FunctionQuery>;
@group(1) @binding(9) var<storage, read_write> function_results: array<vec4f>;
@compute @workgroup_size(64)
fn function_main(@builtin(global_invocation_id) id: vec3u) {
  if (id.x >= arrayLength(&queries)) { return; }
  let query = queries[id.x];
  if (query.b.w == 0.0) {
    function_results[id.x * 2u] = vec4f(sssr_sample_ggx_vndf(query.a.xyz, query.a.w, query.b.xy), 0.0);
  } else if (query.b.w == 1.0) {
    let hit = sssr_march(query.a.xyz, query.b.xyz);
    function_results[id.x * 2u] = vec4f(hit.position, f32(hit.valid));
    function_results[id.x * 2u + 1u] = vec4f(sssr_validate(hit, query.a.xy, vec3f(query.a.w, 0.0, 0.0)), 0.0, 0.0, 0.0);
  } else if (query.b.w == 2.0) {
    sssr_store_ray(vec2u(0u), vec3f(1.0, 2.0, 3.0), query.a.x, 0.25);
  } else {
    let hit = SssrHit(query.a.xyz, 0u, select(0u, 1u, query.b.w == 3.0));
    function_results[id.x * 2u] = vec4f(sssr_endpoint_length(hit, query.b.xyz),
      sssr_validate(hit, vec2f(0.5), vec3f(0.0, 0.0, 1.0)), 0.0, 0.0);
  }
}`
    });
    const B = GPUShaderStage.COMPUTE;
    const layout = device.createBindGroupLayout({
      entries: [
        { binding: 5, visibility: B, storageTexture: { format: "rgba16float", access: "write-only" } },
        { binding: 6, visibility: B, storageTexture: { format: "r32float", access: "write-only" } },
        { binding: 7, visibility: B, buffer: { type: "storage" } },
        { binding: 8, visibility: B, buffer: { type: "read-only-storage" } },
        { binding: 9, visibility: B, buffer: { type: "storage" } }
      ]
    });
    const pipeline = await device.createComputePipelineAsync({
      layout: device.createPipelineLayout({ bindGroupLayouts: [runtime.commonLayout, layout] }),
      compute: { module: shader, entryPoint: "function_main" }
    });
    const set = runtime.pending.set;
    const diagnostic = fixture.input.diagnostic.buffer;
    const limitedData = runtime.scratch[0].slice(0);
    new Uint32Array(limitedData)[14] = 1;
    const limitedUniform = buffer(
      "oracle/one-step source option",
      limitedData.byteLength,
      GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
      limitedData
    );
    const dispatch = (uniformBuffer, outputBuffer) => {
      const pass = encoder.beginComputePass({ label: "SSSR independent function oracle" });
      pass.setPipeline(pipeline);
      pass.setBindGroup(
        0,
        device.createBindGroup({
          layout: runtime.commonLayout,
          entries: [
            { binding: 0, resource: { buffer: uniformBuffer } },
            { binding: 1, resource: { buffer: hitReceivers } },
            { binding: 2, resource: set.depth.createView() },
            { binding: 3, resource: { buffer: fixture.input.currentExposure, size: 4 } },
            { binding: 4, resource: { buffer: fixture.input.previousExposure, size: 4 } },
            { binding: 5, resource: { buffer: set.surfaces[runtime.pending.write] } },
            { binding: 6, resource: fixture.input.identity.createView() },
            { binding: 7, resource: fixture.input.depth.createView() }
          ]
        })
      );
      pass.setBindGroup(
        1,
        device.createBindGroup({
          layout,
          entries: [
            { binding: 5, resource: set.lobes[0].radiance[runtime.pending.write].createView() },
            { binding: 6, resource: set.rayLength.createView() },
            { binding: 7, resource: { buffer: diagnostic } },
            { binding: 8, resource: { buffer: queryBuffer } },
            { binding: 9, resource: { buffer: outputBuffer } }
          ]
        })
      );
      pass.dispatchWorkgroups(Math.ceil(queries.length / 64));
      pass.end();
    };
    dispatch(set.uniforms[0], resultBuffer);
    dispatch(limitedUniform, limitedResult);
    const resultRead = observeBuffer(encoder, resultBuffer, resultBuffer.size, "function results");
    const limitedRead = observeBuffer(encoder, limitedResult, limitedResult.size, "bounded results");
    const lengthRead = observeTexture(encoder, set.rayLength, "large world distance");
    const pyramidRead = [observeTexture(encoder, fixture.input.depth, "NPOT raw depth"),
      ...Array.from({ length: products.capacity.mipCount - 1 }, (_, mip) =>
        observeTexture(encoder, set.depth, `NPOT${mip + 1}`, mip)
      )];
    device.queue.submit([encoder.finish()]);
    const done = device.queue.onSubmittedWorkDone();
    runtime.commit(done);
    await done;
    const actual = new Float32Array((await decode(resultRead)).buffer);
    const limited = new Float32Array((await decode(limitedRead)).buffer);
    check(
      (await decode(lengthRead))[0] === 70000,
      "ray length must survive beyond half maximum without exposure scaling"
    );
    check(
      actual[endpointStart * 8] === 2 && actual[endpointStart * 8 + 1] === 0,
      "finite out-of-screen endpoint retains length without authorizing a screen hit"
    );
    check(actual[(endpointStart + 1) * 8] === 0, "valid zero endpoint is represented exactly");
    check(actual[(endpointStart + 2) * 8] === -1, "invalid traversal has a distinct negative endpoint");
    let sourceDepth = [...depths],
      width = 33,
      height = 17;
    for (let mip = 0; mip < pyramidRead.length; mip++) {
      const image = await decode(pyramidRead[mip]);
      check(
        image.every((v, i) => v === sourceDepth[i]),
        `NPOT conservative rectangle maximum mip${mip}`
      );
      const w = Math.max(1, width >> 1),
        h = Math.max(1, height >> 1),
        next = [];
      for (let y = 0; y < h; y++)
        for (let x = 0; x < w; x++) {
          let maximum = 0;
          // Independent overlap predicate, no copy of GPU first/end indexing.
          for (let py = 0; py < height; py++)
            for (let px = 0; px < width; px++) {
              if (
                (px + 1) * w > x * width &&
                px * w < (x + 1) * width &&
                (py + 1) * h > y * height &&
                py * h < (y + 1) * height
              )
                maximum = Math.max(maximum, sourceDepth[py * width + px]);
            }
          next.push(maximum);
        }
      sourceDepth = next;
      width = w;
      height = h;
    }
    const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
    const norm = (a) => {
      const n = Math.hypot(...a);
      return a.map((v) => v / n);
    };
    let vndfError = 0;
    for (let i = 0; i < marchStart; i++) {
      const q = [...queryData.subarray(i * 8, i * 8 + 8)],
        alpha = q[3];
      const v = norm([q[0] * alpha, q[1] * alpha, q[2]]);
      const t1 = v[0] ** 2 + v[1] ** 2 > 0 ? norm([-v[1], v[0], 0]) : [1, 0, 0];
      const t2 = cross(v, t1),
        radius = Math.sqrt(q[4]),
        angle = 2 * Math.PI * q[5];
      const a = radius * Math.cos(angle),
        blend = (1 + v[2]) / 2;
      const b = (1 - blend) * Math.sqrt(1 - a * a) + blend * radius * Math.sin(angle);
      const z = Math.sqrt(Math.max(0, 1 - a * a - b * b));
      const n = [0, 1, 2].map((c) => t1[c] * a + t2[c] * b + v[c] * z);
      const expected = norm([n[0] * alpha, n[1] * alpha, Math.max(0, n[2])]);
      for (let c = 0; c < 3; c++) vndfError = Math.max(vndfError, Math.abs(actual[i * 8 + c] - expected[c]));
    }
    check(vndfError < 32 * 2 ** -23, `Heitz VNDF FP32 error ${vndfError}`);
    const slab = (origin, direction, low, high) => {
      if (direction === 0)
        return origin >= low && origin <= high ? [-Infinity, Infinity] : [Infinity, -Infinity];
      const a = (low - origin) / direction,
        b = (high - origin) / direction;
      return [Math.min(a, b), Math.max(a, b)];
    };
    const brute = (q) => {
      const [ox, oy, oz, , dx, dy, dz] = q;
      const tX = dx
        ? ((Math.floor(ox * 33) + (dx > 0 ? 1 : 0)) / 33 + (dx > 0 ? 0.005 : -0.005) / 33 - ox) / dx
        : Infinity;
      const tY = dy
        ? ((Math.floor(oy * 17) + (dy > 0 ? 1 : 0)) / 17 + (dy > 0 ? 0.005 : -0.005) / 17 - oy) / dy
        : Infinity;
      let best = Infinity;
      for (let y = 0; y < 17; y++)
        for (let x = 0; x < 33; x++) {
          const depth = depths[y * 33 + x];
          if (!depth) continue;
          const ix = slab(ox, dx, x / 33, (x + 1) / 33),
            iy = slab(oy, dy, y / 17, (y + 1) / 17),
            iz = slab(oz, dz, 0, depth);
          const entry = Math.max(0, Math.min(tX, tY), ix[0], iy[0], iz[0]);
          const exit = Math.min(ix[1], iy[1], iz[1]);
          if (entry <= exit && entry < best) best = entry;
        }
      return Number.isFinite(best) ? [ox + best * dx, oy + best * dy, oz + best * dz] : null;
    };
    let marchHits = 0;
    for (let i = 0; i < marchCases.length; i++) {
      const expected = brute(marchCases[i]),
        offset = (marchStart + i) * 8;
      check(
        actual[offset + 3] === Number(expected !== null),
        `hierarchical vs full-resolution volumes ray${i}: ${actual.slice(offset, offset + 4)} expected ${expected}`
      );
      if (expected) {
        marchHits++;
        check(
          [0, 1, 2].every((c) => Math.abs(actual[offset + c] - expected[c]) < 0.02 / 17),
          `hierarchical first intersection ray${i}`
        );
      }
    }
    check(actual[(marchStart + 0) * 8 + 4] > 0.99, "valid front-side exact-depth hit confidence");
    check(actual[(marchStart + 5) * 8 + 4] === 0, "back-facing hit rejected");
    check(actual[(marchStart + 6) * 8 + 4] === 0, "two-pixel self-hit rejected");
    check(
      actual[(marchStart + 1) * 8 + 4] > 0 && actual[(marchStart + 1) * 8 + 4] < 0.1,
      "screen border fade preserved"
    );
    check(
      limited[(marchStart + 7) * 8 + 3] === 0 && actual[(marchStart + 7) * 8 + 3] === 1,
      "budget exhaustion is a miss, not an invented hit"
    );
    results.push({
      name: "GGX-depth-traversal-hit-validation",
      vndfCases: marchStart,
      vndfError,
      rays: marchCases.length,
      marchHits,
      largeRayLength: 70000
    });
  };
  try {
    const fixture = makeFixture(17, 19);
    const first = await runFrame(fixture);
    check(
      first.products.capacity.workWidth === 9 && first.products.capacity.workHeight === 10,
      "ceil odd rate domain"
    );
    check(
      first.counts[0] === 90 && first.counts[1] === 4,
      "one ray per eligible work pixel and actual tiles"
    );
    const expectedSignal = multiply(fixture.env);
    for (let index = 0; index < first.signal.length; index++) {
      if (index % 4 !== 3)
        near(first.signal[index], expectedSignal[index % 4], "constant environment signal");
    }
    const opaque = multiply([4, 2, 1]);
    for (let index = 0; index < first.output.length; index++) {
      if (index % 4 !== 3) near(first.output[index], opaque[index % 4], "Native baseline replacement once");
    }
    for (let index = 0; index < 90; index++) {
      const fullPixel = first.surface[index * 6];
      check(
        fullPixel === Math.floor(index / 9) * 2 * 17 + (index % 9) * 2,
        "exact representative full pixel"
      );
    }
    results.push({ name: "low-rate-odd-domain-one-spp-two-lobe-HDR-independent-energy", passed: true });
    const second = await runFrame(fixture);
    check(
      second.products.historyValid && second.stats.filter((_, i) => i % 4 === 1).every((v) => v === 2),
      "qualified history accumulates"
    );
    // Exposure scales incident radiance and history together; no CPU substitute.
    device.queue.writeBuffer(fixture.input.currentExposure, 0, new Float32Array([2]));
    const exposure = await runFrame(fixture);
    for (let i = 0; i < exposure.signal.length; i++) {
      if (i % 4 !== 3) near(exposure.signal[i], expectedSignal[i % 4] * 2, "GPU exposure history correction");
    }
    device.queue.writeBuffer(fixture.input.previousExposure, 0, new Float32Array([2]));
    const wrongIdentity = new Uint32Array(17 * 19 * 4).fill(0xffffffff);
    device.queue.writeTexture(
      { texture: fixture.input.previousIdentity },
      wrongIdentity,
      { bytesPerRow: 17 * 16 },
      [17, 19]
    );
    const rejected = await runFrame(fixture);
    check(
      rejected.stats.filter((_, i) => i % 4 === 1).every((v) => v === 1),
      "previous identity rejects history"
    );
    results.push({ name: "geometry-history-exposure-and-exact-identity-rejection", passed: true });
    const beforePhase = runtime.phase;
    const beforeRead = runtime.readIndex;
    const beforeSurface = runtime.active.surfaces[beforeRead];
    check(runtime.prepare(fixture.input), "abort prepared");
    runtime.encode(device.createCommandEncoder());
    runtime.abort();
    check(
      runtime.phase === beforePhase &&
        runtime.readIndex === beforeRead &&
        runtime.active.surfaces[beforeRead] === beforeSurface,
      "abort preserves committed geometry/radiance publication"
    );
    fixture.input.settings = resolveScreenSpaceReflectionsSettings(fixture.input.settings, {
      reflectionResolution: "full-rate"
    });
    const full = await runFrame(fixture);
    check(
      !full.products.historyValid && full.counts[0] === 323 && full.products.capacity.rate === 1,
      "manual full rate new history same pipeline"
    );
    const fullAgain = await runFrame(fixture);
    check(fullAgain.products.historyValid, "full history recovers");
    fixture.input.settings = resolveScreenSpaceReflectionsSettings(fixture.input.settings, {
      reflectionResolution: "low-rate"
    });
    check(!(await runFrame(fixture)).products.historyValid, "rate history cannot cross publish");
    results.push({ name: "abort-retry-rate-switch-publication", passed: true });
    fixture.input.settings = resolveScreenSpaceReflectionsSettings(fixture.input.settings, {
      reflectionResolution: "quarter-rate"
    });
    const quarter = await runFrame(fixture);
    check(!quarter.products.historyValid && quarter.products.capacity.rate === 4 && quarter.counts[0] === 25,
      "quarter rate changes history and covers every odd 4x4 cell");
    const packed = fixture.packet.slice();
    const empty = fixture.packet.slice();
    for (let pixel = 0; pixel < 323; pixel++) {
      empty[323 * 3 + pixel] &= 0x1fffffff;
    }
    device.queue.writeBuffer(fixture.input.receivers, 0, empty);
    const inactive = await runFrame(fixture);
    check(inactive.indirect[3] === 0 && inactive.indirect[6] === 0, "empty frame emits zero filter work and no correction");
    const prepareWord = SSSR_PREPARE_ARGS_OFFSET / 4;
    for (let grid = 0; grid < inactive.products.capacity.mipCount; grid++) {
      check(inactive.indirect[prepareWord + grid * 3] === 0, "empty frame skips every mip and noise grid");
    }
    check(inactive.signal.every(value => value === 0) && inactive.stats.every(value => value === 0),
      "empty frame publishes cleared reflection histories even when old slots contain radiance");
    device.queue.writeBuffer(fixture.input.receivers, 0, packed);
    const reentry = await runFrame(fixture);
    check(reentry.stats.filter((_, index) => index % 4 === 1).every(value => value === 1),
      "quarter-rate reentry rejects the empty history");
    const coatOnly = packed.slice();
    for (let pixel = 0; pixel < 323; pixel++) {
      const at = 323 * 3 + pixel;
      coatOnly[at] = ((coatOnly[at] & 0x1fffffff) | (5 << 29)) >>> 0;
    }
    device.queue.writeBuffer(fixture.input.receivers, 0, coatOnly);
    const coatFrame = await runFrame(fixture);
    check(coatFrame.indirect[6] === 25 && coatFrame.counts[0] === 25, "coat-only frame retains its complete trace queue");
    for (let grid = 0; grid < coatFrame.products.capacity.mipCount; grid++) {
      check(coatFrame.indirect[prepareWord + grid * 3] > 0, "coat-only frame builds every mip and noise grid");
    }
    results.push({ name: "quarter-rate-odd-extent-empty-dispatch-and-history-reentry", passed: true });
    // A different full-rate identity inside a 2x2 footprint must retain Native
    // HDR when no compatible representative exists, rather than borrow color.
    const ids = new Uint32Array(17 * 19 * 4);
    for (let i = 0; i < 323; i++) ids.set([1, 2, 3, 4], i * 4);
    ids.set([0xffffffff, 0x80000001, 0xdeadbeef, 0xabcdef01], (1 * 17 + 1) * 4);
    device.queue.writeTexture({ texture: fixture.input.identity }, ids, { bytesPerRow: 17 * 16 }, [17, 19]);
    const edge = await runFrame(fixture, true);
    for (let c = 0; c < 3; c++)
      near(edge.output[(1 * 17 + 1) * 4 + c], opaque[c], "no representative preserves original HDR");
    results.push({ name: "full-resolution-identity-reconstruction-no-cross-layer-leak", passed: true });
    const resized = makeFixture(1, 23, 1, false);
    resized.input.lobeCount = 2;
    const thin = await runFrame(resized);
    check(
      !thin.products.historyValid &&
        thin.products.capacity.workWidth === 1 &&
        thin.products.capacity.workHeight === 12,
      "skinny resize initializes bounded history"
    );
    check(
      thin.signal.every(Number.isFinite) && thin.output.every(Number.isFinite),
      "all output domains finite"
    );
    results.push({ name: "skinny-resize-complete-write-domain", passed: true });
    const varied = makeFixture(17, 19, 1, false);
    const colors = new Uint16Array(8 * 8 * 4);
    for (let i = 0; i < 64; i++)
      colors.set([0.3 + (i % 8) * 0.3, 0.2 + Math.floor(i / 8) * 0.2, 0.1, 1].map(encodeFloat16), i * 4);
    varied.input.environment = texture("oracle/varying oct radiance", 8, 8, "rgba16float", colors);
    // Native baseline remains the fixture's declared constant; the independent
    // oracle checks the delta algebra using the actual published incident signal.
    const spatial = await runFrame(varied, true);
    const packetValues = (await import("./sssr-reference.mjs")).referenceSssrReceiver;
    const from2020 = (c) => [
      1.660490394 * c[0] - 0.587639093 * c[1] - 0.072851598 * c[2],
      -0.12454997 * c[0] + 1.13289988 * c[1] - 0.008347965 * c[2],
      -0.018151119 * c[0] - 0.100578725 * c[1] + 1.11872983 * c[2]
    ];
    let reconstructionError = 0;
    for (let y = 0; y < 19; y++) {
      for (let x = 0; x < 17; x++) {
        const wx = (x + 0.5) / 2 - 0.5,
          wy = (y + 0.5) / 2 - 0.5;
        const incident = [0, 0, 0];
        let weightSum = 0;
        for (let dy = 0; dy < 2; dy++)
          for (let dx = 0; dx < 2; dx++) {
            const sx = Math.floor(wx) + dx,
              sy = Math.floor(wy) + dy;
            if (sx < 0 || sx >= 9 || sy < 0 || sy >= 10) continue;
            const fx = wx - Math.floor(wx),
              fy = wy - Math.floor(wy);
            const offset = (sy * 9 + sx) * 4;
            const weight = (dx ? fx : 1 - fx) * (dy ? fy : 1 - fy) * (0.5 + 0.5 * spatial.signal[offset + 3]);
            for (let c = 0; c < 3; c++) incident[c] += spatial.signal[offset + c] * weight;
            weightSum += weight;
          }
        const receiver = packetValues(varied.packet, y * 17 + x);
        const light = from2020(incident.map((v) => v / weightSum));
        const replacement = multiply(light.map((v, c) => v * receiver[8 + c]));
        for (let c = 0; c < 3; c++) {
          const opaqueHalf = decodeFloat16(encodeFloat16(opaque[c]));
          const expected = opaqueHalf + replacement[c] - receiver[12 + c];
          const actual = spatial.output[(y * 17 + x) * 4 + c];
          const error = Math.abs(actual - expected);
          check(
            error <= Math.max(2 ** -22, Math.abs(expected) * 2 ** -9) + 2e-6,
            "independent low-rate reconstruction and energy"
          );
          reconstructionError = Math.max(reconstructionError, error);
        }
      }
    }
    check(
      Math.max(...spatial.signal) - Math.min(...spatial.signal) > 0.5,
      "nonconstant radiance reaches reconstruction"
    );
    results.push({
      name: "nonconstant-low-rate-independent-reconstruction-energy",
      reconstructionError,
      passed: true
    });
    const dispatchConstants = runtime.scratch[0].slice(0);
    new Uint32Array(dispatchConstants)[13] = 4;
    const dispatchUniform = buffer(
      "oracle/two-dimensional args limit",
      dispatchConstants.byteLength,
      GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
      dispatchConstants
    );
    const dispatchChecks = [];
    const dispatchEncoder = device.createCommandEncoder();
    for (const rays of [0, 1, 64, 65, 513, 1024]) {
      const countBuffer = buffer(
        "oracle/independent bounded count",
        SSSR_COUNT_BYTES,
        GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
        new Uint32Array([rays, 0, 0])
      );
      const argsBuffer = buffer(
        "oracle/indirect output",
        SSSR_INDIRECT_ARGS_BYTES,
        GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC
      );
      runtime.dispatch(
        dispatchEncoder,
        "args",
        [{ buffer: dispatchUniform }, { buffer: countBuffer }, { buffer: argsBuffer }],
        1,
        1,
        1
      );
      dispatchChecks.push({ rays, read: observeBuffer(dispatchEncoder, argsBuffer, SSSR_INDIRECT_ARGS_BYTES, "indirect args") });
    }
    device.queue.submit([dispatchEncoder.finish()]);
    await device.queue.onSubmittedWorkDone();
    for (const item of dispatchChecks) {
      const args = await decode(item.read);
      const groups = Math.ceil(item.rays / 64);
      check(args[0] <= 4 && args[1] <= 4 && args[2] === 1, "2D dispatch stays in declared axis capacity");
      check(args[0] * args[1] >= groups, "2D dispatch covers every bounded ray");
      if (groups === 0) check(args[0] === 0 && args[1] === 0, "zero ray work dispatches no lanes");
      check(args[3] === (groups === 0 ? 0 : new Uint32Array(dispatchConstants)[12]), "filter extent follows GPU ray demand");
      check(args[6] === item.rays, "base rays publish aggregate composite demand");
    }
    results.push({
      name: "bounded-two-dimensional-ray-indirect-capacity",
      cases: dispatchChecks.length,
      passed: true
    });
    await runFunctionOracles();
    check(errors.length === 0, errors.join("\n"));
    return { passed: true, checks: results.length, results, allocatedBytes: runtime.allocatedBytes };
  } finally {
    runtime.destroy();
    await device.queue.onSubmittedWorkDone();
    for (const resource of resources) resource.destroy();
  }
}
