import { CookedAssetPreparation } from "../../.test-dist/assets/codec/CookedAssetPreparation.js";
import { ImageTextureSource } from "../../.test-dist/assets/ImageTextureSource.js";
import { ImageTextureTranscoder, imageGpuFormat } from "../../.test-dist/gpu/ImageTextureTranscoder.js";
import { imagePlaneConstant, imageTailFirst, imageTextureHash } from "../../.test-dist/assets/ImageTextureProduct.js";
import { LIGHTING_BRDF_TYPES_WGSL, LIGHTING_BRDF_MATH_WGSL } from "../../.test-dist/shaders/lighting_brdf.js";
import { APPEARANCE_NORMAL_FILTER_WGSL } from "../../.test-dist/shaders/appearance_normal_filter.js";
import { encodeMetricValues, MetricStripeEmitter } from "./metric-transport.mjs";
import { decodeGeometryZstd } from "../../.test-dist/assets/codec/GeometryZstd.js";

function command(device) {
  const observers = [];
  let submitted = false;
  const gpu_encoder = device.createCommandEncoder();
  return {
    gpu_encoder,
    observeSubmission: (observer) => observers.push(observer),
    async submit() {
      device.queue.submit([gpu_encoder.finish()]);
      submitted = true;
      const fence = device.queue.onSubmittedWorkDone();
      for (const observer of observers) observer.submitted(fence);
      await fence;
    },
    abort(error) {
      if (!submitted) for (const observer of observers) observer.aborted(error);
    }
  };
}

/** Offline only. Each job uses the real shared Worker decoder and production
 * recorder, followed by final BC textureLoad and the unchanged engine BRDF.
 * Never imported by the runtime or used to schedule a visible frame. */
export async function createGpuImageEvaluator(device, identity) {
  const manifest = await (await fetch("/.local/extreme-web-asset/sources.json")).json();
  const shaders = {};
  for (const [variant, name] of Object.entries({
    "bc7-rgb": "spark_bc7_rgb.wgsl",
    "bc7-rgba": "spark_bc7_rgba.wgsl",
    "bc5-rg": "spark_bc5_rg.wgsl",
    "bc4-r": "spark_bc4_r.wgsl",
    utils: "utils.wgsl"
  })) {
    const bytes = new Uint8Array(
      await (await fetch("/.local/extreme-web-asset/sources/spark/src/shaders/" + name)).arrayBuffer()
    );
    if ((await imageTextureHash(bytes)) !== manifest.sources.spark.files["src/shaders/" + name])
      throw new Error("GPU evaluator shader identity mismatch");
    shaders[variant] = new TextDecoder().decode(bytes);
  }
  const transcoder = await ImageTextureTranscoder.create(
    device,
    {
      revision: manifest.sources.spark.revision,
      scope: "local-evaluation",
      shaders
    },
    { precision: "f32" }
  );
  const preparation = new CookedAssetPreparation({ maxWorkers: 1 });
  const errors = [];
  device.lost.then((info) => errors.push(`Device lost: ${info.reason}: ${info.message}`));
  device.addEventListener("uncapturederror", (event) => errors.push(event.error.message));
  const pipelines = new Map();

  async function sample(
    texture,
    width,
    height,
    semantic,
    mip,
    originY,
    rows,
    channelMap = null,
    channelMask = 15
  ) {
    const pipelineKey = JSON.stringify([semantic, channelMap, channelMask]);
    let pipeline = pipelines.get(pipelineKey);
    if (!pipeline) {
      const module = device.createShaderModule({
        code: `
const PI = 3.141592653589793;
const RECIPROCAL_PI = 0.3183098861837907;
const EPSILON = 0.000001;
fn saturate(v: f32) -> f32 { return clamp(v, 0.0, 1.0); }
struct GpuPrimitiveTypeTable { direction: vec3f, color: vec3f, }
${LIGHTING_BRDF_TYPES_WGSL}
${LIGHTING_BRDF_MATH_WGSL}
${APPEARANCE_NORMAL_FILTER_WGSL}
@group(0) @binding(0) var image: texture_2d_array<f32>;
@group(0) @binding(1) var<storage, read_write> output: array<vec4f>;
@group(0) @binding(2) var<uniform> size: vec4u;
@compute @workgroup_size(8, 8)
fn main(@builtin(global_invocation_id) id: vec3u) {
  if id.x >= size.x || id.y >= size.y { return; }
  let physical = textureLoad(image, vec2i(id.xy + vec2u(0u, size.w)), 0, i32(size.z));
  let value = ${channelMap ? `vec4f(${channelMap.map((channel, logical) => (channelMask & (1 << logical) ? `physical.${"rgba"[channel]}` : logical === 3 ? "1.0" : "0.0")).join(", ")})` : "physical"};
  let at = (id.y * size.x + id.x) * 7u;
  output[at] = value;
  var normal = vec3f(0.0, 0.0, 1.0);
  ${
    semantic === "normal-xy"
      ? `let xy = value.xy * 2.0 - 1.0;
  normal = normalize(vec3f(xy, sqrt(max(0.0, 1.0 - dot(xy, xy)))));`
      : ""
  }
  ${
    semantic === "moment-xyz"
      ? `let filtered = appearance_decode_normal_moment(value.xyz * 2.0 - 1.0);
  normal = filtered.normal;`
      : ""
  }
  var material: StandardMaterial;
  material.diffuse = ${semantic.startsWith("color-") ? "value.rgb" : semantic === "data-rgb" ? "vec3f(0.5) * (1.0 - value.b)" : "vec3f(0.5)"};
  material.roughness = ${semantic === "data-rgb" ? "max(0.02, value.g)" : semantic === "moment-xyz" ? "max(0.02, filtered.roughness)" : "0.2"};
  material.specularF0 = ${semantic === "data-rgb" ? "mix(vec3f(0.04), vec3f(0.5), value.b)" : semantic === "data-rgba" ? "vec3f(0.04) * value.a" : "vec3f(0.04)"};
  material.specularF90 = 1.0;
  material.energyCompensation = vec3f(1.0);
  material.coatFactor = 0.0;
  material.coatNormal = normal;
  for (var probe = 0u; probe < 6u; probe++) {
    let phi = f32(probe) * 1.0471975512;
    let light = normalize(vec3f(cos(phi) * 0.8, sin(phi) * 0.8, 0.6));
    let view = normalize(vec3f(0.1, 0.2, 1.0));
    let geometry = SurfaceGeometry(normal, vec3f(0.0, 0.0, 1.0), vec3f(0.0), view);
    let response = prepare_direct_physical(light, geometry, material);
    var reflected = ReflectedLight(vec3f(0.0), vec3f(0.0));
    apply_direct_physical(vec3f(1.0), response, &reflected);
    output[at + probe + 1u] = vec4f((reflected.diffuse + reflected.specular) * ${semantic === "data-rgb" || semantic === "scalar-r" ? "value.r" : "1.0"}, 1.0);
  }
}`
      });
      pipeline = await device.createComputePipelineAsync({
        layout: "auto",
        compute: { module, entryPoint: "main" }
      });
      pipelines.set(pipelineKey, pipeline);
    }
    const bytes = width * rows * 7 * 16;
    if (bytes > device.limits.maxStorageBufferBindingSize || bytes > device.limits.maxBufferSize) {
      throw new Error("GPU evaluation item exceeds readback capacity; tile the offline metric job");
    }
    const output = device.createBuffer({
      size: bytes,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC
    });
    const read = device.createBuffer({
      size: bytes,
      usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ
    });
    const size = device.createBuffer({ size: 16, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
    try {
      device.queue.writeBuffer(size, 0, new Uint32Array([width, rows, mip, originY]));
      const encoder = device.createCommandEncoder();
      const pass = encoder.beginComputePass();
      pass.setPipeline(pipeline);
      pass.setBindGroup(
        0,
        device.createBindGroup({
          layout: pipeline.getBindGroupLayout(0),
          entries: [
            {
              binding: 0,
              resource: texture.createView({
                dimension: "2d-array",
                usage: GPUTextureUsage.TEXTURE_BINDING,
                ...(semantic.startsWith("color-") && texture.format === "rgba8unorm"
                  ? { format: "rgba8unorm-srgb" }
                  : {})
              })
            },
            { binding: 1, resource: { buffer: output } },
            { binding: 2, resource: { buffer: size } }
          ]
        })
      );
      pass.dispatchWorkgroups(Math.ceil(width / 8), Math.ceil(rows / 8));
      pass.end();
      encoder.copyBufferToBuffer(output, 0, read, 0, bytes);
      device.queue.submit([encoder.finish()]);
      await read.mapAsync(GPUMapMode.READ);
      return new Float32Array(read.getMappedRange().slice(0));
    } finally {
      read.destroy();
      output.destroy();
      size.destroy();
    }
  }

  return {
    /** Fresh-owner cold delivery without metric readback/RPC. Queue-fence wall
     * is explicitly not a GPU timestamp; dimensions and every mip are intact. */
    async delivery(url, hash, length, maximumMip = Infinity) {
      const started = performance.now();
      const source = await ImageTextureSource.open(url, hash, length, undefined, preparation);
      const prepareStart = performance.now();
      const needsTranscoder = source.directory.items.some((item) => item.kind === "image");
      if (needsTranscoder) await transcoder.prepare(source.directory.planes);
      const pipelineWallMs = performance.now() - prepareStart;
      let firstResidentMipMs = null,
        gpuPreparationFenceWallMs = 0,
        uploadBytes = 0,
        finalVram = 0;
      const before = transcoder.evidence();
      try {
        const items = source.directory.items
          .filter((item) => item.mip < maximumMip)
          .sort((a, b) => b.mip - a.mip || a.plane - b.plane || a.id - b.id);
        for (const item of items) {
          const plane = source.directory.planes[item.plane];
          if (plane.mips === "runtime")
            throw new Error("Delivery qualification requires the complete provided mip chain");
          const leases = await source.read([item.id]);
          const width = item.width;
          const height = item.height;
          const block = plane.target === "r8" ? 1 : 4;
          const size = [Math.ceil(width / block) * block, Math.ceil(height / block) * block];
          const blockBytes = plane.target === "r8" ? 1 : plane.target === "bc4-r" ? 8 : 16;
          const bytes = (size[0] / block) * (size[1] / block) * blockBytes;
          const texture = device.createTexture({
            size,
            format: imageGpuFormat(plane.semantic),
            usage: GPUTextureUsage.COPY_DST | GPUTextureUsage.TEXTURE_BINDING
          });
          if (item.kind === "bc-page") {
            const fenceStart = performance.now();
            try {
              const payload = new Uint8Array(leases[0].result.bytes);
              device.queue.writeTexture({ texture }, payload, { bytesPerRow: (size[0] / block) * blockBytes }, size);
              await device.queue.onSubmittedWorkDone();
              gpuPreparationFenceWallMs += performance.now() - fenceStart;
              firstResidentMipMs ??= performance.now() - started;
              uploadBytes += payload.byteLength;
              finalVram += bytes;
            } finally {
              leases.forEach((lease) => lease.close());
              texture.destroy();
            }
          } else {
            const cmd = command(device);
            const fenceStart = performance.now();
            try {
              const destination = { texture, mip: 0, layer: 0, x: 0, y: 0 };
              const status =
                plane.target === "r8"
                  ? (transcoder.recordExact(cmd, leases[0], destination), "recorded")
                  : transcoder.record(cmd, leases[0], [destination]);
              if (status !== "recorded") throw new Error("Delivery cannot record one bounded owner");
              await cmd.submit();
              gpuPreparationFenceWallMs += performance.now() - fenceStart;
              firstResidentMipMs ??= performance.now() - started;
              uploadBytes += plane.target === "r8" ? item.decodedBytes : width * height * 4;
              finalVram += bytes;
            } catch (error) {
              cmd.abort(error);
              throw error;
            } finally {
              leases.forEach((lease) => lease.close());
              texture.destroy();
            }
          }
        }
        const after = transcoder.evidence();
        return {
          wallMs: performance.now() - started,
          firstResidentMipMs,
          pipelineWallMs,
          gpuPreparationFenceWallMs,
          uploadBytes,
          finalVram,
          temporaryGpuBytes: after.rgbaBytes + after.scratchBytes,
          encodeDispatches: after.encodeDispatches - before.encodeDispatches,
          preparation: preparation.evidence(),
          scope:
            "Fresh Worker/transcoder owners; full provided mips; fence wall includes CPU record/submit, no metrics; finalVram sums requested independent page/mip bytes, not atlas reservation"
        };
      } finally {
        source.close();
      }
    },
    async deliveryBlocks(url, minimumMip = 0) {
      const started = performance.now();
      const entries = await (await fetch(url)).json();
      let firstResidentMipMs = null,
        encodedBytes = 0,
        decodeCpuMs = 0,
        uploadBytes = 0,
        gpuPreparationFenceWallMs = 0,
        temporaryCpuBytes = 0;
      for (const entry of entries.filter((entry) => entry.mip >= minimumMip).sort((a, b) => b.mip - a.mip)) {
        const encoded = new Uint8Array(await (await fetch(new URL(entry.transportUri, url))).arrayBuffer());
        if ((await imageTextureHash(encoded)) !== entry.transportHash)
          throw new Error("Direct transport hash mismatch");
        const decodeStart = performance.now();
        const bytes =
          entry.transportCodec === "zstd" ? await decodeGeometryZstd(encoded, entry.decodedBytes) : encoded;
        decodeCpuMs += performance.now() - decodeStart;
        if ((await imageTextureHash(bytes)) !== entry.hash) throw new Error("Direct BC identity mismatch");
        encodedBytes += encoded.length;
        temporaryCpuBytes = Math.max(temporaryCpuBytes, encoded.length + bytes.length);
        const block = entry.format === "r8unorm" ? 1 : 4;
        const width = Math.ceil(entry.width / block) * block,
          height = Math.ceil(entry.height / block) * block;
        const blockBytes = entry.format === "bc4-r-unorm" ? 8 : block === 1 ? 1 : 16;
        const texture = device.createTexture({
          size: [width, height],
          format: entry.format,
          usage: GPUTextureUsage.COPY_DST | GPUTextureUsage.TEXTURE_BINDING
        });
        try {
          const before = performance.now();
          device.queue.writeTexture({ texture }, bytes, { bytesPerRow: (width / block) * blockBytes }, [
            width,
            height
          ]);
          await device.queue.onSubmittedWorkDone();
          gpuPreparationFenceWallMs += performance.now() - before;
          uploadBytes += bytes.length;
          firstResidentMipMs ??= performance.now() - started;
        } finally {
          texture.destroy();
        }
      }
      return {
        wallMs: performance.now() - started,
        firstResidentMipMs,
        encodedBytes,
        decodeCpuMs,
        temporaryCpuBytes,
        decoderHeapBytes: 4194304,
        gpuPreparationFenceWallMs,
        uploadBytes,
        temporaryGpuBytes: 0,
        finalVram: uploadBytes,
        encodeDispatches: 0,
        scope:
          "Browser fixed-4MiB production Zstd decoder + direct BC upload; complete independent mips/pages; no metric readback"
      };
    },
    /** Offline experiment only: mature external encoders produce complete BC
     * owners. Use the same final GPU sample/material metric as AVIF. This does
     * not add a codec or a second path to any runtime Image Product. */
    async evaluateBlocks(url, hash, length, emit, minimumMip = 0) {
      const started = performance.now();
      if (!Number.isSafeInteger(length) || length < 1 || length > 8 * 1024 ** 2)
        throw new Error("Candidate BC manifest capacity exceeded");
      const manifest = new Uint8Array(await (await fetch(url)).arrayBuffer());
      if (manifest.length !== length || (await imageTextureHash(manifest)) !== hash)
        throw new Error("Candidate BC manifest identity mismatch");
      const entries = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(manifest));
      const transport = new MetricStripeEmitter(emit);
      device.pushErrorScope("validation");
      let chunks = 0;
      try {
        for (const entry of entries) {
          if (entry.mip < minimumMip) continue;
          const bytes = new Uint8Array(await (await fetch(new URL(entry.uri, url))).arrayBuffer());
          if ((await imageTextureHash(bytes)) !== entry.hash) throw new Error("Candidate BC hash mismatch");
          const blockSize = entry.format === "r8unorm" ? 1 : 4;
          const width = Math.ceil(entry.width / blockSize) * blockSize;
          const height = Math.ceil(entry.height / blockSize) * blockSize;
          const blockBytes = entry.format === "bc4-r-unorm" ? 8 : entry.format === "r8unorm" ? 1 : 16;
          if (bytes.length !== (((width / blockSize) * height) / blockSize) * blockBytes)
            throw new Error("Candidate BC extent mismatch");
          const texture = device.createTexture({
            size: [width, height],
            format: entry.format,
            usage: GPUTextureUsage.COPY_DST | GPUTextureUsage.TEXTURE_BINDING
          });
          try {
            device.queue.writeTexture({ texture }, bytes, { bytesPerRow: (width / blockSize) * blockBytes }, [
              width,
              height
            ]);
            for (let y = 0; y < entry.height; y += 32) {
              const rows = Math.min(32, entry.height - y);
              const values = await sample(
                texture,
                entry.width,
                entry.height,
                entry.semantic,
                0,
                y,
                rows,
                entry.channelMap ?? null,
                entry.channelMask ?? 15
              );
              if (!values.every(Number.isFinite)) throw new Error("Nonfinite candidate material output");
              await transport.add({
                plane: entry.plane,
                mip: entry.mip,
                x: entry.x,
                y: entry.y + y,
                width: entry.width,
                height: rows,
                semantic: entry.semantic,
                valuesBase64: encodeMetricValues(values)
              });
              chunks++;
            }
          } finally {
            texture.destroy();
          }
        }
        await transport.flush();
        if (errors.length) throw new Error(errors.join("\n"));
        return {
          chunks,
          cost: {
            wallMs: performance.now() - started,
            bcUpload: true,
            encodeDispatches: 0,
            assemblyDispatches: 0,
            rgbaUploadBytes: 0
          }
        };
      } finally {
        const error = await device.popErrorScope();
        if (error) throw new Error(error.message);
      }
    },
    async evaluate(url, hash, length, emit, canonical = false, maximumMip = Infinity) {
      const started = performance.now();
      const before = transcoder.evidence();
      const source = await ImageTextureSource.open(url, hash, length, undefined, preparation);
      const prepareStart = performance.now();
      const needsTranscoder = source.directory.items.some((item) => item.kind === "image");
      if (needsTranscoder) await transcoder.prepare(source.directory.planes);
      const prepareMs = performance.now() - prepareStart;
      device.pushErrorScope("validation");
      const tailFirst = imageTailFirst(source.directory.width, source.directory.height);
      let chunks = 0;
      const transport = new MetricStripeEmitter(emit);
      try {
        // Constant planes bypass encoding/residency in production. Their exact
        // analytic value is still evaluated by the same GPU material probes.
        for (let planeIndex = 0; planeIndex < source.directory.planes.length; planeIndex++) {
          const plane = source.directory.planes[planeIndex];
          if (!imagePlaneConstant(plane)) continue;
          for (let mip = 0; mip < source.directory.mipCount; mip++) {
            if (mip >= maximumMip) continue;
            const w = Math.max(1, Math.floor(source.directory.width / 2 ** mip)),
              h = Math.max(1, Math.floor(source.directory.height / 2 ** mip));
            for (let y = 0; y < h; y += 32)
              for (let x = 0; x < w; x += 128) {
                const width = Math.min(128, w - x),
                  height = Math.min(32, h - y);
                const texture = device.createTexture({
                  size: [width, height],
                  format: "rgba8unorm",
                  usage: GPUTextureUsage.COPY_DST | GPUTextureUsage.TEXTURE_BINDING,
                  viewFormats: plane.semantic.startsWith("color-") ? ["rgba8unorm-srgb"] : []
                });
                try {
                  const rgba = new Uint8Array(width * height * 4);
                  for (let at = 0; at < rgba.length; at += 4)
                    rgba.set(
                      plane.constants.map((value, channel) => value ?? (channel === 3 ? 255 : 0)),
                      at
                    );
                  device.queue.writeTexture({ texture }, rgba, { bytesPerRow: width * 4 }, [width, height]);
                  const semantic =
                    planeIndex === 0 ? (source.directory.logicalSemantic ?? plane.semantic) : plane.semantic;
                  const values = await sample(
                    texture,
                    width,
                    height,
                    semantic,
                    0,
                    0,
                    height,
                    planeIndex === 0 ? source.directory.channelMap : null,
                    planeIndex === 0 ? source.directory.channelMask : 15
                  );
                  await transport.add({
                    plane: planeIndex,
                    mip,
                    x,
                    y,
                    width,
                    height,
                    semantic,
                    valuesBase64: encodeMetricValues(values)
                  });
                  chunks++;
                } finally {
                  texture.destroy();
                }
              }
          }
        }
        for (const item of source.directory.items) {
          if (item.mip >= maximumMip) continue;
          const plane = source.directory.planes[item.plane];
          const leases = await source.read([item.id]);
          if (item.kind === "bc-page") {
            const block = plane.target === "r8" ? 1 : 4;
            const blockBytes = plane.target === "r8" ? 1 : plane.target === "bc4-r" ? 8 : 16;
            const texture = device.createTexture({
              size: [144, 144],
              format: imageGpuFormat(plane.semantic),
              usage: GPUTextureUsage.COPY_DST | GPUTextureUsage.TEXTURE_BINDING
            });
            try {
              const payload = new Uint8Array(leases[0].result.bytes);
              device.queue.writeTexture({ texture }, payload, { bytesPerRow: (144 / block) * blockBytes }, [144, 144]);
              await device.queue.onSubmittedWorkDone();
              const logicalSemantic =
                item.plane === 0 ? (source.directory.logicalSemantic ?? plane.semantic) : plane.semantic;
              const pageX = item.mip === tailFirst ? 0 : item.x - 8;
              const pageY = item.mip === tailFirst ? 0 : item.y - 8;
              for (let row = 0; row < 144; row += 32) {
                const rows = Math.min(32, 144 - row);
                const values = await sample(
                  texture,
                  144,
                  144,
                  logicalSemantic,
                  0,
                  row,
                  rows,
                  item.plane === 0 ? source.directory.channelMap : null,
                  item.plane === 0 ? source.directory.channelMask : 15
                );
                if (!values.every(Number.isFinite)) throw new Error("Nonfinite final GPU material output");
                await transport.add({
                  plane: item.plane,
                  mip: item.mip,
                  x: pageX,
                  y: pageY + row,
                  width: 144,
                  height: rows,
                  semantic: logicalSemantic,
                  valuesBase64: encodeMetricValues(values)
                });
                chunks++;
              }
            } finally {
              for (const lease of leases) lease.close();
              texture.destroy();
            }
          } else {
            const cmd = command(device);
            const count = plane.mips === "runtime" ? source.directory.mipCount : 1;
            const textures = [];
            let width = item.width,
              height = item.height;
            for (let mip = 0; mip < count; mip++) {
              textures.push({
                width,
                height,
                texture: device.createTexture({
                  size: [
                    Math.ceil(width / (plane.target === "r8" ? 1 : 4)) * (plane.target === "r8" ? 1 : 4),
                    Math.ceil(height / (plane.target === "r8" ? 1 : 4)) * (plane.target === "r8" ? 1 : 4)
                  ],
                  format: imageGpuFormat(plane.semantic),
                  usage: GPUTextureUsage.COPY_DST | GPUTextureUsage.TEXTURE_BINDING
                })
              });
              width = Math.max(1, Math.floor(width / 2));
              height = Math.max(1, Math.floor(height / 2));
            }
            try {
              const destinations = textures.map(({ texture }) => ({ texture, mip: 0, layer: 0, x: 0, y: 0 }));
              let logical;
              const inspect = (_encoder, _upload, mips) => {
                logical = mips;
              };
              const status =
                plane.target === "r8"
                  ? (transcoder.recordExact(cmd, leases[0], destinations[0]), "recorded")
                  : transcoder.record(cmd, leases[0], destinations, inspect);
              if (status !== "recorded") throw new Error("Serial evaluator cannot fit a single image job");
              await cmd.submit();
              for (let mip = 0; mip < textures.length; mip++) {
                const texture = textures[mip];
                for (let row = 0; row < texture.height; row += 32) {
                  const rows = Math.min(32, texture.height - row);
                  const logicalSemantic =
                    item.plane === 0 ? (source.directory.logicalSemantic ?? plane.semantic) : plane.semantic;
                  const values = await sample(
                    canonical && logical ? logical[mip] : texture.texture,
                    texture.width,
                    texture.height,
                    logicalSemantic,
                    0,
                    row,
                    rows,
                    item.plane === 0 ? source.directory.channelMap : null,
                    item.plane === 0 ? source.directory.channelMask : 15
                  );
                  if (!values.every(Number.isFinite)) throw new Error("Nonfinite final GPU material output");
                  await transport.add({
                    plane: item.plane,
                    mip: item.mip + mip,
                    x: item.x,
                    y: item.y + row,
                    width: texture.width,
                    height: rows,
                    semantic: logicalSemantic,
                    valuesBase64: encodeMetricValues(values)
                  });
                  chunks++;
                }
              }
            } catch (error) {
              cmd.abort(error);
              throw error;
            } finally {
              for (const lease of leases) lease.close();
              for (const { texture } of textures) texture.destroy();
            }
          }
        }
        await transport.flush();
        if (errors.length) throw new Error(errors.join("\n"));
        const after = transcoder.evidence();
        return {
          identity,
          inputHash: hash,
          representation: "gpu-final-samples",
          chunks,
          cost: {
            wallMs: performance.now() - started,
            prepareMs,
            preparation: preparation.evidence(),
            retainedScratch: {
              rgbaBytes: after.rgbaBytes,
              blockBytes: after.scratchBytes,
              slots: after.slots
            },
            encodeDispatches: after.encodeDispatches - before.encodeDispatches,
            mipDispatches: after.mipDispatches - before.mipDispatches,
            assemblyDispatches: 0,
            ownerUploads: 0,
            scope:
              "offline host wall time including metric readback/RPC; shared slot retention is not GPU duration or whole-browser RSS"
          }
        };
      } finally {
        source.close();
        const error = await device.popErrorScope();
        if (error) throw new Error(error.message);
      }
    },
    close() {
      preparation.dispose();
      transcoder.dispose();
    }
  };
}
