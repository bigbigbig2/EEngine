import { XeGtaoMainPass } from "../../.test-dist/render/ao/XeGtaoMainPass.js";
import { xeGtaoDenoiseWgsl } from "../../.test-dist/shaders/xegtao_denoise.js";
import { packXeGtaoPreparation } from "../../.test-dist/render/ao/XeGtaoPreparationAbi.js";
import { buildXeGtaoHilbertLut } from "../../.test-dist/render/ao/XeGtaoNoise.js";
import {
  XE_GTAO_PREFILTER_2_WGSL,
  XE_GTAO_PREFILTER_4_WGSL,
  XE_GTAO_PREFILTER_REDUCE_WGSL
} from "../../.test-dist/shaders/xegtao_preparation.js";
import {
  sourceDenoise,
  sourceMain,
  byteDifference,
  hilbertIndex,
  encodeDirectional,
  decodeDirectional,
  sourceDirectionalDenoise,
  directionalBytes
} from "./xegtao-reference.mjs";

export async function runXeGtaoSamplingGpu(device) {
  const resources = [],
    results = [],
    failures = [];
  const texture = (name, width, height, format, data) => {
    const value = device.createTexture({
      label: name,
      size: [width, height],
      format,
      usage:
        GPUTextureUsage.TEXTURE_BINDING |
        GPUTextureUsage.STORAGE_BINDING |
        GPUTextureUsage.COPY_DST |
        GPUTextureUsage.COPY_SRC
    });
    resources.push(value);
    if (data)
      device.queue.writeTexture({ texture: value }, data, { bytesPerRow: width * data.BYTES_PER_ELEMENT }, [
        width,
        height
      ]);
    return value;
  };
  const buffer = (name, size, usage, data) => {
    const value = device.createBuffer({ label: name, size, usage });
    resources.push(value);
    if (data) device.queue.writeBuffer(value, 0, data);
    return value;
  };
  const uniform = (width, height, radius = 1) => {
    const projection = new Float32Array(16);
    projection[0] = 1.2;
    projection[5] = 1.6;
    projection[10] = 0.1 / 99.9;
    projection[14] = 10 / 99.9;
    const data = packXeGtaoPreparation({
      width,
      height,
      projection,
      radiusMeters: radius,
      metersPerWorldUnit: 1
    });
    return {
      data: new Float32Array(data),
      buffer: buffer("AO constants", 96, GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST, data)
    };
  };
  const pipeline = async (code, entryPoint) =>
    device.createComputePipelineAsync({
      layout: "auto",
      compute: { module: device.createShaderModule({ code }), entryPoint }
    });
  const bindings = (p, values) =>
    device.createBindGroup({
      layout: p.getBindGroupLayout(0),
      entries: values.map((resource, binding) => ({ binding, resource }))
    });
  const read = async (encoder, tex, width, height) => {
    const bpp = tex.format === "r32uint" ? 4 : 1;
    const pitch = Math.ceil((width * bpp) / 256) * 256;
    const staging = buffer(
      "AO oracle readback",
      pitch * height,
      GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ
    );
    encoder.copyTextureToBuffer({ texture: tex }, { buffer: staging, bytesPerRow: pitch }, [width, height]);
    return async () => {
      await staging.mapAsync(GPUMapMode.READ);
      const bytes = new Uint8Array(staging.getMappedRange());
      const flat = new Uint8Array(width * height * bpp);
      for (let y = 0; y < height; y++)
        flat.set(bytes.subarray(y * pitch, y * pitch + width * bpp), y * width * bpp);
      const out = bpp === 4 ? new Uint32Array(flat.buffer) : flat;
      staging.unmap();
      return out;
    };
  };
  const dispatch = (encoder, p, group, x, y) => {
    const pass = encoder.beginComputePass();
    pass.setPipeline(p);
    pass.setBindGroup(0, group);
    pass.dispatchWorkgroups(x, y);
    pass.end();
  };
  const readMipFloats = (encoder, tex, mip) => {
    const width = tex.width >> mip,
      height = tex.height >> mip,
      pitch = Math.ceil((width * 4) / 256) * 256;
    const staging = buffer(
      "Depth mip oracle readback",
      pitch * height,
      GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ
    );
    encoder.copyTextureToBuffer({ texture: tex, mipLevel: mip }, { buffer: staging, bytesPerRow: pitch }, [
      width,
      height
    ]);
    return async () => {
      await staging.mapAsync(GPUMapMode.READ);
      const words = new Float32Array(staging.getMappedRange());
      const out = new Float32Array(width * height);
      for (let y = 0; y < height; y++)
        out.set(words.subarray((y * pitch) / 4, (y * pitch) / 4 + width), y * width);
      staging.unmap();
      return out;
    };
  };
  try {
    const lut = buildXeGtaoHilbertLut();
    for (let y = 0; y < 64; y++)
      for (let x = 0; x < 64; x++)
        if (lut[y * 64 + x] !== hilbertIndex(x, y)) throw new Error("Hilbert source mismatch");
    const pointClamp = device.createSampler({
      addressModeU: "clamp-to-edge",
      addressModeV: "clamp-to-edge",
      minFilter: "nearest",
      magFilter: "nearest",
      mipmapFilter: "nearest"
    });
    const denoisePipelines = await Promise.all([
      pipeline(xeGtaoDenoiseWgsl(false, 1.2), "denoise"),
      pipeline(xeGtaoDenoiseWgsl(true, 1.2), "denoise")
    ]);
    for (const [width, height] of [
      [1, 1],
      [3, 5],
      [31, 23],
      [64, 48]
    ]) {
      const constants = uniform(width, height);
      for (const edgeMode of ["open", "closed", "mixed"]) {
        const ao = Uint32Array.from({ length: width * height }, (_, i) => {
          const n = [Math.sin(i * 0.2) * 0.7, Math.cos(i * 0.13) * 0.5, -1],
            l = Math.hypot(...n);
          return encodeDirectional(
            ((i * 79 + (i >>> 2) * 37) % 171) / 255,
            n.map((v) => v / l)
          );
        });
        const geometric = new Uint32Array(width * height).fill(1024 | (1024 << 11));
        const normalsTex = texture("Denoise normals", width, height, "r32uint", geometric);
        const edges = Uint8Array.from(ao, (_, i) =>
          edgeMode === "open" ? 255 : edgeMode === "closed" ? 0 : (i * 113 + 19) & 255
        );
        const a = texture("AO donor fixture", width, height, "r32uint", ao),
          e = texture("Edges donor fixture", width, height, "r8unorm", edges);
        for (let final = 0; final < 2; final++) {
          const p = denoisePipelines[final],
            out = texture("AO denoised", width, height, "r32uint");
          const encoder = device.createCommandEncoder();
          dispatch(
            encoder,
            p,
            bindings(p, [
              { buffer: constants.buffer },
              a.createView(),
              e.createView(),
              out.createView(),
              pointClamp,
              ...(final ? [normalsTex.createView()] : [])
            ]),
            Math.ceil(width / 16),
            Math.ceil(height / 8)
          );
          const decode = await read(encoder, out, width, height);
          device.queue.submit([encoder.finish()]);
          const gpu = await decode(),
            reference = sourceDirectionalDenoise(ao, edges, width, height, !!final);
          const diff = byteDifference(directionalBytes(gpu), directionalBytes(reference));
          results.push({ stage: "denoise", width, height, edgeMode, final: !!final, ...diff });
          // One output byte permits the independently accumulated f64 reference's final half-LSB rounding.
          if (diff.max > 1)
            failures.push(`Denoise ${width}x${height}/${edgeMode}/${final}: ${JSON.stringify(diff)}`);
        }
      }
    }
    // Exercise the complete ping-pong closure, including beta=1e4 restore and
    // the local strength extension. Do not normalize decoded samples first.
    const disabled = await pipeline(xeGtaoDenoiseWgsl(true, 1e4), "denoise");
    for (const [width, height] of [
      [1, 1],
      [3, 5],
      [31, 23]
    ]) {
      const constants = uniform(width, height),
        normals = new Uint32Array(width * height).fill(1024 | (1024 << 11));
      const normalTexture = texture("Joint normals", width, height, "r32uint", normals);
      const input = Uint32Array.from(normals, (_, i) => {
        const n = [Math.sin(i * 0.3) * 0.8, Math.cos(i * 0.17) * 0.5, -1];
        return encodeDirectional(
          0.1 + (0.5 * (i % 7)) / 6,
          n.map((v) => v / Math.hypot(...n))
        );
      });
      const edges = Uint8Array.from(normals, (_, i) => (i * 113 + 19) & 255);
      const edgeTexture = texture("Joint edges", width, height, "r8unorm", edges);
      const original = texture("Joint input", width, height, "r32uint", input);
      for (const count of [0, 1, 2, 3])
        for (const strength of [0, 0.4, 1]) {
          device.queue.writeBuffer(constants.buffer, 80, new Float32Array([strength]));
          let source = original,
            reference = input;
          const command = device.createCommandEncoder();
          for (let index = 0; index < Math.max(1, count); index++) {
            const final = index === Math.max(1, count) - 1;
            const p = final ? (count === 0 ? disabled : denoisePipelines[1]) : denoisePipelines[0];
            const out = texture("Joint ping pong", width, height, "r32uint");
            dispatch(
              command,
              p,
              bindings(p, [
                { buffer: constants.buffer },
                source.createView(),
                edgeTexture.createView(),
                out.createView(),
                pointClamp,
                ...(final ? [normalTexture.createView()] : [])
              ]),
              Math.ceil(width / 16),
              Math.ceil(height / 8)
            );
            reference = sourceDirectionalDenoise(
              reference,
              edges,
              width,
              height,
              final,
              count === 0 ? 1e4 : 1.2,
              strength,
              normals
            );
            source = out;
          }
          const decode = await read(command, source, width, height);
          device.queue.submit([command.finish()]);
          const actual = await decode();
          for (const word of actual) {
            const decoded = decodeDirectional(word);
            if (Math.abs(Math.hypot(...decoded.slice(0, 3)) - 1) > Math.sqrt(3) / 255 + 1e-6)
              failures.push("Joint output direction is not normalized before quantization");
          }
          const numeric = byteDifference(directionalBytes(actual), directionalBytes(reference));
          results.push({ stage: "joint-chain", width, height, count, strength, ...numeric });
          if (numeric.max > 1)
            failures.push(`Joint ${width}/${height}/${count}/${strength}: ${JSON.stringify(numeric)}`);
        }
    }
    const mainOwner = new XeGtaoMainPass(device);
    resources.push(mainOwner);
    await Promise.all(["medium", "high", "ultra"].map((quality) => mainOwner.preparePipelines(quality)));
    const mainPipelines = Object.fromEntries(
      ["medium", "high", "ultra"].map((quality) => [quality, mainOwner.pipelines[quality].requirePrepared()])
    );
    const prefilterPipelines = {
      2: await pipeline(XE_GTAO_PREFILTER_2_WGSL, "prefilter"),
      4: await pipeline(XE_GTAO_PREFILTER_4_WGSL, "prefilter")
    };
    const reducePipeline = await pipeline(XE_GTAO_PREFILTER_REDUCE_WGSL, "reduce_mip");
    const hilbert = texture("Hilbert", 64, 64, "r32uint", lut);
    for (const [width, height] of [
      [64, 48],
      [31, 23],
      [17, 19],
      [1, 1]
    ])
      for (const kind of ["plane", "step", "slope", "clear-hole"]) {
        const constants = uniform(width, height);
        const paddedWidth = Math.ceil(width / 16) * 16,
          paddedHeight = Math.ceil(height / 16) * 16;
        const rawDepth = new Float32Array(width * height),
          depth = new Float32Array(paddedWidth * paddedHeight);
        const normals = new Uint32Array(rawDepth.length).fill(1024 | (1024 << 11));
        for (let y = 0; y < height; y++)
          for (let x = 0; x < width; x++) {
            const z =
              kind === "plane" || kind === "clear-hole"
                ? 4
                : kind === "step"
                  ? x < width / 2
                    ? 3.5
                    : 4
                  : 3 + 0.02 * x;
            const clear =
              kind === "clear-hole" &&
              x >= Math.floor(width / 3) &&
              x < Math.ceil((2 * width) / 3) &&
              y < Math.ceil(height / 2);
            rawDepth[y * width + x] = clear ? 0 : constants.data[5] / z - constants.data[4];
            depth[y * paddedWidth + x] = Math.fround(
              constants.data[5] / Math.fround(rawDepth[y * width + x] + constants.data[4])
            );
          }
        for (let y = 0; y < paddedHeight; y++)
          for (let x = 0; x < paddedWidth; x++) {
            depth[y * paddedWidth + x] =
              depth[Math.min(y, height - 1) * paddedWidth + Math.min(x, width - 1)];
          }
        const mipData = [{ width: paddedWidth, height: paddedHeight, data: depth }];
        for (let mip = 1; mip < 5; mip++) {
          const prev = mipData[mip - 1],
            w = paddedWidth >> mip,
            h = paddedHeight >> mip,
            data = new Float32Array(w * h);
          for (let y = 0; y < h; y++)
            for (let x = 0; x < w; x++) {
              const v = [
                prev.data[y * 2 * prev.width + x * 2],
                prev.data[y * 2 * prev.width + x * 2 + 1],
                prev.data[(y * 2 + 1) * prev.width + x * 2],
                prev.data[(y * 2 + 1) * prev.width + x * 2 + 1]
              ];
              const z = Math.max(...v),
                r = 0.75 * constants.data[12] * constants.data[14],
                range = constants.data[13] * r;
              const weights = v.map((d) =>
                Math.max(0, Math.min(1, (z - d) * (-1 / range) + (r * (1 - constants.data[13])) / range + 1))
              );
              data[y * w + x] =
                v.reduce((sum, d, i) => sum + d * weights[i], 0) / weights.reduce((sum, d) => sum + d, 0);
            }
          mipData.push({ width: w, height: h, data });
        }
        const depthChain = device.createTexture({
          label: "Source weighted depth chain",
          size: [paddedWidth, paddedHeight],
          format: "r32float",
          mipLevelCount: 5,
          usage:
            GPUTextureUsage.TEXTURE_BINDING |
            GPUTextureUsage.COPY_DST |
            GPUTextureUsage.COPY_SRC |
            GPUTextureUsage.STORAGE_BINDING
        });
        resources.push(depthChain);
        for (let mip = 0; mip < 5; mip++) {
          const m = mipData[mip];
          device.queue.writeTexture(
            { texture: depthChain, mipLevel: mip },
            m.data,
            { bytesPerRow: m.width * 4 },
            [m.width, m.height]
          );
        }
        const n = texture("Source normals", width, height, "r32uint", normals);
        const depthInput = texture("Reverse Z upload", width, height, "r32float", rawDepth);
        const raw = device.createTexture({
          size: [width, height],
          format: "depth32float",
          usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.RENDER_ATTACHMENT
        });
        resources.push(raw);
        const depthPipeline = await device.createRenderPipelineAsync({
          layout: "auto",
          vertex: {
            module: device.createShaderModule({
              code: `@vertex fn vs(@builtin(vertex_index) i:u32)->@builtin(position) vec4f {return vec4f(f32((i<<1u)&2u)*2.-1.,f32(i&2u)*2.-1.,0.,1.);}`
            }),
            entryPoint: "vs"
          },
          fragment: {
            module: device.createShaderModule({
              code: `@group(0) @binding(0) var depth:texture_2d<f32>; @fragment fn fs(@builtin(position) p:vec4f)->@builtin(frag_depth) f32{return textureLoad(depth,vec2i(p.xy),0).x;}`
            }),
            entryPoint: "fs",
            targets: []
          },
          depthStencil: { format: "depth32float", depthWriteEnabled: true, depthCompare: "always" }
        });
        let encoder = device.createCommandEncoder();
        const pass = encoder.beginRenderPass({
          colorAttachments: [],
          depthStencilAttachment: {
            view: raw.createView(),
            depthClearValue: 0,
            depthLoadOp: "clear",
            depthStoreOp: "store"
          }
        });
        pass.setPipeline(depthPipeline);
        pass.setBindGroup(
          0,
          device.createBindGroup({
            layout: depthPipeline.getBindGroupLayout(0),
            entries: [{ binding: 0, resource: depthInput.createView() }]
          })
        );
        pass.draw(3);
        pass.end();
        device.queue.submit([encoder.finish()]);
        for (const profile of [2, 4]) {
          const mipView = (mip) => depthChain.createView({ baseMipLevel: mip, mipLevelCount: 1 });
          const command = device.createCommandEncoder(),
            prefilter = prefilterPipelines[profile];
          dispatch(
            command,
            prefilter,
            bindings(prefilter, [
              { buffer: constants.buffer },
              raw.createView(),
              ...Array.from({ length: profile }, (_, mip) => mipView(mip))
            ]),
            paddedWidth / 16,
            paddedHeight / 16
          );
          for (let mip = profile; mip < 5; mip++) {
            dispatch(
              command,
              reducePipeline,
              bindings(reducePipeline, [{ buffer: constants.buffer }, mipView(mip - 1), mipView(mip)]),
              Math.ceil((paddedWidth >> mip) / 8),
              Math.ceil((paddedHeight >> mip) / 8)
            );
          }
          const decoders = Array.from({ length: 5 }, (_, mip) => readMipFloats(command, depthChain, mip));
          device.queue.submit([command.finish()]);
          let maxRelative = 0;
          for (let mip = 0; mip < 5; mip++) {
            const actual = await decoders[mip]();
            for (let i = 0; i < actual.length; i++)
              maxRelative = Math.max(
                maxRelative,
                Math.abs(actual[i] - mipData[mip].data[i]) / Math.max(1, mipData[mip].data[i])
              );
          }
          results.push({ stage: "preparation", profile, width, height, kind, maxRelative });
          if (maxRelative > 2e-6)
            failures.push(`Weighted mip ${width}x${height}/${kind}/${profile}: ${maxRelative}`);
        }
        for (const quality of ["medium", "high", "ultra"]) {
          const p = mainPipelines[quality],
            out = texture("Main raw", width, height, "r32uint"),
            edges = texture("Main edges", width, height, "r8unorm");
          encoder = device.createCommandEncoder();
          const group = bindings(p, [
            { buffer: constants.buffer },
            raw.createView(),
            n.createView(),
            depthChain.createView(),
            hilbert.createView(),
            out.createView(),
            edges.createView(),
            mainOwner.pointClamp
          ]);
          dispatch(encoder, p, group, Math.ceil(width / 8), Math.ceil(height / 8));
          const decode = await read(encoder, out, width, height),
            decodeEdges = await read(encoder, edges, width, height);
          device.queue.submit([encoder.finish()]);
          const packedGpu = await decode(),
            gpu = Uint8Array.from(packedGpu, (v) => v >>> 24),
            gpuEdges = await decodeEdges();
          const reference = sourceMain({
            width,
            height,
            constants: constants.data,
            mips: mipData,
            normals,
            rawDepth,
            quality
          });
          const diff = byteDifference(gpu, reference.raw),
            edgeDiff = byteDifference(gpuEdges, reference.edges);
          const directionDiff = byteDifference(
            directionalBytes(packedGpu),
            directionalBytes(reference.directional)
          );
          if (directionDiff.max > 1)
            failures.push(`Bent Main ${width}/${kind}/${quality}: ${JSON.stringify(directionDiff)}`);
          results.push({
            stage: "main",
            width,
            height,
            kind,
            quality,
            ...diff,
            direction: directionDiff,
            edges: edgeDiff
          });
          if (diff.max > 1 || edgeDiff.max > 0)
            failures.push(`Main ${kind}/${quality}: ${JSON.stringify({ diff, edgeDiff })}`);
          // Repeated fixed-index frames are identical: they cannot provide temporal supersampling.
          if (kind === "step" && quality === "high" && width === 64) {
            const phases = [];
            for (let phase = 0; phase < 64; phase++) {
              device.queue.writeBuffer(constants.buffer, 15 * 4, new Float32Array([phase]));
              const command = device.createCommandEncoder();
              dispatch(command, p, group, Math.ceil(width / 8), Math.ceil(height / 8));
              const decodePhase = await read(command, out, width, height);
              device.queue.submit([command.finish()]);
              const phasePacked = await decodePhase(),
                noisy = Uint8Array.from(phasePacked, (v) => v >>> 24);
              if (phase === 0 && byteDifference(noisy, gpu).max !== 0)
                throw new Error("Fixed-phase Main changed across identical submissions");
              if ([1, 17, 63].includes(phase)) {
                const referencePhase = sourceMain({
                  width,
                  height,
                  constants: constants.data,
                  mips: mipData,
                  normals,
                  rawDepth,
                  quality,
                  noiseIndex: phase
                });
                const d = byteDifference(
                  directionalBytes(phasePacked),
                  directionalBytes(referencePhase.directional)
                );
                results.push({ stage: "phase-main", phase, ...d });
                if (d.max > 1) failures.push(`Phase ${phase}: ${JSON.stringify(d)}`);
              }
              const one = sourceDenoise(noisy, gpuEdges, width, height, true);
              const intermediate = sourceDenoise(
                sourceDenoise(noisy, gpuEdges, width, height, false),
                gpuEdges,
                width,
                height,
                false
              );
              const three = sourceDenoise(intermediate, gpuEdges, width, height, true);
              phases.push({ one, three });
            }
            const errorToMean = (key) => {
              let squared = 0,
                count = 0;
              for (let y = 4; y < height - 4; y++)
                for (let x = width / 2 + 1; x < width / 2 + 10; x++) {
                  const at = y * width + x,
                    mean = phases.reduce((sum, phase) => sum + phase[key][at], 0) / 64;
                  squared += (phases[0][key][at] - mean) ** 2;
                  count++;
                }
              return Math.sqrt(squared / count);
            };
            results.push({
              stage: "noise",
              phaseCount: 64,
              onePassErrorToPhaseMean: errorToMean("one"),
              threePassErrorToPhaseMean: errorToMean("three"),
              units: "8-bit visibility",
              note: "Ideal phase mean diagnostic, not a TAA quality claim"
            });
            device.queue.writeBuffer(constants.buffer, 15 * 4, new Float32Array([0]));
          }
          if ([64, 31].includes(width) && ["step", "slope"].includes(kind)) {
            for (const [distribution, thin] of [
              [1.3, 0.35],
              [2.7, 0.7]
            ]) {
              const tuned = constants.data.slice();
              tuned[16] = distribution;
              tuned[17] = thin;
              device.queue.writeBuffer(constants.buffer, 0, tuned);
              const command = device.createCommandEncoder();
              dispatch(command, p, group, Math.ceil(width / 8), Math.ceil(height / 8));
              const readRaw = await read(command, out, width, height);
              const readEdges = await read(command, edges, width, height);
              device.queue.submit([command.finish()]);
              const actualPacked = await readRaw(),
                actualRaw = Uint8Array.from(actualPacked, (v) => v >>> 24),
                actualEdges = await readEdges();
              const expected = sourceMain({
                width,
                height,
                constants: tuned,
                mips: mipData,
                normals,
                rawDepth,
                quality
              });
              const numeric = byteDifference(
                  directionalBytes(actualPacked),
                  directionalBytes(expected.directional)
                ),
                edgeNumeric = byteDifference(actualEdges, expected.edges);
              results.push({
                stage: "dynamic-main",
                width,
                height,
                kind,
                quality,
                distribution,
                thin,
                ...numeric,
                edges: edgeNumeric
              });
              if (numeric.max > 1 || edgeNumeric.max > 0)
                failures.push(
                  `Dynamic Main ${width}/${kind}/${quality}/${distribution}/${thin}: ${JSON.stringify({ numeric, edgeNumeric })}`
                );
            }
            device.queue.writeBuffer(constants.buffer, 0, constants.data);
          }
        }
      }
    if (failures.length) throw new Error(JSON.stringify({ failures, results }));
    return { ok: true, results };
  } finally {
    await device.queue.onSubmittedWorkDone();
    for (const value of resources) value.destroy();
  }
}
