#!/usr/bin/env node
/**
 * Stage 2 Closure — Reproducible Standard `loadModel` -> `ModelInstance` -> `Scene` -> `GpuWorld`
 * Textured Skinning + Morph ("weights") Production Loop Verification on Strict WebGPU Core-8.
 *
 * Usage:
 *   node tools/diagnostics/verify-stage2-dynamic-loadmodel.mjs [--out <dir>]
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(SCRIPT_DIR, "../..");
const REPO_POSIX = REPO_ROOT.replace(/\\/g, "/");

const { acquireGpuLock } = await import(pathToFileURL(path.join(REPO_ROOT, "tools/ecp/gpu-lock.mjs")).href);
const { openSession } = await import(pathToFileURL(path.join(REPO_ROOT, "tools/diagnostics/browser/session.mjs")).href);

const outArgIdx = process.argv.indexOf("--out");
const outDir =
  outArgIdx >= 0 && process.argv[outArgIdx + 1]
    ? path.resolve(process.argv[outArgIdx + 1])
    : path.join(os.tmpdir(), "eengine-stage2-dynamic-loadmodel");
fs.mkdirSync(outDir, { recursive: true });

function checkGpu(label) {
  const raw = execFileSync(
    "nvidia-smi.exe",
    ["--query-gpu=memory.used,memory.total,utilization.gpu,temperature.gpu", "--format=csv,noheader,nounits"],
    { encoding: "utf8", timeout: 5000, windowsHide: true }
  ).trim();
  const [vramUsedMiB, vramTotalMiB, gpuUtilPct, tempC] = raw.split(",").map((s) => Number(s.trim()));
  if (vramUsedMiB > 3850 || tempC > 84) {
    throw new Error(`GPU safety stop at ${label}: VRAM=${vramUsedMiB} MiB, temp=${tempC} C`);
  }
  return { label, vramUsedMiB, vramTotalMiB, gpuUtilPct, tempC };
}

const lock = await acquireGpuLock({
  repoRoot: REPO_ROOT,
  owner: "stage2-verify-dynamic-loadmodel",
  waitMs: 0,
  command: "verify-stage2-dynamic-loadmodel.mjs"
});

const gpuLog = [];
let report = { status: "running", error: null };

try {
  gpuLog.push(checkGpu("before-launch"));
  const session = await openSession({ viewport: [640, 480] });
  try {
    await session.page.goto(`${session.origin}/index.html`, { waitUntil: "domcontentloaded", timeout: 60000 });

    const runResultA = await session.page.evaluate(async (repoPosix) => {
      document.body.style.margin = "0";
      document.body.innerHTML = `<canvas id="c" width="640" height="480" style="width:640px;height:480px;display:block"></canvas>`;
      const canvas = document.getElementById("c");

      const engineMod = await import(`/@fs/${repoPosix}/engine/src/index.ts`);
      const finalAbi = await import(`/@fs/${repoPosix}/engine/src/gpu/FinalPixelAbi.ts`);
      const {
        Renderer,
        Scene,
        PerspectiveCamera,
        BoxGeometry,
        StandardMaterial,
        Mesh,
        ModelInstance,
        loadModel
      } = engineMod;
      const { NATIVE_TEMPORAL_DEFORMED_SENTINEL, unpackTemporalSeedCpu } = finalAbi;

      // Helper: create an embedded PNG ArrayBuffer via 2D Canvas
      const makePngBytes = async (w, h, fillFn) => {
        const c = document.createElement("canvas");
        c.width = w;
        c.height = h;
        const ctx = c.getContext("2d");
        const img = ctx.createImageData(w, h);
        for (let y = 0; y < h; y++) {
          for (let x = 0; x < w; x++) {
            const rgba = fillFn(x, y, w, h);
            const o = (y * w + x) * 4;
            img.data[o + 0] = rgba[0];
            img.data[o + 1] = rgba[1];
            img.data[o + 2] = rgba[2];
            img.data[o + 3] = rgba[3];
          }
        }
        ctx.putImageData(img, 0, 0);
        const blob = await new Promise((resolve) => c.toBlob(resolve, "image/png"));
        return await blob.arrayBuffer();
      };

      // 1. Author 3 embedded PNG textures for StandardMaterial:
      //    - BaseColor PNG: left half (u < 0.5) vivid RED, right half (u >= 0.5) vivid BLUE
      //    - Normal PNG: tangent-space normal tilted toward +X ([220, 128, 196, 255])
      //    - ORM PNG: G = 77 (roughness ~ 0.302), B = 0 (metallic = 0.0)
      const baseColorPng = await makePngBytes(64, 64, (x, _y, w) =>
        x < w / 2 ? [240, 32, 32, 255] : [32, 80, 245, 255]
      );
      const normalPng = await makePngBytes(32, 32, () => [220, 128, 196, 255]);
      const ormPng = await makePngBytes(32, 32, () => [255, 77, 0, 255]);

      // 2. Build a 3D box mesh (24 verts, 36 indices) with POSITION, NORMAL, TANGENT, TEXCOORD_0,
      //    JOINTS_0, WEIGHTS_0, POSITION morph target (+0.9m Y), skin IBM, and glTF 2.0 animations!
      const boxPositions = [];
      const boxNormals = [];
      const boxTangents = [];
      const boxUvs = [];
      const boxIndices = [];
      const faces = [
        // Front face (+Z): tangent +X so u runs 0 -> 1 from left (-0.6) to right (+0.6)!
        {
          n: [0, 0, 1],
          t: [1, 0, 0, 1],
          c: [[-0.6, 0.2, 0.6], [0.6, 0.2, 0.6], [0.6, 1.4, 0.6], [-0.6, 1.4, 0.6]],
          uv: [[0, 1], [1, 1], [1, 0], [0, 0]]
        },
        {
          n: [0, 0, -1],
          t: [-1, 0, 0, 1],
          c: [[0.6, 0.2, -0.6], [-0.6, 0.2, -0.6], [-0.6, 1.4, -0.6], [0.6, 1.4, -0.6]],
          uv: [[0, 1], [1, 1], [1, 0], [0, 0]]
        },
        {
          n: [1, 0, 0],
          t: [0, 0, -1, 1],
          c: [[0.6, 0.2, 0.6], [0.6, 0.2, -0.6], [0.6, 1.4, -0.6], [0.6, 1.4, 0.6]],
          uv: [[0.75, 1], [0.95, 1], [0.95, 0], [0.75, 0]]
        },
        {
          n: [-1, 0, 0],
          t: [0, 0, 1, 1],
          c: [[-0.6, 0.2, -0.6], [-0.6, 0.2, 0.6], [-0.6, 1.4, 0.6], [-0.6, 1.4, -0.6]],
          uv: [[0.05, 1], [0.25, 1], [0.25, 0], [0.05, 0]]
        },
        {
          n: [0, 1, 0],
          t: [1, 0, 0, 1],
          c: [[-0.6, 1.4, 0.6], [0.6, 1.4, 0.6], [0.6, 1.4, -0.6], [-0.6, 1.4, -0.6]],
          uv: [[0, 1], [1, 1], [1, 0], [0, 0]]
        },
        {
          n: [0, -1, 0],
          t: [1, 0, 0, 1],
          c: [[-0.6, 0.2, -0.6], [0.6, 0.2, -0.6], [0.6, 0.2, 0.6], [-0.6, 0.2, 0.6]],
          uv: [[0, 1], [1, 1], [1, 0], [0, 0]]
        }
      ];
      for (const f of faces) {
        const base = boxPositions.length / 3;
        for (let k = 0; k < 4; k++) {
          const v = f.c[k];
          const uv = f.uv[k];
          boxPositions.push(v[0], v[1], v[2]);
          boxNormals.push(f.n[0], f.n[1], f.n[2]);
          boxTangents.push(f.t[0], f.t[1], f.t[2], f.t[3]);
          boxUvs.push(uv[0], uv[1]);
        }
        boxIndices.push(base, base + 1, base + 2, base, base + 2, base + 3);
      }

      const vCount = boxPositions.length / 3;
      const posArr = new Float32Array(boxPositions);
      const nrmArr = new Float32Array(boxNormals);
      const tanArr = new Float32Array(boxTangents);
      const uvArr = new Float32Array(boxUvs);
      const idxArr = new Uint16Array(boxIndices);
      const jointsArr = new Uint16Array(vCount * 4);
      const weightsArr = new Float32Array(vCount * 4);
      const morphDeltaArr = new Float32Array(vCount * 3);
      for (let i = 0; i < vCount; i++) {
        jointsArr[i * 4 + 0] = 0;
        weightsArr[i * 4 + 0] = 1.0;
        morphDeltaArr[i * 3 + 1] = 0.9;
      }
      const ibmArr = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
      const animTimes = new Float32Array([0.0, 1.0]);
      const animTrans = new Float32Array([-1.6, 0.0, 0.0, 1.6, 0.0, 0.0]);
      const animMorph = new Float32Array([0.0, 1.0]);

      // Compute min/max for POSITION accessor (glTF 2.0 spec requirement)
      const posMin = [Infinity, Infinity, Infinity];
      const posMax = [-Infinity, -Infinity, -Infinity];
      const morphMin = [0, 0, 0];
      const morphMax = [0, 0.9, 0];
      for (let i = 0; i < vCount; i++) {
        for (let c = 0; c < 3; c++) {
          posMin[c] = Math.min(posMin[c], posArr[i * 3 + c]);
          posMax[c] = Math.max(posMax[c], posArr[i * 3 + c]);
        }
      }

      const rawChunks = [
        posArr,
        nrmArr,
        tanArr,
        uvArr,
        idxArr,
        jointsArr,
        weightsArr,
        morphDeltaArr,
        ibmArr,
        animTimes,
        animTrans,
        animMorph,
        new Uint8Array(baseColorPng),
        new Uint8Array(normalPng),
        new Uint8Array(ormPng)
      ];
      let binSize = 0;
      const chunkOffsets = rawChunks.map((chunk) => {
        const aligned = (binSize + 3) & ~3;
        binSize = aligned + chunk.byteLength;
        return aligned;
      });
      binSize = (binSize + 3) & ~3;
      const binBuffer = new ArrayBuffer(binSize);
      rawChunks.forEach((chunk, idx) => {
        new Uint8Array(binBuffer, chunkOffsets[idx], chunk.byteLength).set(
          new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength)
        );
      });

      const gltfJson = {
        asset: { version: "2.0", generator: "EEngine-Stage2-Verify" },
        scene: 0,
        scenes: [{ nodes: [0, 1] }],
        buffers: [{ byteLength: binSize }],
        bufferViews: rawChunks.map((chunk, idx) => ({
          buffer: 0,
          byteOffset: chunkOffsets[idx],
          byteLength: chunk.byteLength
        })),
        accessors: [
          { bufferView: 0, componentType: 5126, count: vCount, type: "VEC3", min: posMin, max: posMax },
          { bufferView: 1, componentType: 5126, count: vCount, type: "VEC3" },
          { bufferView: 2, componentType: 5126, count: vCount, type: "VEC4" },
          { bufferView: 3, componentType: 5126, count: vCount, type: "VEC2" },
          { bufferView: 4, componentType: 5123, count: idxArr.length, type: "SCALAR" },
          { bufferView: 5, componentType: 5123, count: vCount, type: "VEC4" },
          { bufferView: 6, componentType: 5126, count: vCount, type: "VEC4" },
          { bufferView: 7, componentType: 5126, count: vCount, type: "VEC3", min: morphMin, max: morphMax },
          { bufferView: 8, componentType: 5126, count: 1, type: "MAT4" },
          { bufferView: 9, componentType: 5126, count: 2, type: "SCALAR", min: [0.0], max: [1.0] },
          { bufferView: 10, componentType: 5126, count: 2, type: "VEC3" },
          { bufferView: 11, componentType: 5126, count: 2, type: "SCALAR" }
        ],
        images: [
          { bufferView: 12, mimeType: "image/png" },
          { bufferView: 13, mimeType: "image/png" },
          { bufferView: 14, mimeType: "image/png" }
        ],
        samplers: [{ magFilter: 9729, minFilter: 9729, wrapS: 33071, wrapT: 33071 }],
        textures: [
          { sampler: 0, source: 0 },
          { sampler: 0, source: 1 },
          { sampler: 0, source: 2 }
        ],
        materials: [
          {
            name: "TexturedCharacterMat",
            pbrMetallicRoughness: {
              baseColorFactor: [1.0, 1.0, 1.0, 1.0],
              baseColorTexture: { index: 0 },
              metallicFactor: 1.0,
              roughnessFactor: 1.0,
              metallicRoughnessTexture: { index: 2 }
            },
            normalTexture: { index: 1, scale: 1.0 }
          }
        ],
        meshes: [
          {
            name: "TexturedSkinnedMorphBox",
            weights: [0.0],
            primitives: [
              {
                attributes: {
                  POSITION: 0,
                  NORMAL: 1,
                  TANGENT: 2,
                  TEXCOORD_0: 3,
                  JOINTS_0: 5,
                  WEIGHTS_0: 6
                },
                indices: 4,
                material: 0,
                targets: [{ POSITION: 7 }]
              }
            ]
          }
        ],
        skins: [{ joints: [1], inverseBindMatrices: 8 }],
        nodes: [
          { name: "CharacterMesh", mesh: 0, skin: 0, weights: [0.0] },
          { name: "RootBone", translation: [-1.6, 0.0, 0.0] }
        ],
        animations: [
          {
            name: "SkinAndMorphMove",
            samplers: [
              { input: 9, output: 10, interpolation: "LINEAR" },
              { input: 9, output: 11, interpolation: "LINEAR" }
            ],
            channels: [
              { sampler: 0, target: { node: 1, path: "translation" } },
              { sampler: 1, target: { node: 0, path: "weights" } }
            ]
          }
        ]
      };

      // Assemble binary GLB 2.0 container
      const jsonTextBytes = new TextEncoder().encode(JSON.stringify(gltfJson));
      const jsonPaddedLen = (jsonTextBytes.byteLength + 3) & ~3;
      const totalGlbLen = 12 + 8 + jsonPaddedLen + 8 + binSize;
      const glbBuffer = new ArrayBuffer(totalGlbLen);
      const glbView = new DataView(glbBuffer);
      glbView.setUint32(0, 0x46546c67, true); // 'glTF'
      glbView.setUint32(4, 2, true); // version 2
      glbView.setUint32(8, totalGlbLen, true);
      glbView.setUint32(12, jsonPaddedLen, true);
      glbView.setUint32(16, 0x4e4f534a, true); // 'JSON'
      const jsonChunk = new Uint8Array(glbBuffer, 20, jsonPaddedLen);
      jsonChunk.fill(0x20);
      jsonChunk.set(jsonTextBytes);
      const binHeaderOff = 20 + jsonPaddedLen;
      glbView.setUint32(binHeaderOff, binSize, true);
      glbView.setUint32(binHeaderOff + 4, 0x004e4942, true); // 'BIN\0'
      new Uint8Array(glbBuffer, binHeaderOff + 8, binSize).set(new Uint8Array(binBuffer));
      const glbBlob = new Blob([glbBuffer], { type: "model/gltf-binary" });

      // 3. Initialize official production Renderer under STRICT WebGPU Core-8!
      const context = canvas.getContext("webgpu");
      if (!context) throw new Error("Failed to acquire WebGPU canvas context");
      const renderer = new Renderer({
        renderScale: 1,
        enableVsm: true,
        globalIllumination: { enabled: true },
        bloom: false,
        requiredLimits: { maxStorageBuffersPerShaderStage: 8 }
      });
      await renderer.initialize({ context });
      renderer.resize(640, 480);

      const gpuErrors = [];
      renderer.device.addEventListener("uncapturederror", (ev) => {
        gpuErrors.push(String(ev.error?.message ?? ev.error));
      });

      const scene = new Scene();
      scene.physical_environment.setSource("physical");
      scene.physical_environment.setSolarEnabled(true);
      scene.physical_environment.setSun([0.0, 0.98, 0.2], [1.474, 1.8504, 1.91198]);
      scene.physical_environment.aerialPerspectiveEnabled = false;

      // Static matte ground plane receiving shadows & sky occlusion
      const floorGeo = new BoxGeometry(14, 0.2, 14);
      const floorMat = new StandardMaterial();
      floorMat.diffuse_color.set(0.72, 0.72, 0.72, 1.0);
      floorMat.roughness_factor = 0.85;
      floorMat.metallic_factor = 0.0;
      const floorMesh = new Mesh(floorGeo, floorMat);
      floorMesh.position.set(0, -0.1, 0);
      scene.add(floorMesh);

      // STANDARD PRODUCTION ENTRY POINT:
      // await loadModel(glbBlob) -> new ModelInstance(asset) -> scene.add(instance) -> instance.updateAnimation(dt)
      const asset = await loadModel(glbBlob);
      const instance = new ModelInstance(asset);
      scene.add(instance);
      instance.animations.loop = false;
      instance.animations.play(0);
      instance.animations.seek(0.0);

      const camera = new PerspectiveCamera({ fovDegrees: 45, aspect: 640 / 480, near: 0.1, far: 100 });
      camera.position.set(0, 3.6, 7.2);
      camera.lookAt({ x: 0, y: 0.5, z: 0 });
      camera.update();

      await renderer.prepare(scene);

      const renderN = async (n, dt = 1 / 60) => {
        const startCount = renderer.frameSubmissionEvidence()?.renderedFrameCount ?? 0;
        const targetCount = startCount + n;
        const deadline = performance.now() + 15000;
        while (
          (renderer.frameSubmissionEvidence()?.renderedFrameCount ?? 0) < targetCount &&
          performance.now() < deadline
        ) {
          renderer.render(scene, camera, dt);
          await renderer.device.queue.onSubmittedWorkDone();
          await new Promise((r) => setTimeout(r, 12));
        }
      };

      const readTexture2D = async (tex, bytesPerPixel) => {
        const w = tex.width;
        const h = tex.height;
        const bpr = Math.ceil((w * bytesPerPixel) / 256) * 256;
        const staging = renderer.device.createBuffer({
          size: bpr * h,
          usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ
        });
        const enc = renderer.device.createCommandEncoder();
        enc.copyTextureToBuffer({ texture: tex }, { buffer: staging, bytesPerRow: bpr, rowsPerImage: h }, [w, h, 1]);
        renderer.device.queue.submit([enc.finish()]);
        await staging.mapAsync(GPUMapMode.READ);
        const copy = staging.getMappedRange().slice(0);
        staging.unmap();
        staging.destroy();
        return { w, h, bpr, copy };
      };

      const projectWorldToPixel = (wx, wy, wz) => {
        const m = camera.viewProjectionMatrix;
        const cx = m[0] * wx + m[4] * wy + m[8] * wz + m[12];
        const cy = m[1] * wx + m[5] * wy + m[9] * wz + m[13];
        const cw = m[3] * wx + m[7] * wy + m[11] * wz + m[15];
        const u = (cx / cw) * 0.5 + 0.5;
        const v = 0.5 - (cy / cw) * 0.5;
        return [Math.max(0, Math.min(639, Math.round(u * 640))), Math.max(0, Math.min(479, Math.round(v * 480)))];
      };

      const halfToF32 = (h) => {
        const s = (h & 0x8000) >>> 15;
        const e = (h & 0x7c00) >>> 10;
        const m = h & 0x03ff;
        if (e === 0) return m === 0 ? 0 : (s ? -1 : 1) * 2 ** -14 * (m / 1024);
        if (e === 31) return NaN;
        return (s ? -1 : 1) * 2 ** (e - 15) * (1 + m / 1024);
      };

      const decodeOct16Snorm = (packedU32) => {
        const i0 = (packedU32 << 16) >> 16;
        const i1 = packedU32 >> 16;
        const ex = Math.max(-1, Math.min(1, i0 / 32767));
        const ey = Math.max(-1, Math.min(1, i1 / 32767));
        let vx = ex;
        let vy = ey;
        const vz = 1 - Math.abs(ex) - Math.abs(ey);
        if (vz < 0) {
          const ox = (1 - Math.abs(vy)) * (vx >= 0 ? 1 : -1);
          const oy = (1 - Math.abs(vx)) * (vy >= 0 ? 1 : -1);
          vx = ox;
          vy = oy;
        }
        const len = Math.hypot(vx, vy, vz) || 1;
        return [vx / len, vy / len, vz / len];
      };

      const inspectState = async (label, boxCenterX, boxCenterY) => {
        const audit = renderer.inspectAuditProducts();
        if (!audit) throw new Error(`${label}: inspectAuditProducts returned null`);

        // 1. Read identity (r32uint) & locate deformed sentinel pixels
        const idRaw = await readTexture2D(audit.seed.identity, 4);
        const idU32 = new Uint32Array(idRaw.copy);
        const idStride = idRaw.bpr / 4;
        let defPixels = 0;
        let sumX = 0;
        let sumY = 0;
        const sampleCoords = [];
        for (let y = 0; y < idRaw.h; y++) {
          for (let x = 0; x < idRaw.w; x++) {
            if (idU32[y * idStride + x] === NATIVE_TEMPORAL_DEFORMED_SENTINEL) {
              defPixels++;
              sumX += x;
              sumY += y;
              if (sampleCoords.length < 256 && ((x + y) & 7) === 0) {
                sampleCoords.push([x, y]);
              }
            }
          }
        }
        const centroid = defPixels > 0 ? [sumX / defPixels, sumY / defPixels] : null;

        // 2. Sample RT0 (albedo), RT1 (roughness), RT2 (normal-mapped shading normal) on front face (+Z = 0.6)
        //    left half (boxCenterX - 0.3) vs right half (boxCenterX + 0.3)!
        const gbuf = audit.surface.deferredGbuf;
        const rt0Tex = gbuf?.rt0 ?? null;
        const rt1Tex = gbuf?.rt1 ?? null;
        const rt2Tex = gbuf?.rt2 ?? null;
        let materialSample = null;
        if (rt0Tex && rt1Tex && rt2Tex) {
          const rt0Raw = await readTexture2D(rt0Tex, 4);
          const rt1Raw = await readTexture2D(rt1Tex, 4);
          const rt2Raw = await readTexture2D(rt2Tex, 8);
          const rt0U8 = new Uint8Array(rt0Raw.copy);
          const rt1U8 = new Uint8Array(rt1Raw.copy);
          const rt2U32 = new Uint32Array(rt2Raw.copy);
          const rt2Stride = rt2Raw.bpr / 4;

          const readPixelMat = (wx, wy, wz) => {
            const [px, py] = projectWorldToPixel(wx, wy, wz);
            const o0 = py * rt0Raw.bpr + px * 4;
            const o1 = py * rt1Raw.bpr + px * 4;
            const o2 = py * rt2Stride + px * 2;
            const diffR = (rt0U8[o0 + 0] / 255) ** 2;
            const diffG = (rt0U8[o0 + 1] / 255) ** 2;
            const diffB = (rt0U8[o0 + 2] / 255) ** 2;
            const roughEnc = rt1U8[o1 + 3] / 255;
            const roughness = Math.max(0.002, roughEnc * roughEnc);
            const normal = decodeOct16Snorm(rt2U32[o2]);
            const isDeformed = idU32[py * idStride + px] === NATIVE_TEMPORAL_DEFORMED_SENTINEL;
            return {
              pixel: [px, py],
              isDeformed,
              diffuseLinearRgb: [
                Number(diffR.toFixed(4)),
                Number(diffG.toFixed(4)),
                Number(diffB.toFixed(4))
              ],
              decodedRoughness: Number(roughness.toFixed(4)),
              shadingNormal: normal.map((v) => Number(v.toFixed(4)))
            };
          };
          materialSample = {
            leftHalfRed: readPixelMat(boxCenterX - 0.28, boxCenterY, 0.6),
            rightHalfBlue: readPixelMat(boxCenterX + 0.28, boxCenterY, 0.6)
          };
        }

        // 3. Read dynamicVelocity (rg32uint) at deformed pixels
        const velRaw = await readTexture2D(audit.seed.dynamicVelocity, 8);
        const velU32 = new Uint32Array(velRaw.copy);
        const velStride = velRaw.bpr / 4;
        let velCount = 0;
        let nonZeroVelCount = 0;
        let meanVx = 0;
        let meanVy = 0;
        for (const [x, y] of sampleCoords) {
          const off = y * velStride + x * 2;
          const unpacked = unpackTemporalSeedCpu(velU32[off], velU32[off + 1]);
          if (unpacked.expectedDepth > 0) {
            velCount++;
            meanVx += unpacked.motion[0];
            meanVy += unpacked.motion[1];
            if (Math.hypot(unpacked.motion[0], unpacked.motion[1]) > 1e-4) {
              nonZeroVelCount++;
            }
          }
        }

        // 4. Sample sunShadowMask on floor below left (-1.6) & right (+1.6)
        const sampleSunPatch = async (wx, wz) => {
          const shTex = audit.surface.deferredLightingAudit.sunShadowMask;
          if (!shTex) return null;
          const raw = await readTexture2D(shTex, 4);
          const u8 = new Uint8Array(raw.copy);
          let minVis = 1.0;
          let sumVis = 0;
          let cnt = 0;
          for (let dz = -0.6; dz <= 0.61; dz += 0.2) {
            const [px, py] = projectWorldToPixel(wx, 0.0, wz + dz);
            const v = u8[py * raw.bpr + px * 4] / 255.0;
            if (v < minVis) minVis = v;
            sumVis += v;
            cnt++;
          }
          return { minVis: Number(minVis.toFixed(4)), avgVis: Number((sumVis / Math.max(1, cnt)).toFixed(4)) };
        };
        const sunLeft = await sampleSunPatch(-1.6, 0.0);
        const sunRight = await sampleSunPatch(1.6, 0.0);

        // 5. Sample UnifiedTransportPass sky visibility V_diff on floor under left & right
        const sampleTransportSkyVis = async (wx, wz) => {
          const tdTex = audit.transportDiagnostics.diffuseIncidentTexture;
          if (!tdTex) return null;
          const raw = await readTexture2D(tdTex, 8);
          const u16 = new Uint16Array(raw.copy);
          const stride = raw.bpr / 2;
          const [px, py] = projectWorldToPixel(wx, 0.0, wz);
          const tx = Math.max(0, Math.min(tdTex.width - 1, Math.floor((px * tdTex.width) / 640)));
          const ty = Math.max(0, Math.min(tdTex.height - 1, Math.floor((py * tdTex.height) / 480)));
          let minV = 1.0;
          let sumV = 0;
          let cnt = 0;
          for (let dy = -1; dy <= 1; dy++) {
            for (let dx = -1; dx <= 1; dx++) {
              const cx = Math.max(0, Math.min(tdTex.width - 1, tx + dx));
              const cy = Math.max(0, Math.min(tdTex.height - 1, ty + dy));
              const vDiff = halfToF32(u16[cy * stride + cx * 4 + 3]);
              if (vDiff < minV) minV = vDiff;
              sumV += vDiff;
              cnt++;
            }
          }
          return { minV: Number(minV.toFixed(4)), avgV: Number((sumV / Math.max(1, cnt)).toFixed(4)) };
        };
        const trLeft = await sampleTransportSkyVis(-1.6, 0.35);
        const trRight = await sampleTransportSkyVis(1.6, 0.35);

        return {
          label,
          defPixels,
          centroid,
          materialSample,
          velocity: {
            validSamples: velCount,
            nonZeroSamples: nonZeroVelCount,
            meanMotionUv: velCount > 0 ? [meanVx / velCount, meanVy / velCount] : [0, 0]
          },
          sunShadowFloor: { left: sunLeft, right: sunRight },
          transportSkyVisFloor: { left: trLeft, right: trRight },
          runtimePipelineAudit: audit.runtimePipelineAudit,
          gpuWorld: audit.gpuWorld
        };
      };

      // Warm up Pose A (t = 0.0 -> bone x = -1.6 m, morph weight = 0.0 -> center y = 0.8 m)
      const deadlineA = performance.now() + 30000;
      while (performance.now() < deadlineA) {
        renderer.render(scene, camera, 1 / 60);
        await renderer.device.queue.onSubmittedWorkDone();
        const sub = renderer.frameSubmissionEvidence();
        const prep = renderer.pipelinePreparationEvidence();
        const ready =
          (sub?.renderedFrameCount ?? 0) >= 12 &&
          !prep.queued &&
          !prep.active &&
          renderer.inspectAuditProducts() !== null;
        if (ready) break;
        await new Promise((r) => setTimeout(r, 16));
      }
      if (renderer.inspectAuditProducts() === null) {
        throw new Error(`pose-A warmup failed: gpuErrors=${JSON.stringify(gpuErrors)}`);
      }
      const stateA = await inspectState("pose-A-left", -1.6, 0.8);
      globalThis.__DYN_LOADMODEL_CTX = {
        renderer,
        scene,
        camera,
        asset,
        instance,
        inspectState,
        gpuErrors,
        renderN
      };
      return { stateA };
    }, REPO_POSIX);

    await session.page.locator("#c").screenshot({ path: path.join(outDir, "pose-A.png"), timeout: 30000 });

    const runResultB = await session.page.evaluate(async () => {
      const { renderer, scene, camera, asset, instance, inspectState, gpuErrors, renderN } =
        globalThis.__DYN_LOADMODEL_CTX;

      // Advance standard `instance.updateAnimation(dt)` across 16 steps (0.0 -> 1.0 s)!
      const steps = 16;
      const dt = 1.0 / steps;
      for (let s = 1; s <= steps; s++) {
        instance.updateAnimation(dt);
        await renderN(1, dt);
      }
      // At t = 1.0: bone x = +1.6 m, morph weight = 1.0 -> center y = 0.8 + 0.9 = 1.7 m!
      const stateB = await inspectState("pose-B-right-moving", 1.6, 1.7);
      const acctBeforeRemove = renderer.graphics.resource_accounting.snapshot();
      const deformTexBeforeRemove = acctBeforeRemove.owners?.["DeformedGeometryPass"]?.texture ?? 0;
      return { stateB, deformTexBeforeRemove };
    });

    await session.page.locator("#c").screenshot({ path: path.join(outDir, "pose-B.png"), timeout: 30000 });

    const runResultTeardown = await session.page.evaluate(async () => {
      const { renderer, scene, asset, instance, gpuErrors, renderN } = globalThis.__DYN_LOADMODEL_CTX;

      // Verify clean zero-leak teardown on `scene.remove(instance)` + `instance.dispose()` + `asset.release()`!
      scene.remove(instance);
      instance.dispose();
      asset.release();
      await renderN(2, 1 / 60);

      const postRemoveWorld = renderer.graphics.world_if_created?.productionSnapshot() ?? null;
      const acctSnap = renderer.graphics.resource_accounting.snapshot();
      const deformWorldLiveBytes =
        acctSnap.resources
          ?.filter((r) => r.owner === "GpuWorld/Deformation")
          .reduce((acc, r) => acc + (r.knownLogicalBytes ?? 0), 0) ?? 0;
      // Only the two 1x1 4-byte lazy fallback textures (8 bytes total) remain on DeformedGeometryPass;
      // all decoded StandardMaterial textures (64x64 + 32x32 + 32x32 = 24,576 bytes) MUST be destroyed!
      const deformTexAfterRemove = acctSnap.owners?.["DeformedGeometryPass"]?.texture ?? 0;

      const maxStorage = renderer.device.limits.maxStorageBuffersPerShaderStage;
      const deviceLost = renderer.deviceLost;
      return {
        maxStorage,
        deviceLost,
        gpuErrors,
        teardown: {
          sceneDeformationsRemaining: scene.deformations.length,
          worldDeformedCountRemaining: postRemoveWorld?.deformedInstanceCount ?? 0,
          deformWorldLiveBytes,
          deformTexAfterRemove
        }
      };
    });

    const runResultBCombined = {
      maxStorage: runResultTeardown.maxStorage,
      deviceLost: runResultTeardown.deviceLost,
      gpuErrors: runResultTeardown.gpuErrors,
      stateB: runResultB.stateB,
      teardown: {
        ...runResultTeardown.teardown,
        deformTexBeforeRemove: runResultB.deformTexBeforeRemove
      }
    };

    await session.page.locator("#c").screenshot({ path: path.join(outDir, "pose-C-after-remove.png"), timeout: 30000 });
    await session.page.evaluate(() => {
      globalThis.__DYN_LOADMODEL_CTX?.renderer?.destroy();
      delete globalThis.__DYN_LOADMODEL_CTX;
    });

    const a = runResultA.stateA;
    const b = runResultBCombined.stateB;
    const dxPx = a.centroid && b.centroid ? b.centroid[0] - a.centroid[0] : 0;
    const dyPx = a.centroid && b.centroid ? b.centroid[1] - a.centroid[1] : 0;
    const audit = b.runtimePipelineAudit;
    const matA = a.materialSample;

    const checks = {
      strictCore8Device: runResultBCombined.maxStorage === 8,
      zeroGpuErrors: runResultBCombined.gpuErrors.length === 0 && !runResultBCombined.deviceLost,
      runtimeAuditCore8: audit?.core8Compliant === true && audit?.maxObservedStorageBuffersPerStage <= 8,
      runtimeAuditEarlyZ:
        audit?.hardwareEarlyZPreserved === true &&
        audit?.fragmentUavFree === true &&
        audit?.earlyZVerificationMethod === "static_layout_and_wgsl_uav_audit",
      executedPipelineIntrospection:
        (audit?.executedInLastFrameCount ?? 0) > 0 &&
        (audit?.preparedPipelineCount ?? 0) >= (audit?.executedInLastFrameCount ?? 0),
      texturedAlbedoUvQuadrantsSampled:
        matA !== null &&
        matA.leftHalfRed.isDeformed === true &&
        matA.rightHalfBlue.isDeformed === true &&
        matA.leftHalfRed.diffuseLinearRgb[0] > 0.5 &&
        matA.leftHalfRed.diffuseLinearRgb[2] < 0.08 &&
        matA.rightHalfBlue.diffuseLinearRgb[2] > 0.5 &&
        matA.rightHalfBlue.diffuseLinearRgb[0] < 0.08,
      normalMapTbnPerturbed:
        matA !== null &&
        matA.leftHalfRed.shadingNormal[0] > 0.35 &&
        matA.leftHalfRed.shadingNormal[2] > 0.5,
      ormRoughnessTextureSampled:
        matA !== null &&
        Math.abs(matA.leftHalfRed.decodedRoughness - 77 / 255) < 0.05,
      primaryVisibilityMovedRightAndUp: a.defPixels > 500 && b.defPixels > 500 && dxPx > 120 && dyPx < -20,
      motionVectorsNonZeroAndRightward:
        b.velocity.nonZeroSamples > 10 &&
        b.velocity.meanMotionUv[0] > 0.005 &&
        b.velocity.meanMotionUv[1] < -0.001,
      sunShadowMovedFromLeftToRight:
        a.sunShadowFloor.left !== null &&
        b.sunShadowFloor.right !== null &&
        a.sunShadowFloor.left.minVis < 0.3 &&
        a.sunShadowFloor.right.minVis > 0.8 &&
        b.sunShadowFloor.left.minVis > 0.8 &&
        b.sunShadowFloor.right.minVis < 0.3,
      spatialQueryOcclusionMovedFromLeftToRight:
        a.transportSkyVisFloor.left !== null &&
        b.transportSkyVisFloor.right !== null &&
        a.transportSkyVisFloor.left.avgV < a.transportSkyVisFloor.right.avgV - 0.1 &&
        b.transportSkyVisFloor.right.avgV < b.transportSkyVisFloor.left.avgV - 0.1,
      cleanZeroLeakTeardownOnRemove:
        runResultBCombined.teardown.sceneDeformationsRemaining === 0 &&
        runResultBCombined.teardown.worldDeformedCountRemaining === 0 &&
        runResultBCombined.teardown.deformWorldLiveBytes === 0 &&
        runResultBCombined.teardown.deformTexBeforeRemove >= 24576 &&
        runResultBCombined.teardown.deformTexAfterRemove <= 8
    };

    const allPassed = Object.values(checks).every(Boolean);
    gpuLog.push(checkGpu("done"));
    report = {
      status: allPassed ? "passed" : "failed",
      checks,
      deltas: { centroidDeltaPx: [Number(dxPx.toFixed(2)), Number(dyPx.toFixed(2))] },
      teardown: runResultBCombined.teardown,
      stateA: { ...a, runtimePipelineAudit: undefined, gpuWorld: undefined },
      stateB: { ...b, runtimePipelineAudit: undefined, gpuWorld: undefined },
      runtimePipelineAudit: {
        preparedPipelineCount: audit?.preparedPipelineCount ?? 0,
        executedInLastFrameCount: audit?.executedInLastFrameCount ?? 0,
        primaryVisibilityPipelineCount: audit?.primaryVisibilityPipelineCount ?? 0,
        executedPrimaryVisibilityInLastFrameCount: audit?.executedPrimaryVisibilityInLastFrameCount ?? 0,
        maxObservedStorageBuffersPerStage: audit?.maxObservedStorageBuffersPerStage ?? 0,
        maxExecutedStorageBuffersPerStage: audit?.maxExecutedStorageBuffersPerStage ?? 0,
        core8Compliant: audit?.core8Compliant ?? false,
        fragmentUavFree: audit?.fragmentUavFree ?? false,
        hardwareEarlyZPreserved: audit?.hardwareEarlyZPreserved ?? false,
        earlyZVerificationMethod: audit?.earlyZVerificationMethod ?? null,
        earlyZNote: audit?.earlyZNote ?? null,
        violations: audit?.violations ?? []
      },
      gpuErrors: runResultBCombined.gpuErrors,
      consoleErrors: [...session.consoleErrors],
      gpuLog
    };
  } finally {
    await session.close().catch(() => {});
  }
} catch (err) {
  report = { status: "failed", error: String(err?.stack ?? err?.message ?? err), gpuLog };
} finally {
  await lock.release();
}

const reportPath = path.join(outDir, "report.json");
fs.writeFileSync(reportPath, JSON.stringify(report, null, 2));
console.log(
  JSON.stringify(
    {
      status: report.status,
      error: report.error ?? null,
      checks: report.checks ?? null,
      deltas: report.deltas ?? null,
      materialSamplePoseA: report.stateA?.materialSample ?? null,
      teardown: report.teardown ?? null,
      runtimePipelineAudit: report.runtimePipelineAudit ?? null,
      gpuErrors: report.gpuErrors ?? [],
      consoleErrors: report.consoleErrors ?? [],
      reportPath
    },
    null,
    2
  )
);
if (report.status !== "passed") {
  process.exitCode = 1;
}
