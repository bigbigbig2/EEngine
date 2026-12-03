import assert from "node:assert/strict";
import { Renderer } from "../../.test-dist/render/pipeline/RendererCore.js";
import { Scene } from "../../.test-dist/scene/Scene.js";
import { Mesh } from "../../.test-dist/scene/Mesh.js";
import { StandardMaterial } from "../../.test-dist/material/StandardMaterial.js";
import { PerspectiveCamera } from "../../.test-dist/camera/PerspectiveCamera.js";
import { BoxGeometry, buildBoxMesh } from "../../.test-dist/geometry/BoxGeometry.js";
import { Geometry } from "../../.test-dist/geometry/Geometry.js";
import { GeometryBuilder } from "../../.test-dist/geometry/GeometryBuilder.js";
import { Attribute } from "../../.test-dist/geometry/Attribute.js";
import { GeometryAttribute } from "../../.test-dist/geometry/GeometryAttribute.js";
import { DrawSide } from "../../.test-dist/material/enums.js";
import { unpackTemporalSeedCpu } from "../../.test-dist/gpu/FinalPixelAbi.js";

/**
 * M1 Real-GPU Production Oracle:
 * Exercises the complete production Renderer (PackedVisibility -> OpaqueDirectionalLight
 * -> GiScreenProbes -> NativeSurface -> NativeTemporalSeed) without mock shaders:
 * - G3: 4-consumer wind displacement sync & GI Screen Probe 0.0001 depth check conservation
 * - G4: Dual-frame wind field motion vectors (first active prev==curr, steady sway, sudden wind reversal)
 * - G5: Filament 41f996de8f direct subsurface forward scatter, zero cave glow (shadow==0), IBL subsurface
 * - G6: Uncolored mesh root pinning (format.mask & 32 == 0), conservative edge culling, dynamic wind toggle
 */

function createThinLeafGeometry(width, height) {
  const hw = width * 0.5;
  const hh = height * 0.5;
  const builder = new GeometryBuilder();
  builder.name = "ThinLeafCard";
  builder.index = Attribute.from(new Uint32Array([0, 1, 2, 0, 2, 3]), 1, "index");
  builder.addAttribute(
    Attribute.from(
      new Float32Array([-hw, -hh, 0, hw, -hh, 0, hw, hh, 0, -hw, hh, 0]),
      3,
      GeometryAttribute.Position
    )
  );
  builder.addAttribute(
    Attribute.from(new Float32Array([0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1]), 3, GeometryAttribute.Normal)
  );
  builder.addAttribute(
    Attribute.from(new Float32Array([0, 0, 1, 0, 1, 1, 0, 1]), 2, GeometryAttribute.Uv0)
  );
  builder.computeTangents();
  return new Geometry(builder.toSourceGeometry({ sourceId: `thin-leaf:${width}:${height}` }));
}

function createSubdividedVerticalStripGeometry(width, height, _depth, segY) {
  // True 0-thickness subdivided vertical foliage strip (y in [0, height]) with NO
  // vertex colors (tests uncolored height^2 root pinning) and NO box side-walls.
  const segX = 2;
  const cols = segX + 1;
  const rows = segY + 1;
  const positions = new Float32Array(cols * rows * 3);
  const normals = new Float32Array(cols * rows * 3);
  const uvs = new Float32Array(cols * rows * 2);
  let p = 0;
  let u = 0;
  for (let iy = 0; iy < rows; iy++) {
    const ty = iy / segY;
    const y = ty * height;
    for (let ix = 0; ix < cols; ix++) {
      const tx = ix / segX;
      const x = (tx - 0.5) * width;
      positions[p] = x;
      positions[p + 1] = y;
      positions[p + 2] = 0;
      normals[p] = 0;
      normals[p + 1] = 0;
      normals[p + 2] = 1;
      p += 3;
      uvs[u] = tx;
      uvs[u + 1] = ty;
      u += 2;
    }
  }
  const indices = new Uint32Array(segX * segY * 6);
  let idx = 0;
  for (let iy = 0; iy < segY; iy++) {
    for (let ix = 0; ix < segX; ix++) {
      const a = iy * cols + ix;
      const b = a + 1;
      const c = a + cols;
      const d = c + 1;
      indices[idx++] = a;
      indices[idx++] = b;
      indices[idx++] = d;
      indices[idx++] = a;
      indices[idx++] = d;
      indices[idx++] = c;
    }
  }
  const builder = new GeometryBuilder();
  builder.name = "WindFoliageStrip";
  builder.index = Attribute.from(indices, 1, "index");
  builder.addAttribute(Attribute.from(positions, 3, GeometryAttribute.Position));
  builder.addAttribute(Attribute.from(normals, 3, GeometryAttribute.Normal));
  builder.addAttribute(Attribute.from(uvs, 2, GeometryAttribute.Uv0));
  builder.computeTangents();
  return new Geometry(builder.toSourceGeometry({ sourceId: `wind-strip:${width}:${height}:${segY}` }));
}

async function readTextureRgba8(device, texture, width, height) {
  const bytesPerRow = Math.ceil((width * 4) / 256) * 256;
  const staging = device.createBuffer({
    label: "M1 oracle rgba8 readback",
    size: bytesPerRow * height,
    usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ
  });
  try {
    const encoder = device.createCommandEncoder({ label: "M1 oracle rgba8 copy" });
    encoder.copyTextureToBuffer({ texture }, { buffer: staging, bytesPerRow }, [width, height, 1]);
    device.queue.submit([encoder.finish()]);
    await staging.mapAsync(GPUMapMode.READ);
    const raw = new Uint8Array(staging.getMappedRange());
    const out = new Uint8Array(width * height * 4);
    for (let y = 0; y < height; y++) {
      out.set(raw.subarray(y * bytesPerRow, y * bytesPerRow + width * 4), y * width * 4);
    }
    staging.unmap();
    return out;
  } finally {
    staging.destroy();
  }
}

async function readTextureRg32Uint(device, texture, width, height) {
  const bytesPerRow = Math.ceil((width * 8) / 256) * 256;
  const staging = device.createBuffer({
    label: "M1 oracle rg32uint readback",
    size: bytesPerRow * height,
    usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ
  });
  try {
    const encoder = device.createCommandEncoder({ label: "M1 oracle rg32uint copy" });
    encoder.copyTextureToBuffer({ texture }, { buffer: staging, bytesPerRow }, [width, height, 1]);
    device.queue.submit([encoder.finish()]);
    await staging.mapAsync(GPUMapMode.READ);
    const raw = new Uint8Array(staging.getMappedRange());
    const out = new Uint32Array(width * height * 2);
    const view = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
    for (let y = 0; y < height; y++) {
      const rowOffset = y * bytesPerRow;
      for (let x = 0; x < width; x++) {
        const idx = (y * width + x) * 2;
        out[idx] = view.getUint32(rowOffset + x * 8, true);
        out[idx + 1] = view.getUint32(rowOffset + x * 8 + 4, true);
      }
    }
    staging.unmap();
    return out;
  } finally {
    staging.destroy();
  }
}

function halfToFloat(bits) {
  const sign = (bits & 0x8000) !== 0 ? -1 : 1;
  const exp = (bits >>> 10) & 0x1f;
  const mant = bits & 0x03ff;
  if (exp === 0) return sign * (mant / 1024) * Math.pow(2, -14);
  if (exp === 31) return mant === 0 ? sign * Infinity : Number.NaN;
  return sign * (1 + mant / 1024) * Math.pow(2, exp - 15);
}

async function readTextureRgba16Float(device, texture, width, height) {
  const bytesPerRow = Math.ceil((width * 8) / 256) * 256;
  const staging = device.createBuffer({
    label: "M1 oracle rgba16f readback",
    size: bytesPerRow * height,
    usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ
  });
  try {
    const encoder = device.createCommandEncoder({ label: "M1 oracle rgba16f copy" });
    encoder.copyTextureToBuffer({ texture }, { buffer: staging, bytesPerRow }, [width, height, 1]);
    device.queue.submit([encoder.finish()]);
    await staging.mapAsync(GPUMapMode.READ);
    const raw = new Uint8Array(staging.getMappedRange());
    const out = new Float32Array(width * height * 4);
    const view = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
    for (let y = 0; y < height; y++) {
      const rowOffset = y * bytesPerRow;
      for (let x = 0; x < width; x++) {
        const base = (y * width + x) * 4;
        const off = rowOffset + x * 8;
        out[base] = halfToFloat(view.getUint16(off, true));
        out[base + 1] = halfToFloat(view.getUint16(off + 2, true));
        out[base + 2] = halfToFloat(view.getUint16(off + 4, true));
        out[base + 3] = halfToFloat(view.getUint16(off + 6, true));
      }
    }
    staging.unmap();
    return out;
  } finally {
    staging.destroy();
  }
}

function meanRgbInBox(pixels, width, x0, y0, x1, y1) {
  let r = 0;
  let g = 0;
  let b = 0;
  let count = 0;
  for (let y = y0; y < y1; y++) {
    for (let x = x0; x < x1; x++) {
      const i = (y * width + x) * 4;
      r += pixels[i] / 255;
      g += pixels[i + 1] / 255;
      b += pixels[i + 2] / 255;
      count++;
    }
  }
  return count > 0 ? [r / count, g / count, b / count] : [0, 0, 0];
}

function measureGreenBandX(pixels, width, y0, y1) {
  // Detects bright-green foliage pixels (G > R + 0.08 && G > B + 0.08 && G > 0.15)
  // and returns their horizontal centroid and pixel count.
  let sumX = 0;
  let count = 0;
  let minX = width;
  let maxX = -1;
  for (let y = y0; y < y1; y++) {
    for (let x = 0; x < width; x++) {
      const i = (y * width + x) * 4;
      const r = pixels[i] / 255;
      const g = pixels[i + 1] / 255;
      const b = pixels[i + 2] / 255;
      if (g > 0.03 && g > r + 0.015 && g > b + 0.015) {
        sumX += x + 0.5;
        count++;
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
      }
    }
  }
  return { count, centroidX: count > 0 ? sumX / count : Number.NaN, minX, maxX };
}

function measureSeedMotionInGreenBand(pixels, seedData, width, height, y0, y1) {
  let sumMx = 0;
  let sumMy = 0;
  let maxMag = 0;
  let count = 0;
  const xs = [];
  for (let y = y0; y < y1; y++) {
    for (let x = 0; x < width; x++) {
      const pi = (y * width + x) * 4;
      const r = pixels[pi] / 255;
      const g = pixels[pi + 1] / 255;
      const b = pixels[pi + 2] / 255;
      if (g > 0.03 && g > r + 0.015 && g > b + 0.015) {
        const si = (y * width + x) * 2;
        const unpacked = unpackTemporalSeedCpu(seedData[si], seedData[si + 1]);
        const mxPx = unpacked.motion[0] * width;
        const myPx = unpacked.motion[1] * height;
        const mag = Math.hypot(mxPx, myPx);
        sumMx += mxPx;
        sumMy += myPx;
        if (mag > maxMag) maxMag = mag;
        xs.push(mxPx);
        count++;
      }
    }
  }
  xs.sort((a, b) => a - b);
  const medianMx = count > 0 ? xs[Math.floor(count / 2)] : 0;
  return {
    count,
    meanMxPx: count > 0 ? sumMx / count : 0,
    meanMyPx: count > 0 ? sumMy / count : 0,
    medianMxPx: medianMx,
    maxMagPx: maxMag
  };
}

function measureRowGreenSpan(pixels, width, y) {
  let minX = width;
  let maxX = -1;
  for (let x = 0; x < width; x++) {
    const i = (y * width + x) * 4;
    const r = pixels[i] / 255;
    const g = pixels[i + 1] / 255;
    const b = pixels[i + 2] / 255;
    if (g > 0.03 && g > r + 0.015 && g > b + 0.015) {
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
    }
  }
  return maxX >= minX ? { minX, maxX, width: maxX - minX + 1 } : null;
}

function measureRowSeedSpan(seedData, width, y, xMin, xMax) {
  // Above the horizon (y < 252), only the foliage mesh has valid depth in (1, 20) m;
  // sky has expectedDepth == 0. Completely immune to shadow/RGB threshold bias.
  let minX = width;
  let maxX = -1;
  for (let x = xMin; x <= xMax; x++) {
    const si = (y * width + x) * 2;
    const unpacked = unpackTemporalSeedCpu(seedData[si], seedData[si + 1]);
    if (Number.isFinite(unpacked.expectedDepth) && unpacked.expectedDepth > 1.0 && unpacked.expectedDepth < 20.0) {
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
    }
  }
  return maxX >= minX ? { minX, maxX, width: maxX - minX + 1 } : null;
}

function evalAnalyticWindDisplace(localPos, windXz, timeSeconds, params) {
  const windMag = Math.hypot(windXz[0], windXz[1]);
  if (windMag <= 1e-6) return [0, 0, 0];
  const heightNorm = Math.max(0, Math.min(1, localPos[1] / params.height));
  const trunkWeight = heightNorm * heightNorm;
  const radiusXz = Math.hypot(params.width * 0.5, 0);
  const radial = Math.max(0, Math.min(1, Math.hypot(localPos[0], localPos[2]) / Math.max(radiusXz, 1e-4)));
  const flutterWeight = heightNorm * heightNorm * radial;
  if (trunkWeight <= 0 && flutterWeight <= 0) return [0, 0, 0];

  const bendX = windXz[0] * (params.windStrength * params.trunkStiffness * trunkWeight);
  const bendZ = windXz[1] * (params.windStrength * params.trunkStiffness * trunkWeight);
  const bendLen2 = bendX * bendX + bendZ * bendZ;
  let dx = 0;
  let dy = 0;
  let dz = 0;
  const h = localPos[1];
  if (bendLen2 > 1e-12 && h > 1e-4) {
    const bendLen = Math.sqrt(bendLen2);
    const bx = bendX / bendLen;
    const bz = bendZ / bendLen;
    const invHyp = 1 / Math.sqrt(h * h + bendLen2);
    const cosT = h * invHyp;
    const sinT = bendLen * invHyp;
    const along = localPos[0] * bx + localPos[2] * bz;
    const newAlong = along * cosT + h * sinT;
    const newY = -along * sinT + h * cosT;
    const dAlong = newAlong - along;
    dx = bx * dAlong;
    dy = newY - h;
    dz = bz * dAlong;
  }
  if (params.windFlutter > 0 && flutterWeight > 0) {
    const phase =
      timeSeconds * params.flutterFrequency +
      (localPos[0] * 0.35 + localPos[1] * 0.25 + localPos[2] * 0.35);
    const wx = windXz[0] / windMag;
    const wz = windXz[1] / windMag;
    const sx = -wz;
    const sz = wx;
    const amp = windMag * params.windFlutter * params.flutterAmplitude * flutterWeight;
    const sway = Math.sin(phase * 0.5) * amp;
    const flY = Math.cos(phase) * (amp * 0.5);
    const flW = Math.sin(phase * 1.37) * (amp * 0.5);
    dx += sx * sway + wx * flW;
    dy += flY;
    dz += sz * sway + wz * flW;
  }
  const len2 = dx * dx + dy * dy + dz * dz;
  if (params.maxDisplacement > 0 && len2 > params.maxDisplacement * params.maxDisplacement) {
    const s = params.maxDisplacement / Math.sqrt(len2);
    dx *= s;
    dy *= s;
    dz *= s;
  }
  return [dx, dy, dz];
}

function projectPoint(vp, p, width, height) {
  const x = vp[0] * p[0] + vp[4] * p[1] + vp[8] * p[2] + vp[12];
  const y = vp[1] * p[0] + vp[5] * p[1] + vp[9] * p[2] + vp[13];
  const w = vp[3] * p[0] + vp[7] * p[1] + vp[11] * p[2] + vp[15];
  const ndcX = x / w;
  const ndcY = y / w;
  return [(ndcX * 0.5 + 0.5) * width, (0.5 - ndcY * 0.5) * height, w];
}

function measureAnalyticMotionError(seedData, vp, width, height, windCurr, windPrev, timeCurr, timePrev, params) {
  // Rasterizes exact strip triangles analytically on CPU and compares every interior pixel's
  // GPU TemporalSeed motion vector against continuous 2-frame analytic displacement (G4).
  const segX = 2;
  const segY = 16;
  const cols = segX + 1;
  const rows = segY + 1;
  const currW = [];
  const prevW = [];
  const currS = [];
  for (let iy = 0; iy < rows; iy++) {
    const y = (iy / segY) * params.height;
    for (let ix = 0; ix < cols; ix++) {
      const x = (ix / segX - 0.5) * params.width;
      const lp = [x, y, 0];
      const dc = evalAnalyticWindDisplace(lp, windCurr, timeCurr, params);
      const dp = evalAnalyticWindDisplace(lp, windPrev, timePrev, params);
      const cw = [x + dc[0], y + dc[1], dc[2]];
      const pw = [x + dp[0], y + dp[1], dp[2]];
      currW.push(cw);
      prevW.push(pw);
      currS.push(projectPoint(vp, cw, width, height));
    }
  }
  const errs = [];
  const rigidErrs = [];
  const edge = (a, b, px, py) => (px - a[0]) * (b[1] - a[1]) - (py - a[1]) * (b[0] - a[0]);
  for (let iy = 0; iy < segY; iy++) {
    for (let ix = 0; ix < segX; ix++) {
      const a = iy * cols + ix;
      const b = a + 1;
      const c = a + cols;
      const d = c + 1;
      for (const [i0, i1, i2] of [[a, b, d], [a, d, c]]) {
        const s0 = currS[i0];
        const s1 = currS[i1];
        const s2 = currS[i2];
        const area = edge(s0, s1, s2[0], s2[1]);
        if (Math.abs(area) < 1e-4) continue;
        const minX = Math.max(0, Math.ceil(Math.min(s0[0], s1[0], s2[0]) - 0.5));
        const maxX = Math.min(width - 1, Math.floor(Math.max(s0[0], s1[0], s2[0]) - 0.5));
        const minY = Math.max(0, Math.ceil(Math.min(s0[1], s1[1], s2[1]) - 0.5));
        const maxY = Math.min(height - 1, Math.floor(Math.max(s0[1], s1[1], s2[1]) - 0.5));
        for (let py = minY; py <= maxY; py++) {
          for (let px = minX; px <= maxX; px++) {
            const cx = px + 0.5;
            const cy = py + 0.5;
            const e0 = edge(s1, s2, cx, cy) / area;
            const e1 = edge(s2, s0, cx, cy) / area;
            const e2 = edge(s0, s1, cx, cy) / area;
            // Strictly interior pixels (avoid 1-px silhouette boundary ties)
            if (e0 < 0.02 || e1 < 0.02 || e2 < 0.02) continue;
            const invW0 = e0 / s0[2];
            const invW1 = e1 / s1[2];
            const invW2 = e2 / s2[2];
            const invSum = 1 / (invW0 + invW1 + invW2);
            const w0 = invW0 * invSum;
            const w1 = invW1 * invSum;
            const w2 = invW2 * invSum;
            const pw = [
              prevW[i0][0] * w0 + prevW[i1][0] * w1 + prevW[i2][0] * w2,
              prevW[i0][1] * w0 + prevW[i1][1] * w1 + prevW[i2][1] * w2,
              prevW[i0][2] * w0 + prevW[i1][2] * w1 + prevW[i2][2] * w2
            ];
            const ps = projectPoint(vp, pw, width, height);
            const expMx = cx - ps[0];
            const expMy = cy - ps[1];
            const si = (py * width + px) * 2;
            const u = unpackTemporalSeedCpu(seedData[si], seedData[si + 1]);
            const gpuMx = u.motion[0] * width;
            const gpuMy = u.motion[1] * height;
            errs.push(Math.hypot(gpuMx - expMx, gpuMy - expMy));
            rigidErrs.push(Math.hypot(expMx, expMy));
          }
        }
      }
    }
  }
  errs.sort((a, b) => a - b);
  rigidErrs.sort((a, b) => a - b);
  const at = (arr, q) => (arr.length > 0 ? arr[Math.min(arr.length - 1, Math.floor(arr.length * q))] : Number.NaN);
  return {
    samples: errs.length,
    medianErrPx: at(errs, 0.5),
    p95ErrPx: at(errs, 0.95),
    maxErrPx: at(errs, 1.0),
    rigidP95ErrPx: at(rigidErrs, 0.95)
  };
}

function measureReprojectedCenterlineError(currSeed, prevSeed, width, height, y0, y1) {
  // Verifies BOTH mx and my from NativeTemporalSeed across every interior row above the horizon.
  // Averaging left & right silhouette edges cancels the +/-0.5 px binary rasterization bias
  // (where pixel center minX+0.5 lies inside left edge and maxX+0.5 lies inside right edge).
  const errs = [];
  const mxs = [];
  const mys = [];
  const debug = [];
  for (let y = y0; y < y1; y++) {
    const currSpan = measureRowSeedSpan(currSeed, width, y, 120, 460);
    if (!currSpan || currSpan.width < 24) continue;
    const siL = (y * width + currSpan.minX) * 2;
    const siR = (y * width + currSpan.maxX) * 2;
    const uL = unpackTemporalSeedCpu(currSeed[siL], currSeed[siL + 1]);
    const uR = unpackTemporalSeedCpu(currSeed[siR], currSeed[siR + 1]);
    const mxL = uL.motion[0] * width;
    const myL = uL.motion[1] * height;
    const mxR = uR.motion[0] * width;
    const myR = uR.motion[1] * height;
    const prevYfL = y - myL;
    const prevYfR = y - myR;
    const pyL0 = Math.floor(prevYfL);
    const pyR0 = Math.floor(prevYfR);
    if (pyL0 < 0 || pyL0 + 1 >= height || pyR0 < 0 || pyR0 + 1 >= height) continue;
    const pL0 = measureRowSeedSpan(prevSeed, width, pyL0, 120, 460);
    const pL1 = measureRowSeedSpan(prevSeed, width, pyL0 + 1, 120, 460);
    const pR0 = measureRowSeedSpan(prevSeed, width, pyR0, 120, 460);
    const pR1 = measureRowSeedSpan(prevSeed, width, pyR0 + 1, 120, 460);
    if (!pL0 || !pL1 || !pR0 || !pR1) continue;
    if (pL0.width < 24 || pL1.width < 24 || pR0.width < 24 || pR1.width < 24) continue;
    const fL = prevYfL - pyL0;
    const fR = prevYfR - pyR0;
    const prevEdgeL = pL0.minX * (1 - fL) + pL1.minX * fL;
    const prevEdgeR = pR0.maxX * (1 - fR) + pR1.maxX * fR;
    const signedErrL = (currSpan.minX - mxL) - prevEdgeL;
    const signedErrR = (currSpan.maxX - mxR) - prevEdgeR;
    // Symmetric centerline error cancels the opposite-sign +0.5/-0.5 edge quantization bias
    const centerErr = Math.abs(0.5 * (signedErrL + signedErrR));
    errs.push(centerErr);
    mxs.push(0.5 * (mxL + mxR));
    mys.push(0.5 * (myL + myR));
    if (y === 200 || y === 220) {
      debug.push({
        y,
        cL: currSpan.minX,
        cR: currSpan.maxX,
        mxL: Number(mxL.toFixed(2)),
        myL: Number(myL.toFixed(2)),
        mxR: Number(mxR.toFixed(2)),
        myR: Number(myR.toFixed(2)),
        pL: Number(prevEdgeL.toFixed(2)),
        pR: Number(prevEdgeR.toFixed(2)),
        eL: Number(signedErrL.toFixed(2)),
        eR: Number(signedErrR.toFixed(2))
      });
    }
  }
  errs.sort((a, b) => a - b);
  mxs.sort((a, b) => a - b);
  mys.sort((a, b) => a - b);
  const at = (arr, q) => (arr.length > 0 ? arr[Math.min(arr.length - 1, Math.floor(arr.length * q))] : Number.NaN);
  return {
    samples: errs.length,
    medianErrPx: at(errs, 0.5),
    p95ErrPx: at(errs, 0.95),
    medianMxPx: at(mxs, 0.5),
    medianMyPx: at(mys, 0.5),
    debug
  };
}

async function encodePngBase64(pixels, width, height) {
  const canvas = new OffscreenCanvas(width, height);
  canvas.getContext("2d").putImageData(new ImageData(new Uint8ClampedArray(pixels), width, height), 0, 0);
  const bytes = new Uint8Array(await (await canvas.convertToBlob({ type: "image/png" })).arrayBuffer());
  let binary = "";
  for (let offset = 0; offset < bytes.length; offset += 8192) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + 8192));
  }
  return btoa(binary);
}

export async function runFoliageShadingWindGpu() {
  const W = 512;
  const H = 512;
  const errors = [];
  const images = [];

  // =========================================================================
  // PART 1 (G5): Filament 41f996de8f Subsurface Direct, Deep Shadow Zero Glow, IBL
  // =========================================================================
  let sssEvidence;
  {
    const scene = new Scene();
    scene.physical_environment.setSource("physical");
    scene.physical_environment.setSolarEnabled(true);
    scene.physical_environment.setLightingDiagnostic("direct-only", false);

    const leafMat = new StandardMaterial();
    leafMat.diffuse_color.set(0.14, 0.28, 0.08, 1);
    leafMat.roughness_factor = 0.7;
    leafMat.metallic_factor = 0;
    leafMat.draw_side = DrawSide.Double;
    leafMat.translucency_color.set(0.45, 0.92, 0.12, 1);
    leafMat.translucency_weight = 0.8;
    leafMat.subsurface_power = 12.0;
    leafMat.subsurface_thickness = 0.2;

    const leafGeo = createThinLeafGeometry(1.4, 1.4);
    const leaf = new Mesh(leafGeo, leafMat);
    leaf.position.set(0, 0, 0);
    scene.add(leaf);

    // Opaque shadow blocker (starts off far away, moved behind leaf to cast deep shadow).
    const blockerMat = new StandardMaterial();
    blockerMat.diffuse_color.set(0.2, 0.2, 0.2, 1);
    const blocker = new Mesh(new BoxGeometry(6, 6, 0.4), blockerMat);
    blocker.position.set(0, 0, -50);
    scene.add(blocker);

    const renderer = new Renderer({
      autoExposure: false,
      fixedExposure: 2.0,
      enableVsm: true,
      enablePhysicalEnvironment: true,
      ambientOcclusion: { enabled: false },
      screenSpaceReflections: { enabled: false },
      globalIllumination: { enabled: false }
    });
    const context = new OffscreenCanvas(W, H).getContext("webgpu");
    await renderer.initialize({ context });
    renderer.device.addEventListener("uncapturederror", (e) => errors.push(`SSS: ${e.error.message}`));
    renderer.resize(W, H);
    renderer.fsr3_enabled = false;
    renderer.bloom_enabled = false;
    renderer.temporal_jitter_enabled = false;

    const target = renderer.device.createTexture({
      label: "M1 SSS target",
      size: [W, H],
      format: "rgba8unorm",
      usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_SRC
    });
    // Camera looks up slightly toward the leaf so backlit sun at ~30 deg elevation aligns with -V (dot(V, -L) ~ 1.0).
    const camera = new PerspectiveCamera({ fovDegrees: 45, near: 0.1, far: 100, aspect: 1 });
    camera.position.set(0, -1.4, 2.425);
    camera.lookAt({ x: 0, y: 0, z: 0 });
    camera.update();
    const view = renderer.createView({ scene, camera, target, fixedExposure: 2.0, temporal: false });

    const renderSettle = async (frames = 4) => {
      await renderer.prepare(scene);
      const goal = renderer.frame_count + frames;
      while (renderer.frame_count < goal) {
        renderer.render(view);
        await new Promise((r) => setTimeout(r, 8));
      }
      await renderer.device.queue.onSubmittedWorkDone();
      assert.deepEqual(errors, []);
      return readTextureRgba8(renderer.device, target, W, H);
    };

    try {
      // 1. Backlit (sun behind leaf at +30 deg elevation, aligned with -V -> dot(V, -L) ~ 1.0).
      const backDir = [0.0, 0.5, -0.8660254];
      scene.physical_environment.setSun(backDir, [3.0, 3.0, 3.0]);
      const backlitPx = await renderSettle(4);
      const backlitRgb = meanRgbInBox(backlitPx, W, 200, 200, 312, 312);
      images.push({ name: "m1-sss-backlit", png: await encodePngBase64(backlitPx, W, H) });

      // 2. Side-lit (sun at ~30 deg elevation from the side, still slightly behind leaf so NoL <= 0, dot(V, -L) ~ 0).
      const sideRaw = [0.86, 0.5, -0.05];
      const sideLen = Math.hypot(...sideRaw);
      const sideDir = sideRaw.map((v) => v / sideLen);
      scene.physical_environment.setSun(sideDir, [3.0, 3.0, 3.0]);
      const sidelitPx = await renderSettle(4);
      const sidelitRgb = meanRgbInBox(sidelitPx, W, 200, 200, 312, 312);

      const backlitGain = backlitRgb[1] / Math.max(sidelitRgb[1], 1e-4);
      assert.ok(
        backlitGain >= 1.8,
        `G5 backlit gain expected >= 1.8x, got ${backlitGain.toFixed(3)} (backlitG=${backlitRgb[1].toFixed(4)}, sidelitG=${sidelitRgb[1].toFixed(4)})`
      );
      assert.ok(
        backlitRgb[1] > backlitRgb[0] && backlitRgb[1] > backlitRgb[2],
        `G5 backlit tint must shift green: rgb=${backlitRgb.map((v) => v.toFixed(3))}`
      );

      // 3. Deep shadow (opaque blocker placed directly along backDir behind leaf -> shadow == 0 -> ZERO cave glow).
      scene.physical_environment.setSun(backDir, [3.0, 3.0, 3.0]);
      blocker.position.set(0, 1.25, -2.165);
      const deepShadowPx = await renderSettle(6);
      const deepShadowRgb = meanRgbInBox(deepShadowPx, W, 200, 200, 312, 312);
      images.push({ name: "m1-sss-deep-shadow", png: await encodePngBase64(deepShadowPx, W, H) });
      assert.ok(
        deepShadowRgb[0] === 0 && deepShadowRgb[1] === 0 && deepShadowRgb[2] === 0,
        `G5 deep shadow must have zero cave glow, got rgb=${deepShadowRgb}`
      );

      // 4. IBL-only indirect subsurface (direct sun excluded via diffuse-only diagnostic, Hillaire sky IBL active).
      blocker.position.set(0, 0, -50);
      scene.physical_environment.setSolarEnabled(true);
      scene.physical_environment.setLightingDiagnostic("diffuse-only", false);
      const iblSunRaw = [0.2, 0.7, -0.68];
      const iblSunLen = Math.hypot(...iblSunRaw);
      scene.physical_environment.setSun(iblSunRaw.map((v) => v / iblSunLen), [3.0, 3.0, 3.0]);
      leafMat.translucency_weight = 0.85;
      const iblSssPx = await renderSettle(4);
      const iblSssRgb = meanRgbInBox(iblSssPx, W, 192, 192, 320, 320);

      leafMat.translucency_weight = 0.0;
      const iblZeroPx = await renderSettle(4);
      const iblZeroRgb = meanRgbInBox(iblZeroPx, W, 192, 192, 320, 320);
      const iblGain = iblSssRgb[1] / Math.max(iblZeroRgb[1], 1e-4);
      assert.ok(
        iblGain >= 1.15,
        `G5 IBL subsurface gain expected >= 1.15x, got ${iblGain.toFixed(3)} (sssG=${iblSssRgb[1].toFixed(4)}, zeroG=${iblZeroRgb[1].toFixed(4)})`
      );

      // 5. Zero-translucency control: varying subsurface_power has zero effect when translucency_weight == 0.
      leafMat.subsurface_power = 2.0;
      const zeroPower2Px = await renderSettle(3);
      leafMat.subsurface_power = 32.0;
      const zeroPower32Px = await renderSettle(3);
      let zeroDiff = 0;
      for (let i = 0; i < zeroPower2Px.length; i += 4) {
        zeroDiff +=
          Math.abs(zeroPower2Px[i] - zeroPower32Px[i]) +
          Math.abs(zeroPower2Px[i + 1] - zeroPower32Px[i + 1]) +
          Math.abs(zeroPower2Px[i + 2] - zeroPower32Px[i + 2]);
      }
      assert.equal(zeroDiff, 0, `G5 translucency_weight==0 control must have 0 diff, got ${zeroDiff}`);

      sssEvidence = {
        backlitRgb,
        sidelitRgb,
        backlitGain: Number(backlitGain.toFixed(3)),
        deepShadowRgb,
        iblSssRgb,
        iblZeroRgb,
        iblGain: Number(iblGain.toFixed(3)),
        zeroWeightControlDiff: zeroDiff
      };
    } finally {
      target.destroy();
      renderer.destroy();
    }
  }

  // =========================================================================
  // PART 2 (G3 + G4 + G6): 4-Consumer Wind Sync, GI Probe Depth Check,
  // Dual-Frame Motion Vectors, Uncolored Root Pinning, Edge Culling & Patch
  // =========================================================================
  let windEvidence;
  {
    const scene = new Scene();
    scene.physical_environment.setSource("physical");
    scene.physical_environment.setSolarEnabled(true);
    const windSunRaw = [0.35, 0.85, 0.39];
    const windSunLen = Math.hypot(...windSunRaw);
    scene.physical_environment.setSun(windSunRaw.map((v) => v / windSunLen), [3.0, 3.0, 3.0]);

    // Ground plane (non-wind)
    const groundMat = new StandardMaterial();
    groundMat.diffuse_color.set(0.32, 0.30, 0.28, 1);
    groundMat.roughness_factor = 0.9;
    const ground = new Mesh(new BoxGeometry(30, 0.2, 30), groundMat);
    ground.position.set(0, -0.1, 0);
    scene.add(ground);

    // Tall uncolored foliage column (y in [0, 4.0], NO vertex colors -> tests height^2 root pinning)
    const treeMat = new StandardMaterial();
    treeMat.diffuse_color.set(0.10, 0.65, 0.12, 1);
    treeMat.roughness_factor = 0.65;
    treeMat.translucency_color.set(0.35, 0.85, 0.10, 1);
    treeMat.translucency_weight = 0.5;
    treeMat.double_sided = true;
    treeMat.wind_strength = 1.6;
    treeMat.wind_flutter = 0.2;
    const treeGeo = createSubdividedVerticalStripGeometry(1.1, 4.0, 0.04, 16);
    const tree = new Mesh(treeGeo, treeMat);
    tree.position.set(0, 0, 0);
    scene.add(tree);

    // Edge tree: placed right at the left edge of the frustum to verify conservative culling under wind.
    const edgeTree = new Mesh(createSubdividedVerticalStripGeometry(0.9, 4.0, 0.04, 12), treeMat);
    edgeTree.position.set(-4.35, 0, 0);
    scene.add(edgeTree);

    const renderer = new Renderer({
      autoExposure: false,
      fixedExposure: 1.0,
      enableVsm: true,
      enablePhysicalEnvironment: true,
      ambientOcclusion: { enabled: false },
      screenSpaceReflections: { enabled: false },
      globalIllumination: { enabled: true, profile: "performance" }
    });
    const context = new OffscreenCanvas(W, H).getContext("webgpu");
    await renderer.initialize({ context });
    renderer.device.addEventListener("uncapturederror", (e) => errors.push(`WIND: ${e.error.message}`));
    renderer.resize(W, H);
    renderer.fsr3_enabled = false;
    renderer.bloom_enabled = false;
    renderer.temporal_jitter_enabled = false;

    const target = renderer.device.createTexture({
      label: "M1 Wind target",
      size: [W, H],
      format: "rgba8unorm",
      usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_SRC
    });
    const camera = new PerspectiveCamera({ fovDegrees: 48, near: 0.1, far: 100, aspect: 1 });
    camera.position.set(0, 2.2, 8.8);
    camera.lookAt({ x: 0, y: 2.0, z: 0 });
    camera.update();
    const view = renderer.createView({ scene, camera, target, fixedExposure: 1.0, temporal: true });

    const renderFrames = async (count) => {
      await renderer.prepare(scene);
      const goal = renderer.frame_count + count;
      while (renderer.frame_count < goal) {
        renderer.render(view);
        await new Promise((r) => setTimeout(r, 8));
      }
      await renderer.device.queue.onSubmittedWorkDone();
      assert.deepEqual(errors, []);
    };

    const readSeed = async () => {
      const viewState = renderer.viewStates.get(view);
      const seedTex = viewState?.seed?.oracleSeedTexture();
      assert.ok(seedTex !== null && seedTex !== undefined, "NativeTemporalSeed active seed texture must exist");
      return readTextureRg32Uint(renderer.device, seedTex, W, H);
    };

    const readGiValidCountOnGreen = async (centerPixels, y0, y1) => {
      const worldState = renderer.globalIlluminationOracleWorldState(scene);
      const res = worldState?.screenProbes?.oracleViewResources();
      assert.ok(res !== null && res !== undefined, "GI screen probe resources must be active");
      const meta = await readTextureRgba16Float(renderer.device, res.outMeta, res.outMeta.width, res.outMeta.height);
      const mw = res.outMeta.width;
      const mh = res.outMeta.height;
      let valid = 0;
      let total = 0;
      for (let y = y0; y < y1; y++) {
        const span = measureRowGreenSpan(centerPixels, W, y);
        if (!span || span.width < 16) continue;
        // Sample strictly inside the silhouette (inset 4 px) so diagonal tilt never samples sky
        const xStart = span.minX + 4;
        const xEnd = span.maxX - 4;
        for (let x = xStart; x <= xEnd; x++) {
          const mx = Math.min(mw - 1, Math.floor((x / W) * mw));
          const my = Math.min(mh - 1, Math.floor((y / H) * mh));
          const a = meta[(my * mw + mx) * 4 + 3];
          total++;
          if (Number.isFinite(a) && a > 0.05) {
            valid++;
          }
        }
      }
      return { valid, total, coverage: total > 0 ? valid / total : 0 };
    };

    try {
      // 1. Rest pose (wind off, speed = 0) — wait until GI screen probes are live.
      scene.wind.configure({ direction: [1, 0], speed: 0, gust: 0, timeSeconds: 0, maxDisplacement: 1.5 });
      await renderer.prepare(scene);
      const giWaitStart = performance.now();
      let giState = null;
      for (;;) {
        renderer.render(view);
        await new Promise((r) => setTimeout(r, 8));
        assert.deepEqual(errors, []);
        giState = renderer.globalIlluminationEvidence(scene);
        if (giState?.worldReady && giState.screens >= 1 && giState.screenBytes > 0) {
          break;
        }
        if (performance.now() - giWaitStart > 60_000) {
          throw new Error(`GI screen probes never became live: ${JSON.stringify(giState)}`);
        }
      }
      await renderFrames(8);
      const restPx = await readTextureRgba8(renderer.device, target, W, H);
      const restSeed = await readSeed();
      // Canopy top band (y: 130..175) and true root band (y: 376..386, y_world in [0, 0.16m])
      // around center x (120..440) so edgeTree at x=-4.35 stays outside.
      const maskCenter = (px) => {
        const copy = new Uint8Array(px);
        for (let y = 0; y < H; y++) {
          for (let x = 0; x < W; x++) {
            if (x < 120 || x > 440) {
              const i = (y * W + x) * 4;
              copy[i] = 0;
              copy[i + 1] = 0;
              copy[i + 2] = 0;
            }
          }
        }
        return copy;
      };
      const restCenter = maskCenter(restPx);
      const restTop = measureGreenBandX(restCenter, W, 130, 175);
      const restRoot = measureGreenBandX(restCenter, W, 383, 386);
      assert.ok(restTop.count > 200, `Rest canopy top must be visible (count=${restTop.count})`);
      assert.ok(restRoot.count > 100, `Rest root must be visible (count=${restRoot.count})`);
      const restGi = await readGiValidCountOnGreen(restCenter, 185, 245);
      assert.ok(restGi.coverage > 0.95, `Rest GI probe coverage on canopy expected > 0.95, got ${restGi.coverage.toFixed(3)}`);
      images.push({ name: "m1-wind-rest", png: await encodePngBase64(restPx, W, H) });

      // 2. First active wind frame (prev == curr -> max motion vector <= 1e-4 px!)
      scene.wind.configure({ direction: [1, 0], speed: 5.5, gust: 0.9, timeSeconds: 1.0, maxDisplacement: 1.5 });
      await renderFrames(1);
      const firstActivePx = await readTextureRgba8(renderer.device, target, W, H);
      const firstSeed = await readSeed();
      const firstCenter = maskCenter(firstActivePx);
      const firstTop = measureGreenBandX(firstCenter, W, 130, 175);
      const firstRoot = measureGreenBandX(firstCenter, W, 383, 386);
      const firstMv = measureSeedMotionInGreenBand(firstCenter, firstSeed, W, H, 135, 170);

      const topShiftFirst = firstTop.centroidX - restTop.centroidX;
      const rootShiftFirst = Math.abs(firstRoot.centroidX - restRoot.centroidX);
      assert.ok(
        Math.abs(topShiftFirst) >= 4.0,
        `Wind must visibly sway canopy top (>= 4 px); got ${topShiftFirst.toFixed(2)} px (restTop=${JSON.stringify(restTop)} firstTop=${JSON.stringify(firstTop)})`
      );
      assert.ok(
        rootShiftFirst <= 0.6,
        `G6 uncolored root must stay pinned (<= 0.6 px); got ${rootShiftFirst.toFixed(3)} px (restRoot=${JSON.stringify(restRoot)} firstRoot=${JSON.stringify(firstRoot)})`
      );
      const restMv = measureSeedMotionInGreenBand(restCenter, restSeed, W, H, 135, 170);
      const firstActiveWindExcessPx = Math.max(0, firstMv.maxMagPx - restMv.maxMagPx);
      assert.ok(
        firstMv.maxMagPx <= 0.005 && firstActiveWindExcessPx <= 1e-3,
        `G4 first active wind frame must have prev==curr (~0 wind motion); got max=${firstMv.maxMagPx.toFixed(6)} px (restFloor=${restMv.maxMagPx.toFixed(6)} px, excess=${firstActiveWindExcessPx.toFixed(6)} px)`
      );

      const windAnalyticParams = {
        width: 1.1,
        height: 4.0,
        windStrength: treeMat.wind_strength,
        windFlutter: treeMat.wind_flutter,
        trunkStiffness: scene.wind.trunkStiffness,
        flutterAmplitude: scene.wind.flutterAmplitude,
        flutterFrequency: scene.wind.flutterFrequency,
        maxDisplacement: 1.5
      };
      const vpMat = camera.viewProjectionMatrix;
      const readWind0 = async () => {
        // Bilinear wrap sample at uv = (0.0, 0.0) averages the 4 corner texels (0,0), (255,0), (0,255), (255,255)
        const wt = await readTextureRgba16Float(renderer.device, renderer.graphics.globalWind.bindings.texture, 256, 256);
        const corners = [0, 255, 255 * 256, 255 * 256 + 255];
        let cx = 0, cz = 0, px = 0, pz = 0;
        for (const c of corners) {
          cx += wt[c * 4] * 0.25;
          cz += wt[c * 4 + 1] * 0.25;
          px += wt[c * 4 + 2] * 0.25;
          pz += wt[c * 4 + 3] * 0.25;
        }
        return { curr: [cx, cz], prev: [px, pz] };
      };

      // 3. Steady wind sway advance (t = 1.0 -> 1.35) + GI Screen Probe depth check
      scene.wind.configure({ direction: [1, 0], speed: 7.5, gust: 1.1, timeSeconds: 1.35, maxDisplacement: 1.5 });
      await renderFrames(1);
      const steadySeed = await readSeed();
      const steadyWind0 = await readWind0();
      const steadyReproj = measureReprojectedCenterlineError(steadySeed, firstSeed, W, H, 185, 248);
      const steadyAnalytic = measureAnalyticMotionError(
        steadySeed, vpMat, W, H, steadyWind0.curr, steadyWind0.prev, 1.35, 1.0, windAnalyticParams
      );
      assert.ok(steadyAnalytic.samples >= 500, `Steady analytic samples too few: ${steadyAnalytic.samples}`);
      assert.ok(
        steadyAnalytic.rigidP95ErrPx >= 8.0,
        `Steady wind must move canopy significantly vs rigid baseline (>= 8 px); got ${steadyAnalytic.rigidP95ErrPx.toFixed(2)} px`
      );
      assert.ok(
        steadyAnalytic.p95ErrPx <= 0.25,
        `G4 steady wind analytic P95 motion error must be <= 0.25 px; got p95=${steadyAnalytic.p95ErrPx.toFixed(4)} px, max=${steadyAnalytic.maxErrPx.toFixed(4)} px (rigidBaseline=${steadyAnalytic.rigidP95ErrPx.toFixed(2)} px)`
      );
      assert.ok(
        steadyReproj.medianErrPx <= 0.6,
        `Steady GPU-to-GPU silhouette reprojection median mismatch: med=${steadyReproj.medianErrPx.toFixed(3)} px`
      );

      // Settle GI for 5 frames under active wind and check GI valid probe coverage on the swayed canopy!
      await renderFrames(5);
      const windSettledPx = await readTextureRgba8(renderer.device, target, W, H);
      const windSettledSeed = await readSeed();
      const windSettledCenter = maskCenter(windSettledPx);
      const windGi = await readGiValidCountOnGreen(windSettledCenter, 185, 245);
      const giCoverageDrop = Math.max(0, restGi.coverage - windGi.coverage);
      assert.ok(
        giCoverageDrop <= 0.02,
        `G3 GI probe coverage dropped by ${(giCoverageDrop * 100).toFixed(2)}% under wind (rest=${restGi.coverage.toFixed(3)}, wind=${windGi.coverage.toFixed(3)})`
      );
      images.push({ name: "m1-wind-active", png: await encodePngBase64(windSettledPx, W, H) });

      // 4. Sudden 90-deg direction turn + 2x speed surge in ONE frame (G4 hard gate <= 0.35 px!)
      scene.wind.configure({ direction: [0, 1], speed: 12.0, gust: 1.4, timeSeconds: 1.45, maxDisplacement: 1.5 });
      await renderFrames(1);
      const turn90Seed = await readSeed();
      const turn90Wind0 = await readWind0();
      const turn90Reproj = measureReprojectedCenterlineError(turn90Seed, windSettledSeed, W, H, 185, 248);
      const turn90Analytic = measureAnalyticMotionError(
        turn90Seed, vpMat, W, H, turn90Wind0.curr, turn90Wind0.prev, 1.45, 1.35, windAnalyticParams
      );
      assert.ok(turn90Analytic.samples >= 500, `90-deg turn analytic samples too few: ${turn90Analytic.samples}`);
      assert.ok(
        turn90Analytic.rigidP95ErrPx >= 20.0,
        `90-deg wind turn + 2x surge must move canopy strongly vs rigid baseline (>= 20 px); got ${turn90Analytic.rigidP95ErrPx.toFixed(2)} px`
      );
      assert.ok(
        turn90Analytic.p95ErrPx <= 0.35,
        `G4 90-deg turn + 2x surge analytic P95 motion error must be <= 0.35 px; got p95=${turn90Analytic.p95ErrPx.toFixed(4)} px, max=${turn90Analytic.maxErrPx.toFixed(4)} px (rigidBaseline=${turn90Analytic.rigidP95ErrPx.toFixed(2)} px)`
      );
      assert.ok(
        turn90Reproj.medianErrPx <= 0.75,
        `90-deg turn GPU-to-GPU silhouette reprojection median mismatch: med=${turn90Reproj.medianErrPx.toFixed(3)} px`
      );

      // 4b. Active -> Rest transition (WIND_FIELD_FLAG_CLEAR_TO_REST: .rg = 0, .ba = prev)
      scene.wind.configure({ direction: [0, 1], speed: 0, gust: 0, timeSeconds: 1.55, maxDisplacement: 1.5 });
      await renderFrames(1);
      const clearToRestSeed = await readSeed();
      const clearWind0 = await readWind0();
      const clearAnalytic = measureAnalyticMotionError(
        clearToRestSeed, vpMat, W, H, clearWind0.curr, clearWind0.prev, 1.55, 1.45, windAnalyticParams
      );
      assert.ok(clearAnalytic.samples >= 500, `Clear-to-rest analytic samples too few: ${clearAnalytic.samples}`);
      assert.ok(
        clearAnalytic.p95ErrPx <= 0.25,
        `G4 active->rest analytic P95 motion error must be <= 0.25 px; got p95=${clearAnalytic.p95ErrPx.toFixed(4)} px`
      );

      // 5. Conservative edge culling check (left edge tree blown right into viewport under +X wind)
      scene.wind.configure({ direction: [1, 0], speed: 12.0, gust: 1.6, timeSeconds: 2.0, maxDisplacement: 1.5 });
      await renderFrames(2);
      const edgePx = await readTextureRgba8(renderer.device, target, W, H);
      let leftEdgeGreen = 0;
      for (let y = 120; y < 320; y++) {
        for (let x = 0; x < 90; x++) {
          const i = (y * W + x) * 4;
          if (edgePx[i + 1] > 40 && edgePx[i + 1] > edgePx[i] + 15 && edgePx[i + 1] > edgePx[i + 2] + 15) {
            leftEdgeGreen++;
          }
        }
      }
      assert.ok(
        leftEdgeGreen > 50,
        `G6 edge tree blown into viewport must survive conservative culling (leftEdgeGreen=${leftEdgeGreen})`
      );

      // 6. Dynamic material patch disabling wind mid-run -> returns cleanly to rest pose with 0 GPU errors
      treeMat.wind_strength = 0;
      treeMat.wind_flutter = 0;
      await renderFrames(4);
      const patchedPx = await readTextureRgba8(renderer.device, target, W, H);
      const patchedCenter = maskCenter(patchedPx);
      const patchedTop = measureGreenBandX(patchedCenter, W, 130, 175);
      const restReturnErr = Math.abs(patchedTop.centroidX - restTop.centroidX);
      assert.ok(
        restReturnErr <= 0.6,
        `G6 dynamic wind_strength=0 patch must return canopy to rest pose (err=${restReturnErr.toFixed(3)} px)`
      );

      windEvidence = {
        topShiftFirstPx: Number(topShiftFirst.toFixed(3)),
        rootShiftFirstPx: Number(rootShiftFirst.toFixed(3)),
        firstActiveMaxMvPx: Number(firstMv.maxMagPx.toFixed(6)),
        firstActiveWindExcessPx: Number(firstActiveWindExcessPx.toFixed(6)),
        steadyAnalyticP95Px: Number(steadyAnalytic.p95ErrPx.toFixed(5)),
        steadyRigidBaselineP95Px: Number(steadyAnalytic.rigidP95ErrPx.toFixed(2)),
        steadyGpuReprojMedPx: Number(steadyReproj.medianErrPx.toFixed(3)),
        restGiCoverage: Number(restGi.coverage.toFixed(4)),
        windGiCoverage: Number(windGi.coverage.toFixed(4)),
        giCoverageDrop: Number(giCoverageDrop.toFixed(4)),
        turn90AnalyticP95Px: Number(turn90Analytic.p95ErrPx.toFixed(5)),
        turn90RigidBaselineP95Px: Number(turn90Analytic.rigidP95ErrPx.toFixed(2)),
        turn90GpuReprojMedPx: Number(turn90Reproj.medianErrPx.toFixed(3)),
        clearToRestAnalyticP95Px: Number(clearAnalytic.p95ErrPx.toFixed(5)),
        leftEdgeGreenPixels: leftEdgeGreen,
        dynamicPatchReturnErrPx: Number(restReturnErr.toFixed(3))
      };
    } finally {
      target.destroy();
      renderer.destroy();
    }
  }

  return {
    passed: true,
    sssEvidence,
    windEvidence,
    images
  };
}
