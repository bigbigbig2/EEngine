/**
 * Botanical Silver Fir Bough (`Abies alba`) PBR Atlas Synthesizer & 3D Arched Frond Canopy Builder.
 *
 * Replaces sparse microscopic single-needle strips (which suffer severe area loss and
 * VG `dilateBorders` ribbon-ballooning) with game-ready, real-world-scale 3D arched &
 * crossed multi-needle fir bough sprays anchored directly along the scanned trunk branches.
 */

function makeRng(seed) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function clamp(v, lo, hi) {
  return v < lo ? lo : v > hi ? hi : v;
}

function lerp(a, b, t) {
  return a + (b - a) * t;
}

function smoothstep(e0, e1, x) {
  if (e0 === e1) return x < e0 ? 0 : 1;
  const t = clamp((x - e0) / (e1 - e0), 0, 1);
  return t * t * (3 - 2 * t);
}

/**
 * Bleeds opaque RGB/normal texels outward across transparent pixels so bilinear filtering,
 * Castano mipmaps, and BC7 blocks never pick up black fringes.
 */
function bleedRgba(rgba, width, height, alphaThreshold = 16, passes = 16) {
  const cur = new Uint8Array(rgba);
  const nxt = new Uint8Array(rgba.length);
  const valid = new Uint8Array(width * height);
  for (let i = 0; i < width * height; i++) {
    if (cur[i * 4 + 3] >= alphaThreshold) valid[i] = 1;
  }
  const nxtValid = new Uint8Array(valid.length);
  for (let pass = 0; pass < passes; pass++) {
    nxt.set(cur);
    nxtValid.set(valid);
    let changed = false;
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const idx = y * width + x;
        if (valid[idx]) continue;
        let r = 0, g = 0, b = 0, wSum = 0;
        for (let dy = -1; dy <= 1; dy++) {
          const ny = y + dy;
          if (ny < 0 || ny >= height) continue;
          for (let dx = -1; dx <= 1; dx++) {
            if (dx === 0 && dy === 0) continue;
            const nx = x + dx;
            if (nx < 0 || nx >= width) continue;
            const ni = ny * width + nx;
            if (!valid[ni]) continue;
            const w = dx === 0 || dy === 0 ? 1.0 : 0.707;
            r += cur[ni * 4] * w;
            g += cur[ni * 4 + 1] * w;
            b += cur[ni * 4 + 2] * w;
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
    if (!changed) break;
  }
  return cur;
}

/**
 * Synthesizes a 2x2 botanical Silver Fir Bough (`Abies alba`) PBR atlas:
 * - `albedoRgba`: 1024x1024 RGBA (color-bled over transparent background)
 * - `normalRgba`: 1024x1024 OpenGL tangent-space normal map matching each needle & woody twig
 */
export function synthesizeFirBoughAtlas(size = 1024, seed = 7331) {
  const tile = size >> 1;
  const albedo = new Float32Array(size * size * 4);
  const normal = new Float32Array(size * size * 3);
  for (let i = 0; i < size * size; i++) {
    normal[i * 3 + 0] = 0;
    normal[i * 3 + 1] = 0;
    normal[i * 3 + 2] = 1;
  }

  const blendPixel = (px, py, r, g, b, a, nx, ny, nz) => {
    if (px < 0 || px >= size || py < 0 || py >= size || a <= 0.002) return;
    const i = py * size + px;
    const o4 = i * 4;
    const o3 = i * 3;
    const prevA = albedo[o4 + 3];
    const outA = a + prevA * (1 - a);
    if (outA <= 1e-5) return;
    albedo[o4 + 0] = (r * a + albedo[o4 + 0] * prevA * (1 - a)) / outA;
    albedo[o4 + 1] = (g * a + albedo[o4 + 1] * prevA * (1 - a)) / outA;
    albedo[o4 + 2] = (b * a + albedo[o4 + 2] * prevA * (1 - a)) / outA;
    albedo[o4 + 3] = outA;

    const nw = clamp(a, 0, 1);
    const rx = lerp(normal[o3 + 0], nx, nw);
    const ry = lerp(normal[o3 + 1], ny, nw);
    const rz = lerp(normal[o3 + 2], nz, nw);
    const inv = 1 / Math.max(1e-5, Math.hypot(rx, ry, rz));
    normal[o3 + 0] = rx * inv;
    normal[o3 + 1] = ry * inv;
    normal[o3 + 2] = rz * inv;
  };

  /** Rasterizes a single slightly curved botanical flat fir needle with central midrib and beveled normal. */
  const drawNeedle = (ox, oy, x0, y0, angle, length, halfWidth, curve, colBase, colTip, shade) => {
    const dx = Math.cos(angle);
    const dy = Math.sin(angle);
    const px = -dy;
    const py = dx;
    const x1 = x0 + dx * length + px * curve;
    const y1 = y0 + dy * length + py * curve;
    const pad = Math.ceil(halfWidth + Math.abs(curve) + 3);
    const minX = Math.max(ox + 4, Math.floor(Math.min(x0, x1) - pad));
    const maxX = Math.min(ox + tile - 5, Math.ceil(Math.max(x0, x1) + pad));
    const minY = Math.max(oy + 4, Math.floor(Math.min(y0, y1) - pad));
    const maxY = Math.min(oy + tile - 5, Math.ceil(Math.max(y0, y1) + pad));

    for (let iy = minY; iy <= maxY; iy++) {
      for (let ix = minX; ix <= maxX; ix++) {
        const rx = ix + 0.5 - x0;
        const ry = iy + 0.5 - y0;
        const along = rx * dx + ry * dy;
        const t = along / length;
        if (t < -0.05 || t > 1.05) continue;
        const tClamped = clamp(t, 0, 1);
        const bendOff = curve * tClamped * tClamped;
        const across = rx * px + ry * py - bendOff;

        // Authentic silver-fir flat linear blade profile: slight petiole pinch at base, rounded-blunt tip
        const baseTaper = smoothstep(0.0, 0.14, tClamped) * 0.45 + 0.55;
        const tipTaper = 1.0 - smoothstep(0.76, 1.0, tClamped) * 0.72;
        const localHalfW = halfWidth * baseTaper * tipTaper;
        const distSide = Math.abs(across) - localHalfW;
        const distEnd = Math.max(-along, along - length);
        const sdf = Math.max(distSide, distEnd);
        if (sdf > 1.2) continue;
        const alpha = smoothstep(1.15, -0.35, sdf);

        const uAcross = clamp(across / Math.max(0.5, localHalfW), -1, 1);
        const midrib = Math.exp(-uAcross * uAcross * 6.5) * 0.17;
        const baseAo = lerp(0.58, 1.0, smoothstep(0.0, 0.28, tClamped));
        const tipGlow = smoothstep(0.65, 1.0, tClamped) * 0.12;
        const tone = shade * baseAo * (1.0 + midrib + tipGlow - 0.12 * Math.abs(uAcross));

        const r = clamp(lerp(colBase[0], colTip[0], tClamped) * tone, 0, 255);
        const g = clamp(lerp(colBase[1], colTip[1], tClamped) * tone, 0, 255);
        const b = clamp(lerp(colBase[2], colTip[2], tClamped) * tone, 0, 255);

        // Convex beveled needle cross-section + slight upward growth normal (OpenGL +Y = -imageY)
        const nCross = uAcross * 0.58;
        const nAlong = (0.28 - 0.48 * tClamped) * 0.42;
        const nx = dx * nAlong + px * nCross;
        const ny = -(dy * nAlong + py * nCross);
        const nz = Math.sqrt(Math.max(0.28, 1.0 - nx * nx - ny * ny));
        blendPixel(ix, iy, r, g, b, alpha, nx, ny, nz);
      }
    }
  };

  /** Rasterizes a tapered scaly reddish-brown woody fir shoot between two points. */
  const drawWoodyTwig = (ox, oy, x0, y0, x1, y1, r0, r1, rngSeed) => {
    const vx = x1 - x0;
    const vy = y1 - y0;
    const len = Math.max(1e-4, Math.hypot(vx, vy));
    const dx = vx / len;
    const dy = vy / len;
    const px = -dy;
    const py = dx;
    const pad = Math.ceil(Math.max(r0, r1) + 2);
    const minX = Math.max(ox + 4, Math.floor(Math.min(x0, x1) - pad));
    const maxX = Math.min(ox + tile - 5, Math.ceil(Math.max(x0, x1) + pad));
    const minY = Math.max(oy + 4, Math.floor(Math.min(y0, y1) - pad));
    const maxY = Math.min(oy + tile - 5, Math.ceil(Math.max(y0, y1) + pad));

    for (let iy = minY; iy <= maxY; iy++) {
      for (let ix = minX; ix <= maxX; ix++) {
        const rx = ix + 0.5 - x0;
        const ry = iy + 0.5 - y0;
        const along = rx * dx + ry * dy;
        const t = along / len;
        if (t < -0.02 || t > 1.02) continue;
        const tC = clamp(t, 0, 1);
        const across = rx * px + ry * py;
        const rad = lerp(r0, r1, tC);
        const sdf = Math.max(Math.abs(across) - rad, Math.max(-along, along - len));
        if (sdf > 1.1) continue;
        const alpha = smoothstep(1.05, -0.35, sdf);

        const u = clamp(across / Math.max(0.5, rad), -1, 1);
        const cyl = Math.sqrt(Math.max(0.15, 1.0 - u * u * 0.85));
        const barkGrain = 0.88 + 0.22 * Math.sin(along * 0.42 + u * 5.0 + rngSeed);
        const r = clamp(lerp(82, 114, tC) * cyl * barkGrain, 0, 255);
        const g = clamp(lerp(58, 82, tC) * cyl * barkGrain, 0, 255);
        const b = clamp(lerp(36, 48, tC) * cyl * barkGrain, 0, 255);

        const nx = px * (u * 0.72);
        const ny = -py * (u * 0.72);
        const nz = Math.sqrt(Math.max(0.25, 1.0 - nx * nx - ny * ny));
        blendPixel(ix, iy, r, g, b, alpha, nx, ny, nz);
      }
    }
  };

  const buildBranchSegments = (ox, oy, rng) => {
    const segs = [];
    const baseX = ox + tile * (0.50 + (rng() - 0.5) * 0.04);
    const baseY = oy + tile * 0.945;
    const tipX = ox + tile * (0.50 + (rng() - 0.5) * 0.08);
    const tipY = oy + tile * 0.075;
    const midX = lerp(baseX, tipX, 0.5) + (rng() - 0.5) * tile * 0.045;
    const midY = lerp(baseY, tipY, 0.5);

    const sampleMain = (t) => {
      const mt = 1 - t;
      return [
        mt * mt * baseX + 2 * mt * t * midX + t * t * tipX,
        mt * mt * baseY + 2 * mt * t * midY + t * t * tipY
      ];
    };

    // Main central shoot split into 6 smooth piecewise segments
    const mainSteps = 6;
    for (let i = 0; i < mainSteps; i++) {
      const t0 = i / mainSteps;
      const t1 = (i + 1) / mainSteps;
      const [x0, y0] = sampleMain(t0);
      const [x1, y1] = sampleMain(t1);
      segs.push({
        x0, y0, x1, y1,
        r0: lerp(4.8, 1.5, t0),
        r1: lerp(4.8, 1.5, t1),
        tier: 0,
        heightT: 0.5 * (t0 + t1)
      });
    }

    // 4 spaced pairs of forked lateral shoots with airy negative space between sprays
    const pairTs = [0.20, 0.42, 0.64, 0.82];
    for (let pi = 0; pi < pairTs.length; pi++) {
      const baseT = pairTs[pi];
      const envelope = Math.sin(Math.pow(baseT, 0.72) * Math.PI) * 0.65 + (1 - baseT) * 0.52;
      for (const side of [-1, 1]) {
        const tAttach = clamp(baseT + (side > 0 ? 0.035 : -0.020) + (rng() - 0.5) * 0.025, 0.14, 0.88);
        const [ax, ay] = sampleMain(tAttach);
        const latAngle = -Math.PI * 0.5 + side * lerp(1.02, 0.54, baseT) + (rng() - 0.5) * 0.14;
        const latLen = tile * clamp(0.43 * envelope * lerp(0.90, 1.12, rng()), 0.13, 0.43);
        const lx1 = clamp(ax + Math.cos(latAngle) * latLen, ox + 26, ox + tile - 26);
        const ly1 = clamp(ay + Math.sin(latAngle) * latLen, oy + 24, oy + tile - 24);
        segs.push({
          x0: ax, y0: ay, x1: lx1, y1: ly1,
          r0: lerp(2.8, 1.3, baseT),
          r1: 0.9,
          tier: 1,
          heightT: baseT
        });

        // Secondary sub-forks on the longer lower/mid lateral shoots
        if (pi < 3) {
          for (let fi = 0; fi < 2; fi++) {
            const ft = fi === 0 ? 0.42 : 0.70;
            const fx0 = lerp(ax, lx1, ft);
            const fy0 = lerp(ay, ly1, ft);
            const fSide = fi === 0 ? side : -side;
            const fAng = latAngle + fSide * lerp(0.58, 0.78, rng());
            const fLen = latLen * lerp(0.34, 0.46, rng()) * (1 - ft * 0.30);
            const fx1 = clamp(fx0 + Math.cos(fAng) * fLen, ox + 20, ox + tile - 20);
            const fy1 = clamp(fy0 + Math.sin(fAng) * fLen, oy + 20, oy + tile - 20);
            segs.push({
              x0: fx0, y0: fy0, x1: fx1, y1: fy1,
              r0: 1.4,
              r1: 0.85,
              tier: 2,
              heightT: clamp(baseT + 0.12, 0, 1)
            });
          }
        }
      }
    }
    return segs;
  };

  for (let ty = 0; ty < 2; ty++) {
    for (let tx = 0; tx < 2; tx++) {
      const ox = tx * tile;
      const oy = ty * tile;
      const rng = makeRng(seed + (ty * 2 + tx) * 9973);
      const segs = buildBranchSegments(ox, oy, rng);

      const drawNeedleLayer = (layerKind) => {
        for (const seg of segs) {
          const vx = seg.x1 - seg.x0;
          const vy = seg.y1 - seg.y0;
          const segLen = Math.hypot(vx, vy);
          if (segLen < 6) continue;
          const segAng = Math.atan2(vy, vx);
          const spacing = layerKind === 0 ? 6.8 : layerKind === 1 ? 5.2 : 8.5;
          const steps = Math.max(2, Math.floor(segLen / spacing));

          for (let s = 0; s <= steps; s++) {
            const u = s / steps;
            // Leave short bare woody petiole at the very base of the main shoot so it anchors cleanly on branches
            if (seg.tier === 0 && seg.heightT < 0.16 && u < 0.65) continue;
            const sx = lerp(seg.x0, seg.x1, u);
            const sy = lerp(seg.y0, seg.y1, u);
            const tipFactor = seg.tier === 0 ? clamp(seg.heightT * 0.6 + u * 0.4, 0, 1) : u;
            const lenScale = seg.tier === 0 ? 0.94 : seg.tier === 1 ? 0.80 : 0.64;

            for (const side of [-1, 1]) {
              if (layerKind === 2 && rng() < 0.48) continue;
              const spreadBase =
                layerKind === 0
                  ? lerp(1.18, 0.82, tipFactor)
                  : layerKind === 1
                    ? lerp(0.92, 0.54, tipFactor)
                    : lerp(0.46, 0.22, tipFactor);
              const nAng = segAng + side * (spreadBase + (rng() - 0.5) * 0.22);
              const nLen =
                lerp(48, 25, tipFactor) *
                lenScale *
                (layerKind === 2 ? 0.66 : 1.0) *
                lerp(0.84, 1.18, rng());
              const nHalfW = lerp(2.25, 1.65, tipFactor) * lerp(0.88, 1.12, rng());
              const nCurve = side * nLen * lerp(-0.07, 0.05, rng());

              // Authentic cool dark Alpine Silver Fir palette (deep spruce emerald + silvery-sage highlights)
              const hueShift = (rng() - 0.5) * 12;
              const colBase =
                layerKind === 0
                  ? [18 + hueShift * 0.3, 44 + hueShift * 0.6, 20]
                  : layerKind === 1
                    ? [28 + hueShift * 0.4, 66 + hueShift * 0.7, 26]
                    : [42 + hueShift * 0.5, 86 + hueShift * 0.7, 34];
              const colTip =
                layerKind === 0
                  ? [30 + hueShift * 0.4, 64 + hueShift * 0.7, 28]
                  : layerKind === 1
                    ? [50 + hueShift * 0.5, 96 + hueShift * 0.8, 38]
                    : [72 + hueShift * 0.6, 118 + hueShift * 0.8, 46];
              const shade =
                (layerKind === 0 ? 0.74 : layerKind === 1 ? 1.0 : 1.10) * lerp(0.86, 1.12, rng());

              drawNeedle(ox, oy, sx, sy, nAng, nLen, nHalfW, nCurve, colBase, colTip, shade);
            }
          }
        }
      };

      // 1. Deep shadowed lower needles
      drawNeedleLayer(0);
      // 2. Woody brown central & lateral twigs
      for (const seg of segs) {
        drawWoodyTwig(ox, oy, seg.x0, seg.y0, seg.x1, seg.y1, seg.r0, seg.r1, rng() * 100);
      }
      // 3. Main dense herringbone emerald needles
      drawNeedleLayer(1);
      // 4. Sunlit top crest needles softening the twig spine
      drawNeedleLayer(2);
    }
  }

  const rawAlbedo = new Uint8Array(size * size * 4);
  const rawNormal = new Uint8Array(size * size * 4);
  let opaquePx = 0;
  for (let i = 0; i < size * size; i++) {
    const a = clamp(Math.round(albedo[i * 4 + 3] * 255), 0, 255);
    if (a >= 76) opaquePx++;
    rawAlbedo[i * 4 + 0] = clamp(Math.round(albedo[i * 4 + 0]), 0, 255);
    rawAlbedo[i * 4 + 1] = clamp(Math.round(albedo[i * 4 + 1]), 0, 255);
    rawAlbedo[i * 4 + 2] = clamp(Math.round(albedo[i * 4 + 2]), 0, 255);
    rawAlbedo[i * 4 + 3] = a;

    rawNormal[i * 4 + 0] = clamp(Math.round(normal[i * 3 + 0] * 127.5 + 127.5), 0, 255);
    rawNormal[i * 4 + 1] = clamp(Math.round(normal[i * 3 + 1] * 127.5 + 127.5), 0, 255);
    rawNormal[i * 4 + 2] = clamp(Math.round(normal[i * 3 + 2] * 127.5 + 127.5), 0, 255);
    rawNormal[i * 4 + 3] = a >= 16 ? 255 : 0;
  }

  const albedoRgba = bleedRgba(rawAlbedo, size, size, 16, 18);
  const normalBled = bleedRgba(rawNormal, size, size, 16, 18);
  for (let i = 3; i < normalBled.length; i += 4) normalBled[i] = 255;

  return {
    albedoRgba,
    normalRgba: normalBled,
    width: size,
    height: size,
    opaqueFraction: opaquePx / (size * size)
  };
}

/**
 * Converts a sparse single-needle conifer canopy mesh into lush, real-world-scale 3D arched
 * and crossed multi-needle fir bough sprays anchored directly along the scanned branch points.
 */
export function buildConiferBoughCanopy(rawMesh, options = {}) {
  const {
    cellSize = 0.25,
    minNeedlesPerCell = 2,
    doubleSprayThreshold = 4,
    baseLength = 0.46,
    tipLength = 0.26,
    baseWidth = 0.35,
    tipWidth = 0.21,
    seed = 4109,
    label = "conifer"
  } = options;

  const { pos, idx } = rawMesh;
  const invCell = 1 / cellSize;
  const cells = new Map();
  let minY = Infinity;
  let maxY = -Infinity;

  // Each needle quad is 2 triangles (6 indices) or arbitrary triangles; sample every triangle centroid
  for (let i = 0; i < idx.length; i += 3) {
    const a = idx[i] * 3;
    const b = idx[i + 1] * 3;
    const c = idx[i + 2] * 3;
    const cx = (pos[a] + pos[b] + pos[c]) / 3;
    const cy = (pos[a + 1] + pos[b + 1] + pos[c + 1]) / 3;
    const cz = (pos[a + 2] + pos[b + 2] + pos[c + 2]) / 3;
    if (cy < minY) minY = cy;
    if (cy > maxY) maxY = cy;
    const gx = Math.floor(cx * invCell);
    const gy = Math.floor(cy * invCell);
    const gz = Math.floor(cz * invCell);
    const key = `${gx},${gy},${gz}`;
    let cell = cells.get(key);
    if (!cell) {
      cell = { sx: 0, sy: 0, sz: 0, n: 0 };
      cells.set(key, cell);
    }
    cell.sx += cx;
    cell.sy += cy;
    cell.sz += cz;
    cell.n++;
  }

  const anchors = [];
  for (const cell of cells.values()) {
    // 2 triangles per needle quad -> divide by 2 for needle count
    const needleCount = Math.max(1, cell.n >> 1);
    if (needleCount < minNeedlesPerCell) continue;
    anchors.push({
      x: cell.sx / cell.n,
      y: cell.sy / cell.n,
      z: cell.sz / cell.n,
      needleCount
    });
  }

  const crownSpanY = Math.max(0.5, maxY - minY);
  const crownCenterY = minY + crownSpanY * 0.44;
  const rng = makeRng(seed);

  // Pre-count total bough cards (each card = 6 vertices / 4 triangles arched frond)
  let totalCards = 0;
  for (const a of anchors) {
    totalCards += a.needleCount >= doubleSprayThreshold ? 2 : 1;
  }

  const outPos = new Float32Array(totalCards * 6 * 3);
  const outNorm = new Float32Array(totalCards * 6 * 3);
  const outUv = new Float32Array(totalCards * 6 * 2);
  const outIdx = new Uint32Array(totalCards * 12);
  const tileMargin = 0.012;

  let cardIdx = 0;
  const emitCard = (ax, ay, az, fwdX, fwdY, fwdZ, rollRad, len, wid) => {
    const fLen = Math.hypot(fwdX, fwdY, fwdZ) || 1;
    const fx = fwdX / fLen;
    const fy = fwdY / fLen;
    const fz = fwdZ / fLen;

    // Build orthonormal basis (right, up, fwd) then apply roll for 3D crossed sprays
    let ux0 = 0, uy0 = 1, uz0 = 0;
    if (Math.abs(fy) > 0.92) {
      ux0 = 1; uy0 = 0; uz0 = 0;
    }
    let rx = uy0 * fz - uz0 * fy;
    let ry = uz0 * fx - ux0 * fz;
    let rz = ux0 * fy - uy0 * fx;
    const rLen = Math.hypot(rx, ry, rz) || 1;
    rx /= rLen; ry /= rLen; rz /= rLen;

    let ux = fy * rz - fz * ry;
    let uy = fz * rx - fx * rz;
    let uz = fx * ry - fy * rx;

    const cR = Math.cos(rollRad);
    const sR = Math.sin(rollRad);
    const rrX = rx * cR + ux * sR;
    const rrY = ry * cR + uy * sR;
    const rrZ = rz * cR + uz * sR;
    const uuX = ux * cR - rx * sR;
    const uuY = uy * cR - ry * sR;
    const uuZ = uz * cR - rz * sR;

    const halfW = wid * 0.5;
    const arch = len * 0.09;
    const droop = len * 0.10;
    // Anchor base slightly inward along branch so woody shoot connects straight to branch wood
    const bx = ax - fx * (len * 0.16);
    const by = ay - fy * (len * 0.16);
    const bz = az - fz * (len * 0.16);

    const tileId = Math.floor(rng() * 4) & 3;
    const tx = tileId & 1;
    const ty = (tileId >> 1) & 1;
    const u0 = tx * 0.5 + tileMargin;
    const u1 = (tx + 1) * 0.5 - tileMargin;
    const v0 = ty * 0.5 + tileMargin;       // apical shoot tip
    const v1 = (ty + 1) * 0.5 - tileMargin; // woody base
    const vMid = 0.5 * (v0 + v1);
    const mirrorU = rng() < 0.5;
    const uL = mirrorU ? u1 : u0;
    const uR = mirrorU ? u0 : u1;

    // 6-vertex longitudinally arched fir frond: Base(0,1) -> Mid(2,3) -> Tip(4,5)
    const rows = [
      [0.0, 0.0, 0.92, v1],
      [0.52, arch, 1.0, vMid],
      [1.0, -droop, 0.84, v0]
    ];

    const dstV = cardIdx * 6;
    for (let ri = 0; ri < 3; ri++) {
      const [fFrac, lift, wScale, vCoord] = rows[ri];
      const cx = bx + fx * (len * fFrac) + uuX * lift;
      const cy = by + fy * (len * fFrac) + uuY * lift;
      const cz = bz + fz * (len * fFrac) + uuZ * lift;
      for (let side = 0; side < 2; side++) {
        const sSign = side === 0 ? -1 : 1;
        const vi = dstV + ri * 2 + side;
        const vx = cx + rrX * (sSign * halfW * wScale);
        const vy = cy + rrY * (sSign * halfW * wScale);
        const vz = cz + rrZ * (sSign * halfW * wScale);
        outPos[vi * 3 + 0] = vx;
        outPos[vi * 3 + 1] = vy;
        outPos[vi * 3 + 2] = vz;

        // Spherical crown normal transfer (50% card up + 50% radial crown normal) for volumetric shading
        const sx = vx;
        const sy = vy - crownCenterY;
        const sz = vz;
        const sLen = Math.hypot(sx, sy, sz) || 1;
        const nx = uuX * 0.52 + (sx / sLen) * 0.48;
        const ny = uuY * 0.52 + (sy / sLen) * 0.48;
        const nz = uuZ * 0.52 + (sz / sLen) * 0.48;
        const nLen = Math.hypot(nx, ny, nz) || 1;
        outNorm[vi * 3 + 0] = nx / nLen;
        outNorm[vi * 3 + 1] = ny / nLen;
        outNorm[vi * 3 + 2] = nz / nLen;

        outUv[vi * 2 + 0] = side === 0 ? uL : uR;
        outUv[vi * 2 + 1] = vCoord;
      }
    }

    const io = cardIdx * 12;
    // Basis satisfies cross(fwd, right) = +uu, so CCW front-face normal points +uu (upward/outward).
    outIdx[io + 0] = dstV + 0; outIdx[io + 1] = dstV + 3; outIdx[io + 2] = dstV + 1;
    outIdx[io + 3] = dstV + 0; outIdx[io + 4] = dstV + 2; outIdx[io + 5] = dstV + 3;
    outIdx[io + 6] = dstV + 2; outIdx[io + 7] = dstV + 5; outIdx[io + 8] = dstV + 3;
    outIdx[io + 9] = dstV + 2; outIdx[io + 10] = dstV + 4; outIdx[io + 11] = dstV + 5;
    cardIdx++;
  };

  for (const a of anchors) {
    const h = clamp((a.y - minY) / crownSpanY, 0, 1);
    const radXZ = Math.hypot(a.x, a.z);
    let baseYaw;
    if (radXZ > 0.14) {
      baseYaw = Math.atan2(a.z, a.x);
    } else {
      baseYaw = rng() * Math.PI * 2;
    }

    const len = lerp(baseLength, tipLength, h) * lerp(0.84, 1.18, rng());
    const wid = lerp(baseWidth, tipWidth, h) * lerp(0.86, 1.16, rng());
    const isDouble = a.needleCount >= doubleSprayThreshold;

    if (!isDouble) {
      const yaw = baseYaw + (rng() - 0.5) * 0.72;
      const pitch = lerp(-0.22, 0.24, h) + (rng() - 0.5) * 0.28;
      const cP = Math.cos(pitch);
      const roll = (rng() - 0.5) * 0.75;
      emitCard(a.x, a.y, a.z, Math.cos(yaw) * cP, Math.sin(pitch), Math.sin(yaw) * cP, roll, len, wid);
    } else {
      // Crossed V-pair of arched fir boughs gives full 3D conifer branch volume from every viewing angle!
      for (const s of [-1, 1]) {
        const yaw = baseYaw + s * lerp(0.28, 0.56, rng()) + (rng() - 0.5) * 0.18;
        const pitch = lerp(-0.20, 0.26, h) + (rng() - 0.5) * 0.24;
        const cP = Math.cos(pitch);
        const roll = s * lerp(0.42, 0.78, rng());
        emitCard(
          a.x,
          a.y + s * 0.025,
          a.z,
          Math.cos(yaw) * cP,
          Math.sin(pitch),
          Math.sin(yaw) * cP,
          roll,
          len * lerp(0.90, 1.08, rng()),
          wid * lerp(0.90, 1.08, rng())
        );
      }
    }
  }

  console.log(
    `[conifer-bough] ${label}: anchors=${anchors.length}, boughs=${cardIdx} (${cardIdx * 4} tris from ${idx.length / 3} raw needle tris)`
  );
  return {
    pos: outPos,
    norm: outNorm,
    uv: outUv,
    idx: outIdx
  };
}
