import { decodeFloat16, encodeFloat16 } from "../../.test-dist/core/Float16.js";
import { XeGtaoMainPass } from "../../.test-dist/render/ao/XeGtaoMainPass.js";
import { xeGtaoFilterWgsl } from "../../.test-dist/shaders/xegtao/xegtao_filter.js";
import { AO_PROFILES } from "../../.test-dist/render/ao/AmbientOcclusionSettings.js";
import { packXeGtaoPreparation } from "../../.test-dist/render/ao/XeGtaoPreparationAbi.js";
import { buildXeGtaoHilbertLut } from "../../.test-dist/render/ao/XeGtaoNoise.js";
import {
  XE_GTAO_PREFILTER_2_WGSL,
  XE_GTAO_PREFILTER_4_WGSL,
  XE_GTAO_PREFILTER_REDUCE_WGSL
} from "../../.test-dist/shaders/xegtao/xegtao_preparation.js";
import {
  sourceMain,
  byteDifference,
  hilbertIndex,
  encodeDirectional,
  decodeDirectional,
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
    const bpp =
      tex.format === "r32uint" ? 4 : tex.format === "rgba32uint" ? 16 : tex.format === "r16float" ? 2 : 1;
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
      const out =
        bpp === 4
          ? new Uint32Array(flat.buffer)
          : bpp === 2
            ? Float32Array.from(new Uint16Array(flat.buffer), decodeFloat16)
            : flat;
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
    const mainOwner = new XeGtaoMainPass(device);
    resources.push(mainOwner);
    await Promise.all(
      ["performance", "fast", "directional", "reference"].map((mode) => mainOwner.preparePipelines(mode))
    );
    const mainPipelines = Object.fromEntries(
      ["performance", "fast", "directional", "reference"].map((mode) => [
        mode,
        mainOwner.pipelines[mode].requirePrepared()
      ])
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
        const normals = Array.from({ length: rawDepth.length }, () => [0, 0, -1]);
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
        const normalize = (a) => {
          const length = Math.hypot(...a);
          return a.map((v) => v / length);
        };
        const position = (x, y, z) => [
          (constants.data[8] * ((x + 0.5) / width) + constants.data[10]) * z,
          (constants.data[9] * ((y + 0.5) / height) + constants.data[11]) * z,
          z
        ];
        const subtract = (a, b) => a.map((v, i) => v - b[i]);
        const cross = (a, b) => [
          a[1] * b[2] - a[2] * b[1],
          a[2] * b[0] - a[0] * b[2],
          a[0] * b[1] - a[1] * b[0]
        ];
        const clamp = (v, low, high) => Math.min(high, Math.max(low, v));
        for (let y = 0; y < height; y++)
          for (let x = 0; x < width; x++) {
            if (rawDepth[y * width + x] === 0) continue;
            const load = (sx, sy) => depth[clamp(sy, 0, height - 1) * paddedWidth + clamp(sx, 0, width - 1)];
            const z = load(x, y),
              adjacent = [load(x - 1, y), load(x + 1, y), load(x, y - 1), load(x, y + 1)];
            const delta = adjacent.map((v) => v - z),
              slope = [(delta[1] - delta[0]) / 2, (delta[3] - delta[2]) / 2];
            const adjusted = [
              delta[0] + slope[0],
              delta[1] - slope[0],
              delta[2] + slope[1],
              delta[3] - slope[1]
            ];
            const edge = delta.map((v, i) =>
              clamp(1.25 - Math.min(Math.abs(v), Math.abs(adjusted[i])) / Math.max(z * 0.011, 1e-10), 0, 1)
            );
            const center = position(x, y, z);
            const vectors = [
              [x - 1, y],
              [x, y - 1],
              [x + 1, y],
              [x, y + 1]
            ].map(([sx, sy]) => normalize(subtract(position(sx, sy, load(sx, sy)), center)));
            const weights = [edge[0] * edge[2], edge[2] * edge[1], edge[1] * edge[3], edge[3] * edge[0]].map(
              (w) => Math.min(1, w + 0.01)
            );
            const sum = [0, 0, 0];
            for (let i = 0; i < 4; i++) {
              const c = cross(vectors[i], vectors[(i + 1) % 4]);
              for (let j = 0; j < 3; j++) sum[j] += c[j] * weights[i];
            }
            normals[y * width + x] = normalize(sum);
          }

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
        for (const mode of ["performance", "fast", "directional", "reference"]) {
          const profile = AO_PROFILES[mode],
            workWidth = Math.ceil(width / profile.rate),
            workHeight = Math.ceil(height / profile.rate);
          const p = mainPipelines[mode];
          const output = texture("V3 Main", workWidth, workHeight, profile.rawFormat);
          const guide = texture("V3 guide", workWidth, workHeight, "rgba32uint");
          const encoder = device.createCommandEncoder();
          const group = device.createBindGroup({
            layout: mainOwner.layouts[mode],
            entries: [
              { binding: 0, resource: { buffer: constants.buffer } },
              { binding: 1, resource: raw.createView() },
              { binding: 3, resource: depthChain.createView() },
              { binding: 4, resource: hilbert.createView() },
              { binding: 5, resource: output.createView() },
              { binding: 6, resource: guide.createView() }
            ]
          });
          dispatch(encoder, p, group, Math.ceil(workWidth / 8), Math.ceil(workHeight / 8));
          const decode = await read(encoder, output, workWidth, workHeight);
          device.queue.submit([encoder.finish()]);
          const actual = await decode();
          const expected = sourceMain({
            width,
            height,
            constants: constants.data,
            mips: mipData,
            normals,
            rawDepth,
            mode
          });
          const scalar = profile.directional
            ? Uint8Array.from(actual, (word) => word >>> 24)
            : Float32Array.from(actual, (v) => Math.round(v * 255));
          if (!profile.directional)
            expected.raw = Float32Array.from(expected.raw, (v) => Math.round(v * 255));
          const difference = byteDifference(scalar, expected.raw);
          if (difference.max > 1)
            failures.push(`V3 ${mode}/${width}x${height}/${kind}: ${JSON.stringify(difference)}`);
          if (profile.directional) {
            const diff = byteDifference(directionalBytes(actual), directionalBytes(expected.directional));
            if (diff.max > 2) failures.push(`V3 bent ${mode}/${kind}: ${JSON.stringify(diff)}`);
          }
          results.push({ stage: "main", mode, width, height, kind, ...difference });
        }
      }
    // Independent finite fixed-filter and odd-size reconstruction fixtures.
    for (const mode of ["performance", "fast", "directional", "reference"]) {
      const profile = AO_PROFILES[mode];
      const width = 7,
        height = 5,
        workWidth = Math.ceil(width / profile.rate),
        workHeight = Math.ceil(height / profile.rate);
      const constants = uniform(width, height);
      const guideData = new Uint32Array(workWidth * workHeight * 4);
      const signalData = profile.directional
        ? new Uint32Array(workWidth * workHeight)
        : new Uint16Array(workWidth * workHeight);
      const view = new DataView(new ArrayBuffer(4));
      for (let y = 0; y < workHeight; y++)
        for (let x = 0; x < workWidth; x++) {
          const i = y * workWidth + x,
            z = x < 2 ? 4 : 12;
          view.setFloat32(0, z, true);
          guideData.set(
            [
              y * profile.rate * width + x * profile.rate,
              view.getUint32(0, true),
              1024 | (1024 << 11),
              256 | 255
            ],
            i * 4
          );
          const visibility = (x + 2 * y + 1) / (workWidth + 2 * workHeight + 1);
          signalData[i] = profile.directional
            ? encodeDirectional(visibility, [0, 0, -1])
            : encodeFloat16(visibility);
        }
      const guides = device.createTexture({
        size: [workWidth, workHeight],
        format: "rgba32uint",
        usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST
      });
      resources.push(guides);
      device.queue.writeTexture({ texture: guides }, guideData, { bytesPerRow: workWidth * 16 }, [
        workWidth,
        workHeight
      ]);
      const signal = texture(
        "independent filter signal",
        workWidth,
        workHeight,
        profile.rawFormat,
        signalData
      );
      if (profile.filters) {
        const p = await pipeline(xeGtaoFilterWgsl(mode, false), "main"),
          output = texture("fixed filter out", workWidth, workHeight, profile.rawFormat);
        const encoder = device.createCommandEncoder();
        dispatch(
          encoder,
          p,
          bindings(p, [
            { buffer: constants.buffer },
            signal.createView(),
            guides.createView(),
            output.createView()
          ]),
          Math.ceil(workWidth / 8),
          Math.ceil(workHeight / 8)
        );
        const decoded = await read(encoder, output, workWidth, workHeight);
        device.queue.submit([encoder.finish()]);
        const actual = await decoded();
        let error = 0;
        const vis = (i) =>
          profile.directional ? (signalData[i] >>> 24) / 255 : decodeFloat16(signalData[i]);
        for (let y = 0; y < workHeight; y++)
          for (let x = 0; x < workWidth; x++) {
            let total = 0,
              weights = 0;
            for (let dy = -1; dy <= 1; dy++)
              for (let dx = -1; dx <= 1; dx++) {
                const sx = Math.max(0, Math.min(workWidth - 1, x + dx)),
                  sy = Math.max(0, Math.min(workHeight - 1, y + dy));
                // Fixed planes are parallel: depth plane rejection is exact.
                if (x < 2 !== sx < 2) continue;
                const weight = Math.exp(-0.5 * (dx * dx + dy * dy));
                total += vis(sy * workWidth + sx) * weight;
                weights += weight;
              }
            const expected = Math.round((total / weights) * 255),
              value = profile.directional
                ? actual[y * workWidth + x] >>> 24
                : Math.round(actual[y * workWidth + x] * 255);
            error = Math.max(error, Math.abs(value - expected));
          }
        if (error > 1) failures.push(`fixed filter ${mode}: ${error}`);
        results.push({ stage: "fixed-filter", mode, maxByteError: error });
      }
      if (!profile.directional) {
        const packed = (value) => new Uint32Array(new Float32Array([value]).buffer)[0];
        const unpacked = (bits) => new Float32Array(new Uint32Array([bits]).buffer)[0];
        const safeNormal = (normal) => {
          const length = Math.hypot(...normal);
          return normal.map((value) => value / length);
        };
        const planeNormal = safeNormal([0.18, -0.09, -1]);
        const encodedNormal = Math.round((planeNormal[0] * 0.5 + 0.5) * 2047) |
          (Math.round((planeNormal[1] * 0.5 + 0.5) * 2047) << 11) |
          (Math.round((planeNormal[2] * 0.5 + 0.5) * 1023) << 22);
        const normal = safeNormal([(encodedNormal & 2047) / 2047 * 2 - 1,
          ((encodedNormal >>> 11) & 2047) / 2047 * 2 - 1,
          (encodedNormal >>> 22) / 1023 * 2 - 1]);
        const position = (x, y, z) => [(constants.data[8] * (x + 0.5) / width + constants.data[10]) * z,
          (constants.data[9] * (y + 0.5) / height + constants.data[11]) * z, z];
        const viewDepth = (rawVal) =>
          Math.min(3.402823466e38, constants.data[5] / Math.max(rawVal + constants.data[4], 1e-30));
        const calcEdges = (zc, l, r, t, b) => {
          const d = [l - zc, r - zc, t - zc, b - zc];
          const lr = (d[1] - d[0]) * 0.5, tb = (d[3] - d[2]) * 0.5;
          const adj = [d[0] + lr, d[1] - lr, d[2] + tb, d[3] - tb];
          const denom = Math.max(zc * 0.011, 1e-10);
          return d.map((v, i) => Math.max(0, Math.min(1, 1.25 - Math.min(Math.abs(v), Math.abs(adj[i])) / denom)));
        };
        const edgeConnection = (a, b, dx, dy) => {
          const ea = [(a >>> 6) & 3, (a >>> 4) & 3, (a >>> 2) & 3, a & 3].map((v) => v / 3);
          const eb = [(b >>> 6) & 3, (b >>> 4) & 3, (b >>> 2) & 3, b & 3].map((v) => v / 3);
          let w = 1;
          if (dx < 0) w *= ea[0] * eb[1];
          if (dx > 0) w *= ea[1] * eb[0];
          if (dy < 0) w *= ea[2] * eb[3];
          if (dy > 0) w *= ea[3] * eb[2];
          return w;
        };
        const planeWeightFn = (a, b, n) => {
          const err = Math.abs((b[0] - a[0]) * n[0] + (b[1] - a[1]) * n[1] + (b[2] - a[2]) * n[2]);
          const tol = Math.max(0.002, a[2] * 0.002);
          if (err > tol * 4) return 0;
          const w = Math.max(0, 1 - (err / Math.max(tol, 1e-10)) * 0.25);
          return w * w;
        };
        for (let phase = 0; phase < 4; phase++) {
          const depths = new Float32Array(width * height);
          const values = new Float32Array(width * height);
          for (let y = 0; y < height; y++) {
            for (let x = 0; x < width; x++) {
              const ray = position(x, y, 1);
              const z = x === 3 ? 1.5 : -4 / (normal[0] * ray[0] + normal[1] * ray[1] + normal[2]);
              depths[y * width + x] = z;
              values[y * width + x] = constants.data[5] / z - constants.data[4];
              if (x === width - 1 && y === 0) {
                values[y * width + x] = 0;
              }
            }
          }
          const currentGuides = guideData.slice();
          for (let y = 0; y < workHeight; y++) {
            for (let x = 0; x < workWidth; x++) {
              const sourceX = Math.min(x * 2, width - 1);
              const sourceY = Math.min(y * 2, height - 1);
              const index = y * workWidth + x;
              const valid = values[sourceY * width + sourceX] > 0 && index !== 1;
              currentGuides.set([sourceY * width + sourceX, packed(depths[sourceY * width + sourceX]),
                encodedNormal >>> 0, (valid ? 256 : 0) | ((index * 47) & 255)], index * 4);
            }
          }
          const currentConstants = new Float32Array(constants.data);
          currentConstants[15] = phase;
          device.queue.writeBuffer(constants.buffer, 0, currentConstants);
          device.queue.writeTexture({ texture: guides }, currentGuides, { bytesPerRow: workWidth * 16 }, [workWidth, workHeight]);
          const depthUpload = texture("Q1 slope thin edge raw", width, height, "r32float", values);
          const depthTexture = device.createTexture({ size: [width, height], format: "depth32float",
            usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING });
          resources.push(depthTexture);
          const raster = await device.createRenderPipelineAsync({
            layout: "auto",
            vertex: { module: device.createShaderModule({ code: "@vertex fn vs(@builtin(vertex_index) index:u32)->@builtin(position) vec4f {return vec4f(f32((index<<1u)&2u)*2.-1.,f32(index&2u)*2.-1.,0.,1.);}" }), entryPoint: "vs" },
            fragment: { module: device.createShaderModule({ code: "@group(0) @binding(0) var source:texture_2d<f32>; @fragment fn fs(@builtin(position) pixel:vec4f)->@builtin(frag_depth) f32 {return textureLoad(source,vec2i(pixel.xy),0).x;}" }), entryPoint: "fs", targets: [] },
            depthStencil: { format: "depth32float", depthWriteEnabled: true, depthCompare: "always" }
          });
          const encoder = device.createCommandEncoder();
          const rasterPass = encoder.beginRenderPass({ colorAttachments: [], depthStencilAttachment: {
            view: depthTexture.createView(), depthLoadOp: "clear", depthStoreOp: "store", depthClearValue: 0
          } });
          rasterPass.setPipeline(raster);
          rasterPass.setBindGroup(0, bindings(raster, [depthUpload.createView()]));
          rasterPass.draw(3);
          rasterPass.end();
          const compute = await pipeline(xeGtaoFilterWgsl(mode, true), "main");
          const result = texture("Q1 independent output", width, height, profile.format);
          dispatch(encoder, compute, bindings(compute, [{ buffer: constants.buffer }, signal.createView(),
            guides.createView(), result.createView(), depthTexture.createView()]), 1, 1);
          const decode = await read(encoder, result, width, height);
          device.queue.submit([encoder.finish()]);
          const actual = await decode();
          let error = 0;
          const zAt = (sx, sy) => viewDepth(values[Math.max(0, Math.min(height - 1, sy)) * width + Math.max(0, Math.min(width - 1, sx))]);
          for (let y = 0; y < height; y++) {
            for (let x = 0; x < width; x++) {
              const rawV = values[y * width + x];
              let visibility = 1;
              if (rawV > 0) {
                const z = viewDepth(rawV);
                const center = position(x, y, z);
                const zl = zAt(x - 1, y), zr = zAt(x + 1, y), zt = zAt(x, y - 1), zb = zAt(x, y + 1);
                const fe = calcEdges(z, zl, zr, zt, zb);
                const dxv = fe[1] >= fe[0]
                  ? position(x + 1, y, zr).map((v, i) => v - center[i])
                  : center.map((v, i) => v - position(x - 1, y, zl)[i]);
                const dyv = fe[3] >= fe[2]
                  ? position(x, y + 1, zb).map((v, i) => v - center[i])
                  : center.map((v, i) => v - position(x, y - 1, zt)[i]);
                const cn = [dxv[1] * dyv[2] - dxv[2] * dyv[1], dxv[2] * dyv[0] - dxv[0] * dyv[2], dxv[0] * dyv[1] - dxv[1] * dyv[0]];
                const fn = safeNormal(cn);
                const fbits = (Math.round(fe[0] * 2.9) << 6) | (Math.round(fe[1] * 2.9) << 4) | (Math.round(fe[2] * 2.9) << 2) | Math.round(fe[3] * 2.9);
                let total = 0, weights = 0;
                for (let index = 0; index < workWidth * workHeight; index++) {
                  const guide = currentGuides.subarray(index * 4, index * 4 + 4);
                  if (!(guide[3] & 256)) continue;
                  const sourceX = guide[0] % width, sourceY = Math.floor(guide[0] / width);
                  const distanceX = (sourceX - x) / 2, distanceY = (sourceY - y) / 2;
                  const spatial = Math.max(0, 1 - Math.abs(distanceX)) * Math.max(0, 1 - Math.abs(distanceY));
                  if (spatial <= 0) continue;
                  const representative = position(sourceX, sourceY, unpacked(guide[1]));
                  const sourcePlane = planeWeightFn(representative, center, normal);
                  const targetPlane = planeWeightFn(center, representative, fn);
                  const nd = Math.max(0, fn[0] * normal[0] + fn[1] * normal[1] + fn[2] * normal[2]);
                  const normalWeight = nd ** 16;
                  const conn = edgeConnection(fbits, guide[3], Math.sign(distanceX), Math.sign(distanceY));
                  const weight = spatial * Math.min(targetPlane, sourcePlane) * normalWeight * (0.25 + 0.75 * conn);
                  weights += weight;
                  total += decodeFloat16(signalData[index]) * weight;
                }
                visibility = weights <= 1e-6 ? 1 : total / weights;
              }
              const expected = Math.round(Math.max(0.03, Math.min(1, visibility) ** constants.data[18]) * 255);
              error = Math.max(error, Math.abs(expected - actual[y * width + x]));
            }
          }
          if (error > 1) failures.push(`Q1 ${mode} phase${phase}: ${error}`);
          results.push({ stage: "Q1-source-plane-slope-thin-invalid-odd", mode, phase, maxByteError: error });
        }
        device.queue.writeBuffer(constants.buffer, 0, constants.data);
        device.queue.writeTexture({ texture: guides }, guideData, { bytesPerRow: workWidth * 16 }, [workWidth, workHeight]);
      }
      const sourceDepth = texture(
        "resolve depth upload",
        width,
        height,
        "r32float",
        new Float32Array(width * height).fill(constants.data[5] / 4 - constants.data[4])
      );
      const raw = device.createTexture({
        size: [width, height],
        format: "depth32float",
        usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.RENDER_ATTACHMENT
      });
      resources.push(raw);
      const raster = await device.createRenderPipelineAsync({
        layout: "auto",
        vertex: {
          module: device.createShaderModule({
            code: `@vertex fn vs(@builtin(vertex_index) i:u32)->@builtin(position) vec4f {return vec4f(f32((i<<1u)&2u)*2.-1.,f32(i&2u)*2.-1.,0.,1.);}`
          }),
          entryPoint: "vs"
        },
        fragment: {
          module: device.createShaderModule({
            code: `@group(0) @binding(0) var source:texture_2d<f32>;@fragment fn fs(@builtin(position) p:vec4f)->@builtin(frag_depth) f32{return textureLoad(source,vec2i(p.xy),0).x;}`
          }),
          entryPoint: "fs",
          targets: []
        },
        depthStencil: { format: "depth32float", depthWriteEnabled: true, depthCompare: "always" }
      });
      const encoder = device.createCommandEncoder(),
        pass = encoder.beginRenderPass({
          colorAttachments: [],
          depthStencilAttachment: {
            view: raw.createView(),
            depthLoadOp: "clear",
            depthStoreOp: "store",
            depthClearValue: 0
          }
        });
      pass.setPipeline(raster);
      pass.setBindGroup(
        0,
        device.createBindGroup({
          layout: raster.getBindGroupLayout(0),
          entries: [{ binding: 0, resource: sourceDepth.createView() }]
        })
      );
      pass.draw(3);
      pass.end();
      const p = await pipeline(xeGtaoFilterWgsl(mode, true), "main"),
        output = texture("resolved", width, height, profile.format);
      const strength = new Float32Array(constants.data);
      strength[20] = 0.375;
      device.queue.writeBuffer(constants.buffer, 0, strength);
      dispatch(
        encoder,
        p,
        bindings(p, [
          { buffer: constants.buffer },
          signal.createView(),
          guides.createView(),
          output.createView(),
          raw.createView()
        ]),
        1,
        1
      );
      const decoded = await read(encoder, output, width, height);
      device.queue.submit([encoder.finish()]);
      const actual = await decoded();
      let error = 0;
      for (let y = 0; y < height; y++)
        for (let x = 0; x < width; x++) {
          const wx = x / profile.rate,
            wy = y / profile.rate;
          let total = 0,
            weights = 0;
          for (let dy = 0; dy < 2; dy++)
            for (let dx = 0; dx < 2; dx++) {
              const sx = Math.floor(wx) + dx,
                sy = Math.floor(wy) + dy;
              if (sx < 0 || sy < 0 || sx >= workWidth || sy >= workHeight || sx >= 2) continue;
              const fx = wx - Math.floor(wx),
                fy = wy - Math.floor(wy),
                weight = (dx ? fx : 1 - fx) * (dy ? fy : 1 - fy);
              total +=
                (profile.directional
                  ? (signalData[sy * workWidth + sx] >>> 24) / 255
                  : decodeFloat16(signalData[sy * workWidth + sx])) * weight;
              weights += weight;
            }
          const visibility =
            profile.rate === 1
              ? (signalData[y * workWidth + x] >>> 24) / 255
              : weights > 1e-6
                ? total / weights
                : 1;
          const expected = Math.round(
              (1 -
                0.375 *
                  (1 -
                    (profile.directional ? visibility : Math.max(0.03, visibility ** constants.data[18])))) *
                255
            ),
            value = profile.directional ? actual[y * width + x] >>> 24 : actual[y * width + x];
          error = Math.max(error, Math.abs(expected - value));
        }
      if (error > 1) failures.push(`resolve ${mode}: ${error}`);
      results.push({ stage: "depth-aware-resolve-strength-neutral", mode, maxByteError: error });
    }
    if (failures.length) throw new Error(failures.join("\n"));
    return { ok: true, results, failures };
  } finally {
    await device.queue.onSubmittedWorkDone();
    for (const resource of resources) resource.destroy();
  }
}
