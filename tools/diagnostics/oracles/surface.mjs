// Surface reconstruction shared by T0 oracles and detectors.
// Rebuilds world position per pixel from the captured Reverse-Z depth and the capture camera, then derives
// the evaluation domain: valid geometry, sun-facing receivers, and surface continuity between neighbours.
import { mat4Invert, mat4Multiply, mat4ProjectPoint } from "../lib/mat4.mjs";

/**
 * @param {{ width:number, height:number, depth:Float32Array, linearDistance:Float32Array, normal:Float32Array,
 *           camera:{ position:number[], viewMatrix:number[], projectionMatrix:number[] } }} frame
 * @param {{ sunDirection:number[], minNdotL?:number, continuityRelDepth?:number, continuityNormalDot?:number }} opts
 */
export function reconstructSurface(frame, opts) {
  const { width, height, depth, linearDistance, normal, camera } = frame;
  const n = width * height;
  const proj = camera.jitteredProjectionMatrix ?? camera.projectionMatrix;
  const invVP = mat4Invert(mat4Multiply(proj, camera.viewMatrix));
  const [cx, cy, cz] = camera.position;
  const [lx, ly, lz] = normalize(opts.sunDirection);
  const minNdotL = opts.minNdotL ?? 0.1;
  const relDepth = opts.continuityRelDepth ?? 0.012;
  const normalDot = opts.continuityNormalDot ?? 0.9;

  const position = new Float32Array(n * 3);
  const faceNormal = new Float32Array(n * 3);
  const dist = new Float32Array(n);
  const valid = new Uint8Array(n);
  const ndotl = new Float32Array(n);
  let reconErrSum = 0, reconCount = 0, reconErrMax = 0;

  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = y * width + x;
      const d = depth[i];
      if (!(d > 0 && d <= 1)) continue;
      const u = (x + 0.5) / width, v = (y + 0.5) / height;
      const [wx, wy, wz] = mat4ProjectPoint(invVP, u * 2 - 1, 1 - v * 2, d, 1);
      const vx = cx - wx, vy = cy - wy, vz = cz - wz;
      const len = Math.hypot(vx, vy, vz);
      if (!(len > 0)) continue;
      position[i * 3] = wx; position[i * 3 + 1] = wy; position[i * 3 + 2] = wz;
      dist[i] = len;
      if (linearDistance && linearDistance[i] > 0) {
        const e = Math.abs(linearDistance[i] - len) / len;
        reconErrSum += e; reconCount++; if (e > reconErrMax) reconErrMax = e;
      }
      let nx = normal[i * 3], ny = normal[i * 3 + 1], nz = normal[i * 3 + 2];
      const nl = Math.hypot(nx, ny, nz);
      if (!(nl > 0.5)) continue;
      nx /= nl; ny /= nl; nz /= nl;
      // Same receiver orientation rule as the engine sun pass: flip the geometric normal towards the viewer.
      if (nx * vx + ny * vy + nz * vz < 0) { nx = -nx; ny = -ny; nz = -nz; }
      faceNormal[i * 3] = nx; faceNormal[i * 3 + 1] = ny; faceNormal[i * 3 + 2] = nz;
      ndotl[i] = nx * lx + ny * ly + nz * lz;
      valid[i] = 1;
    }
  }

  // contX[i]: pixel i and i+1 lie on one continuous surface; contY[i]: pixel i and i+width.
  const contX = new Uint8Array(n), contY = new Uint8Array(n);
  const same = (i, j) => {
    if (!valid[i] || !valid[j]) return 0;
    const a = dist[i], b = dist[j];
    if (Math.abs(a - b) > relDepth * Math.min(a, b)) return 0;
    const dot = faceNormal[i * 3] * faceNormal[j * 3] + faceNormal[i * 3 + 1] * faceNormal[j * 3 + 1] + faceNormal[i * 3 + 2] * faceNormal[j * 3 + 2];
    return dot >= normalDot ? 1 : 0;
  };
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = y * width + x;
      if (x + 1 < width) contX[i] = same(i, i + 1);
      if (y + 1 < height) contY[i] = same(i, i + width);
    }
  }

  // Evaluation domain: valid, clearly sun-facing, not touching a depth discontinuity (silhouettes mix two
  // surfaces) and not on a crease (the pixel footprint straddles two faces, so neither engine nor oracle is
  // evidence there; at contacts the 1-px seam row is excluded, wider leak strips still are evaluated).
  const evalMask = new Uint8Array(n);
  const creaseDot = opts.creaseNormalDot ?? 0.8;
  for (let y = 1; y < height - 1; y++) {
    for (let x = 1; x < width - 1; x++) {
      const i = y * width + x;
      if (!valid[i] || ndotl[i] < minNdotL) continue;
      let ok = true;
      for (let dy = -1; dy <= 1 && ok; dy++) {
        for (let dx = -1; dx <= 1; dx++) {
          const j = i + dy * width + dx;
          if (!valid[j] || Math.abs(dist[j] - dist[i]) > 4 * relDepth * dist[i]) { ok = false; break; }
          const dot = faceNormal[i * 3] * faceNormal[j * 3] + faceNormal[i * 3 + 1] * faceNormal[j * 3 + 1] + faceNormal[i * 3 + 2] * faceNormal[j * 3 + 2];
          if (dot < creaseDot) { ok = false; break; }
        }
      }
      if (ok) evalMask[i] = 1;
    }
  }

  return {
    width, height, position, faceNormal, dist, valid, ndotl, contX, contY, evalMask,
    sunDirection: [lx, ly, lz],
    reconstruction: { meanRelError: reconCount ? reconErrSum / reconCount : 0, maxRelError: reconErrMax, samples: reconCount }
  };
}

export function normalize(v) {
  const l = Math.hypot(v[0], v[1], v[2]);
  if (!(l > 0)) throw new Error("normalize: zero vector");
  return [v[0] / l, v[1] / l, v[2] / l];
}
