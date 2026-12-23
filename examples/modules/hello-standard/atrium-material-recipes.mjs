// Single source of truth for Atelier Lumière (hello-standard) offline-baked PBR material recipes.
// Shared between the offline authoring cooker (`examples/tools/cook-hello-standard.mjs`) and the
// runtime release loader / authoring helper (`examples/modules/hello-standard/procedural-assets.ts`).

export const ATRIUM_RELEASE_DEFAULT_ROUTE = "/modules/hello-standard/assets/cooked/release.json";
export const ATRIUM_BAKE_SIZE = 512;

export const ATRIUM_GPU_RECIPES = Object.freeze([
  Object.freeze({
    id: "honed-basalt-gpu",
    kind: "alpine_basalt",
    size: ATRIUM_BAKE_SIZE,
    tileMeters: [3.2, 3.2],
    bumpMeters: 0.008,
    seed: 512,
    wear: 0.22,
    tint: [0.062, 0.065, 0.072],
    aux: 0.0
  })
]);

export const ATRIUM_BESPOKE_SPECS = Object.freeze([
  Object.freeze({
    id: "arch-concrete",
    kind: 0,
    seed: 101,
    flags: 0,
    baseRgb: [0.65, 0.63, 0.60],
    normalStrength: 2.2,
    rough: [0.74, 0.84],
    labels: ["arch-concrete:albedo", "arch-concrete:normal", "arch-concrete:orm"],
    keys: ["ac-a-v3", "ac-n-v3", "ac-orm-v4"]
  }),
  Object.freeze({
    id: "vals-floor",
    kind: 1,
    seed: 202,
    flags: 1,
    baseRgb: [0.52, 0.495, 0.455],
    normalStrength: 2.6,
    rough: [0.36, 0.54],
    labels: ["vals-floor:albedo", "vals-floor:normal", "vals-floor:orm"],
    keys: ["vals-floor-a-v3", "vals-floor-n-v3", "vals-floor-orm-v3"]
  }),
  Object.freeze({
    id: "limestone-pier",
    kind: 1,
    seed: 303,
    flags: 0,
    baseRgb: [0.64, 0.615, 0.565],
    normalStrength: 1.4,
    rough: [0.56, 0.72],
    labels: ["limestone-pier:albedo", "limestone-pier:normal", "limestone-pier:orm"],
    keys: ["limestone-pier-a-v3", "limestone-pier-n-v3", "limestone-pier-orm-v3"]
  }),
  Object.freeze({
    id: "smoked-walnut",
    kind: 2,
    seed: 404,
    flags: 0,
    baseRgb: [0.15, 0.09, 0.05],
    normalStrength: 1.85,
    rough: [0.40, 0.56],
    labels: ["smoked-walnut:albedo", "smoked-walnut:normal", "smoked-walnut:orm"],
    keys: ["sw-a-v3", "sw-n-v3", "sw-orm-v3"]
  }),
  Object.freeze({
    id: "warm-clay-plaster",
    kind: 3,
    seed: 505,
    flags: 0,
    baseRgb: [0.43, 0.22, 0.145],
    normalStrength: 1.05,
    rough: [0.76, 0.90],
    labels: ["warm-clay-plaster:albedo", "warm-clay-plaster:normal", "warm-clay-plaster:orm"],
    keys: ["wcp-a-v3", "wcp-n-v3", "wcp-orm-v3"]
  })
]);

/** Ordered MaterialProduct slots (0..5) inside the hello-standard offline AssetRelease. */
export const ATRIUM_TEXTURED_MATERIAL_SPECS = Object.freeze([
  Object.freeze({
    slot: 0,
    field: "archConcrete",
    sourceId: "arch-concrete",
    name: "Board-Formed Architectural Concrete",
    normalScale: 0.28,
    roughnessFactor: 0.96,
    metallicFactor: 0.0,
    occlusionStrength: 0.54,
    uvScale: [0.28, 0.28],
    diffuseRoughness: 0.38,
    clearcoatFactor: 0.0,
    clearcoatRoughnessFactor: 0.0
  }),
  Object.freeze({
    slot: 1,
    field: "valsStoneFloor",
    sourceId: "vals-floor",
    name: "Honed Vals Quartzite Ashlar Paving",
    normalScale: 0.46,
    roughnessFactor: 0.92,
    metallicFactor: 0.0,
    occlusionStrength: 0.65,
    uvScale: [0.32, 0.32],
    diffuseRoughness: 0.25,
    clearcoatFactor: 0.0,
    clearcoatRoughnessFactor: 0.0
  }),
  Object.freeze({
    slot: 2,
    field: "flutedLimestone",
    sourceId: "limestone-pier",
    name: "Honed Warm Architectural Limestone",
    normalScale: 0.32,
    roughnessFactor: 0.90,
    metallicFactor: 0.0,
    occlusionStrength: 0.55,
    uvScale: [0.38, 0.38],
    diffuseRoughness: 0.30,
    clearcoatFactor: 0.0,
    clearcoatRoughnessFactor: 0.0
  }),
  Object.freeze({
    slot: 3,
    field: "darkBasalt",
    sourceId: "honed-basalt-gpu",
    name: "Honed Dark Basalt Slate",
    normalScale: 0.26,
    roughnessFactor: 0.44,
    metallicFactor: 0.0,
    occlusionStrength: 0.52,
    uvScale: [1 / 3.2, 1 / 3.2],
    diffuseRoughness: 0.0,
    clearcoatFactor: 0.22,
    clearcoatRoughnessFactor: 0.22
  }),
  Object.freeze({
    slot: 4,
    field: "smokedWalnut",
    sourceId: "smoked-walnut",
    name: "Oiled Smoked Architectural Walnut",
    normalScale: 0.42,
    roughnessFactor: 0.92,
    metallicFactor: 0.0,
    occlusionStrength: 0.58,
    uvScale: [0.65, 0.45],
    diffuseRoughness: 0.28,
    clearcoatFactor: 0.0,
    clearcoatRoughnessFactor: 0.0
  }),
  Object.freeze({
    slot: 5,
    field: "warmClayAccent",
    sourceId: "warm-clay-plaster",
    name: "Muted Sienna Architectural Lime Plaster",
    normalScale: 0.30,
    roughnessFactor: 0.92,
    metallicFactor: 0.0,
    occlusionStrength: 0.45,
    uvScale: [0.42, 0.42],
    diffuseRoughness: 0.48,
    clearcoatFactor: 0.0,
    clearcoatRoughnessFactor: 0.0
  })
]);

export const ATRIUM_GPU_EVAL_WGSL = /* wgsl */ `
struct Params {
  size: u32,
  kind: u32,
  seed: u32,
  flags: u32,
  base_rgb: vec4f,   // xyz = baseRgb, w = normalStrength
  rough_rng: vec4f,  // x = rMin, y = rMax
}

@group(0) @binding(0) var<uniform> p: Params;
@group(0) @binding(1) var<storage, read_write> out_albedo: array<u32>;
@group(0) @binding(2) var<storage, read_write> out_orm: array<u32>;
@group(0) @binding(3) var<storage, read_write> out_height: array<f32>;

fn clamp01(v: f32) -> f32 { return clamp(v, 0.0, 1.0); }

fn lin_to_srgb_u8(lin: f32) -> u32 {
  let c = clamp01(lin);
  let s = select(1.055 * pow(c, 1.0 / 2.4) - 0.055, c * 12.92, c <= 0.0031308);
  return u32(clamp(round(s * 255.0), 0.0, 255.0));
}

fn pack_rgba8(r: u32, g: u32, b: u32, a: u32) -> u32 {
  return (r & 255u) | ((g & 255u) << 8u) | ((b & 255u) << 16u) | ((a & 255u) << 24u);
}

fn hash2_periodic(ix: i32, iy: i32, px: i32, py: i32, seed: i32) -> f32 {
  let x = u32(((ix % px) + px) % px);
  let y = u32(((iy % py) + py) % py);
  var h = x * 374761393u + y * 668265263u + u32(seed) * 1442695041u;
  h = (h ^ (h >> 13u)) * 1274126177u;
  return f32(h ^ (h >> 16u)) * (1.0 / 4294967296.0);
}

fn tile_noise2(u: f32, v: f32, px: i32, py: i32, seed: i32) -> f32 {
  let fx = u * f32(px);
  let fy = v * f32(py);
  let ix = i32(floor(fx));
  let iy = i32(floor(fy));
  let tx = fx - f32(ix);
  let ty = fy - f32(iy);
  let sx = tx * tx * (3.0 - 2.0 * tx);
  let sy = ty * ty * (3.0 - 2.0 * ty);
  let a = hash2_periodic(ix, iy, px, py, seed);
  let b = hash2_periodic(ix + 1, iy, px, py, seed);
  let c = hash2_periodic(ix, iy + 1, px, py, seed);
  let d = hash2_periodic(ix + 1, iy + 1, px, py, seed);
  return a + (b - a) * sx + (c - a) * sy + (a - b - c + d) * sx * sy;
}

fn tile_fbm2(u: f32, v: f32, px: i32, py: i32, octaves: i32, seed: i32) -> f32 {
  var sum = 0.0;
  var amp = 0.5;
  var norm = 0.0;
  var fx = px;
  var fy = py;
  for (var o = 0; o < octaves; o++) {
    sum += tile_noise2(u, v, fx, fy, seed + o * 97) * amp;
    norm += amp;
    amp *= 0.5;
    fx = fx << 1u;
    fy = fy << 1u;
  }
  return sum / norm;
}

@compute @workgroup_size(8, 8, 1)
fn main(@builtin(global_invocation_id) gid: vec3u) {
  if (gid.x >= p.size || gid.y >= p.size) { return; }
  let inv = 1.0 / f32(p.size);
  let u = f32(gid.x) * inv;
  let v = f32(gid.y) * inv;
  let idx = gid.y * p.size + gid.x;
  let seed = i32(p.seed);

  var rgb = vec3f(0.5);
  var h = 0.5;
  var ao = 1.0;
  var rough = 0.8;

  if (p.kind == 0u) {
    // Board-formed architectural concrete
    let px = i32(floor(u * 2.0));
    let py = i32(floor(v * 4.0));
    let lu = fract(u * 2.0);
    let lv = fract(v * 4.0);
    let panel_var = hash2_periodic(px, py, 2, 4, seed + 13);
    let macro_n = tile_fbm2(u, v, 4, 4, 4, seed + 31);
    let streak = tile_fbm2(u, v, 4, 18, 3, seed + 59);
    let micro = tile_noise2(u, v, 64, 64, seed + 83);
    var tone = (0.96 + panel_var * 0.08) * (0.95 + macro_n * 0.10) * (0.98 + streak * 0.04) + (micro - 0.5) * 0.018;
    h = 0.62 + (macro_n - 0.5) * 0.08 + (streak - 0.5) * 0.04 + (micro - 0.5) * 0.025;
    ao = 0.96 + macro_n * 0.04;
    rough = 0.74 + (1.0 - macro_n) * 0.10 + (panel_var - 0.5) * 0.04;
    let seam = min(min(lu, 1.0 - lu) * 2.0, min(lv, 1.0 - lv));
    if (seam < 0.018) {
      let t = seam / 0.018;
      let groove = 1.0 - t * t * (3.0 - 2.0 * t);
      h -= groove * 0.35;
      tone *= 1.0 - groove * 0.22;
      ao *= 1.0 - groove * 0.35;
      rough = min(0.95, rough + groove * 0.2);
    }
    let tx = min(abs(lu - 0.25), abs(lu - 0.75)) * 2.0;
    let ty = abs(lv - 0.5);
    let hole_r = length(vec2f(tx, ty));
    if (hole_r < 0.042) {
      let t = hole_r / 0.042;
      let cone = 1.0 - t * t;
      h -= cone * 0.48;
      tone *= 1.0 - cone * 0.38;
      ao *= 1.0 - cone * 0.55;
      rough = min(0.95, rough + cone * 0.22);
    }
    rgb = p.base_rgb.xyz * tone;
  } else if (p.kind == 1u) {
    // Vals quartzite / honed limestone slabs
    let warp = (tile_fbm2(u, v, 4, 4, 3, seed + 17) - 0.5) * 0.06;
    let vein = tile_fbm2(u, v + warp, 4, 28, 4, seed + 41);
    let fine = tile_fbm2(u, v, 28, 28, 3, seed + 73);
    var tone = 0.90 + vein * 0.18 + (fine - 0.5) * 0.05;
    h = 0.65 + (vein - 0.5) * 0.12 + (fine - 0.5) * 0.06;
    ao = 0.95 + vein * 0.05;
    rough = p.rough_rng.x + (1.0 - vein) * (p.rough_rng.y - p.rough_rng.x) + (fine - 0.5) * 0.05;
    if (p.flags != 0u) {
      let row_id = i32(floor(v * 4.0));
      let u_off = f32(row_id & 1) * 0.5;
      let lu = fract(u * 2.0 + u_off);
      let lv = fract(v * 4.0);
      let col_id = i32(floor(u * 2.0 + u_off)) % 2;
      let slab_rand = hash2_periodic(col_id, row_id, 2, 4, seed + 113);
      tone *= 0.92 + slab_rand * 0.16;
      rough += (slab_rand - 0.5) * 0.08;
      let edge = min(min(lu, 1.0 - lu) * 2.0, min(lv, 1.0 - lv));
      if (edge < 0.020) {
        let t = edge / 0.020;
        let groove = 1.0 - t * t * (3.0 - 2.0 * t);
        h -= groove * 0.42;
        tone *= 1.0 - groove * 0.30;
        ao *= 1.0 - groove * 0.45;
        rough = min(0.95, rough + groove * 0.25);
      }
    }
    rgb = p.base_rgb.xyz * tone;
  } else if (p.kind == 2u) {
    // Smoked oiled walnut
    let drift = (tile_fbm2(u, v, 3, 2, 3, seed + 19) - 0.5) * 0.22;
    let ring_arg = (u * 14.0 + drift * 8.0) * 6.28318530718;
    let ring = 0.5 + 0.5 * sin(ring_arg + tile_fbm2(u, v, 6, 3, 3, seed + 43) * 4.5);
    let fibers = tile_fbm2(u, v, 36, 6, 3, seed + 67);
    let pores = tile_noise2(u, v, 64, 16, seed + 97);
    let pore_dip = select(0.0, (0.12 - pores) / 0.12, pores < 0.12);
    let blend = clamp01(ring * 0.65 + fibers * 0.35 - pore_dip * 0.28);
    h = 0.55 + (fibers - 0.5) * 0.18 + (ring - 0.5) * 0.08 - pore_dip * 0.32;
    rough = 0.40 + (1.0 - blend) * 0.16 + pore_dip * 0.22;
    ao = 0.92 + blend * 0.08 - pore_dip * 0.18;
    rgb = mix(vec3f(0.095, 0.056, 0.032), vec3f(0.21, 0.13, 0.075), blend);
  } else {
    // Warm clay lime plaster
    let c_a = tile_fbm2(u, v, 3, 3, 4, seed + 11);
    let c_b = tile_fbm2(u + c_a * 0.14, v - c_a * 0.10, 6, 4, 3, seed + 47);
    let grain = tile_noise2(u, v, 48, 48, seed + 79);
    let mottle = 0.88 + c_b * 0.22 + (grain - 0.5) * 0.03;
    h = 0.5 + (c_b - 0.5) * 0.20 + (grain - 0.5) * 0.06;
    ao = 0.92 + c_b * 0.08;
    rough = 0.76 + (1.0 - c_b) * 0.14;
    rgb = vec3f(p.base_rgb.x * mottle, p.base_rgb.y * (mottle * 0.97 + 0.03 * c_a), p.base_rgb.z * mottle);
  }

  out_height[idx] = h;
  out_albedo[idx] = pack_rgba8(lin_to_srgb_u8(rgb.r), lin_to_srgb_u8(rgb.g), lin_to_srgb_u8(rgb.b), 255u);
  out_orm[idx] = pack_rgba8(
    u32(clamp(round(clamp01(ao) * 255.0), 0.0, 255.0)),
    u32(clamp(round(clamp01(rough) * 255.0), 0.0, 255.0)),
    0u,
    255u
  );
}
`;

export const ATRIUM_GPU_NORMAL_WGSL = /* wgsl */ `
struct Params {
  size: u32,
  kind: u32,
  seed: u32,
  flags: u32,
  base_rgb: vec4f,
  rough_rng: vec4f,
}

@group(0) @binding(0) var<uniform> p: Params;
@group(0) @binding(1) var<storage, read> in_height: array<f32>;
@group(0) @binding(2) var<storage, read_write> out_normal: array<u32>;

@compute @workgroup_size(8, 8, 1)
fn main(@builtin(global_invocation_id) gid: vec3u) {
  if (gid.x >= p.size || gid.y >= p.size) { return; }
  let mask = p.size - 1u;
  let xm = (gid.x - 1u) & mask;
  let xp = (gid.x + 1u) & mask;
  let ym = (gid.y - 1u) & mask;
  let yp = (gid.y + 1u) & mask;
  let row = gid.y * p.size;
  let dx = (in_height[row + xp] - in_height[row + xm]) * p.base_rgb.w;
  let dy = (in_height[yp * p.size + gid.x] - in_height[ym * p.size + gid.x]) * p.base_rgb.w;
  let n = normalize(vec3f(-dx, -dy, 1.0));
  let rx = u32(clamp(round((n.x * 0.5 + 0.5) * 255.0), 0.0, 255.0));
  let gy = u32(clamp(round((n.y * 0.5 + 0.5) * 255.0), 0.0, 255.0));
  let bz = u32(clamp(round((n.z * 0.5 + 0.5) * 255.0), 0.0, 255.0));
  out_normal[row + gid.x] = rx | (gy << 8u) | (bz << 16u) | (255u << 24u);
}
`;
