import assert from "node:assert/strict";
import { ImageTextureTranscoder, imageGpuFormat } from "../../.test-dist/gpu/ImageTextureTranscoder.js";
import { cookImageTexture } from "../../.test-dist/assets/codec/ImageTextureCook.js";
import { encodeCanonicalPng } from "../../.test-dist/assets/codec/ImageTextureImport.js";
import { CookedAssetPreparation } from "../../.test-dist/assets/codec/CookedAssetPreparation.js";
import { ImageTextureSource } from "../../.test-dist/assets/ImageTextureSource.js";
import { imageMipCount, imageTextureHash } from "../../.test-dist/assets/ImageTextureProduct.js";

function createCommand(device) {
  const encoder = device.createCommandEncoder();
  const observers = [];
  return {
    gpu_encoder: encoder,
    observeSubmission(observer) {
      observers.push(observer);
    },
    async submit() {
      device.queue.submit([encoder.finish()]);
      const fence = device.queue.onSubmittedWorkDone();
      for (const observer of observers) observer.submitted(fence);
      await fence;
    },
    abort() {
      for (const observer of observers) observer.aborted(new Error("aborted"));
    }
  };
}

async function openSyntheticLease(semantic, width, height, rgba, { mips = "runtime" } = {}) {
  const payloads = new Map();
  const inputs = [];
  if (mips === "runtime") {
    inputs.push({ width, height, rgba });
  } else {
    let mw = width, mh = height;
    let cur = rgba;
    for (let m = 0; m < imageMipCount(width, height); m++) {
      inputs.push({ width: mw, height: mh, rgba: cur });
      mw = Math.max(1, Math.floor(mw / 2));
      mh = Math.max(1, Math.floor(mh / 2));
      cur = new Uint8Array(mw * mh * 4).fill(255);
    }
  }
  const result = await cookImageTexture(
    {
      semantic,
      inputs,
      quality: "high",
      mode: "resident",
      mips,
      addressU: "clamp-to-edge",
      addressV: "clamp-to-edge",
      toolHash: await imageTextureHash(new TextEncoder().encode("mit-bc-oracle-v1"))
    },
    {
      imageCodec: "png",
      encodeAvif: encodeCanonicalPng,
      async put(hash, bytes) {
        payloads.set(hash, bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength));
        return `${hash}.png`;
      }
    }
  );
  const preparation = new CookedAssetPreparation({ maxWorkers: 1 });
  preparation.importImage = async () => ({ directory: result.directory, payloads, decodeMs: 0, release() {} });
  const { source } = await ImageTextureSource.importWeb(
    {
      input: new ArrayBuffer(1),
      width,
      height,
      semantic,
      exactAlpha: false,
      addressU: "clamp-to-edge",
      addressV: "clamp-to-edge"
    },
    undefined,
    preparation
  );
  const [lease] = await source.read([0]);
  return {
    plane: source.directory.planes[0],
    lease,
    cleanup() {
      source.close();
      preparation.dispose();
    }
  };
}

async function readSampledPixels(device, texture, { x = 0, y = 0, width, height, layer = 0, mip = 0 }) {
  const module = device.createShaderModule({
    code: /* wgsl */ `
@group(0) @binding(0) var src: texture_2d_array<f32>;
@group(0) @binding(1) var<storage, read_write> out: array<vec4<f32>>;
@compute @workgroup_size(8, 8)
fn main(@builtin(global_invocation_id) id: vec3<u32>) {
  if (id.x >= ${width}u || id.y >= ${height}u) { return; }
  out[id.y * ${width}u + id.x] = textureLoad(src, vec2<i32>(i32(id.x) + ${x}, i32(id.y) + ${y}), ${layer}, ${mip});
}
`
  });
  const pipeline = await device.createComputePipelineAsync({
    layout: "auto",
    compute: { module, entryPoint: "main" }
  });
  const outBuf = device.createBuffer({
    size: width * height * 16,
    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC
  });
  const readBuf = device.createBuffer({
    size: width * height * 16,
    usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ
  });
  const enc = device.createCommandEncoder();
  const pass = enc.beginComputePass();
  pass.setPipeline(pipeline);
  pass.setBindGroup(
    0,
    device.createBindGroup({
      layout: pipeline.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: texture.createView({ dimension: "2d-array" }) },
        { binding: 1, resource: { buffer: outBuf } }
      ]
    })
  );
  pass.dispatchWorkgroups(Math.ceil(width / 8), Math.ceil(height / 8));
  pass.end();
  enc.copyBufferToBuffer(outBuf, 0, readBuf, 0, width * height * 16);
  device.queue.submit([enc.finish()]);
  await readBuf.mapAsync(GPUMapMode.READ);
  const floats = new Float32Array(readBuf.getMappedRange().slice(0));
  readBuf.unmap();
  readBuf.destroy();
  outBuf.destroy();
  for (let i = 0; i < floats.length; i++) {
    if (!Number.isFinite(floats[i])) {
      throw new Error(`Non-finite GPU BC decoded texel at index ${i}`);
    }
  }
  return floats;
}

function linearToSrgbByte(c) {
  const clamped = Math.max(0, Math.min(1, c));
  const srgb = clamped <= 0.0031308 ? clamped * 12.92 : 1.055 * Math.pow(clamped, 1 / 2.4) - 0.055;
  return srgb * 255;
}

function computePsnr(srcRgba, decodedFloats, width, height, channels, isSrgb) {
  let sumSq = 0;
  let maxErr = 0;
  const count = width * height * channels;
  for (let i = 0; i < width * height; i++) {
    for (let c = 0; c < channels; c++) {
      const ref = srcRgba[i * 4 + c];
      const raw = decodedFloats[i * 4 + c];
      const dec = isSrgb && c < 3 ? linearToSrgbByte(raw) : raw * 255;
      const err = Math.abs(dec - ref);
      sumSq += err * err;
      if (err > maxErr) maxErr = err;
    }
  }
  const mse = sumSq / count;
  const psnr = mse <= 1e-12 ? 99.9 : 10 * Math.log10((255 * 255) / mse);
  return { psnr: Number(psnr.toFixed(2)), mse: Number(mse.toFixed(4)), maxErr: Number(maxErr.toFixed(2)) };
}

function computeNormalAngularErrorDeg(srcRgba, decodedFloats, width, height) {
  let sumDeg = 0;
  let maxDeg = 0;
  for (let i = 0; i < width * height; i++) {
    const sx = (srcRgba[i * 4] / 255) * 2 - 1;
    const sy = (srcRgba[i * 4 + 1] / 255) * 2 - 1;
    const sz = Math.sqrt(Math.max(0, 1 - sx * sx - sy * sy));
    const dx = decodedFloats[i * 4] * 2 - 1;
    const dy = decodedFloats[i * 4 + 1] * 2 - 1;
    const dz = Math.sqrt(Math.max(0, 1 - dx * dx - dy * dy));
    const dot = Math.max(-1, Math.min(1, sx * dx + sy * dy + sz * dz));
    const deg = (Math.acos(dot) * 180) / Math.PI;
    sumDeg += deg;
    if (deg > maxDeg) maxDeg = deg;
  }
  return {
    meanDeg: Number((sumDeg / (width * height)).toFixed(3)),
    maxDeg: Number(maxDeg.toFixed(3))
  };
}

function genPbrBrick(width, height) {
  const rgba = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const idx = (y * width + x) * 4;
      const row = Math.floor(y / 16);
      const bx = (x + (row & 1 ? 16 : 0)) % 32;
      const by = y % 16;
      const mortar = bx < 2 || by < 2;
      const hash = Math.sin(x * 12.9898 + y * 78.233) * 43758.5453;
      const noise = (hash - Math.floor(hash)) * 22 - 11;
      if (mortar) {
        const v = Math.max(0, Math.min(255, Math.round(185 + noise * 0.5)));
        rgba[idx] = v;
        rgba[idx + 1] = Math.round(v * 0.96);
        rgba[idx + 2] = Math.round(v * 0.9);
      } else {
        const grad = (x / Math.max(1, width - 1)) * 40 + (y / Math.max(1, height - 1)) * 30;
        rgba[idx] = Math.max(0, Math.min(255, Math.round(140 + grad * 0.7 + noise)));
        rgba[idx + 1] = Math.max(0, Math.min(255, Math.round(62 + grad * 0.4 + noise * 0.7)));
        rgba[idx + 2] = Math.max(0, Math.min(255, Math.round(48 + grad * 0.3 + noise * 0.5)));
      }
      rgba[idx + 3] = 255;
    }
  }
  return rgba;
}

function genAlphaFoliage(width, height) {
  const rgba = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const idx = (y * width + x) * 4;
      const dx = (x - width * 0.5) / (width * 0.4);
      const dy = (y - height * 0.5) / (height * 0.4);
      const dist = Math.hypot(dx, dy);
      const wave = Math.sin(x * 0.15) * Math.cos(y * 0.12);
      rgba[idx] = Math.round(60 + 90 * (0.5 + 0.5 * wave));
      rgba[idx + 1] = Math.round(120 + 100 * (x / Math.max(1, width - 1)));
      rgba[idx + 2] = Math.round(45 + 60 * (y / Math.max(1, height - 1)));
      const alpha = dist < 0.85 ? 255 : dist > 1.05 ? 0 : Math.round(((1.05 - dist) / 0.2) * 255);
      rgba[idx + 3] = Math.max(0, Math.min(255, alpha));
    }
  }
  return rgba;
}

function genNormalMap(width, height) {
  const rgba = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const idx = (y * width + x) * 4;
      const u = (x / Math.max(1, width - 1)) * Math.PI * 6;
      const v = (y / Math.max(1, height - 1)) * Math.PI * 6;
      let nx = Math.cos(u) * 0.45 + Math.sin(u * 2.3 + v * 1.7) * 0.22;
      let ny = Math.sin(v) * 0.45 + Math.cos(u * 1.9 - v * 2.1) * 0.22;
      const nz = Math.sqrt(Math.max(0.05, 1 - nx * nx - ny * ny));
      const inv = 1 / Math.hypot(nx, ny, nz);
      nx *= inv;
      ny *= inv;
      rgba[idx] = Math.round((nx * 0.5 + 0.5) * 255);
      rgba[idx + 1] = Math.round((ny * 0.5 + 0.5) * 255);
      rgba[idx + 2] = 0;
      rgba[idx + 3] = 255;
    }
  }
  return rgba;
}

function genScalarRamp(width, height) {
  const rgba = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const idx = (y * width + x) * 4;
      // Top-left 16x16 is exact constant 128 to verify zero-drift constant BC4 blocks.
      const v = x < 16 && y < 16 ? 128 : Math.round(((x + y) / Math.max(1, width + height - 2)) * 255);
      rgba[idx] = v;
      rgba[idx + 1] = v;
      rgba[idx + 2] = v;
      rgba[idx + 3] = 255;
    }
  }
  return rgba;
}

export async function runMitGpuBcEncoderOracle(device) {
  const transcoder = await ImageTextureTranscoder.create(device, { bc7Quality: "full" });
  await transcoder.prepareVariants(["bc7-rgb", "bc7-rgba", "bc5-rg", "bc4-r"]);

  const report = { cases: [], superTile: null, runtimeMips: null, npot: [] };

  async function runCase(name, semantic, width, height, rgba, channels, minPsnr) {
    const opened = await openSyntheticLease(semantic, width, height, rgba, { mips: "provided" });
    try {
      const tex = device.createTexture({
        size: [Math.ceil(width / 4) * 4, Math.ceil(height / 4) * 4, 1],
        format: imageGpuFormat(semantic),
        usage: GPUTextureUsage.COPY_DST | GPUTextureUsage.TEXTURE_BINDING
      });
      const cmd = createCommand(device);
      const t0 = performance.now();
      const status = transcoder.record(cmd, opened.lease, [{ texture: tex, mip: 0, layer: 0, x: 0, y: 0 }]);
      assert.equal(status, "recorded", `${name} must record`);
      await cmd.submit();
      const gpuMs = Number((performance.now() - t0).toFixed(2));
      const decoded = await readSampledPixels(device, tex, { width, height });
      tex.destroy();
      const isSrgb = semantic.startsWith("color-");
      const metrics = computePsnr(rgba, decoded, width, height, channels, isSrgb);
      const entry = { name, semantic, width, height, gpuMs, ...metrics };
      if (semantic === "normal-xy") {
        entry.normalError = computeNormalAngularErrorDeg(rgba, decoded, width, height);
        assert.ok(entry.normalError.meanDeg < 0.65, `${name} normal mean angular error ${entry.normalError.meanDeg}° >= 0.65°`);
      }
      if (semantic === "scalar-r") {
        for (let y = 0; y < 16; y++) {
          for (let x = 0; x < 16; x++) {
            const val = Math.round(decoded[(y * width + x) * 4] * 255);
            assert.equal(val, 128, `${name} constant BC4 block drifted at (${x},${y}): ${val}`);
          }
        }
      }
      assert.ok(metrics.psnr >= minPsnr, `${name} PSNR ${metrics.psnr} dB < ${minPsnr} dB`);
      report.cases.push(entry);
      return entry;
    } finally {
      opened.cleanup();
    }
  }

  // 1. DirectXTex BC7 (all 8 modes) + Betsy BC5 + Betsy BC4 quality & speed
  await runCase("bc7-rgb-brick-512", "color-rgb", 512, 512, genPbrBrick(512, 512), 3, 38.0);
  await runCase("bc7-rgb-data-144", "data-rgb", 144, 144, genPbrBrick(144, 144), 3, 38.0);
  await runCase("bc7-rgba-foliage-128", "color-rgba", 128, 128, genAlphaFoliage(128, 128), 4, 38.0);
  await runCase("bc5-normal-256", "normal-xy", 256, 256, genNormalMap(256, 256), 2, 46.0);
  await runCase("bc4-scalar-128", "scalar-r", 128, 128, genScalarRamp(128, 128), 1, 48.0);

  // 2. NPOT & tiny edge dimensions (non-constant so cookImageTexture emits payload item 0)
  for (const [w, h] of [[2, 2], [3, 5], [13, 19]]) {
    const rgba = genPbrBrick(w, h);
    rgba[0] = 90; rgba[1] = 100; rgba[2] = 110;
    rgba[(w * h - 1) * 4] = 210; rgba[(w * h - 1) * 4 + 1] = 200; rgba[(w * h - 1) * 4 + 2] = 190;
    const res = await runCase(`bc7-npot-${w}x${h}`, "data-rgb", w, h, rgba, 3, 36.0);
    report.npot.push(res);
  }

  // 3. Super-Tile 528x528 -> 4x 144x144 VT atlas slots in ONE recordRegions call
  {
    const stW = 528, stH = 528;
    const rgba = genPbrBrick(stW, stH);
    const opened = await openSyntheticLease("color-rgb", stW, stH, rgba, { mips: "provided" });
    try {
      const atlas = device.createTexture({
        size: [144 * 4, 144 * 4, 2],
        format: "bc7-rgba-unorm-srgb",
        usage: GPUTextureUsage.COPY_DST | GPUTextureUsage.TEXTURE_BINDING
      });
      const regions = [
        { srcX: 0, srcY: 0, width: 144, height: 144, destination: { texture: atlas, mip: 0, layer: 0, x: 0, y: 0 } },
        { srcX: 128, srcY: 0, width: 144, height: 144, destination: { texture: atlas, mip: 0, layer: 0, x: 144, y: 0 } },
        { srcX: 256, srcY: 128, width: 144, height: 144, destination: { texture: atlas, mip: 0, layer: 1, x: 144, y: 144 } },
        { srcX: 384, srcY: 384, width: 144, height: 144, destination: { texture: atlas, mip: 0, layer: 1, x: 288, y: 0 } }
      ];
      const cmd = createCommand(device);
      const t0 = performance.now();
      assert.equal(transcoder.recordRegions(cmd, opened.lease, regions), "recorded");
      await cmd.submit();
      const gpuMs = Number((performance.now() - t0).toFixed(2));
      const psnrs = [];
      for (const r of regions) {
        const dec = await readSampledPixels(device, atlas, {
          x: r.destination.x,
          y: r.destination.y,
          width: r.width,
          height: r.height,
          layer: r.destination.layer
        });
        const crop = new Uint8Array(r.width * r.height * 4);
        for (let row = 0; row < r.height; row++) {
          const off = ((r.srcY + row) * stW + r.srcX) * 4;
          crop.set(rgba.subarray(off, off + r.width * 4), row * r.width * 4);
        }
        const m = computePsnr(crop, dec, r.width, r.height, 3, true);
        assert.ok(m.psnr >= 38.0, `Super-Tile region (${r.srcX},${r.srcY}) PSNR ${m.psnr} < 38.0`);
        psnrs.push(m.psnr);
      }
      atlas.destroy();
      report.superTile = { regions: regions.length, gpuMs, psnrs };
    } finally {
      opened.cleanup();
    }
  }

  // 4. Runtime mip generation (NPOT 67x53 sRGB)
  {
    const w = 67, h = 53;
    const rgba = genPbrBrick(w, h);
    const opened = await openSyntheticLease("color-rgb", w, h, rgba, { mips: "runtime" });
    try {
      await transcoder.prepare([opened.plane]);
      const mipCount = imageMipCount(w, h);
      const texs = [];
      const dests = [];
      let mw = w, mh = h;
      for (let m = 0; m < mipCount; m++) {
        const tex = device.createTexture({
          size: [Math.ceil(mw / 4) * 4, Math.ceil(mh / 4) * 4, 1],
          format: "bc7-rgba-unorm-srgb",
          usage: GPUTextureUsage.COPY_DST | GPUTextureUsage.TEXTURE_BINDING
        });
        texs.push(tex);
        dests.push({ texture: tex, mip: 0, layer: 0, x: 0, y: 0 });
        mw = Math.max(1, Math.floor(mw / 2));
        mh = Math.max(1, Math.floor(mh / 2));
      }
      const cmd = createCommand(device);
      assert.equal(transcoder.record(cmd, opened.lease, dests), "recorded");
      await cmd.submit();
      const mip0Dec = await readSampledPixels(device, texs[0], { width: w, height: h });
      const mip0Metrics = computePsnr(rgba, mip0Dec, w, h, 3, true);
      assert.ok(mip0Metrics.psnr >= 38.0, `NPOT runtime mip0 PSNR ${mip0Metrics.psnr} < 38.0`);
      for (const tex of texs) tex.destroy();
      report.runtimeMips = { width: w, height: h, mipCount, mip0Psnr: mip0Metrics.psnr };
    } finally {
      opened.cleanup();
    }
  }

  transcoder.dispose();
  assert.equal(transcoder.evidence().slots, 0, "All scratch slots must be released on dispose");
  return report;
}
