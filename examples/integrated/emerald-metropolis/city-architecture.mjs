/**
 * Tensor-Field Curved Road Network, CGA Shape Grammar Architecture Library,
 * Hero Landmarks, Distinct Bridges, Continuous Curved Quays, and Spatial District Merger
 * for Emerald Metropolis v2 (Cities: Skylines II / UE5 City Sample inspired).
 */

import {
  WATER_Y,
  centralLakeSignedDist,
  clamp,
  coastlineZ,
  fbm2D,
  isPortPier,
  lerp,
  riverCenterX,
  riverHalfWidth,
  smoothstep,
  urbanEdgeDist,
  urbanRadius,
  waterClearance
} from "./terrain-erosion.mjs";

// =========================================================================
// Fast Indexed MeshBuilder (with per-material bucket support)
// =========================================================================
export class MeshBuilder {
  constructor() {
    this.pos = [];
    this.nrm = [];
    this.uv = [];
    this.idx = [];
  }
  get triCount() {
    return (this.idx.length / 3) | 0;
  }
  addV(x, y, z, nx, ny, nz, u, v) {
    const id = (this.pos.length / 3) | 0;
    this.pos.push(x, y, z);
    this.nrm.push(nx, ny, nz);
    this.uv.push(u, v);
    return id;
  }
  addTri(a, b, c) {
    this.idx.push(a, b, c);
  }
  addQuad(p0, p1, p2, p3, n, u0, v0, u1, v1) {
    const b = (this.pos.length / 3) | 0;
    this.addV(p0[0], p0[1], p0[2], n[0], n[1], n[2], u0, v0);
    this.addV(p1[0], p1[1], p1[2], n[0], n[1], n[2], u1, v0);
    this.addV(p2[0], p2[1], p2[2], n[0], n[1], n[2], u1, v1);
    this.addV(p3[0], p3[1], p3[2], n[0], n[1], n[2], u0, v1);
    this.idx.push(b, b + 1, b + 2, b, b + 2, b + 3);
  }
  /** Add a quad with automatic exact face normal & guaranteed CCW winding matching outwardHint! */
  addQuadAuto(p0, p1, p2, p3, outwardHint, u0 = 0, v0 = 0, u1 = 1, v1 = 1) {
    const e1x = p1[0] - p0[0], e1y = p1[1] - p0[1], e1z = p1[2] - p0[2];
    const e2x = p2[0] - p0[0], e2y = p2[1] - p0[1], e2z = p2[2] - p0[2];
    let nx = e1y * e2z - e1z * e2y;
    let ny = e1z * e2x - e1x * e2z;
    let nz = e1x * e2y - e1y * e2x;
    const len = Math.hypot(nx, ny, nz);
    if (len < 1e-6) return;
    nx /= len; ny /= len; nz /= len;
    const dot = nx * outwardHint[0] + ny * outwardHint[1] + nz * outwardHint[2];
    if (dot >= 0) {
      this.addQuad(p0, p1, p2, p3, [nx, ny, nz], u0, v0, u1, v1);
    } else {
      this.addQuad(p0, p3, p2, p1, [-nx, -ny, -nz], u0, v0, u1, v1);
    }
  }
  /** Oriented box with world-scaled tiling UVs (wallU/wallV meters per UV repeat). */
  addBox(cx, yMin, cz, sx, sy, sz, yaw = 0, uvTileMeters = 12, includeTop = true, includeBottom = false) {
    const ca = Math.cos(yaw);
    const sa = Math.sin(yaw);
    const hx = sx * 0.5;
    const hz = sz * 0.5;
    const yMax = yMin + sy;
    const xf = (lx, y, lz) => [cx + lx * ca - lz * sa, y, cz + lx * sa + lz * ca];
    const xfn = (nx, ny, nz) => [nx * ca - nz * sa, ny, nx * sa + nz * ca];
    const invU = 1 / uvTileMeters;

    // 4 vertical walls (v runs bottom->top so facade windows always sit upright!)
    const walls = [
      { n: [0, 0, 1], a: [-hx, hz], b: [hx, hz], w: sx },
      { n: [0, 0, -1], a: [hx, -hz], b: [-hx, -hz], w: sx },
      { n: [1, 0, 0], a: [hx, hz], b: [hx, -hz], w: sz },
      { n: [-1, 0, 0], a: [-hx, -hz], b: [-hx, hz], w: sz }
    ];
    for (const w of walls) {
      const wn = xfn(w.n[0], w.n[1], w.n[2]);
      const p0 = xf(w.a[0], yMin, w.a[1]);
      const p1 = xf(w.b[0], yMin, w.b[1]);
      const p2 = xf(w.b[0], yMax, w.b[1]);
      const p3 = xf(w.a[0], yMax, w.a[1]);
      this.addQuad(p0, p1, p2, p3, wn, 0, 0, w.w * invU, sy * invU);
    }
    if (includeTop) {
      this.addQuad(
        xf(-hx, yMax, hz),
        xf(hx, yMax, hz),
        xf(hx, yMax, -hz),
        xf(-hx, yMax, -hz),
        [0, 1, 0],
        0,
        0,
        sx * invU,
        sz * invU
      );
    }
    if (includeBottom) {
      this.addQuad(
        xf(-hx, yMin, -hz),
        xf(hx, yMin, -hz),
        xf(hx, yMin, hz),
        xf(-hx, yMin, hz),
        [0, -1, 0],
        0,
        0,
        sx * invU,
        sz * invU
      );
    }
  }
  /** Add ONLY the top cap of an oriented box (for separate rooftop concrete material!). */
  addTopCap(cx, y, cz, sx, sz, yaw = 0, uvFit01 = true, uvTileMeters = 18) {
    const ca = Math.cos(yaw);
    const sa = Math.sin(yaw);
    const hx = sx * 0.5;
    const hz = sz * 0.5;
    const xf = (lx, lz) => [cx + lx * ca - lz * sa, y, cz + lx * sa + lz * ca];
    const uMax = uvFit01 ? 1 : sx / uvTileMeters;
    const vMax = uvFit01 ? 1 : sz / uvTileMeters;
    this.addQuad(xf(-hx, hz), xf(hx, hz), xf(hx, -hz), xf(-hx, -hz), [0, 1, 0], 0, 0, uMax, vMax);
  }
  /** Elliptical / Cylindrical / Polygonal prism (sides only or with cap). */
  addPrism(cx, yMin, cz, rx, rz, height, segments = 16, yaw = 0, uvTileMeters = 14, capTop = false) {
    const ca = Math.cos(yaw);
    const sa = Math.sin(yaw);
    const yMax = yMin + height;
    const perim = Math.PI * (3 * (rx + rz) - Math.sqrt((3 * rx + rz) * (rx + 3 * rz)));
    const uScale = perim / uvTileMeters;
    const vScale = height / uvTileMeters;

    const ring = [];
    for (let i = 0; i <= segments; i++) {
      const ang = (i / segments) * Math.PI * 2;
      const lx = Math.cos(ang) * rx;
      const lz = Math.sin(ang) * rz;
      const wx = cx + lx * ca - lz * sa;
      const wz = cz + lx * sa + lz * ca;
      let lnx = Math.cos(ang) / Math.max(1e-4, rx);
      let lnz = Math.sin(ang) / Math.max(1e-4, rz);
      const len = Math.hypot(lnx, lnz) || 1;
      lnx /= len;
      lnz /= len;
      const nx = lnx * ca - lnz * sa;
      const nz = lnx * sa + lnz * ca;
      ring.push({ wx, wz, nx, nz, u: (i / segments) * uScale });
    }
    for (let i = 0; i < segments; i++) {
      const a = ring[i];
      const b = ring[i + 1];
      const base = (this.pos.length / 3) | 0;
      // CCW looking from outside (increasing angle goes +X -> +Z, which is CW from +Y, so swap a/b!)
      this.addV(b.wx, yMin, b.wz, b.nx, 0, b.nz, b.u, 0);
      this.addV(a.wx, yMin, a.wz, a.nx, 0, a.nz, a.u, 0);
      this.addV(a.wx, yMax, a.wz, a.nx, 0, a.nz, a.u, vScale);
      this.addV(b.wx, yMax, b.wz, b.nx, 0, b.nz, b.u, vScale);
      this.idx.push(base, base + 1, base + 2, base, base + 2, base + 3);
    }
    if (capTop) {
      const centerId = this.addV(cx, yMax, cz, 0, 1, 0, 0.5, 0.5);
      for (let i = 0; i < segments; i++) {
        const a = ring[i];
        const b = ring[i + 1];
        const ia = this.addV(a.wx, yMax, a.wz, 0, 1, 0, 0.5 + 0.5 * Math.cos((i / segments) * Math.PI * 2), 0.5 + 0.5 * Math.sin((i / segments) * Math.PI * 2));
        const ib = this.addV(b.wx, yMax, b.wz, 0, 1, 0, 0.5 + 0.5 * Math.cos(((i + 1) / segments) * Math.PI * 2), 0.5 + 0.5 * Math.sin(((i + 1) / segments) * Math.PI * 2));
        this.idx.push(centerId, ib, ia);
      }
    }
  }
  /** Slanted-crown rectangular tower top (dramatic beveled skyscraper silhouette!). */
  addSlantedCrown(cx, yBase, cz, sx, sz, hLow, hHigh, yaw = 0, uvTileMeters = 14) {
    const ca = Math.cos(yaw);
    const sa = Math.sin(yaw);
    const hx = sx * 0.5;
    const hz = sz * 0.5;
    const xf = (lx, y, lz) => [cx + lx * ca - lz * sa, y, cz + lx * sa + lz * ca];
    const xfn = (nx, ny, nz) => [nx * ca - nz * sa, ny, nx * sa + nz * ca];
    const invU = 1 / uvTileMeters;
    const yL = yBase + hLow;
    const yH = yBase + hHigh;

    // Back (+Z) high wall, Front (-Z) low wall, and two sloped side trapezoids
    this.addQuad(xf(-hx, yBase, hz), xf(hx, yBase, hz), xf(hx, yH, hz), xf(-hx, yH, hz), xfn(0, 0, 1), 0, 0, sx * invU, hHigh * invU);
    this.addQuad(xf(hx, yBase, -hz), xf(-hx, yBase, -hz), xf(-hx, yL, -hz), xf(hx, yL, -hz), xfn(0, 0, -1), 0, 0, sx * invU, hLow * invU);
    this.addQuad(xf(hx, yBase, hz), xf(hx, yBase, -hz), xf(hx, yL, -hz), xf(hx, yH, hz), xfn(1, 0, 0), 0, 0, sz * invU, hHigh * invU);
    this.addQuad(xf(-hx, yBase, -hz), xf(-hx, yBase, hz), xf(-hx, yH, hz), xf(-hx, yL, -hz), xfn(-1, 0, 0), 0, 0, sz * invU, hHigh * invU);

    // Sloped glass roof plane
    const dy = hHigh - hLow;
    const slLen = Math.hypot(sz, dy);
    const rn = xfn(0, sz / slLen, -dy / slLen);
    this.addQuad(xf(-hx, yH, hz), xf(hx, yH, hz), xf(hx, yL, -hz), xf(-hx, yL, -hz), rn, 0, 0, sx * invU, slLen * invU);
  }
  /** Pitched gable or hip roof for suburban residential houses! */
  addPitchedRoof(cx, yEave, cz, sx, sz, ridgeH, yaw = 0, isHip = false, uvTileMeters = 4.5) {
    const ca = Math.cos(yaw);
    const sa = Math.sin(yaw);
    const hx = sx * 0.5 + 0.45; // overhang eaves
    const hz = sz * 0.5 + 0.45;
    const xf = (lx, y, lz) => [cx + lx * ca - lz * sa, y, cz + lx * sa + lz * ca];
    const xfn = (nx, ny, nz) => [nx * ca - nz * sa, ny, nx * sa + nz * ca];
    const invU = 1 / uvTileMeters;
    const yTop = yEave + ridgeH;

    if (!isHip) {
      // Gable roof (ridge runs along local X)
      const slopeLen = Math.hypot(hz, ridgeH);
      const ny = hz / slopeLen;
      const nz = ridgeH / slopeLen;
      // +Z slope
      this.addQuad(xf(-hx, yEave, hz), xf(hx, yEave, hz), xf(hx, yTop, 0), xf(-hx, yTop, 0), xfn(0, ny, nz), 0, 0, (2 * hx) * invU, slopeLen * invU);
      // -Z slope
      this.addQuad(xf(hx, yEave, -hz), xf(-hx, yEave, -hz), xf(-hx, yTop, 0), xf(hx, yTop, 0), xfn(0, ny, -nz), 0, 0, (2 * hx) * invU, slopeLen * invU);
      // Two gable end triangles
      const g1 = (this.pos.length / 3) | 0;
      const nR = xfn(1, 0, 0);
      for (const [p, u, v] of [[xf(hx, yEave, hz), 0, 0], [xf(hx, yEave, -hz), 1, 0], [xf(hx, yTop, 0), 0.5, 0.6]]) {
        this.addV(p[0], p[1], p[2], nR[0], nR[1], nR[2], u, v);
      }
      this.idx.push(g1, g1 + 1, g1 + 2);
      const g2 = (this.pos.length / 3) | 0;
      const nL = xfn(-1, 0, 0);
      for (const [p, u, v] of [[xf(-hx, yEave, -hz), 0, 0], [xf(-hx, yEave, hz), 1, 0], [xf(-hx, yTop, 0), 0.5, 0.6]]) {
        this.addV(p[0], p[1], p[2], nL[0], nL[1], nL[2], u, v);
      }
      this.idx.push(g2, g2 + 1, g2 + 2);
    } else {
      // 4-sided Hip roof (ridge recessed inward along X)
      const rx = Math.max(0.4, hx - hz * 0.72);
      const sLenZ = Math.hypot(hz, ridgeH);
      const nyZ = hz / sLenZ, nzZ = ridgeH / sLenZ;
      this.addQuad(xf(-hx, yEave, hz), xf(hx, yEave, hz), xf(rx, yTop, 0), xf(-rx, yTop, 0), xfn(0, nyZ, nzZ), 0, 0, (2 * hx) * invU, sLenZ * invU);
      this.addQuad(xf(hx, yEave, -hz), xf(-hx, yEave, -hz), xf(-rx, yTop, 0), xf(rx, yTop, 0), xfn(0, nyZ, -nzZ), 0, 0, (2 * hx) * invU, sLenZ * invU);

      const dxHip = Math.max(0.5, hx - rx);
      const sLenX = Math.hypot(dxHip, ridgeH);
      const nyX = dxHip / sLenX, nxX = ridgeH / sLenX;
      const b1 = (this.pos.length / 3) | 0;
      const nR = xfn(nxX, nyX, 0);
      for (const [p, u, v] of [[xf(hx, yEave, hz), 0, 0], [xf(hx, yEave, -hz), (2 * hz) * invU, 0], [xf(rx, yTop, 0), hz * invU, sLenX * invU]]) {
        this.addV(p[0], p[1], p[2], nR[0], nR[1], nR[2], u, v);
      }
      this.idx.push(b1, b1 + 1, b1 + 2);
      const b2 = (this.pos.length / 3) | 0;
      const nL = xfn(-nxX, nyX, 0);
      for (const [p, u, v] of [[xf(-hx, yEave, -hz), 0, 0], [xf(-hx, yEave, hz), (2 * hz) * invU, 0], [xf(-rx, yTop, 0), hz * invU, sLenX * invU]]) {
        this.addV(p[0], p[1], p[2], nL[0], nL[1], nL[2], u, v);
      }
      this.idx.push(b2, b2 + 1, b2 + 2);
    }
  }
  /** 4-sided beam / steel cable / bridge arch chord from A to B. */
  addBeam(ax, ay, az, bx, by, bz, r = 0.3) {
    let dx = bx - ax, dy = by - ay, dz = bz - az;
    const len = Math.hypot(dx, dy, dz);
    if (len < 1e-3) return;
    dx /= len; dy /= len; dz /= len;
    const up = Math.abs(dy) < 0.9 ? [0, 1, 0] : [1, 0, 0];
    let ux = dy * up[2] - dz * up[1];
    let uy = dz * up[0] - dx * up[2];
    let uz = dx * up[1] - dy * up[0];
    const ulen = Math.hypot(ux, uy, uz) || 1;
    ux /= ulen; uy /= ulen; uz /= ulen;
    const vx = dy * uz - dz * uy;
    const vy = dz * ux - dx * uz;
    const vz = dx * uy - dy * ux;
    const ring = [[ux, uy, uz], [vx, vy, vz], [-ux, -uy, -uz], [-vx, -vy, -vz]];
    for (let i = 0; i < 4; i++) {
      const n0 = ring[i], n1 = ring[(i + 1) % 4];
      const fn = [(n0[0] + n1[0]) * 0.7071, (n0[1] + n1[1]) * 0.7071, (n0[2] + n1[2]) * 0.7071];
      this.addQuad(
        [ax + n0[0] * r, ay + n0[1] * r, az + n0[2] * r],
        [bx + n0[0] * r, by + n0[1] * r, bz + n0[2] * r],
        [bx + n1[0] * r, by + n1[1] * r, bz + n1[2] * r],
        [ax + n1[0] * r, ay + n1[1] * r, az + n1[2] * r],
        fn,
        0, 0, len * 0.1, 1
      );
    }
  }
  /** Extrude a smooth continuous terrain-conforming road ribbon along polyline pts = [{x,y,z}]. */
  addRoadRibbon(pts, width, uvLenRepeat = 18, curbThickness = 0.0, yOffset = 0.0) {
    if (pts.length < 2) return;
    const hw = width * 0.5;
    let accum = 0;
    const lefts = [];
    const rights = [];
    const vs = [];
    for (let i = 0; i < pts.length; i++) {
      const prev = pts[Math.max(0, i - 1)];
      const next = pts[Math.min(pts.length - 1, i + 1)];
      let tx = next.x - prev.x;
      let tz = next.z - prev.z;
      const len = Math.hypot(tx, tz) || 1;
      tx /= len; tz /= len;
      // Right-hand perpendicular in XZ
      const rx = -tz;
      const rz = tx;
      if (i > 0) accum += Math.hypot(pts[i].x - pts[i - 1].x, pts[i].z - pts[i - 1].z);
      const y = pts[i].y + yOffset;
      lefts.push([pts[i].x - rx * hw, y, pts[i].z - rz * hw]);
      rights.push([pts[i].x + rx * hw, y, pts[i].z + rz * hw]);
      vs.push(accum / uvLenRepeat);
    }
    for (let i = 0; i < pts.length - 1; i++) {
      const l0 = lefts[i], r0 = rights[i], r1 = rights[i + 1], l1 = lefts[i + 1];
      this.addQuad(l0, r0, r1, l1, [0, 1, 0], 0, vs[i], 1, vs[i + 1]);
      if (curbThickness > 0) {
        const l0b = [l0[0], l0[1] - curbThickness, l0[2]];
        const l1b = [l1[0], l1[1] - curbThickness, l1[2]];
        const r0b = [r0[0], r0[1] - curbThickness, r0[2]];
        const r1b = [r1[0], r1[1] - curbThickness, r1[2]];
        this.addQuad(l1b, l0b, l0, l1, [-1, 0, 0], 0, vs[i], 1, vs[i + 1]);
        this.addQuad(r0b, r1b, r1, r0, [1, 0, 0], 0, vs[i], 1, vs[i + 1]);
      }
    }
  }
  toBuffers() {
    return {
      positions: new Float32Array(this.pos),
      normals: new Float32Array(this.nrm),
      uvs: new Float32Array(this.uv),
      indices: new Uint32Array(this.idx)
    };
  }
}

/** Spatial District Bucket Merger: groups procedural geometry into 384m cells per material for blazing FPS! */
export class DistrictBatchPool {
  constructor(cellSize = 384) {
    this.cellSize = cellSize;
    this.cells = new Map(); // cellKey -> Map<matIdx, MeshBuilder>
  }
  get(x, z, matIdx) {
    const cx = Math.floor(x / this.cellSize);
    const cz = Math.floor(z / this.cellSize);
    const key = `${cx}_${cz}`;
    let mats = this.cells.get(key);
    if (!mats) {
      mats = new Map();
      this.cells.set(key, mats);
    }
    let b = mats.get(matIdx);
    if (!b) {
      b = new MeshBuilder();
      mats.set(matIdx, b);
    }
    return b;
  }
}

// =========================================================================
// Continuous Tensor Field (SIGGRAPH 2008 Chen et al.) for Organic Curved Roads
// =========================================================================
function tensorFromAngle(angle, weight = 1) {
  return [weight * Math.cos(2 * angle), weight * Math.sin(2 * angle)];
}

export function sampleRoadTensorAngle(x, z, terrain) {
  let tx = 0;
  let tz = 0;

  // 1. Riverbank tangential flow (within 520m of winding S-river, roads curve gracefully with the river!)
  const rcx = riverCenterX(z);
  const rcx2 = riverCenterX(z + 20);
  const riverTangent = Math.atan2(20, rcx2 - rcx);
  const dRiver = Math.abs(x - rcx) - riverHalfWidth(z);
  const wRiver = 2.6 * Math.exp(-Math.pow(Math.max(0, dRiver) / 360, 2));
  const [rtx, rtz] = tensorFromAngle(riverTangent, wRiver);
  tx += rtx; tz += rtz;

  // 2. Southern Coastal Bay tangential flow (coastal avenues sweep organically along the bay!)
  const cz0 = coastlineZ(x);
  const cz1 = coastlineZ(x + 20);
  const coastTangent = Math.atan2(cz1 - cz0, 20);
  const dBay = cz0 - z;
  const wBay = 2.4 * Math.exp(-Math.pow(Math.max(0, dBay) / 310, 2));
  const [btx, btz] = tensorFromAngle(coastTangent, wBay);
  tx += btx; tz += btz;

  // 3. West Financial CBD (-7 deg) & East Waterfront District (+26 deg) macro grids
  if (x < rcx) {
    const wCbd = 1.6 * Math.exp(-Math.hypot(x + 560, z + 150) / 950);
    const [cx, cz] = tensorFromAngle((-7 * Math.PI) / 180, wCbd + 0.55);
    tx += cx; tz += cz;
  } else {
    const wEast = 1.6 * Math.exp(-Math.hypot(x - 680, z + 80) / 950);
    const [ex, ez] = tensorFromAngle((26 * Math.PI) / 180, wEast + 0.55);
    tx += ex; tz += ez;
  }

  // 4. Outer Foothill Contour-Hugging Ring Flow (suburban roads curve organically around hills!)
  const dUrban = urbanEdgeDist(x, z);
  const wOuter = 2.2 * smoothstep(-580, 120, dUrban);
  if (wOuter > 0.02) {
    const nrm = terrain.sampleNormal(x, z);
    const slopeMag = Math.hypot(nrm[0], nrm[2]);
    const contourAng = slopeMag > 0.03 ? Math.atan2(nrm[0], -nrm[2]) : Math.atan2(x, -z);
    const [ox, oz] = tensorFromAngle(contourAng, wOuter);
    tx += ox; tz += oz;
  }

  // Subtle low-frequency organic bend across neighborhoods
  const swirl = (fbm2D(x * 0.0007 + 1.3, z * 0.0007 - 2.7, 2, 808) - 0.5) * 0.55;
  const [sx, sz] = tensorFromAngle(swirl, 0.35);
  tx += sx; tz += sz;

  return 0.5 * Math.atan2(tz, tx);
}

/** Multi-nuclei skyline height density in [0, 1] for authentic metropolitan skyline peaks + wide mid-rise aprons. */
export function skylineDensity(x, z) {
  const nuclei = [
    { x: -560, z: -180, r: 740, w: 1.0 },   // West Financial CBD (broad Manhattan-style peak + dense mid-rise skirt)
    { x: 690, z: -120, r: 620, w: 0.92 },   // East Bank Waterfront Financial District
    { x: -1120, z: -860, r: 460, w: 0.68 }, // NW Uptown Spire Hub
    { x: 940, z: 540, r: 440, w: 0.64 },    // SE Bayfront Commercial Center
    { x: -320, z: 540, r: 420, w: 0.44 }    // South Harbor Mid-Rise Cultural District
  ];
  let best = 0;
  for (const c of nuclei) {
    const d = Math.hypot(x - c.x, z - c.z) / c.r;
    const v = c.w * Math.exp(-d * d * 1.25);
    if (v > best) best = v;
  }
  const n = (fbm2D(x * 0.0017 + 3.1, z * 0.0017 - 1.9, 3, 2029) - 0.5) * 0.18;
  return clamp(best + n, 0, 1);
}

// =========================================================================
// Superblock Exclusion Zones (Central Lake Park, Stadium, Opera, Port, TV Tower)
// =========================================================================
export const LANDMARKS = Object.freeze({
  stadium: { x: -490, z: 740, r: 165 },
  opera: { x: 675, z: 1040, r: 125 },
  tvTower: { x: -410, z: -120, r: 58 },
  centralPark: { x: -690, z: 220, rx: 280, rz: 195 }
});

export function inReservedLandmark(x, z, pad = 0) {
  if (isPortPier(x, z) || (x >= 880 && x <= 1520 && z >= 1120 && z <= 1740)) return "port";
  if (Math.hypot(x - LANDMARKS.stadium.x, z - LANDMARKS.stadium.z) < LANDMARKS.stadium.r + pad) return "stadium";
  if (Math.hypot(x - LANDMARKS.opera.x, z - LANDMARKS.opera.z) < LANDMARKS.opera.r + pad) return "opera";
  if (Math.hypot(x - LANDMARKS.tvTower.x, z - LANDMARKS.tvTower.z) < LANDMARKS.tvTower.r + pad) return "tvTower";
  if (Math.hypot((x - LANDMARKS.centralPark.x) / (LANDMARKS.centralPark.rx + pad), (z - LANDMARKS.centralPark.z) / (LANDMARKS.centralPark.rz + pad)) < 1) {
    return "centralPark";
  }
  return null;
}

// =========================================================================
// Curved Road Network Generator (Ring Highway + Waterfront Boulevards + Tensor-Field Streets)
// =========================================================================
export function generateTensorRoadNetwork(terrain) {
  const highways = []; // { pts: [{x,y,z}], width: 24, kind: 'highway' }
  const arterials = []; // { pts: [{x,y,z}], width: 14, kind: 'arterial' }
  const streets = []; // { pts: [{x,y,z}], width: 10, kind: 'street' }

  // 1. Continuous Smooth Waterfront Boulevards hugging BOTH banks of the S-shaped river!
  for (const side of [-1, 1]) {
    const pts = [];
    for (let z = -1880; z <= 1460; z += 36) {
      const rcx = riverCenterX(z);
      const hw = riverHalfWidth(z);
      const x = rcx + side * (hw + 24);
      if (coastlineZ(x) - z < 28) continue;
      if (urbanEdgeDist(x, z) > 120) continue;
      const y = Math.max(0.22, terrain.sampleHeight(x, z) + 0.35);
      pts.push({ x, y, z });
    }
    if (pts.length > 4) highways.push({ pts, width: 18, kind: "waterfront", side });
  }

  // 2. Sweeping Coastal Bayfront Boulevard hugging the Southern Bay (West & East sections)
  for (const [xMin, xMax] of [[-1950, -60], [260, 1780]]) {
    const pts = [];
    for (let x = xMin; x <= xMax; x += 38) {
      const z = coastlineZ(x) - 26;
      const dRiver = Math.abs(x - riverCenterX(z)) - riverHalfWidth(z);
      if (dRiver < 26) continue;
      if (urbanEdgeDist(x, z) > 120) continue;
      if (isPortPier(x, z)) continue;
      const y = Math.max(0.22, terrain.sampleHeight(x, z) + 0.35);
      pts.push({ x, y, z });
    }
    if (pts.length > 4) highways.push({ pts, width: 16, kind: "bayfront" });
  }

  // 3. Sweeping Curved Outer Ring Expressway around the foothills (North/West/East horseshoe!)
  {
    const pts = [];
    for (let deg = -168; deg <= 12; deg += 3) {
      const ang = (deg * Math.PI) / 180;
      const r = urbanRadius(ang) - 210;
      const x = Math.cos(ang) * r;
      const z = Math.sin(ang) * r;
      if (waterClearance(x, z) < 35) continue;
      const y = terrain.sampleHeight(x, z) + 0.45;
      pts.push({ x, y, z });
    }
    if (pts.length > 6) highways.push({ pts, width: 22, kind: "ring" });
  }

  // 4. Tensor-Field Streamline Tracer (RK4) for Curved Arterials & Neighborhood Streets
  // Spatial occupancy hash keeps parallel streets cleanly spaced (spacing ~ 105-145m for organic irregular blocks!)
  const GRID_CELL = 40;
  const roadGridMajor = new Map();
  const roadGridMinor = new Map();

  function addGridSample(grid, x, z, dirAngle) {
    const gx = Math.floor(x / GRID_CELL);
    const gz = Math.floor(z / GRID_CELL);
    const key = `${gx},${gz}`;
    let arr = grid.get(key);
    if (!arr) { arr = []; grid.set(key, arr); }
    arr.push({ x, z, dirAngle });
  }

  function tooCloseSameDir(grid, x, z, dirAngle, minDist) {
    const gx = Math.floor(x / GRID_CELL);
    const gz = Math.floor(z / GRID_CELL);
    const rCells = Math.ceil(minDist / GRID_CELL);
    for (let oz = -rCells; oz <= rCells; oz++) {
      for (let ox = -rCells; ox <= rCells; ox++) {
        const arr = grid.get(`${gx + ox},${gz + oz}`);
        if (!arr) continue;
        for (const p of arr) {
          const d = Math.hypot(x - p.x, z - p.z);
          if (d < minDist) {
            // Allow orthogonal intersections; only reject nearly-parallel crowding!
            const da = Math.abs(Math.sin(dirAngle - p.dirAngle));
            if (da < 0.45 || d < minDist * 0.28) return true;
          }
        }
      }
    }
    return false;
  }

  function traceStreamline(sx, sz, ortho, stepLen, maxSteps, minSpacing, grid) {
    const traceOneDir = (sign) => {
      const out = [];
      let x = sx, z = sz;
      let prevAngle = sampleRoadTensorAngle(x, z, terrain) + (ortho ? Math.PI / 2 : 0);
      if (sign < 0) prevAngle += Math.PI;

      for (let s = 0; s < maxSteps; s++) {
        // RK2 midpoint streamline integration with consistent hemisphere alignment
        const align = (raw, ref) => {
          let best = raw;
          let bestDot = -2;
          for (const k of [0, Math.PI / 2, Math.PI, (3 * Math.PI) / 2]) {
            const a = raw + k;
            const dot = Math.cos(a - ref);
            if (dot > bestDot) { bestDot = dot; best = a; }
          }
          return best;
        };
        const a0 = align(sampleRoadTensorAngle(x, z, terrain), prevAngle);
        const mx = x + Math.cos(a0) * stepLen * 0.5;
        const mz = z + Math.sin(a0) * stepLen * 0.5;
        const a1 = align(sampleRoadTensorAngle(mx, mz, terrain), a0);
        const nx = x + Math.cos(a1) * stepLen;
        const nz = z + Math.sin(a1) * stepLen;

        // Boundary / water / steep-cliff / landmark stop checks
        if (waterClearance(nx, nz) < 26) break;
        if (urbanEdgeDist(nx, nz) > 190) break;
        if (terrain.sampleSlope(nx, nz) > 0.24) break;
        if (inReservedLandmark(nx, nz, 12)) break;
        if (s > 1 && tooCloseSameDir(grid, nx, nz, a1, minSpacing)) break;

        x = nx; z = nz; prevAngle = a1;
        out.push({ x, y: Math.max(0.18, terrain.sampleHeight(x, z) + 0.28), z, angle: a1 });
      }
      return out;
    };

    const fwd = traceOneDir(1);
    const bwd = traceOneDir(-1).reverse();
    const startPt = {
      x: sx,
      y: Math.max(0.18, terrain.sampleHeight(sx, sz) + 0.28),
      z: sz,
      angle: sampleRoadTensorAngle(sx, sz, terrain) + (ortho ? Math.PI / 2 : 0)
    };
    const full = [...bwd, startPt, ...fwd];
    if (full.length < 7) return null;
    for (const p of full) addGridSample(grid, p.x, p.z, p.angle);
    return full;
  }

  // Seed major arteries first (grid spacing ~160m) on both banks
  const seedPoints = [];
  for (let z = -1950; z <= 1450; z += 155) {
    for (let x = -2050; x <= 2050; x += 155) {
      if (waterClearance(x, z) < 55) continue;
      if (urbanEdgeDist(x, z) > 80) continue;
      if (terrain.sampleSlope(x, z) > 0.19) continue;
      if (inReservedLandmark(x, z, 28)) continue;
      seedPoints.push({ x, z, d: Math.hypot(x, z) });
    }
  }
  // Sort outward from downtown centers so CBD/Midtown gets cohesive spines first
  seedPoints.sort((a, b) => a.d - b.d);

  for (const sp of seedPoints) {
    for (const ortho of [false, true]) {
      const ang = sampleRoadTensorAngle(sp.x, sp.z, terrain) + (ortho ? Math.PI / 2 : 0);
      if (tooCloseSameDir(roadGridMajor, sp.x, sp.z, ang, 125)) continue;
      const pts = traceStreamline(sp.x, sp.z, ortho, 28, 48, 118, roadGridMajor);
      if (pts) {
        arterials.push({ pts, width: 13.5, kind: "arterial" });
        for (const p of pts) addGridSample(roadGridMinor, p.x, p.z, p.angle);
      }
    }
  }

  // Secondary neighborhood feeder streets (tighter 75-90m organic spacing inside built districts)
  for (let z = -1850; z <= 1400; z += 95) {
    for (let x = -1950; x <= 1950; x += 95) {
      if (waterClearance(x, z) < 48) continue;
      if (urbanEdgeDist(x, z) > 110) continue;
      if (terrain.sampleSlope(x, z) > 0.20) continue;
      if (inReservedLandmark(x, z, 22)) continue;
      for (const ortho of [false, true]) {
        const ang = sampleRoadTensorAngle(x, z, terrain) + (ortho ? Math.PI / 2 : 0);
        if (tooCloseSameDir(roadGridMinor, x, z, ang, 74)) continue;
        const pts = traceStreamline(x, z, ortho, 22, 26, 68, roadGridMinor);
        if (pts) streets.push({ pts, width: 9.5, kind: "street" });
      }
    }
  }

  console.log(
    `[road-network] Tensor-field curved roads: ${highways.length} highways/waterfronts, ${arterials.length} arterials, ${streets.length} neighborhood streets`
  );
  return { highways, arterials, streets };
}

// =========================================================================
// Continuous Mitered Smooth Waterfront Quays & Harbor Seawalls (ZERO teeth/seams!)
// =========================================================================
export function buildContinuousWaterfrontQuays(batchPool, terrain, matConcrete, matPlaza, matPortDeck) {
  let quayLen = 0;

  function extrudeSmoothQuayRibbon(rawPts) {
    if (rawPts.length < 2) return;
    // Ensure consistent winding so seawall outward water normal = cross(tangent, +Y) = (-tz, 0, tx)!
    // Check midpoint: compare waterClearance on left (-tz, tx) vs right (tz, -tx).
    const m = Math.floor(rawPts.length / 2);
    const prevM = rawPts[Math.max(0, m - 1)];
    const nextM = rawPts[Math.min(rawPts.length - 1, m + 1)];
    let mtx = nextM.x - prevM.x, mtz = nextM.z - prevM.z;
    const mlen = Math.hypot(mtx, mtz) || 1;
    mtx /= mlen; mtz /= mlen;
    const leftX = -mtz, leftZ = mtx;
    const cLeft = waterClearance(rawPts[m].x + leftX * 14, rawPts[m].z + leftZ * 14);
    const cRight = waterClearance(rawPts[m].x - leftX * 14, rawPts[m].z - leftZ * 14);
    // For CCW seawall quad (A_bot, B_bot, B_top, A_top), cross(B-A, +Y) = (-tz, 0, +tx) = left!
    // Wait: cross((tx,0,tz), (0,1,0)) = (0*0 - tz*1, tz*0 - tx*0, tx*1 - 0*0) = (-tz, 0, +tx)!
    // So if water is on the RIGHT (cRight < cLeft), reverse the polyline so water is on the LEFT!
    const pts = cLeft < cRight ? rawPts : [...rawPts].reverse();

    const yTop = 0.52;
    const yBot = -7.6;
    const yCoping = 1.05;
    const promW = 11.5;
    const copeW = 1.1;

    // Precompute smooth mitered water-edge, coping-inner, and inland-promenade vertices!
    const W = []; // water-side outer edge
    const C = []; // coping inner edge
    const I = []; // inland promenade edge
    const N = []; // outward water normal
    const U = [];
    let accum = 0;

    for (let i = 0; i < pts.length; i++) {
      const pPrev = pts[Math.max(0, i - 1)];
      const pNext = pts[Math.min(pts.length - 1, i + 1)];
      let tx = pNext.x - pPrev.x;
      let tz = pNext.z - pPrev.z;
      const len = Math.hypot(tx, tz) || 1;
      tx /= len; tz /= len;
      const ox = -tz; // outward toward water
      const oz = tx;
      if (i > 0) accum += Math.hypot(pts[i].x - pts[i - 1].x, pts[i].z - pts[i - 1].z);
      const px = pts[i].x, pz = pts[i].z;
      W.push([px, pz]);
      C.push([px - ox * copeW, pz - oz * copeW]);
      I.push([px - ox * promW, pz - oz * promW]);
      N.push([ox, 0, oz]);
      U.push(accum);
    }

    for (let i = 0; i < pts.length - 1; i++) {
      const mx = (W[i][0] + W[i + 1][0]) * 0.5;
      const mz = (W[i][1] + W[i + 1][1]) * 0.5;
      const bConc = batchPool.get(mx, mz, matConcrete);
      const bPlaz = batchPool.get(mx, mz, matPlaza);
      const u0 = U[i] / 10;
      const u1 = U[i + 1] / 10;
      const nAvg = [
        (N[i][0] + N[i + 1][0]) * 0.5,
        0,
        (N[i][2] + N[i + 1][2]) * 0.5
      ];
      const nl = Math.hypot(nAvg[0], nAvg[2]) || 1;
      nAvg[0] /= nl; nAvg[2] /= nl;

      // 1. Continuous vertical concrete seawall facing water (+nAvg)
      bConc.addQuadAuto(
        [W[i][0], yBot, W[i][1]],
        [W[i + 1][0], yBot, W[i + 1][1]],
        [W[i + 1][0], yCoping, W[i + 1][1]],
        [W[i][0], yCoping, W[i][1]],
        nAvg, u0, 0, u1, (yCoping - yBot) / 10
      );
      // 2. Crisp granite coping rail top & inner lip along waterfront edge
      bConc.addQuadAuto(
        [C[i][0], yCoping, C[i][1]],
        [W[i][0], yCoping, W[i][1]],
        [W[i + 1][0], yCoping, W[i + 1][1]],
        [C[i + 1][0], yCoping, C[i + 1][1]],
        [0, 1, 0], 0, u0, 0.25, u1
      );
      bConc.addQuadAuto(
        [C[i + 1][0], yTop, C[i + 1][1]],
        [C[i][0], yTop, C[i][1]],
        [C[i][0], yCoping, C[i][1]],
        [C[i + 1][0], yCoping, C[i + 1][1]],
        [-nAvg[0], 0, -nAvg[2]], u0, 0, u1, 0.2
      );
      // 3. Seamless cobblestone pedestrian promenade deck inland from coping
      bPlaz.addQuadAuto(
        [I[i][0], yTop, I[i][1]],
        [C[i][0], yTop, C[i][1]],
        [C[i + 1][0], yTop, C[i + 1][1]],
        [I[i + 1][0], yTop, I[i + 1][1]],
        [0, 1, 0], 0, u0 * 1.2, 1.3, u1 * 1.2
      );
      // 4. Inland promenade curb lip dropping smoothly into terrain
      bConc.addQuadAuto(
        [I[i + 1][0], yTop - 1.2, I[i + 1][1]],
        [I[i][0], yTop - 1.2, I[i][1]],
        [I[i][0], yTop, I[i][1]],
        [I[i + 1][0], yTop, I[i + 1][1]],
        [-nAvg[0], 0, -nAvg[2]], u0, 0, u1, 0.25
      );
      quayLen += U[i + 1] - U[i];
    }
  }

  // Smooth riverfront quays along BOTH banks
  for (const side of [-1, 1]) {
    const pts = [];
    for (let z = -1920; z <= 1480; z += 22) {
      const rcx = riverCenterX(z);
      const hw = riverHalfWidth(z);
      const x = rcx + side * (hw + 4);
      if (coastlineZ(x) - z < 18) continue;
      if (urbanEdgeDist(x, z) > 100) continue;
      pts.push({ x, z });
    }
    extrudeSmoothQuayRibbon(pts);
  }

  // Smooth harborfront promenade quays along urban sections of the bay
  for (const [xMin, xMax] of [[-1750, -40], [240, 915]]) {
    const pts = [];
    for (let x = xMin; x <= xMax; x += 24) {
      const z = coastlineZ(x) - 5;
      const dRiver = Math.abs(x - riverCenterX(z)) - riverHalfWidth(z);
      if (dRiver < 16) continue;
      if (urbanEdgeDist(x, z) > 100) continue;
      pts.push({ x, z });
    }
    extrudeSmoothQuayRibbon(pts);
  }

  // Shipping Container Port Pier seawalls & darker industrial port deck (920..1460, 1220..1690)
  const portCx = 1190, portCz = 1455, portW = 540, portD = 470;
  batchPool.get(portCx, portCz, matConcrete).addBox(portCx, -8.0, portCz, portW, 8.6, portD, 0, 14, false, false);
  batchPool.get(portCx, portCz, matPortDeck ?? matConcrete).addTopCap(portCx, 0.62, portCz, portW, portD, 0, false, 24);

  // Pacific Harbor Opera & Ferris Wheel Promontory seawall + sunlit stone boardwalk (-260, 1590)!
  {
    const pcx = -260, pcz = 1590, prx = 166, prz = 132, segs = 32;
    const bConc = batchPool.get(pcx, pcz, matConcrete);
    const bPlaz = batchPool.get(pcx, pcz, matPlaza);
    const yDeck = 0.68, yCope = 1.15, yBot = -7.6;
    const ring = [];
    for (let i = 0; i <= segs; i++) {
      const a = (i / segs) * Math.PI * 2;
      ring.push([pcx + Math.cos(a) * prx, pcz + Math.sin(a) * prz]);
    }
    for (let i = 0; i < segs; i++) {
      const [x0, z0] = ring[i], [x1, z1] = ring[i + 1];
      const mx = (x0 + x1) * 0.5 - pcx, mz = (z0 + z1) * 0.5 - pcz;
      const ml = Math.hypot(mx, mz) || 1;
      bConc.addQuadAuto([x0, yBot, z0], [x1, yBot, z1], [x1, yCope, z1], [x0, yCope, z0], [mx / ml, 0, mz / ml], 0, 0, 1.5, 0.9);
      const vc = bPlaz.addV(pcx, yDeck, pcz, 0, 1, 0, 0, 0);
      const v0 = bPlaz.addV(x0, yDeck, z0, 0, 1, 0, (x0 - pcx) / 10, (z0 - pcz) / 10);
      const v1 = bPlaz.addV(x1, yDeck, z1, 0, 1, 0, (x1 - pcx) / 10, (z1 - pcz) / 10);
      // Cross((x0-pcx,0,z0-pcz), (x1-pcx,0,z1-pcz)) = (0, (z0-pcz)*(x1-pcx) - (x0-pcx)*(z1-pcz), 0)
      const crossY = (z0 - pcz) * (x1 - pcx) - (x0 - pcx) * (z1 - pcz);
      if (crossY >= 0) bPlaz.addTri(vc, v0, v1);
      else bPlaz.addTri(vc, v1, v0);
    }
  }

  // Pacific Yacht Marina: 4 parallel boardwalk finger piers jutting into sheltered SW bay (x = -760..-490)!
  {
    const pierDeckY = WATER_Y + 0.95;
    for (const px of [-760, -670, -580, -490]) {
      const zStart = coastlineZ(px) - 18;
      const pierLen = 175;
      const bPier = batchPool.get(px, zStart + pierLen * 0.5, matPlaza);
      const bConc = batchPool.get(px, zStart + pierLen * 0.5, matConcrete);
      // Main pier walkway + pilings
      bPier.addBox(px, pierDeckY - 0.55, zStart + pierLen * 0.5, 6.2, 0.55, pierLen, 0, 6, true, false);
      for (let dz = 18; dz < pierLen; dz += 22) {
        bConc.addBox(px - 2.6, WATER_Y - 3.5, zStart + dz, 0.75, 4.6, 0.75, 0, 4, true, false);
        bConc.addBox(px + 2.6, WATER_Y - 3.5, zStart + dz, 0.75, 4.6, 0.75, 0, 4, true, false);
        // Perpendicular finger slips on both sides for yachts!
        if (dz >= 36 && dz <= pierLen - 20) {
          bPier.addBox(px - 10.5, pierDeckY - 0.45, zStart + dz, 15.0, 0.35, 2.2, 0, 4, true, false);
          bPier.addBox(px + 10.5, pierDeckY - 0.45, zStart + dz, 15.0, 0.35, 2.2, 0, 4, true, false);
        }
      }
    }
  }

  console.log(`[quays] Built ${(quayLen / 1000).toFixed(1)} km of continuous mitered waterfront quays + Opera promontory + Yacht Marina + port pier`);
}

// =========================================================================
// CGA Shape Grammar Buildings (Skyscrapers, L/U Mid-Rise, Pitched-Roof Suburbs)
// =========================================================================
function addRooftopMechanicals(batchPool, cx, yRoof, cz, sx, sz, yaw, rng, mats) {
  const bConc = batchPool.get(cx, cz, mats.concrete);
  const bSteel = batchPool.get(cx, cz, mats.steel);
  // Crisp perimeter parapet wall
  const pH = 1.35;
  const pT = 0.85;
  const ca = Math.cos(yaw), sa = Math.sin(yaw);
  const xf = (lx, lz) => [cx + lx * ca - lz * sa, cz + lx * sa + lz * ca];
  for (const [lx, lz, w, d] of [
    [0, sz * 0.5 - pT * 0.5, sx, pT],
    [0, -sz * 0.5 + pT * 0.5, sx, pT],
    [sx * 0.5 - pT * 0.5, 0, pT, sz - 2 * pT],
    [-sx * 0.5 + pT * 0.5, 0, pT, sz - 2 * pT]
  ]) {
    const [wx, wz] = xf(lx, lz);
    bConc.addBox(wx, yRoof, wz, w, pH, d, yaw, 8, true, false);
  }
  // Mechanical penthouse + HVAC fan boxes
  const penW = sx * (0.28 + rng() * 0.16);
  const penD = sz * (0.26 + rng() * 0.16);
  const penH = 3.2 + rng() * 2.8;
  const [px, pz] = xf((rng() - 0.5) * sx * 0.22, (rng() - 0.5) * sz * 0.22);
  bConc.addBox(px, yRoof, pz, penW, penH, penD, yaw, 8, true, false);

  const nHvac = 2 + Math.floor(rng() * 3);
  for (let i = 0; i < nHvac; i++) {
    const [hx, hz] = xf((rng() - 0.5) * sx * 0.55, (rng() - 0.5) * sz * 0.55);
    bSteel.addBox(hx, yRoof, hz, 2.2 + rng() * 1.8, 1.4 + rng() * 1.1, 1.8 + rng() * 1.4, yaw, 6, true, false);
  }
}

export function emitCgaSkyscraper(batchPool, x, yGround, z, w, d, height, yaw, style, rng, mats) {
  const yBase = yGround - 3.5; // solid foundation plinth planted below any slope
  const totalH = height + 3.5;
  const glassPool = [mats.facade001, mats.facade005, mats.facade006, mats.facade012, mats.facade015];
  const facadeMat = glassPool[style % glassPool.length];
  const trimMat = style % 2 === 0 ? mats.concrete : mats.steel;
  const bFac = batchPool.get(x, z, facadeMat);
  const bRoof = batchPool.get(x, z, mats.rooftop);
  const bTrim = batchPool.get(x, z, trimMat);
  const bSteel = batchPool.get(x, z, mats.steel);
  const archetype = style % 6;
  const ca = Math.cos(yaw), sa = Math.sin(yaw);
  const xf = (lx, lz) => [x + lx * ca - lz * sa, z + lx * sa + lz * ca];

  // Crisp 32m UV repeat keeps individual glass floor spandrels & mullions sharp from aerial views!
  const U_SKY = 32;

  // Ground-floor architectural lobby podium (all skyscrapers get grounded urban podiums + canopy trim!)
  const podH = 11 + rng() * 7;
  bTrim.addBox(x, yBase, z, w + 2.4, podH + 3.5, d + 2.4, yaw, 16, true, false);
  bSteel.addBox(x, yGround + podH - 0.8, z, w + 3.2, 1.4, d + 3.2, yaw, 12, true, false);
  const yShaft = yGround + podH;
  const shaftH = Math.max(45, totalH - podH - 3.5);

  // Helper: add 4 vertical corner structural fins + mid-height sky-mechanical belt for crisp 3D relief
  const addTowerRibs = (cx, y0, cz, tw, td, th) => {
    const fin = 1.4;
    for (const sx of [-1, 1]) {
      for (const sz of [-1, 1]) {
        const fx = cx + (sx * (tw * 0.5)) * ca - (sz * (td * 0.5)) * sa;
        const fz = cz + (sx * (tw * 0.5)) * sa + (sz * (td * 0.5)) * ca;
        bTrim.addBox(fx, y0, fz, fin, th, fin, yaw, 12, true, false);
      }
    }
    for (let bh = 36; bh < th - 14; bh += 44) {
      bTrim.addBox(cx, y0 + bh, cz, tw + 0.8, 2.0, td + 0.8, yaw, 14, true, false);
    }
  };

  if (archetype === 0) {
    // 1. Tiered Setback Manhattan Glass Tower + Corner Fins + Antenna Spire
    const h1 = shaftH * 0.54;
    const h2 = shaftH * 0.28;
    const h3 = shaftH * 0.18;
    bFac.addBox(x, yShaft, z, w, h1, d, yaw, U_SKY, false, false);
    addTowerRibs(x, yShaft, z, w, d, h1);
    bRoof.addTopCap(x, yShaft + h1, z, w, d, yaw, true);
    bFac.addBox(x, yShaft + h1, z, w * 0.76, h2, d * 0.76, yaw, U_SKY, false, false);
    bTrim.addBox(x, yShaft + h1 + h2 - 1.2, z, w * 0.80, 1.8, d * 0.80, yaw, 12, true, false);
    bRoof.addTopCap(x, yShaft + h1 + h2, z, w * 0.76, d * 0.76, yaw, true);
    bFac.addBox(x, yShaft + h1 + h2, z, w * 0.52, h3, d * 0.52, yaw, U_SKY * 0.85, false, false);
    const yTop = yShaft + shaftH;
    bRoof.addTopCap(x, yTop, z, w * 0.52, d * 0.52, yaw, true);
    addRooftopMechanicals(batchPool, x, yTop, z, w * 0.52, d * 0.52, yaw, rng, mats);
    if (height > 125) {
      bSteel.addBeam(x, yTop, z, x, yTop + 30 + rng() * 24, z, 0.55);
    }
  } else if (archetype === 1) {
    // 2. Cylindrical / Elliptical Curved Glass Skyscraper + Mechanical Bands + Helipad
    const rx = w * 0.48;
    const rz = d * (0.38 + rng() * 0.16);
    bFac.addPrism(x, yShaft, z, rx, rz, shaftH, 18, yaw, U_SKY, false);
    for (let bh = 34; bh < shaftH - 12; bh += 38) {
      bTrim.addPrism(x, yShaft + bh, z, rx + 0.55, rz + 0.55, 2.4, 18, yaw, 14, false);
    }
    const yTop = yShaft + shaftH;
    bRoof.addPrism(x, yTop - 0.1, z, rx, rz, 0.25, 18, yaw, 16, true);
    bTrim.addPrism(x, yTop, z, rx * 0.96, rz * 0.96, 1.6, 18, yaw, 12, false);
    bTrim.addPrism(x, yTop, z, rx * 0.48, rz * 0.48, 3.8, 12, yaw, 10, true);
  } else if (archetype === 2) {
    // 3. Dramatic Slanted Diamond-Crown Glass Skyscraper + Corner Ribs
    const bodyH = shaftH * 0.76;
    const crownH = shaftH * 0.24;
    bFac.addBox(x, yShaft, z, w * 0.92, bodyH, d * 0.92, yaw, U_SKY, false, false);
    addTowerRibs(x, yShaft, z, w * 0.92, d * 0.92, bodyH);
    bFac.addSlantedCrown(x, yShaft + bodyH, z, w * 0.92, d * 0.92, 2.5, crownH, yaw, U_SKY);
    bTrim.addBox(x, yShaft + bodyH - 1.2, z, w * 0.98, 2.2, d * 0.98, yaw, 10, true, false);
  } else if (archetype === 3) {
    // 4. Twin Skybridge Towers!
    const sep = w * 0.32;
    const tw = w * 0.44;
    const td = d * 0.78;
    const hA = shaftH;
    const hB = shaftH * (0.78 + rng() * 0.18);
    const [xA, zA] = xf(-sep, 0);
    const [xB, zB] = xf(sep, 0);
    bFac.addBox(xA, yShaft, zA, tw, hA, td, yaw, U_SKY * 0.9, false, false);
    bRoof.addTopCap(xA, yShaft + hA, zA, tw, td, yaw, true);
    addRooftopMechanicals(batchPool, xA, yShaft + hA, zA, tw, td, yaw, rng, mats);

    bFac.addBox(xB, yShaft, zB, tw, hB, td, yaw, U_SKY * 0.9, false, false);
    bRoof.addTopCap(xB, yShaft + hB, zB, tw, td, yaw, true);
    addRooftopMechanicals(batchPool, xB, yShaft + hB, zB, tw, td, yaw, rng, mats);

    const brY = yShaft + Math.min(hA, hB) * 0.62;
    bFac.addBox(x, brY, z, sep * 2, 10.5, td * 0.46, yaw, 24, true, true);
    bTrim.addBox(x, brY - 1.1, z, sep * 2, 1.5, td * 0.52, yaw, 10, true, true);
    bTrim.addBox(x, brY + 10.2, z, sep * 2, 1.2, td * 0.52, yaw, 10, true, true);
  } else if (archetype === 4) {
    // 5. Octagonal Chamfered Financial Tower + Stepped Crown
    const r = Math.min(w, d) * 0.52;
    bFac.addPrism(x, yShaft, z, r, r, shaftH * 0.72, 8, yaw + Math.PI / 8, U_SKY, false);
    bTrim.addPrism(x, yShaft + shaftH * 0.72 - 1.2, z, r + 0.6, r + 0.6, 2.2, 8, yaw + Math.PI / 8, 12, true);
    bFac.addPrism(x, yShaft + shaftH * 0.72, z, r * 0.74, r * 0.74, shaftH * 0.28, 8, yaw + Math.PI / 8, U_SKY * 0.9, false);
    const yTop = yShaft + shaftH;
    bRoof.addPrism(x, yTop - 0.1, z, r * 0.74, r * 0.74, 0.25, 8, yaw + Math.PI / 8, 14, true);
    bSteel.addBeam(x, yTop, z, x, yTop + 26, z, 0.55);
  } else {
    // 6. Cantilevered Modernist Offset-Core Tower (asymmetric contemporary architecture!)
    const hLow = shaftH * 0.46;
    const hHigh = shaftH - hLow;
    bFac.addBox(x, yShaft, z, w * 0.88, hLow, d * 0.88, yaw, U_SKY, false, false);
    addTowerRibs(x, yShaft, z, w * 0.88, d * 0.88, hLow);
    bRoof.addTopCap(x, yShaft + hLow, z, w * 0.88, d * 0.88, yaw, true);
    const [ux, uz] = xf(w * 0.11, 0);
    bFac.addBox(ux, yShaft + hLow, uz, w * 0.84, hHigh, d * 0.72, yaw, U_SKY, false, false);
    const yTop = yShaft + shaftH;
    bRoof.addTopCap(ux, yTop, uz, w * 0.84, d * 0.72, yaw, true);
    addRooftopMechanicals(batchPool, ux, yTop, uz, w * 0.84, d * 0.72, yaw, rng, mats);
  }
}

export function emitCgaMidRise(batchPool, x, yGround, z, w, d, height, yaw, style, rng, mats) {
  const yBase = yGround - 3.5;
  const totalH = height + 3.5;
  const midPool = [mats.facade018A, mats.facade019A, mats.facade020A, mats.facade012, mats.facade006, mats.facade015];
  const facadeMat = midPool[style % midPool.length];
  const bFac = batchPool.get(x, z, facadeMat);
  const bRoof = batchPool.get(x, z, mats.rooftop);
  const bConc = batchPool.get(x, z, mats.concrete);
  const ca = Math.cos(yaw), sa = Math.sin(yaw);
  const xf = (lx, lz) => [x + lx * ca - lz * sa, z + lx * sa + lz * ca];
  const shape = style % 4;
  const U_MID = 22;

  if (shape === 0) {
    // L-Shaped Perimeter Block enclosing an open corner courtyard!
    const wingD = d * 0.46;
    const wingW = w * 0.46;
    const [x1, z1] = xf(0, -d * 0.5 + wingD * 0.5);
    bFac.addBox(x1, yBase, z1, w, totalH, wingD, yaw, U_MID, false, false);
    bRoof.addTopCap(x1, yGround + height, z1, w, wingD, yaw, true);
    addRooftopMechanicals(batchPool, x1, yGround + height, z1, w, wingD, yaw, rng, mats);

    const h2 = height * (0.74 + rng() * 0.24);
    const [x2, z2] = xf(-w * 0.5 + wingW * 0.5, wingD * 0.5);
    bFac.addBox(x2, yBase, z2, wingW, h2 + 3.5, d - wingD, yaw, U_MID, false, false);
    bRoof.addTopCap(x2, yGround + h2, z2, wingW, d - wingD, yaw, true);
  } else if (shape === 1) {
    // U-Shaped Courtyard Apartment Complex!
    const barD = d * 0.40;
    const sideW = w * 0.32;
    const [xb, zb] = xf(0, -d * 0.5 + barD * 0.5);
    bFac.addBox(xb, yBase, zb, w, totalH, barD, yaw, U_MID, false, false);
    bRoof.addTopCap(xb, yGround + height, zb, w, barD, yaw, true);
    for (const s of [-1, 1]) {
      const hSide = height * (0.76 + rng() * 0.22);
      const [xs, zs] = xf(s * (w * 0.5 - sideW * 0.5), barD * 0.5);
      bFac.addBox(xs, yBase, zs, sideW, hSide + 3.5, d - barD, yaw, U_MID, false, false);
      bRoof.addTopCap(xs, yGround + hSide, zs, sideW, d - barD, yaw, true);
    }
  } else if (shape === 2) {
    // Stepped Terraced Modern Condo (3 cascading roof decks!)
    const s1 = d * 0.36;
    for (let k = 0; k < 3; k++) {
      const hk = height * (1.0 - k * 0.24);
      const [xk, zk] = xf(0, -d * 0.32 + k * s1 * 0.95);
      bFac.addBox(xk, yBase, zk, w * (1 - k * 0.06), hk + 3.5, s1, yaw, U_MID, false, false);
      bRoof.addTopCap(xk, yGround + hk, zk, w * (1 - k * 0.06), s1, yaw, true);
    }
  } else {
    // Ground-floor retail podium + narrower recessed mid-rise residential slab
    const podH = 7.5;
    bConc.addBox(x, yBase, z, w, podH + 3.5, d, yaw, 14, true, false);
    bFac.addBox(x, yGround + podH, z, w * 0.86, Math.max(10, height - podH), d * 0.80, yaw, U_MID, false, false);
    bRoof.addTopCap(x, yGround + height, z, w * 0.86, d * 0.80, yaw, true);
    addRooftopMechanicals(batchPool, x, yGround + height, z, w * 0.86, d * 0.80, yaw, rng, mats);
  }
}

export function emitSuburbanVilla(batchPool, x, yGround, z, w, d, wallH, yaw, style, rng, mats) {
  const yBase = yGround - 5.5; // deep hillside retaining foundation so ZERO houses float on sloped foothills!
  // Always use real windowed residential brick / plaster / townhouse textures — NEVER blank white boxes!
  const wallPool = [mats.facade018A, mats.facade019A, mats.facade020A, mats.facade018A, mats.facade019A];
  const wallMat = wallPool[style % wallPool.length];
  const roofMat = style % 5 < 3 ? mats.roofTerracotta : mats.roofSlate; // 60% warm clay tile, 40% charcoal slate
  const bWall = batchPool.get(x, z, wallMat);
  const bRoof = batchPool.get(x, z, roofMat);

  bWall.addBox(x, yBase, z, w, wallH + 5.5, d, yaw, 13, false, false);
  const ridgeH = Math.min(w, d) * (0.26 + rng() * 0.12);
  bRoof.addPitchedRoof(x, yGround + wallH, z, w, d, ridgeH, yaw, style % 2 === 0, 4.8);

  // L-shaped side wing or attached garage on 60% of homes for authentic organic neighborhood roofs
  if (style % 5 !== 0) {
    const ca = Math.cos(yaw), sa = Math.sin(yaw);
    const wingW = w * 0.58;
    const wingD = d * 0.66;
    const lx = w * 0.34;
    const lz = d * 0.24;
    const wx = x + lx * ca - lz * sa;
    const wz = z + lx * sa + lz * ca;
    const wh2 = wallH * (style % 3 === 0 ? 0.68 : 0.88);
    bWall.addBox(wx, yBase, wz, wingW, wh2 + 5.5, wingD, yaw + Math.PI / 2, 13, false, false);
    bRoof.addPitchedRoof(wx, yGround + wh2, wz, wingW, wingD, ridgeH * 0.78, yaw + Math.PI / 2, false, 4.8);
  }
}

// =========================================================================
// 5 Hero City Landmarks & 3 Distinct Architectural Bridges
// =========================================================================
export function buildHeroLandmarks(batchPool, terrain, mats) {
  // 1. Modern Elliptical Sports Stadium at LANDMARKS.stadium (tiered blue seats + track + roof trusses + floodlights!)
  {
    const { x, z } = LANDMARKS.stadium;
    const y0 = Math.max(0.1, terrain.sampleHeight(x, z));
    const bConc = batchPool.get(x, z, mats.concrete);
    const bPlaza = batchPool.get(x, z, mats.plaza);
    const bWhite = batchPool.get(x, z, mats.stuccoWarm);
    const bBlue = batchPool.get(x, z, mats.portBlue);
    const bTrack = batchPool.get(x, z, mats.portRed);
    const bPitch = batchPool.get(x, z, mats.stadiumPitch);
    const bSteel = batchPool.get(x, z, mats.steel);
    const segs = 36;
    const rot = 0.22;
    const ca = Math.cos(rot), sa = Math.sin(rot);
    const pt = (rx, rz, a, y) => {
      const lx = Math.cos(a) * rx, lz = Math.sin(a) * rz;
      return [x + lx * ca - lz * sa, y, z + lx * sa + lz * ca];
    };

    // Broad paved cobblestone forecourt plaza surrounding stadium
    bPlaza.addPrism(x, y0 - 2.5, z, 152, 126, 2.8, segs, rot, 14, true);
    // Outer concrete concourse + stepped white architectural bowl + structural facade ribs
    bConc.addPrism(x, y0 - 3, z, 120, 94, 22, segs, rot, 16, false);
    bWhite.addPrism(x, y0 + 19, z, 126, 100, 12, segs, rot, 16, false);

    // Sweeping wavy white tension-membrane roof canopy + sloped blue spectator seating bowl + radial trusses!
    for (let i = 0; i < segs; i++) {
      const a0 = (i / segs) * Math.PI * 2;
      const a1 = ((i + 1) / segs) * Math.PI * 2;
      const w0 = 3.8 * Math.sin(i * 4 * (Math.PI * 2 / segs));
      const w1 = 3.8 * Math.sin((i + 1) * 4 * (Math.PI * 2 / segs));
      // Roof upper canopy
      bWhite.addQuadAuto(
        pt(128, 102, a0, y0 + 31 + w0),
        pt(128, 102, a1, y0 + 31 + w1),
        pt(78, 56, a1, y0 + 34 + w1 * 0.45),
        pt(78, 56, a0, y0 + 34 + w0 * 0.45),
        [0, 1, 0], 0, 0, 1, 1
      );
      // Inner tiered spectator seating bowl sloping down from roof collar to track rim (contrasting stadium blue!)
      const midA = 0.5 * (a0 + a1);
      const inHint = [-Math.cos(midA) * ca + Math.sin(midA) * sa, 0.7, -Math.cos(midA) * sa - Math.sin(midA) * ca];
      bBlue.addQuadAuto(
        pt(114, 88, a0, y0 + 27),
        pt(114, 88, a1, y0 + 27),
        pt(76, 52, a1, y0 + 4.5),
        pt(76, 52, a0, y0 + 4.5),
        inHint, 0, 0, 1, 2
      );
      // Facade ribs & radial steel roof rafters
      if (i % 2 === 0) {
        const pOut = pt(127, 101, a0, y0 + 31 + w0);
        const pIn = pt(79, 57, a0, y0 + 34.4 + w0 * 0.45);
        bSteel.addBeam(pt(124, 98, a0, y0 + 1)[0], y0 + 1, pt(124, 98, a0, y0 + 1)[2], pOut[0], pOut[1], pOut[2], 0.9);
        bSteel.addBeam(pOut[0], pOut[1] + 0.4, pOut[2], pIn[0], pIn[1] + 0.4, pIn[2], 0.55);
      }
    }
    // 4 Towering corner floodlight masts
    for (const aLight of [0.65, 2.49, 3.79, 5.63]) {
      const base = pt(126, 100, aLight, y0 + 22);
      const top = pt(118, 92, aLight, y0 + 58);
      bSteel.addBeam(base[0], base[1], base[2], top[0], top[1], top[2], 1.15);
      bWhite.addBox(top[0], top[1], top[2], 9.5, 4.2, 2.2, rot + aLight + Math.PI / 2, 4, true, true);
    }
    // Red athletic running track oval + lush emerald soccer pitch inside
    bTrack.addPrism(x, y0 + 0.4, z, 75, 51, 0.8, 32, rot, 12, true);
    bPitch.addTopCap(x, y0 + 1.45, z, 104, 68, rot, false, 14);
  }

  // 2. Harborfront Curved Sail-Shell Opera House on Connected East-Bank Peninsula Plaza (ZERO inverted faces!)
  {
    const { x, z } = LANDMARKS.opera;
    const y0 = 0.65;
    const yaw = 0.35;
    const ca = Math.cos(yaw), sa = Math.sin(yaw);
    const xf = (lx, y, lz) => [x + lx * ca - lz * sa, y, z + lx * sa + lz * ca];
    const bPlaza = batchPool.get(x, z, mats.plaza);
    const bConc = batchPool.get(x, z, mats.concrete);
    const bWhite = batchPool.get(x, z, mats.stuccoWarm);
    const bGlass = batchPool.get(x, z, mats.facade005);

    // Broad tiered waterfront granite headland plinth + connecting promenade causeway to East Bank!
    bConc.addBox(x, -8.5, z, 185, 9.2, 130, yaw, 12, false, false);
    bPlaza.addTopCap(x, y0 + 0.05, z, 185, 130, yaw, false, 10);
    // Connecting pedestrian granite headland causeway tying Bennelong-Point Opera cleanly to East Bank shore (+X)
    bConc.addBox(x + 88, -8.0, z - 12, 115, 8.6, 72, 0.12, 12, false, false);
    bPlaza.addTopCap(x + 88, y0 + 0.05, z - 12, 115, 72, 0.12, false, 10);
    // Raised monumental entrance terrace steps
    bConc.addBox(x, y0, z, 148, 3.2, 92, yaw, 10, true, false);

    // 5 Soaring Gleaming-Ivory Vaulted Parabolic Sail Shells (thick 3D outer+inner arches via addQuadAuto!)
    const shells = [
      { ox: -46, oz: -6, w: 30, len: 48, h: 32 },
      { ox: -16, oz: 2, w: 38, len: 62, h: 48 },
      { ox: 18, oz: -4, w: 34, len: 56, h: 42 },
      { ox: 48, oz: 8, w: 28, len: 44, h: 30 },
      { ox: -4, oz: -28, w: 24, len: 38, h: 25 }
    ];
    for (const sh of shells) {
      const yFloor = y0 + 3.2;
      // Reflective teal-blue glass curtain wall hall tucked cleanly INSIDE the soaring white parabolic arch
      bGlass.addBox(
        x + sh.ox * ca - sh.oz * sa,
        yFloor,
        z + sh.ox * sa + sh.oz * ca,
        sh.w * 0.66,
        sh.h * 0.38,
        sh.len * 0.52,
        yaw,
        18,
        false,
        false
      );

      // Build thick double-sided vaulted parabolic shell arch:
      // u runs along arch curve (-1..+1 across width), v runs back->front (0..1 rising toward dramatic pointed sail prow!)
      const nu = 8, nv = 6;
      const thick = 2.4;
      const gridO = [];
      const gridI = [];
      for (let iv = 0; iv <= nv; iv++) {
        const v = iv / nv;
        const rowO = [], rowI = [];
        // Dramatic Sydney-Opera sweeping prow: width tapers, height rises toward v=1!
        const archH = sh.h * (0.48 + 0.62 * Math.sin(v * Math.PI * 0.62));
        const halfW = sh.w * (0.85 - 0.36 * v);
        const lz = sh.oz - sh.len * 0.5 + v * sh.len;
        for (let iu = 0; iu <= nu; iu++) {
          const u = (iu / nu) * 2 - 1; // -1..+1
          const lx = sh.ox + u * halfW;
          const ly = yFloor + archH * (1 - u * u * 0.92);
          rowO.push(xf(lx, ly + thick, lz));
          rowI.push(xf(lx, ly, lz));
        }
        gridO.push(rowO);
        gridI.push(rowI);
      }
      for (let iv = 0; iv < nv; iv++) {
        for (let iu = 0; iu < nu; iu++) {
          const uMid = ((iu + 0.5) / nu) * 2 - 1;
          const outH = [uMid * ca, 0.85, uMid * sa];
          const inH = [-outH[0], -outH[1], -outH[2]];
          // Outer gleaming white ceramic roof surface (guaranteed outward normal!)
          bWhite.addQuadAuto(gridO[iv][iu], gridO[iv][iu + 1], gridO[iv + 1][iu + 1], gridO[iv + 1][iu], outH);
          // Inner vaulted ceiling surface (visible through the open glass prow!)
          bWhite.addQuadAuto(gridI[iv][iu], gridI[iv + 1][iu], gridI[iv + 1][iu + 1], gridI[iv][iu + 1], inH);
        }
      }
      // Close front & back prow arch thickness rims
      for (let iu = 0; iu < nu; iu++) {
        bWhite.addQuadAuto(gridI[nv][iu], gridI[nv][iu + 1], gridO[nv][iu + 1], gridO[nv][iu], [-sa, 0.2, ca]);
        bWhite.addQuadAuto(gridO[0][iu], gridO[0][iu + 1], gridI[0][iu + 1], gridI[0][iu], [sa, 0.2, -ca]);
      }
    }
  }

  // 3. 310m Skyline Observation TV Tower (CN Tower / Pearl / Space Needle landmark!)
  {
    const { x, z } = LANDMARKS.tvTower;
    const y0 = Math.max(0.1, terrain.sampleHeight(x, z));
    const bConc = batchPool.get(x, z, mats.concrete);
    const bGlass = batchPool.get(x, z, mats.facade005);
    const bSteel = batchPool.get(x, z, mats.steel);
    const bPlaza = batchPool.get(x, z, mats.plaza);
    bPlaza.addPrism(x, y0 - 4, z, 44, 44, 5.5, 18, 0, 10, true);
    bConc.addPrism(x, y0, z, 13.5, 13.5, 62, 16, 0, 16, false);
    bConc.addPrism(x, y0 + 62, z, 9.8, 9.8, 82, 16, 0, 16, false);
    bConc.addPrism(x, y0 + 144, z, 7.0, 7.0, 74, 16, 0, 16, false);
    bConc.addPrism(x, y0 + 206, z, 25, 25, 6, 20, 0, 12, true);
    bGlass.addPrism(x, y0 + 212, z, 27, 27, 15, 20, 0, 16, false);
    bConc.addPrism(x, y0 + 227, z, 23, 23, 5, 20, 0, 12, true);
    bGlass.addPrism(x, y0 + 232, z, 11.5, 11.5, 14, 14, 0, 12, true);
    bSteel.addPrism(x, y0 + 246, z, 2.3, 2.3, 44, 8, 0, 8, false);
    bSteel.addBeam(x, y0 + 290, z, x, y0 + 332, z, 0.78);
  }

  // 4. SE Deepwater Shipping Container Terminal (4 Gantry Cranes + Dense Container Yard + 2 Moored Cargo Ships!)
  {
    const bRed = batchPool.get(1190, 1455, mats.portRed);
    const bBlue = batchPool.get(1190, 1455, mats.portBlue);
    const bOrange = batchPool.get(1190, 1455, mats.portOrange);
    const bSteel = batchPool.get(1190, 1455, mats.steel);
    const bConc = batchPool.get(1190, 1455, mats.concrete);
    const bWhite = batchPool.get(1190, 1455, mats.stuccoWarm);
    const bFacInd = batchPool.get(1190, 1455, mats.facade020A);
    const y0 = 0.65;

    // 4 Towering Red/Steel Maritime Gantry Cranes lining the South quay wall (z = 1662)
    for (let i = 0; i < 4; i++) {
      const gx = 990 + i * 122;
      const gz = 1660;
      for (const lx of [-11, 11]) {
        for (const lz of [-9, 9]) {
          bRed.addBox(gx + lx, y0, gz + lz, 2.4, 52, 2.4, 0, 6, true, false);
        }
      }
      bRed.addBox(gx, y0 + 30, gz, 26, 3.6, 22, 0, 6, true, false);
      bWhite.addBox(gx, y0 + 48, gz + 18, 7.2, 4.2, 92, 0, 6, true, false); // high-contrast white/red boom reaching over ships!
      bRed.addBox(gx, y0 + 52.2, gz + 18, 4.0, 2.2, 92, 0, 6, true, false);
      bSteel.addBeam(gx - 9, y0 + 52, gz - 8, gx, y0 + 70, gz - 4, 0.85);
      bSteel.addBeam(gx + 9, y0 + 52, gz - 8, gx, y0 + 70, gz - 4, 0.85);
      bSteel.addBeam(gx, y0 + 70, gz - 4, gx, y0 + 52, gz + 60, 0.55);
      bSteel.addBeam(gx, y0 + 70, gz - 4, gx, y0 + 52, gz - 26, 0.55);
    }

    // Dense Colorful Shipping Container Stacks across the terminal yard!
    const palettes = [bRed, bBlue, bOrange, bSteel];
    let cIdx = 0;
    for (let row = 0; row < 6; row++) {
      for (let col = 0; col < 11; col++) {
        const cx = 955 + col * 42;
        const cz = 1412 + row * 36;
        const stackH = 2 + ((row * 7 + col * 3) % 3);
        for (let s = 0; s < stackH; s++) {
          const b = palettes[(cIdx++) % palettes.length];
          b.addBox(cx, y0 + s * 3.1, cz, 16.5, 2.95, 7.2, 0, 6, true, false);
          const b2 = palettes[(cIdx + 2) % palettes.length];
          b2.addBox(cx + 18.0, y0 + s * 3.1, cz, 16.5, 2.95, 7.2, 0, 6, true, false);
        }
      }
    }

    // 4 Industrial Logistics Warehouses on north side of terminal
    for (let i = 0; i < 4; i++) {
      const wx = 1005 + i * 118;
      const wz = 1300;
      bFacInd.addBox(wx, y0, wz, 98, 16, 62, 0, 16, false, false);
      bConc.addPitchedRoof(wx, y0 + 16, wz, 98, 62, 5.8, 0, false, 10);
    }

    // 2 Moored Ocean Container Cargo Ships berthed right along the south pier (z = 1720)!
    for (const shipX of [1060, 1320]) {
      const shipZ = 1720;
      // Red waterline lower hull + dark navy main hull + angled bow
      bRed.addBox(shipX, WATER_Y - 2.0, shipZ, 200, 4.2, 34, 0, 10, false, false);
      bBlue.addBox(shipX, WATER_Y + 2.2, shipZ, 208, 10.5, 35, 0, 12, true, false);
      // Tall white maritime bridge tower at stern
      bWhite.addBox(shipX - 72, WATER_Y + 12.7, shipZ, 22, 24, 30, 0, 10, true, false);
      bWhite.addBox(shipX - 72, WATER_Y + 34, shipZ, 12, 5, 36, 0, 10, true, false); // bridge wings
      bRed.addBox(shipX - 84, WATER_Y + 24, shipZ, 8, 12, 8, 0, 8, true, false); // red funnel stack
      // Stacked colorful cargo containers filling the deck!
      for (let c = 0; c < 7; c++) {
        for (let r = 0; r < 3; r++) {
          const shH = 3 + ((c + r) % 3);
          for (let k = 0; k < shH; k++) {
            const bm = palettes[(c * 3 + r + k) % palettes.length];
            bm.addBox(shipX - 42 + c * 20, WATER_Y + 12.8 + k * 3.1, shipZ - 10 + r * 10, 17, 2.95, 8.2, 0, 6, true, false);
          }
        }
      }
    }
  }
}

/** Build 3 DISTINCT Architectural Bridges: (1) Grand Red Suspension Bridge, (2) White Cable-Stayed, (3) Steel Arch! */
export function buildThreeDistinctBridges(batchPool, mats) {
  const bridges = [
    { kind: "suspension", z: 760, archH: 18, towerH: 88 },
    { kind: "cable-stayed", z: -120, archH: 13, towerH: 72 },
    { kind: "arch", z: -960, archH: 11, towerH: 46 }
  ];

  for (const br of bridges) {
    const rcx = riverCenterX(br.z);
    const hw = riverHalfWidth(br.z);
    const xStart = rcx - hw - 110;
    const xEnd = rcx + hw + 110;
    const totalLen = xEnd - xStart;
    const segs = 28;
    const segLen = totalLen / segs;
    const deckW = 24;
    const roadW = 19.5;
    const deckY = (t) => 0.35 + Math.sin(t * Math.PI) * br.archH;

    const bConc = batchPool.get(rcx, br.z, mats.concrete);
    const bRoad = batchPool.get(rcx, br.z, mats.highway);
    const bSteel = batchPool.get(rcx, br.z, mats.steel);
    const bRed = batchPool.get(rcx, br.z, mats.portRed);

    // Roadway deck + barriers
    const deckPts = [];
    for (let i = 0; i <= segs; i++) {
      const t = i / segs;
      deckPts.push({ x: lerp(xStart, xEnd, t), y: deckY(t), z: br.z });
    }
    bRoad.addRoadRibbon(deckPts, roadW, 20, 0, 0.25);
    for (let i = 0; i < segs; i++) {
      const tm = (i + 0.5) / segs;
      const xm = lerp(xStart, xEnd, tm);
      const ym = deckY(tm);
      bConc.addBox(xm, ym - 1.6, br.z, segLen + 0.5, 1.8, deckW, 0, 10, true, true);
      bConc.addBox(xm, ym + 0.1, br.z - deckW * 0.5 + 0.7, segLen + 0.3, 1.25, 1.4, 0, 8, true, false);
      bConc.addBox(xm, ym + 0.1, br.z + deckW * 0.5 - 0.7, segLen + 0.3, 1.25, 1.4, 0, 8, true, false);
    }

    if (br.kind === "suspension") {
      // 1. Iconic Golden-Gate-Style Red Twin-Tower Suspension Bridge!
      const t1 = 0.26, t2 = 0.74;
      const x1 = lerp(xStart, xEnd, t1), x2 = lerp(xStart, xEnd, t2);
      const yTop = deckY(t1) + br.towerH;
      for (const tx of [x1, x2]) {
        bConc.addBox(tx, -15, br.z, 13, 15 + WATER_Y + 3.5, deckW + 8, 0, 8, true, false);
        bRed.addBox(tx, WATER_Y + 2, br.z - deckW * 0.5 - 1.2, 4.4, yTop - (WATER_Y + 2), 4.0, 0, 8, true, false);
        bRed.addBox(tx, WATER_Y + 2, br.z + deckW * 0.5 + 1.2, 4.4, yTop - (WATER_Y + 2), 4.0, 0, 8, true, false);
        for (const frac of [0.35, 0.68, 0.96]) {
          bRed.addBox(tx, lerp(deckY(t1), yTop, frac) - 2.2, br.z, 3.6, 3.6, deckW + 4, 0, 8, true, false);
        }
      }
      // Parabolic catenary suspension cables + vertical suspender hangers
      for (const side of [-1, 1]) {
        const zC = br.z + side * (deckW * 0.5 + 0.5);
        const cableY = (t) => {
          if (t < t1) {
            const u = t / t1;
            return lerp(deckY(0) + 1.5, yTop - 1.5, u * u);
          }
          if (t > t2) {
            const u = (1 - t) / (1 - t2);
            return lerp(deckY(1) + 1.5, yTop - 1.5, u * u);
          }
          const u = (t - 0.5) / ((t2 - t1) * 0.5); // -1..+1
          return lerp(deckY(0.5) + 4.5, yTop - 1.5, u * u);
        };
        for (let i = 0; i < segs; i++) {
          const a = i / segs, b = (i + 1) / segs;
          const xa = lerp(xStart, xEnd, a), xb = lerp(xStart, xEnd, b);
          bRed.addBeam(xa, cableY(a), zC, xb, cableY(b), zC, 0.52);
          if (i > 1 && i < segs - 1 && i % 2 === 0) {
            bSteel.addBeam(xa, deckY(a) + 0.8, zC, xa, cableY(a), zC, 0.18);
          }
        }
      }
    } else if (br.kind === "cable-stayed") {
      // 2. Modern White Concrete Cable-Stayed Bridge
      for (const pt of [0.31, 0.69]) {
        const px = lerp(xStart, xEnd, pt);
        const py = deckY(pt);
        const topY = py + br.towerH;
        bConc.addBox(px, -14, br.z, 11, 14 + WATER_Y + 3, deckW + 6, 0, 8, true, false);
        bConc.addBox(px, WATER_Y + 2, br.z - deckW * 0.5 - 0.8, 3.8, topY - (WATER_Y + 2), 3.4, 0, 8, true, false);
        bConc.addBox(px, WATER_Y + 2, br.z + deckW * 0.5 + 0.8, 3.8, topY - (WATER_Y + 2), 3.4, 0, 8, true, false);
        bConc.addBox(px, topY - 4.5, br.z, 3.4, 3.2, deckW + 3, 0, 8, true, false);
        for (let c = 1; c <= 7; c++) {
          const frac = c / 7.4;
          const ay = lerp(py + br.towerH * 0.45, topY - 2, frac);
          const spanOff = frac * totalLen * 0.25;
          for (const dir of [-1, 1]) {
            const dx = clamp(px + dir * spanOff, xStart + 10, xEnd - 10);
            const dy = deckY((dx - xStart) / totalLen) + 0.5;
            for (const side of [-1, 1]) {
              bSteel.addBeam(px, ay, br.z + side * (deckW * 0.5 - 0.3), dx, dy, br.z + side * (deckW * 0.5 - 0.3), 0.22);
            }
          }
        }
      }
    } else {
      // 3. Modern Steel Tied-Arch Highway Bridge
      const a0 = 0.20, a1 = 0.80;
      const archSegs = 16;
      for (const side of [-1, 1]) {
        const zA = br.z + side * (deckW * 0.5 + 0.2);
        for (let i = 0; i < archSegs; i++) {
          const u0 = i / archSegs, u1 = (i + 1) / archSegs;
          const t0 = lerp(a0, a1, u0), t1 = lerp(a0, a1, u1);
          const x0 = lerp(xStart, xEnd, t0), x1 = lerp(xStart, xEnd, t1);
          const y0 = deckY(t0) + Math.sin(u0 * Math.PI) * br.towerH;
          const y1 = deckY(t1) + Math.sin(u1 * Math.PI) * br.towerH;
          bSteel.addBeam(x0, y0, zA, x1, y1, zA, 0.95);
          if (i > 0 && i < archSegs) {
            bSteel.addBeam(x0, deckY(t0) + 0.5, zA, x0, y0, zA, 0.24);
          }
          if (side === -1 && i > 2 && i < archSegs - 2 && i % 2 === 0) {
            bSteel.addBeam(x0, y0, zA, x0, y0, br.z + (deckW * 0.5 + 0.2), 0.45);
          }
        }
      }
      for (const pt of [a0, a1]) {
        const px = lerp(xStart, xEnd, pt);
        bConc.addBox(px, -14, br.z, 9, 14 + deckY(pt) - 1, deckW + 4, 0, 8, true, false);
      }
    }
  }
}
