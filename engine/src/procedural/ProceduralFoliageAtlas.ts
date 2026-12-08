import { Texture, TextureImage } from "../texture/Texture.js";
import { TextureFlags } from "../texture/TextureFlags.js";

export interface SynthesizedFoliageAtlas {
  readonly size: number;
  readonly albedo: Texture;
  readonly normal: Texture;
  readonly orm: Texture;
  readonly albedoBytes: Uint8Array;
  readonly normalBytes: Uint8Array;
  readonly ormBytes: Uint8Array;
}

function makeRng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}

function smoothstep(e0: number, e1: number, x: number): number {
  if (e0 === e1) {
    return x < e0 ? 0 : 1;
  }
  const t = clamp((x - e0) / (e1 - e0), 0, 1);
  return t * t * (3 - 2 * t);
}

function bleedRgba(rgba: Uint8Array, width: number, height: number, alphaThreshold = 18, passes = 12): Uint8Array {
  const cur = new Uint8Array(rgba);
  const nxt = new Uint8Array(rgba.length);
  const valid = new Uint8Array(width * height);
  for (let i = 0; i < width * height; i++) {
    if (cur[i * 4 + 3]! >= alphaThreshold) {
      valid[i] = 1;
    }
  }
  const nxtValid = new Uint8Array(valid.length);

  for (let pass = 0; pass < passes; pass++) {
    nxt.set(cur);
    nxtValid.set(valid);
    let changed = false;
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const idx = y * width + x;
        if (valid[idx] === 1) {
          continue;
        }
        let r = 0;
        let g = 0;
        let b = 0;
        let wSum = 0;
        for (let dy = -1; dy <= 1; dy++) {
          const ny = y + dy;
          if (ny < 0 || ny >= height) {
            continue;
          }
          for (let dx = -1; dx <= 1; dx++) {
            if (dx === 0 && dy === 0) {
              continue;
            }
            const nx = x + dx;
            if (nx < 0 || nx >= width) {
              continue;
            }
            const ni = ny * width + nx;
            if (valid[ni] === 0) {
              continue;
            }
            const w = dx === 0 || dy === 0 ? 1.0 : 0.707;
            r += cur[ni * 4]! * w;
            g += cur[ni * 4 + 1]! * w;
            b += cur[ni * 4 + 2]! * w;
            wSum += w;
          }
        }
        if (wSum > 0) {
          nxt[idx * 4] = Math.round(r / wSum);
          nxt[idx * 4 + 1] = Math.round(g / wSum);
          nxt[idx * 4 + 2] = Math.round(b / wSum);
          nxtValid[idx] = 1;
          changed = true;
        }
      }
    }
    cur.set(nxt);
    valid.set(nxtValid);
    if (!changed) {
      break;
    }
  }
  return cur;
}

/**
 * Synthesizes a zero-download 2x2 botanical alpine conifer bough PBR atlas:
 * - Albedo (sRGB RGBA8, edge-bled over alpha to prevent dark mip fringes)
 * - Tangent-space normal map (OpenGL +Y up, beveled needle cross-sections + woody stems)
 * - ORM map (R=needle crevice AO, G=waxy cuticle roughness, B=0)
 */
export function synthesizeConiferBoughAtlas(size = 512, seed = 7331): SynthesizedFoliageAtlas {
  const tile = size >>> 1;
  const pixelCount = size * size;
  const albedo = new Float32Array(pixelCount * 4);
  const normal = new Float32Array(pixelCount * 3);
  const aoBuf = new Float32Array(pixelCount).fill(1.0);
  const roughBuf = new Float32Array(pixelCount).fill(0.56);

  for (let i = 0; i < pixelCount; i++) {
    normal[i * 3 + 2] = 1.0;
  }

  const blendPixel = (
    px: number,
    py: number,
    r: number,
    g: number,
    b: number,
    a: number,
    nx: number,
    ny: number,
    nz: number,
    ao: number,
    rough: number
  ): void => {
    if (px < 0 || px >= size || py < 0 || py >= size || a <= 0.002) {
      return;
    }
    const i = py * size + px;
    const o4 = i * 4;
    const o3 = i * 3;
    const prevA = albedo[o4 + 3]!;
    const outA = a + prevA * (1 - a);
    if (outA <= 1e-5) {
      return;
    }
    albedo[o4] = (r * a + albedo[o4]! * prevA * (1 - a)) / outA;
    albedo[o4 + 1] = (g * a + albedo[o4 + 1]! * prevA * (1 - a)) / outA;
    albedo[o4 + 2] = (b * a + albedo[o4 + 2]! * prevA * (1 - a)) / outA;
    albedo[o4 + 3] = outA;

    const nw = clamp(a, 0, 1);
    const rx = lerp(normal[o3]!, nx, nw);
    const ry = lerp(normal[o3 + 1]!, ny, nw);
    const rz = lerp(normal[o3 + 2]!, nz, nw);
    const inv = 1 / Math.max(1e-5, Math.hypot(rx, ry, rz));
    normal[o3] = rx * inv;
    normal[o3 + 1] = ry * inv;
    normal[o3 + 2] = rz * inv;

    aoBuf[i] = lerp(aoBuf[i]!, ao, nw);
    roughBuf[i] = lerp(roughBuf[i]!, rough, nw);
  };

  const drawNeedle = (
    ox: number,
    oy: number,
    x0: number,
    y0: number,
    angle: number,
    length: number,
    halfWidth: number,
    curve: number,
    colBase: readonly [number, number, number],
    colTip: readonly [number, number, number],
    shade: number
  ): void => {
    const dx = Math.cos(angle);
    const dy = Math.sin(angle);
    const px = -dy;
    const py = dx;
    const x1 = x0 + dx * length + px * curve;
    const y1 = y0 + dy * length + py * curve;
    const pad = Math.ceil(halfWidth + Math.abs(curve) + 2);
    const minX = Math.max(ox + 2, Math.floor(Math.min(x0, x1) - pad));
    const maxX = Math.min(ox + tile - 3, Math.ceil(Math.max(x0, x1) + pad));
    const minY = Math.max(oy + 2, Math.floor(Math.min(y0, y1) - pad));
    const maxY = Math.min(oy + tile - 3, Math.ceil(Math.max(y0, y1) + pad));

    for (let iy = minY; iy <= maxY; iy++) {
      for (let ix = minX; ix <= maxX; ix++) {
        const rx = ix + 0.5 - x0;
        const ry = iy + 0.5 - y0;
        const along = rx * dx + ry * dy;
        const t = along / length;
        if (t < -0.04 || t > 1.04) {
          continue;
        }
        const tc = clamp(t, 0, 1);
        const across = rx * px + ry * py - curve * tc * tc;
        const baseTaper = smoothstep(0.0, 0.14, tc) * 0.45 + 0.55;
        const tipTaper = 1.0 - smoothstep(0.75, 1.0, tc) * 0.75;
        const localW = halfWidth * baseTaper * tipTaper;
        const sdf = Math.max(Math.abs(across) - localW, Math.max(-along, along - length));
        if (sdf > 1.1) {
          continue;
        }
        const alpha = smoothstep(1.1, -0.35, sdf);
        const uAcross = clamp(across / Math.max(0.45, localW), -1, 1);
        const midrib = Math.exp(-uAcross * uAcross * 6.0) * 0.16;
        const baseAo = lerp(0.55, 1.0, smoothstep(0.0, 0.30, tc));
        const tipGlow = smoothstep(0.65, 1.0, tc) * 0.12;
        const tone = shade * baseAo * (1.0 + midrib + tipGlow - 0.11 * Math.abs(uAcross));

        const r = clamp(lerp(colBase[0], colTip[0], tc) * tone, 0, 255);
        const g = clamp(lerp(colBase[1], colTip[1], tc) * tone, 0, 255);
        const b = clamp(lerp(colBase[2], colTip[2], tc) * tone, 0, 255);

        const nCross = uAcross * 0.56;
        const nAlong = (0.26 - 0.46 * tc) * 0.40;
        const nx = dx * nAlong + px * nCross;
        const ny = -(dy * nAlong + py * nCross);
        const nz = Math.sqrt(Math.max(0.28, 1.0 - nx * nx - ny * ny));
        blendPixel(ix, iy, r, g, b, alpha, nx, ny, nz, baseAo * shade, 0.46 - midrib * 0.18);
      }
    }
  };

  const drawTwig = (
    ox: number,
    oy: number,
    x0: number,
    y0: number,
    x1: number,
    y1: number,
    r0: number,
    r1: number,
    shade: number
  ): void => {
    const dx = x1 - x0;
    const dy = y1 - y0;
    const len = Math.max(1e-3, Math.hypot(dx, dy));
    const ux = dx / len;
    const uy = dy / len;
    const px = -uy;
    const py = ux;
    const pad = Math.ceil(Math.max(r0, r1) + 2);
    const minX = Math.max(ox + 2, Math.floor(Math.min(x0, x1) - pad));
    const maxX = Math.min(ox + tile - 3, Math.ceil(Math.max(x0, x1) + pad));
    const minY = Math.max(oy + 2, Math.floor(Math.min(y0, y1) - pad));
    const maxY = Math.min(oy + tile - 3, Math.ceil(Math.max(y0, y1) + pad));

    for (let iy = minY; iy <= maxY; iy++) {
      for (let ix = minX; ix <= maxX; ix++) {
        const rx = ix + 0.5 - x0;
        const ry = iy + 0.5 - y0;
        const along = rx * ux + ry * uy;
        const t = along / len;
        if (t < -0.02 || t > 1.02) {
          continue;
        }
        const tc = clamp(t, 0, 1);
        const across = rx * px + ry * py;
        const rad = lerp(r0, r1, tc);
        const sdf = Math.max(Math.abs(across) - rad, Math.max(-along, along - len));
        if (sdf > 1.0) {
          continue;
        }
        const alpha = smoothstep(1.0, -0.35, sdf);
        const uAcross = clamp(across / Math.max(0.5, rad), -1, 1);
        const cylShade = (0.72 + 0.28 * Math.sqrt(Math.max(0, 1 - uAcross * uAcross))) * shade;
        const nx = px * uAcross * 0.72;
        const ny = -(py * uAcross * 0.72);
        const nz = Math.sqrt(Math.max(0.25, 1 - nx * nx - ny * ny));
        blendPixel(ix, iy, 82 * cylShade, 58 * cylShade, 40 * cylShade, alpha, nx, ny, nz, 0.72 * shade, 0.86);
      }
    }
  };

  const drawShoot = (
    ox: number,
    oy: number,
    x0: number,
    y0: number,
    x1: number,
    y1: number,
    needleLen: number,
    needleW: number,
    density: number,
    rng: () => number,
    colBase: readonly [number, number, number],
    colTip: readonly [number, number, number],
    shade: number
  ): void => {
    const dx = x1 - x0;
    const dy = y1 - y0;
    const len = Math.max(1e-3, Math.hypot(dx, dy));
    const baseAngle = Math.atan2(dy, dx);
    const count = Math.max(6, Math.round(len * density));

    for (let layer = 0; layer < 2; layer++) {
      const layerShade = layer === 0 ? shade * 0.80 : shade;
      const spreadBias = layer === 0 ? 1.04 : 0.78;
      for (let i = 0; i < count; i++) {
        const t = (i + rng() * 0.75) / count;
        const sx = lerp(x0, x1, t);
        const sy = lerp(y0, y1, t);
        const taper = (0.52 + 0.48 * Math.sin(t * Math.PI * 0.86 + 0.14)) * (1.0 - 0.26 * t * t);
        const nLen = needleLen * taper * (0.86 + rng() * 0.28);
        for (const side of [-1, 1] as const) {
          const splay = side * lerp(1.06, 0.42, t) * spreadBias + (rng() - 0.5) * 0.24;
          const curve = side * nLen * (0.04 + rng() * 0.08);
          drawNeedle(
            ox,
            oy,
            sx,
            sy,
            baseAngle + splay,
            nLen,
            needleW * (0.85 + rng() * 0.25),
            curve,
            colBase,
            colTip,
            layerShade * (0.88 + rng() * 0.22)
          );
        }
      }
      if (layer === 0) {
        drawTwig(ox, oy, x0, y0, x1, y1, Math.max(1.1, needleW * 1.15), Math.max(0.6, needleW * 0.52), shade);
      }
    }
  };

  const scale = tile / 512;
  const palettes: readonly {
    readonly base: readonly [number, number, number];
    readonly tip: readonly [number, number, number];
  }[] = [
    { base: [34, 62, 27], tip: [68, 108, 44] },
    { base: [30, 56, 25], tip: [62, 102, 42] },
    { base: [38, 66, 29], tip: [76, 118, 48] },
    { base: [28, 52, 24], tip: [58, 96, 40] }
  ];

  for (let ty = 0; ty < 2; ty++) {
    for (let tx = 0; tx < 2; tx++) {
      const variant = ty * 2 + tx;
      const rng = makeRng(seed + variant * 1009);
      const ox = tx * tile;
      const oy = ty * tile;
      const pal = palettes[variant]!;

      const stemX0 = ox + tile * 0.5 + (rng() - 0.5) * 14 * scale;
      const stemY0 = oy + tile * 0.96;
      const stemX1 = ox + tile * 0.5 + (rng() - 0.5) * 28 * scale;
      const stemY1 = oy + tile * 0.06;

      // Secondary lateral sub-boughs fanning out from the central rachis.
      const subPairs = 7;
      for (let i = 0; i < subPairs; i++) {
        const t = lerp(0.14, 0.86, i / (subPairs - 1)) + (rng() - 0.5) * 0.04;
        const bx = lerp(stemX0, stemX1, t);
        const by = lerp(stemY0, stemY1, t);
        const env = Math.sin(clamp(t, 0, 1) * Math.PI * 0.88 + 0.12);
        const subLen = tile * lerp(0.18, 0.42, env) * (0.86 + rng() * 0.24);
        for (const side of [-1, 1] as const) {
          const ang = -Math.PI * 0.5 + side * lerp(1.08, 0.52, t) + (rng() - 0.5) * 0.16;
          const ex = bx + Math.cos(ang) * subLen;
          const ey = by + Math.sin(ang) * subLen;
          drawShoot(
            ox,
            oy,
            bx,
            by,
            ex,
            ey,
            34 * scale,
            3.3 * scale,
            0.22 / scale,
            rng,
            pal.base,
            pal.tip,
            0.86 + 0.14 * t
          );
        }
      }

      // Central leading shoot on top for full silhouette density.
      drawShoot(
        ox,
        oy,
        stemX0,
        stemY0,
        stemX1,
        stemY1,
        38 * scale,
        3.6 * scale,
        0.24 / scale,
        rng,
        pal.base,
        pal.tip,
        1.0
      );
      drawTwig(ox, oy, stemX0, stemY0, lerp(stemX0, stemX1, 0.88), lerp(stemY0, stemY1, 0.88), 4.2 * scale, 1.4 * scale, 0.92);
    }
  }

  const rawAlbedo = new Uint8Array(pixelCount * 4);
  const rawNormal = new Uint8Array(pixelCount * 4);
  const rawOrm = new Uint8Array(pixelCount * 4);

  for (let i = 0; i < pixelCount; i++) {
    const o4 = i * 4;
    const o3 = i * 3;
    rawAlbedo[o4] = Math.round(clamp(albedo[o4]!, 0, 255));
    rawAlbedo[o4 + 1] = Math.round(clamp(albedo[o4 + 1]!, 0, 255));
    rawAlbedo[o4 + 2] = Math.round(clamp(albedo[o4 + 2]!, 0, 255));
    rawAlbedo[o4 + 3] = Math.round(clamp(albedo[o4 + 3]! * 255, 0, 255));

    rawNormal[o4] = Math.round(clamp(normal[o3]! * 0.5 + 0.5, 0, 1) * 255);
    rawNormal[o4 + 1] = Math.round(clamp(normal[o3 + 1]! * 0.5 + 0.5, 0, 1) * 255);
    rawNormal[o4 + 2] = Math.round(clamp(normal[o3 + 2]! * 0.5 + 0.5, 0, 1) * 255);
    rawNormal[o4 + 3] = 255;

    rawOrm[o4] = Math.round(clamp(aoBuf[i]!, 0.3, 1.0) * 255);
    rawOrm[o4 + 1] = Math.round(clamp(roughBuf[i]!, 0.32, 0.92) * 255);
    rawOrm[o4 + 2] = 0;
    rawOrm[o4 + 3] = 255;
  }

  const albedoBytes = bleedRgba(rawAlbedo, size, size, 24, 14);
  const normalBytes = bleedRgba(rawNormal, size, size, 24, 8);
  // Restore original normal alpha = 255 after RGB bleed.
  for (let i = 0; i < pixelCount; i++) {
    normalBytes[i * 4 + 3] = 255;
  }

  const makeTex = (data: Uint8Array, colorSpace: 0 | 1, label: string, version: string): Texture => {
    const image = TextureImage.fromSampler2D({ width: size, height: size, itemSize: 4, data });
    image.color_space = colorSpace;
    const texture = Texture.from(image);
    texture.label = label;
    texture.flags = TextureFlags.GenerateMipMaps;
    texture.wrapS = 0;
    texture.wrapT = 0;
    texture.appearance_content_version = version;
    return texture;
  };

  const versionPrefix = `proc-foliage-conifer:v1:${size}:${seed}`;
  return {
    size,
    albedo: makeTex(albedoBytes, 1, "proc-conifer-frond:albedo", `${versionPrefix}:albedo`),
    normal: makeTex(normalBytes, 0, "proc-conifer-frond:normal", `${versionPrefix}:normal`),
    orm: makeTex(rawOrm, 0, "proc-conifer-frond:orm", `${versionPrefix}:orm`),
    albedoBytes,
    normalBytes,
    ormBytes: rawOrm
  };
}
