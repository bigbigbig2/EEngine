/**
 * Single-kernel fused WebGPU Compute Shader (`FusedOprcProceduralBc7Bc5CS`) for
 * OEG-PROC (`oprc-procedural-bc`) 3-plane OpenPBR Virtual Texture synthesis.
 *
 * Synthesizes 1..8 `144x144` (`36x36` blocks) 3-plane OpenPBR tiles (`<= 24` physical pages)
 * in ONE 3D compute dispatch (`0 B` intermediate RGBA8 textures):
 *   - Smooth `19x19` PBR control grid (or `36x36` sub-mip tail blocks with 2x2 luma quadrants)
 *   - Analytic band-pass micro-grit (`gritDiffuse`, `gritNormal`)
 *   - Anisotropic procedural wood fiber + normal derivatives (`woodAmp`)
 *   - Culled `Image-GS` 2D anisotropic Gaussian strokes (`mx, my, invU, su/sv, amp`)
 *   - 1-Byte `SDF-16` `4x4` micro-contour codebook tokens (`O(1)` bitmask + byte lookup)
 *   - Register-resident `BC7 Mode 6` (Plane 0 sRGB+Alpha & Plane 2 Linear ORM) + `Betsy BC5` (Plane 1 NormalXY)
 */

export const OPRC_PROCEDURAL_MAX_BATCH_TILES = 8;
export const OPRC_PROCEDURAL_RING_MAX_CALLS = 32;
/** 8 * 64 B (tiles) + 8 * 16 B (origins) = 640 B -> 768 B (256-byte aligned dynamic uniform stride). */
export const OPRC_PROCEDURAL_CALL_UNIFORM_BYTES = 640;
export const OPRC_PROCEDURAL_CALL_UNIFORM_STRIDE = 768;
export const OPRC_PROCEDURAL_RING_PARAMS_BYTES =
  OPRC_PROCEDURAL_RING_MAX_CALLS * OPRC_PROCEDURAL_CALL_UNIFORM_STRIDE; // 24 KiB
export const OPRC_PROCEDURAL_RING_INPUT_BYTES = 768 * 1024; // 768 KiB storage input ring (fits 48 tail tiles or 260 regular tiles)
export const OPRC_PROCEDURAL_RING_OUTPUT_BYTES = 2688 * 1024; // 2.625 MiB storage BC output ring (fits 32 triples = 96 physical BC pages)
export const OPRC_PROCEDURAL_RING_TOTAL_BYTES =
  OPRC_PROCEDURAL_RING_PARAMS_BYTES +
  OPRC_PROCEDURAL_RING_INPUT_BYTES +
  OPRC_PROCEDURAL_RING_OUTPUT_BYTES;

export function fusedOprcProceduralBcWgsl(): string {
  return /* wgsl */ `
struct OprcTileDispatchParams {
  // u0: .x = blocksX (36), .y = blocksY (36), .z = rowStrideVec4 (48), .w = flags (bit0=isTail, bit1=hasAlpha, bit2=hasWood, bit3=hasSdf)
  u0: vec4<u32>,
  // u1: .x = baseWordOff, .y = splatWordOff, .z = splatCount, .w = sdfWordOff
  u1: vec4<u32>,
  // u2: .x = p0Vec4Off, .y = p1Vec4Off, .z = p2Vec4Off, .w = mipAndSeed
  u2: vec4<u32>,
  // f0: .x = gritDiffuse, .y = gritNormal, .z = woodAmp, .w = normalGain
  f0: vec4<f32>,
};

struct OprcBatchParams {
  tiles: array<OprcTileDispatchParams, ${OPRC_PROCEDURAL_MAX_BATCH_TILES}>,
  tileOrigins: array<vec4<i32>, ${OPRC_PROCEDURAL_MAX_BATCH_TILES}>,
};

@group(0) @binding(0) var<uniform> oprc_batch: OprcBatchParams;
@group(0) @binding(1) var<storage, read> oprc_in: array<u32>;
@group(0) @binding(2) var<storage, read_write> oprc_out: array<vec4<u32>>;

fn oprc_srgb_to_linear1(c: f32) -> f32 {
  let x = clamp(c, 0.0, 1.0);
  if (x <= 0.04045) {
    return x * (1.0 / 12.92);
  }
  return pow((x + 0.055) * (1.0 / 1.055), 2.4);
}

fn oprc_linear_to_srgb1(c: f32) -> f32 {
  let x = clamp(c, 0.0, 1.0);
  if (x <= 0.0031308) {
    return x * 12.92;
  }
  return 1.055 * pow(x, 1.0 / 2.4) - 0.055;
}

fn oprc_linear_to_srgb3(rgb: vec3<f32>) -> vec3<f32> {
  return vec3<f32>(
    oprc_linear_to_srgb1(rgb.x),
    oprc_linear_to_srgb1(rgb.y),
    oprc_linear_to_srgb1(rgb.z)
  );
}

fn oprc_pcg_hash(x: i32, y: i32, seed: u32) -> f32 {
  var h = (u32(x) * 0x1f123bb5u) ^ (u32(y) * 0x05491333u) ^ (seed * 0x9e3779b9u);
  h = h ^ (h >> 15u);
  h = h * 0x2c1b3c6du;
  h = h ^ (h >> 12u);
  h = h * 0x297a2d39u;
  h = h ^ (h >> 15u);
  return f32(h & 0x00ffffffu) * (1.0 / 16777215.0) * 2.0 - 1.0;
}

fn oprc_bandpass_grit(wx: i32, wy: i32, seed: u32) -> f32 {
  let c = oprc_pcg_hash(wx, wy, seed);
  let blur = 0.25 * (
    oprc_pcg_hash(wx - 1, wy, seed) +
    oprc_pcg_hash(wx + 1, wy, seed) +
    oprc_pcg_hash(wx, wy - 1, seed) +
    oprc_pcg_hash(wx, wy + 1, seed)
  );
  return (c - blur) * 1.15;
}

fn oprc_value_noise(x: f32, y: f32, seed: u32) -> f32 {
  let ix = i32(floor(x));
  let iy = i32(floor(y));
  let fx = x - floor(x);
  let fy = y - floor(y);
  let ux = fx * fx * (3.0 - 2.0 * fx);
  let uy = fy * fy * (3.0 - 2.0 * fy);
  let a = oprc_pcg_hash(ix, iy, seed);
  let b = oprc_pcg_hash(ix + 1, iy, seed);
  let c = oprc_pcg_hash(ix, iy + 1, seed);
  let d = oprc_pcg_hash(ix + 1, iy + 1, seed);
  return mix(mix(a, b, ux), mix(c, d, ux), uy);
}

fn oprc_wood_fiber(wx: f32, wy: f32, mode: u32, seed: u32) -> vec3<f32> {
  let uCoord = select(wx * 0.65, wx * 0.045, mode == 1u);
  let vCoord = select(wy * 0.045, wy * 0.65, mode == 1u);
  let f0 = oprc_value_noise(uCoord, vCoord, seed ^ 303u) * 0.72 +
           oprc_value_noise(uCoord * 2.3, vCoord * 2.3, seed ^ 911u) * 0.28;
  let eps = 0.75;
  let fX = oprc_value_noise(select((wx + eps) * 0.65, (wx + eps) * 0.045, mode == 1u), vCoord, seed ^ 303u) * 0.72 +
           oprc_value_noise(select((wx + eps) * 0.65, (wx + eps) * 0.045, mode == 1u) * 2.3, vCoord * 2.3, seed ^ 911u) * 0.28;
  let fY = oprc_value_noise(uCoord, select((wy + eps) * 0.045, (wy + eps) * 0.65, mode == 1u), seed ^ 303u) * 0.72 +
           oprc_value_noise(uCoord * 2.3, select((wy + eps) * 0.045, (wy + eps) * 0.65, mode == 1u) * 2.3, seed ^ 911u) * 0.28;
  return vec3<f32>(f0, (fX - f0) / eps, (fY - f0) / eps);
}

struct DecodedNode8 {
  albedoLin: vec3<f32>,
  aux: f32,
  nx: f32,
  ny: f32,
  rough: f32,
  metal: f32,
};

fn oprc_unpack_node(w0: u32, w1: u32) -> DecodedNode8 {
  let sr = f32(w0 & 255u) * (1.0 / 255.0);
  let sg = f32((w0 >> 8u) & 255u) * (1.0 / 255.0);
  let sb = f32((w0 >> 16u) & 255u) * (1.0 / 255.0);
  let aux = f32((w0 >> 24u) & 255u) * (1.0 / 255.0);
  let nx = f32(w1 & 255u) * (2.0 / 255.0) - 1.0;
  let ny = f32((w1 >> 8u) & 255u) * (2.0 / 255.0) - 1.0;
  let rough = f32((w1 >> 16u) & 255u) * (1.0 / 255.0);
  let metal = f32((w1 >> 24u) & 255u) * (1.0 / 255.0);
  return DecodedNode8(
    vec3<f32>(oprc_srgb_to_linear1(sr), oprc_srgb_to_linear1(sg), oprc_srgb_to_linear1(sb)),
    aux,
    nx,
    ny,
    rough,
    metal
  );
}

fn oprc_sample_grid19(baseOff: u32, tx: u32, ty: u32) -> DecodedNode8 {
  let fx = f32(tx) * 0.125;
  let fy = f32(ty) * 0.125;
  let gx0 = min(u32(floor(fx)), 17u);
  let gy0 = min(u32(floor(fy)), 17u);
  let gx1 = gx0 + 1u;
  let gy1 = gy0 + 1u;
  let wx = clamp(fx - f32(gx0), 0.0, 1.0);
  let wy = clamp(fy - f32(gy0), 0.0, 1.0);

  let i00 = baseOff + (gy0 * 19u + gx0) * 2u;
  let i10 = baseOff + (gy0 * 19u + gx1) * 2u;
  let i01 = baseOff + (gy1 * 19u + gx0) * 2u;
  let i11 = baseOff + (gy1 * 19u + gx1) * 2u;

  let n00 = oprc_unpack_node(oprc_in[i00], oprc_in[i00 + 1u]);
  let n10 = oprc_unpack_node(oprc_in[i10], oprc_in[i10 + 1u]);
  let n01 = oprc_unpack_node(oprc_in[i01], oprc_in[i01 + 1u]);
  let n11 = oprc_unpack_node(oprc_in[i11], oprc_in[i11 + 1u]);

  return DecodedNode8(
    mix(mix(n00.albedoLin, n10.albedoLin, wx), mix(n01.albedoLin, n11.albedoLin, wx), wy),
    mix(mix(n00.aux, n10.aux, wx), mix(n01.aux, n11.aux, wx), wy),
    mix(mix(n00.nx, n10.nx, wx), mix(n01.nx, n11.nx, wx), wy),
    mix(mix(n00.ny, n10.ny, wx), mix(n01.ny, n11.ny, wx), wy),
    mix(mix(n00.rough, n10.rough, wx), mix(n01.rough, n11.rough, wx), wy),
    mix(mix(n00.metal, n10.metal, wx), mix(n01.metal, n11.metal, wx), wy)
  );
}

fn oprc_unpack_i8(word: u32, lane: u32) -> f32 {
  let shift = (lane & 3u) * 8u;
  let raw = i32((word << (24u - shift))) >> 24;
  return f32(raw);
}

fn oprc_encode_bc7_mode6_rgba(texels: array<vec4<f32>, 16>) -> vec4<u32> {
  var cMin = vec4<f32>(1.0);
  var cMax = vec4<f32>(0.0);
  for (var i = 0u; i < 16u; i = i + 1u) {
    cMin = min(cMin, texels[i]);
    cMax = max(cMax, texels[i]);
  }
  let diag = cMax - cMin;
  let dLen2 = max(dot(diag, diag), 1e-6);

  var e0 = vec4<u32>(clamp(round(cMin * 255.0), vec4<f32>(0.0), vec4<f32>(255.0)));
  var e1 = vec4<u32>(clamp(round(cMax * 255.0), vec4<f32>(0.0), vec4<f32>(255.0)));
  var pb0 = select(0u, 1u, ((e0.x & 1u) + (e0.y & 1u) + (e0.z & 1u) + (e0.w & 1u)) >= 2u);
  var pb1 = select(0u, 1u, ((e1.x & 1u) + (e1.y & 1u) + (e1.z & 1u) + (e1.w & 1u)) >= 2u);
  var q0 = e0 >> vec4<u32>(1u);
  var q1 = e1 >> vec4<u32>(1u);

  var idx: array<u32, 16>;
  for (var i = 0u; i < 16u; i = i + 1u) {
    let t = clamp(dot(texels[i] - cMin, diag) / dLen2, 0.0, 1.0);
    idx[i] = u32(clamp(round(t * 15.0), 0.0, 15.0));
  }
  if (idx[0] >= 8u) {
    let tq = q0; q0 = q1; q1 = tq;
    let tp = pb0; pb0 = pb1; pb1 = tp;
    for (var i = 0u; i < 16u; i = i + 1u) {
      idx[i] = 15u - idx[i];
    }
  }

  let w0 = 64u | (q0.x << 7u) | (q1.x << 14u) | (q0.y << 21u) | ((q1.y & 15u) << 28u);
  let w1 = (q1.y >> 4u) | (q0.z << 3u) | (q1.z << 10u) | (q0.w << 17u) | (q1.w << 24u) | (pb0 << 31u);
  var w2 = pb1 | ((idx[0] & 7u) << 1u);
  for (var i = 1u; i < 8u; i = i + 1u) {
    w2 = w2 | ((idx[i] & 15u) << (4u * i));
  }
  var w3 = 0u;
  for (var i = 0u; i < 8u; i = i + 1u) {
    w3 = w3 | ((idx[8u + i] & 15u) << (4u * i));
  }
  return vec4<u32>(w0, w1, w2, w3);
}

fn oprc_encode_bc4_unorm(vals: array<f32, 16>) -> vec2<u32> {
  var vMin = 1.0;
  var vMax = 0.0;
  for (var i = 0u; i < 16u; i = i + 1u) {
    vMin = min(vMin, vals[i]);
    vMax = max(vMax, vals[i]);
  }
  let e0 = u32(clamp(round(vMax * 255.0), 0.0, 255.0));
  let e1 = u32(clamp(round(vMin * 255.0), 0.0, 255.0));
  if (e0 <= e1) {
    return vec2<u32>(e0 | (e0 << 8u), 0u);
  }
  let span = max(vMax - vMin, 1e-6);
  var lo = e0 | (e1 << 8u);
  var hi = 0u;
  for (var i = 0u; i < 16u; i = i + 1u) {
    let s = u32(clamp(round((vals[i] - vMin) / span * 7.0), 0.0, 7.0));
    let code = select(8u - s, select(1u, 0u, s == 7u), s == 0u || s == 7u);
    let bitPos = 16u + i * 3u;
    if (bitPos < 32u) {
      lo = lo | (code << bitPos);
      if (bitPos + 3u > 32u) {
        hi = hi | (code >> (32u - bitPos));
      }
    } else {
      hi = hi | (code << (bitPos - 32u));
    }
  }
  return vec2<u32>(lo, hi);
}

@compute @workgroup_size(8, 8, 1)
fn FusedOprcProceduralBc7Bc5CS(@builtin(global_invocation_id) gid: vec3<u32>) {
  let slot = gid.z;
  if (slot >= ${OPRC_PROCEDURAL_MAX_BATCH_TILES}u) {
    return;
  }
  let p = oprc_batch.tiles[slot];
  let blocksX = p.u0.x;
  let blocksY = p.u0.y;
  let bx = gid.x;
  let by = gid.y;
  if (bx >= blocksX || by >= blocksY) {
    return;
  }

  let rowStrideVec4 = p.u0.z;
  let flags = p.u0.w;
  let isTail = (flags & 1u) != 0u;
  let hasAlpha = (flags & 2u) != 0u;
  let hasWood = (flags & 4u) != 0u;
  let hasSdf = (flags & 8u) != 0u;

  let baseOff = p.u1.x;
  let splatOff = p.u1.y;
  let splatCount = p.u1.z;
  let sdfOff = p.u1.w;

  let seed = p.u2.w >> 8u;
  let gritD = p.f0.x;
  let gritN = p.f0.y;
  let woodAmp = p.f0.z;
  let nGain = p.f0.w;
  let origin = oprc_batch.tileOrigins[slot];

  let bIdx = by * 36u + bx;
  var sdfActive = false;
  var sdfAtom = 0u;
  var sdfAmp = 0.0;
  if (hasSdf && !isTail) {
    let maskWord = oprc_in[sdfOff + 68u + (bIdx >> 5u)];
    sdfActive = ((maskWord >> (bIdx & 31u)) & 1u) != 0u;
    if (sdfActive) {
      let tokWord = oprc_in[sdfOff + 68u + 41u + (bIdx >> 2u)];
      let tok = (tokWord >> ((bIdx & 3u) * 8u)) & 255u;
      sdfAtom = (tok >> 4u) & 15u;
      let signBit = (tok >> 3u) & 1u;
      let lvIdx = tok & 7u;
      let lvPair = unpack2x16float(oprc_in[sdfOff + 64u + (lvIdx >> 1u)]);
      let lvMag = select(lvPair.x, lvPair.y, (lvIdx & 1u) != 0u);
      sdfAmp = select(lvMag, -lvMag, signBit != 0u);
    }
  }

  var p0Patch: array<vec4<f32>, 16>;
  var p2Patch: array<vec4<f32>, 16>;
  var nxPatch: array<f32, 16>;
  var nyPatch: array<f32, 16>;

  var tailBase = DecodedNode8(vec3<f32>(0.5), 1.0, 0.0, 0.0, 0.5, 0.0);
  var tailQuadWord = 0u;
  if (isTail) {
    let tIdx = baseOff + bIdx * 3u;
    tailBase = oprc_unpack_node(oprc_in[tIdx], oprc_in[tIdx + 1u]);
    tailQuadWord = oprc_in[tIdx + 2u];
  }

  for (var dy = 0u; dy < 4u; dy = dy + 1u) {
    for (var dx = 0u; dx < 4u; dx = dx + 1u) {
      let k = dy * 4u + dx;
      let tx = bx * 4u + dx;
      let ty = by * 4u + dy;

      var node: DecodedNode8;
      if (isTail) {
        node = tailBase;
        let qLane = ((dy >> 1u) * 2u) + (dx >> 1u);
        let dSrgb = oprc_unpack_i8(tailQuadWord, qLane) * (1.0 / 255.0);
        let baseSrgb = oprc_linear_to_srgb3(node.albedoLin);
        let modSrgb = clamp(baseSrgb + vec3<f32>(dSrgb), vec3<f32>(0.0), vec3<f32>(1.0));
        node.albedoLin = vec3<f32>(
          oprc_srgb_to_linear1(modSrgb.x),
          oprc_srgb_to_linear1(modSrgb.y),
          oprc_srgb_to_linear1(modSrgb.z)
        );
      } else {
        node = oprc_sample_grid19(baseOff, tx, ty);
      }

      var alb = node.albedoLin;
      var nx = node.nx;
      var ny = node.ny;
      var alpha = select(1.0, clamp(node.aux, 0.0, 1.0), hasAlpha);

      let wx = origin.x + i32(tx);
      let wy = origin.y + i32(ty);

      var woodMode = 0u;
      if (hasWood && !isTail && woodAmp > 1e-4) {
        if (node.aux >= 0.52) {
          woodMode = 2u;
        } else if (node.aux >= 0.18) {
          woodMode = 1u;
        }
        if (woodMode > 0u) {
          let wf = oprc_wood_fiber(f32(wx), f32(wy), woodMode, seed);
          alb = clamp(alb + vec3<f32>(wf.x * woodAmp * 0.92), vec3<f32>(0.0), vec3<f32>(1.0));
          nx = nx - wf.y * woodAmp * 1.45;
          ny = ny - wf.z * woodAmp * 1.45;
        }
      }

      if (!isTail && woodMode == 0u) {
        var vecDelta = 0.0;
        let pxf = f32(tx);
        let pyf = f32(ty);
        for (var s = 0u; s < splatCount; s = s + 1u) {
          let sAt = splatOff + s * 3u;
          let mxy = unpack2x16float(oprc_in[sAt]);
          let invU = unpack2x16float(oprc_in[sAt + 1u]);
          let svAmp = unpack2x16float(oprc_in[sAt + 2u]);
          let ddx = pxf - mxy.x;
          let ddy = pyf - mxy.y;
          let u = ddx * invU.x + ddy * invU.y;
          let v = (-ddx * invU.y + ddy * invU.x) * svAmp.x;
          let r2 = u * u + v * v;
          if (r2 < 12.5) {
            vecDelta = vecDelta + svAmp.y * exp(-0.5 * r2);
          }
        }
        if (sdfActive) {
          let atomWord = oprc_in[sdfOff + sdfAtom * 4u + dy];
          let atomVal = oprc_unpack_i8(atomWord, dx) * (1.0 / 127.0);
          vecDelta = vecDelta + sdfAmp * atomVal;
        }
        if (vecDelta != 0.0) {
          let curSrgb = oprc_linear_to_srgb3(alb);
          let modSrgb = clamp(curSrgb + vec3<f32>(vecDelta), vec3<f32>(0.0), vec3<f32>(1.0));
          alb = vec3<f32>(
            oprc_srgb_to_linear1(modSrgb.x),
            oprc_srgb_to_linear1(modSrgb.y),
            oprc_srgb_to_linear1(modSrgb.z)
          );
        }
      }

      if (!isTail && (gritD > 1e-5 || gritN > 1e-5)) {
        let g0 = oprc_bandpass_grit(wx, wy, seed);
        if (!sdfActive && gritD > 1e-5) {
          let curSrgb = oprc_linear_to_srgb3(alb);
          let modSrgb = clamp(curSrgb + vec3<f32>(g0 * gritD * 0.85), vec3<f32>(0.0), vec3<f32>(1.0));
          alb = vec3<f32>(
            oprc_srgb_to_linear1(modSrgb.x),
            oprc_srgb_to_linear1(modSrgb.y),
            oprc_srgb_to_linear1(modSrgb.z)
          );
        }
        if (gritN > 1e-5) {
          let g1 = oprc_bandpass_grit(wx + 19, wy + 7, seed ^ 0x55aau);
          nx = nx + g0 * gritN;
          ny = ny + g1 * gritN;
        }
      }

      nx = clamp(nx * nGain, -0.96, 0.96);
      ny = clamp(ny * nGain, -0.96, 0.96);

      p0Patch[k] = vec4<f32>(oprc_linear_to_srgb3(alb), alpha);
      nxPatch[k] = clamp(nx * 0.5 + 0.5, 0.0, 1.0);
      nyPatch[k] = clamp(ny * 0.5 + 0.5, 0.0, 1.0);
      p2Patch[k] = vec4<f32>(1.0, clamp(node.rough, 0.04, 1.0), clamp(node.metal, 0.0, 1.0), 1.0);
    }
  }

  let outOff = by * rowStrideVec4 + bx;
  oprc_out[p.u2.x + outOff] = oprc_encode_bc7_mode6_rgba(p0Patch);
  let bc4X = oprc_encode_bc4_unorm(nxPatch);
  let bc4Y = oprc_encode_bc4_unorm(nyPatch);
  oprc_out[p.u2.y + outOff] = vec4<u32>(bc4X.x, bc4X.y, bc4Y.x, bc4Y.y);
  oprc_out[p.u2.z + outOff] = oprc_encode_bc7_mode6_rgba(p2Patch);
}
`;
}
