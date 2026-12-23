import { Texture, TextureImage } from "../texture/Texture.js";
import { TextureFlags } from "../texture/TextureFlags.js";
import { StandardMaterial } from "../material/StandardMaterial.js";
import { PipelineCompilationQueue } from "../gpu/PipelineCompilationQueue.js";

/**
 * Built-in dual-genre procedural PBR material archetypes baked on GPU via WebGPU Compute.
 * Covers both hard-surface industrial/sci-fi/architecture and photoreal natural biomes.
 */
export type ProceduralMaterialKind =
  | "painted_steel"
  | "anodized_alloy"
  | "corrugated_steel"
  | "weathered_concrete"
  | "asphalt_apron"
  | "alpine_basalt"
  | "conifer_bark"
  | "forest_floor"
  | "meadow_turf"
  | "gravel_trail";

const MATERIAL_KIND_ID: Readonly<Record<ProceduralMaterialKind, number>> = Object.freeze({
  painted_steel: 0,
  anodized_alloy: 1,
  corrugated_steel: 2,
  weathered_concrete: 3,
  asphalt_apron: 4,
  alpine_basalt: 5,
  conifer_bark: 6,
  forest_floor: 7,
  meadow_turf: 8,
  gravel_trail: 9
});

export interface ProceduralMaterialRecipe {
  readonly id: string;
  readonly kind: ProceduralMaterialKind;
  /** Square resolution in texels (e.g. 512 or 1024). */
  readonly size: number;
  /** Physical tile dimensions in meters [tileX, tileY] for metric normal calibration. */
  readonly tileMeters: readonly [number, number];
  /** Peak height relief amplitude in meters for Scharr normal derivation. */
  readonly bumpMeters: number;
  /** Deterministic PRNG seed. */
  readonly seed: number;
  /** Weathering / wear / moss intensity in [0, 1]. */
  readonly wear?: number;
  /** Linear RGB tint applied by the generator (paint coat, rock hue, alloy shade). */
  readonly tint?: readonly [number, number, number];
  /** Archetype-specific scalar parameter (e.g., rib count, panel frequency, moss bias). */
  readonly aux?: number;
}

export interface BakedProceduralTextureSet {
  readonly id: string;
  readonly kind: ProceduralMaterialKind;
  readonly size: number;
  readonly tileMeters: readonly [number, number];
  readonly albedo: Texture;
  readonly normal: Texture;
  readonly orm: Texture;
  /** Linear-space mean albedo RGB useful for energy-neutral detail splatting. */
  readonly linearAlbedoMean: readonly [number, number, number];
  /** Raw RGBA8 bytes (sRGB albedo, linear OpenGL tangent normal, linear ORM). */
  readonly rawBytes: {
    readonly albedo: Uint8Array;
    readonly normal: Uint8Array;
    readonly orm: Uint8Array;
  };
}

export interface ProceduralBakeBatchResult {
  readonly sets: ReadonlyMap<string, BakedProceduralTextureSet>;
  readonly totalTextures: number;
  readonly totalBytes: number;
  readonly bakeMs: number;
  readonly backend: "webgpu-compute" | "cpu-fallback";
}

// 12 x f32 / u32 = 48 bytes uniform buffer (16-byte aligned).
const BAKE_UNIFORM_BYTES = 48;
const WORKGROUP_SIZE = 8;

const PROCEDURAL_EVAL_WGSL = /* wgsl */ `
struct BakeUniforms {
  width: u32,
  height: u32,
  kind: u32,
  seed: u32,
  tile_x: f32,
  tile_y: f32,
  bump_meters: f32,
  wear: f32,
  tint_r: f32,
  tint_g: f32,
  tint_b: f32,
  aux: f32,
};

@group(0) @binding(0) var<uniform> params: BakeUniforms;
@group(0) @binding(1) var<storage, read_write> out_albedo: array<u32>;
@group(0) @binding(2) var<storage, read_write> out_orm: array<u32>;
@group(0) @binding(3) var<storage, read_write> out_height: array<f32>;

fn pcg_hash2(ix: i32, iy: i32, seed: u32) -> f32 {
  var h = bitcast<u32>(ix) * 374761393u + bitcast<u32>(iy) * 668265263u + seed * 1442695041u;
  h = (h ^ (h >> 13u)) * 1274126177u;
  h = h ^ (h >> 16u);
  return f32(h & 0x00ffffffu) * (1.0 / 16777216.0);
}

fn pcg_hash2_vec2(ix: i32, iy: i32, seed: u32) -> vec2f {
  return vec2f(
    pcg_hash2(ix, iy, seed),
    pcg_hash2(ix + 193, iy - 317, seed ^ 0x9e3779b9u)
  );
}

fn mod_int(v: i32, p: i32) -> i32 {
  let r = v % p;
  return select(r + p, r, r >= 0);
}

fn value_noise_periodic(uv: vec2f, period: i32, seed: u32) -> f32 {
  let pf = f32(period);
  let p = uv * pf;
  let cell = vec2i(floor(p));
  let f = fract(p);
  let u = f * f * (3.0 - 2.0 * f);

  let x0 = mod_int(cell.x, period);
  let y0 = mod_int(cell.y, period);
  let x1 = mod_int(cell.x + 1, period);
  let y1 = mod_int(cell.y + 1, period);

  let a = pcg_hash2(x0, y0, seed);
  let b = pcg_hash2(x1, y0, seed);
  let c = pcg_hash2(x0, y1, seed);
  let d = pcg_hash2(x1, y1, seed);
  return mix(mix(a, b, u.x), mix(c, d, u.x), u.y);
}

fn fbm_periodic(uv: vec2f, base_period: i32, octaves: i32, seed: u32) -> f32 {
  var sum = 0.0;
  var amp = 0.5;
  var norm = 0.0;
  var per = base_period;
  for (var i = 0; i < octaves; i = i + 1) {
    sum = sum + amp * value_noise_periodic(uv, per, seed + u32(i) * 97u);
    norm = norm + amp;
    amp = amp * 0.5;
    per = per * 2;
  }
  return sum / max(norm, 1e-5);
}

fn ridged_periodic(uv: vec2f, base_period: i32, octaves: i32, seed: u32) -> f32 {
  var sum = 0.0;
  var amp = 0.5;
  var norm = 0.0;
  var per = base_period;
  for (var i = 0; i < octaves; i = i + 1) {
    let n = value_noise_periodic(uv, per, seed + u32(i) * 131u);
    let r = 1.0 - abs(n * 2.0 - 1.0);
    sum = sum + amp * (r * r);
    norm = norm + amp;
    amp = amp * 0.5;
    per = per * 2;
  }
  return sum / max(norm, 1e-5);
}

// Returns vec4(f1, f2, cell_id_a, edge_dist = f2 - f1)
fn voronoi_periodic(uv: vec2f, period: i32, seed: u32, jitter: f32) -> vec4f {
  let pf = f32(period);
  let p = uv * pf;
  let cell = vec2i(floor(p));
  let f = fract(p);

  var d1 = 8.0;
  var d2 = 8.0;
  var id1 = 0.0;

  for (var dy = -1; dy <= 1; dy = dy + 1) {
    for (var dx = -1; dx <= 1; dx = dx + 1) {
      let wx = mod_int(cell.x + dx, period);
      let wy = mod_int(cell.y + dy, period);
      let rnd = pcg_hash2_vec2(wx, wy, seed);
      let pt = vec2f(f32(dx), f32(dy)) + mix(vec2f(0.5), rnd, jitter) - f;
      let dist = dot(pt, pt);
      if (dist < d1) {
        d2 = d1;
        d1 = dist;
        id1 = pcg_hash2(wx, wy, seed + 7919u);
      } else if (dist < d2) {
        d2 = dist;
      }
    }
  }
  let s1 = sqrt(d1);
  let s2 = sqrt(d2);
  return vec4f(s1, s2, id1, s2 - s1);
}

fn linear_to_srgb_channel(x: f32) -> f32 {
  let c = clamp(x, 0.0, 1.0);
  if (c <= 0.0031308) {
    return c * 12.92;
  }
  return 1.055 * pow(c, 1.0 / 2.4) - 0.055;
}

fn pack_rgba8(r: f32, g: f32, b: f32, a: f32) -> u32 {
  let ur = u32(clamp(r, 0.0, 1.0) * 255.0 + 0.5);
  let ug = u32(clamp(g, 0.0, 1.0) * 255.0 + 0.5);
  let ub = u32(clamp(b, 0.0, 1.0) * 255.0 + 0.5);
  let ua = u32(clamp(a, 0.0, 1.0) * 255.0 + 0.5);
  return ur | (ug << 8u) | (ub << 16u) | (ua << 24u);
}

fn pack_srgb_rgba8(rgb: vec3f, a: f32) -> u32 {
  return pack_rgba8(
    linear_to_srgb_channel(rgb.r),
    linear_to_srgb_channel(rgb.g),
    linear_to_srgb_channel(rgb.b),
    a
  );
}

@compute @workgroup_size(8, 8, 1)
fn main(@builtin(global_invocation_id) gid: vec3u) {
  if (gid.x >= params.width || gid.y >= params.height) {
    return;
  }

  let uv = (vec2f(f32(gid.x), f32(gid.y)) + vec2f(0.5)) / vec2f(f32(params.width), f32(params.height));
  let seed = params.seed;
  let wear = clamp(params.wear, 0.0, 1.0);
  let tint = vec3f(params.tint_r, params.tint_g, params.tint_b);

  var albedo = tint;
  var ao = 1.0;
  var rough = 0.65;
  var metal = 0.0;
  var height = 0.5;

  if (params.kind == 0u) {
    // 0: painted_steel — industrial coated steel with seams, rivets, chipped paint & vertical rust runs
    let panels_x = max(1.0, round(params.aux));
    let panels_y = max(1.0, round(params.aux * 0.5));
    let p_uv = vec2f(fract(uv.x * panels_x), fract(uv.y * panels_y));
    let seam_x = smoothstep(0.0, 0.012, min(p_uv.x, 1.0 - p_uv.x));
    let seam_y = smoothstep(0.0, 0.016, min(p_uv.y, 1.0 - p_uv.y));
    let seam = seam_x * seam_y;

    let rivet_grid = fract(uv * vec2f(panels_x * 6.0, panels_y * 4.0)) - vec2f(0.5);
    let near_border = 1.0 - smoothstep(0.05, 0.09, min(min(p_uv.x, 1.0 - p_uv.x), min(p_uv.y, 1.0 - p_uv.y)));
    let rivet_r = length(rivet_grid);
    let rivet = (1.0 - smoothstep(0.11, 0.19, rivet_r)) * near_border * seam;

    let macro_n = fbm_periodic(uv, 4, 4, seed + 11u);
    let fine_n = fbm_periodic(uv, 32, 3, seed + 29u);
    let streak_n = fbm_periodic(vec2f(uv.x * 4.0, uv.y * 0.5), 8, 3, seed + 53u);

    let edge_wear = (1.0 - smoothstep(0.01, 0.14, min(min(p_uv.x, 1.0 - p_uv.x), min(p_uv.y, 1.0 - p_uv.y))));
    let chip_field = fbm_periodic(uv, 8, 5, seed + 71u) + edge_wear * 0.32 + wear * 0.35;
    let chip = smoothstep(0.76, 0.84, chip_field);
    let rust_halo = smoothstep(0.68, 0.82, chip_field + streak_n * 0.14) * (1.0 - chip * 0.5);
    let grime = smoothstep(0.35, 0.85, streak_n * 0.7 + (1.0 - seam) * 0.5) * (0.25 + 0.55 * wear);

    let paint_col = tint * (0.88 + 0.24 * macro_n);
    let rust_col = mix(vec3f(0.16, 0.045, 0.018), vec3f(0.32, 0.105, 0.032), fine_n);
    let bare_steel = vec3f(0.28, 0.30, 0.33) * (0.85 + 0.3 * fine_n);

    albedo = mix(paint_col, rust_col, rust_halo * 0.85);
    albedo = mix(albedo, bare_steel, chip * 0.55);
    albedo = mix(albedo, albedo * vec3f(0.52, 0.50, 0.47), grime * 0.55);
    albedo = albedo * (0.55 + 0.45 * seam);

    rough = mix(0.34 + 0.14 * macro_n, 0.84, rust_halo);
    rough = mix(rough, 0.42, chip * 0.55);
    rough = clamp(rough + grime * 0.18, 0.18, 0.96);
    metal = mix(0.18, 0.78, chip * 0.75) * (1.0 - rust_halo * 0.85);
    ao = clamp(0.45 + 0.55 * seam - rust_halo * 0.14 + rivet * 0.08, 0.28, 1.0);
    height = 0.52 * seam + 0.08 * macro_n - 0.14 * chip + 0.06 * fine_n + 0.26 * rivet;
  } else if (params.kind == 1u) {
    // 1: anodized_alloy — sci-fi precision CNC brushed alloy panels with recessed grooves
    let brush = fbm_periodic(vec2f(uv.x, uv.y * 8.0), 16, 4, seed + 17u);
    let grain = value_noise_periodic(uv, 128, seed + 37u);
    let panel_x = fract(uv.x * 2.0);
    let panel_y = fract(uv.y * 2.0);
    let groove_x = smoothstep(0.0, 0.010, min(panel_x, 1.0 - panel_x));
    let groove_y = smoothstep(0.0, 0.010, min(panel_y, 1.0 - panel_y));
    let groove = groove_x * groove_y;

    let chamfer = 1.0 - smoothstep(0.010, 0.032, min(min(panel_x, 1.0 - panel_x), min(panel_y, 1.0 - panel_y)));
    let scratch = smoothstep(0.84, 0.95, fbm_periodic(vec2f(uv.x * 2.0 + uv.y * 0.5, uv.y * 4.0), 16, 3, seed + 91u)) * wear;
    let smudge = fbm_periodic(uv, 4, 3, seed + 109u);

    albedo = tint * (0.86 + 0.18 * brush + 0.08 * grain);
    albedo = mix(albedo, vec3f(0.56, 0.60, 0.66), clamp(chamfer * 0.35 + scratch * 0.65, 0.0, 1.0));
    albedo = albedo * (0.45 + 0.55 * groove);

    rough = clamp(0.28 + (brush - 0.5) * 0.14 + (smudge - 0.5) * 0.16 + scratch * 0.18, 0.14, 0.72);
    metal = clamp(0.84 - (1.0 - groove) * 0.35 + scratch * 0.12, 0.35, 0.96);
    ao = clamp(0.42 + 0.58 * groove, 0.35, 1.0);
    height = 0.60 * groove + 0.06 * brush + 0.04 * grain - 0.08 * scratch;
  } else if (params.kind == 2u) {
    // 2: corrugated_steel — trapezoidal container ribs + ridge paint wear + rust
    let ribs = max(4.0, round(params.aux));
    let phase = fract(uv.x * ribs);
    let rib_h = clamp((0.5 - abs(phase - 0.5)) * 4.4 - 0.45, 0.0, 1.0);
    let rib_edge = 1.0 - abs(rib_h * 2.0 - 1.0);

    let macro_n = fbm_periodic(uv, 4, 4, seed + 23u);
    let streak = fbm_periodic(vec2f(uv.x * 6.0, uv.y * 0.5), 8, 3, seed + 41u);
    let rust_mask = smoothstep(0.68, 0.85, macro_n * 0.75 + streak * 0.25 + wear * 0.30 + rib_edge * 0.12);
    let grime = smoothstep(0.32, 0.82, streak) * (0.3 + 0.5 * wear) * (1.0 - rib_h * 0.45);

    let base_paint = tint * (0.84 + 0.28 * macro_n);
    let rust = vec3f(0.26, 0.075, 0.025) * (0.75 + 0.5 * fbm_periodic(uv, 24, 3, seed + 61u));
    albedo = mix(base_paint, rust, rust_mask);
    albedo = mix(albedo, albedo * vec3f(0.55, 0.53, 0.50), grime * 0.5);

    rough = clamp(mix(0.38 + 0.16 * macro_n, 0.86, rust_mask) + grime * 0.15, 0.22, 0.96);
    metal = mix(0.24, 0.12, rust_mask);
    ao = clamp(0.62 + 0.38 * rib_h - grime * 0.16, 0.38, 1.0);
    height = 0.12 + 0.76 * rib_h + 0.06 * macro_n - 0.04 * rust_mask;
  } else if (params.kind == 3u) {
    // 3: weathered_concrete — architectural poured slabs with tie holes, aggregate pits & damp stains
    let slab_x = fract(uv.x * 2.0);
    let slab_y = fract(uv.y * 2.0);
    let joint = smoothstep(0.0, 0.012, min(slab_x, 1.0 - slab_x)) * smoothstep(0.0, 0.012, min(slab_y, 1.0 - slab_y));

    let tie_p = abs(vec2f(slab_x, slab_y) - vec2f(0.5)) - vec2f(0.28, 0.28);
    let tie_hole = 1.0 - smoothstep(0.016, 0.028, length(tie_p));

    let warp = vec2f(fbm_periodic(uv, 4, 3, seed + 5u), fbm_periodic(uv, 4, 3, seed + 19u)) * 0.06;
    let broad = fbm_periodic(uv + warp, 4, 5, seed + 31u);
    let agg = fbm_periodic(uv, 32, 3, seed + 59u);
    let pits = smoothstep(0.76, 0.92, value_noise_periodic(uv, 64, seed + 83u));
    let streaks = fbm_periodic(vec2f(uv.x * 5.0, uv.y * 0.5), 8, 3, seed + 97u);
    let stain = smoothstep(0.42, 0.82, streaks * 0.7 + (1.0 - broad) * 0.3) * (0.25 + 0.55 * wear);

    albedo = tint * (0.76 + 0.34 * broad + (agg - 0.5) * 0.14);
    albedo = mix(albedo, albedo * vec3f(0.62, 0.64, 0.60), stain * 0.55);
    albedo = albedo * (0.58 + 0.42 * joint) * (1.0 - 0.45 * tie_hole);

    rough = clamp(0.76 + (agg - 0.5) * 0.18 + pits * 0.12 - stain * 0.14, 0.48, 0.96);
    metal = 0.0;
    ao = clamp((0.55 + 0.45 * joint) * (1.0 - 0.45 * tie_hole) * (0.85 + 0.15 * broad) - pits * 0.14, 0.28, 1.0);
    height = 0.58 * joint + 0.16 * broad + 0.08 * agg - 0.16 * pits - 0.30 * tie_hole;
  } else if (params.kind == 4u) {
    // 4: asphalt_apron — coarse mineral aggregate, tarred cracks, tyre wear lanes
    let broad = fbm_periodic(uv, 4, 4, seed + 13u);
    let pebbles = voronoi_periodic(uv, 48, seed + 27u, 0.95);
    let micro = value_noise_periodic(uv, 128, seed + 43u);
    let crack_v = voronoi_periodic(uv + vec2f(broad * 0.04, (1.0 - broad) * 0.04), 4, seed + 67u, 0.9);
    let crack = (1.0 - smoothstep(0.008, 0.028, crack_v.w)) * (0.35 + 0.65 * wear);
    let wear_lane = smoothstep(0.35, 0.78, fbm_periodic(vec2f(uv.x * 0.5, uv.y * 2.0), 4, 3, seed + 89u));

    let stone_speck = smoothstep(0.62, 0.86, pebbles.z) * 0.14;
    albedo = tint * (0.68 + 0.36 * broad + stone_speck + (micro - 0.5) * 0.12);
    albedo = mix(albedo, vec3f(0.022, 0.023, 0.026), crack * 0.75);

    rough = clamp(0.78 - wear_lane * 0.22 + (micro - 0.5) * 0.14 - crack * 0.30, 0.34, 0.96);
    metal = 0.0;
    ao = clamp(0.72 + 0.28 * (1.0 - pebbles.x * 0.6) - crack * 0.35, 0.32, 1.0);
    height = 0.55 + 0.14 * (1.0 - pebbles.x) + 0.08 * broad + 0.05 * micro - 0.26 * crack;
  } else if (params.kind == 5u) {
    // 5: alpine_basalt — stratified fractured volcanic rock with organic lichen/moss patches
    let warp = vec2f(
      fbm_periodic(uv, 4, 4, seed + 7u) - 0.5,
      fbm_periodic(uv, 4, 4, seed + 29u) - 0.5
    ) * 0.24;
    let w_uv = uv + warp;

    let strata = ridged_periodic(vec2f(w_uv.x * 0.5, w_uv.y * 2.0), 4, 5, seed + 47u);
    let facets = voronoi_periodic(w_uv, 8, seed + 73u, 0.92);
    let fine = fbm_periodic(uv, 32, 4, seed + 101u);
    let crack = 1.0 - smoothstep(0.008, 0.042, facets.w);
    let moss_n = fbm_periodic(w_uv, 6, 4, seed + 137u);
    let moss = smoothstep(0.56, 0.78, moss_n * 0.88 + crack * 0.16 + (wear - 0.5) * 0.35) * params.aux * 0.65;

    let rock_dark = tint * 0.48;
    let rock_light = tint * 1.15 + vec3f(0.014, 0.016, 0.019);
    let rock_col = mix(rock_dark, rock_light, clamp(strata * 0.62 + facets.z * 0.18 + fine * 0.24, 0.0, 1.0));
    let moss_col = mix(vec3f(0.042, 0.088, 0.022), vec3f(0.088, 0.145, 0.036), fine);

    albedo = mix(rock_col * (1.0 - crack * 0.48), moss_col, moss);
    rough = clamp(mix(0.76 + (1.0 - strata) * 0.16, 0.92, moss), 0.54, 0.98);
    metal = 0.0;
    ao = clamp((0.48 + 0.52 * strata) * (1.0 - crack * 0.52), 0.22, 1.0);
    height = 0.18 + 0.46 * strata + 0.20 * (1.0 - facets.x) + 0.12 * fine - 0.26 * crack;
  } else if (params.kind == 6u) {
    // 6: conifer_bark — vertically fissured scaly bark plates + lichen/moss flecks
    let warp_x = (fbm_periodic(uv, 4, 3, seed + 17u) - 0.5) * 0.06;
    let bark_uv = vec2f(uv.x + warp_x, uv.y);
    let plates = voronoi_periodic(vec2f(bark_uv.x * 2.0, bark_uv.y * 0.5), 8, seed + 33u, 0.85);
    let ridge = ridged_periodic(vec2f(bark_uv.x * 4.0, bark_uv.y), 4, 4, seed + 57u);
    let fiber = fbm_periodic(vec2f(uv.x * 8.0, uv.y), 16, 3, seed + 81u);
    let fissure = 1.0 - smoothstep(0.02, 0.14, plates.w);
    let lichen = smoothstep(0.68, 0.84, fbm_periodic(uv, 12, 4, seed + 113u) + wear * 0.22) * (1.0 - fissure * 0.7);

    let inner_bark = tint * vec3f(0.42, 0.30, 0.24);
    let outer_plate = tint * (0.85 + 0.38 * plates.z + 0.18 * fiber);
    let lichen_col = vec3f(0.11, 0.16, 0.065);

    albedo = mix(outer_plate, inner_bark, fissure);
    albedo = mix(albedo, lichen_col, lichen * 0.65);
    rough = clamp(0.84 + 0.12 * fissure - 0.08 * fiber, 0.66, 0.98);
    metal = 0.0;
    ao = clamp(0.32 + 0.68 * (1.0 - fissure * 0.85) * (0.75 + 0.25 * ridge), 0.22, 1.0);
    height = 0.20 + 0.50 * (1.0 - fissure) + 0.22 * ridge + 0.08 * fiber;
  } else if (params.kind == 7u) {
    // 7: forest_floor — dark conifer humus, fallen pine needles, mossy patches & pebbles
    let broad = fbm_periodic(uv, 4, 5, seed + 19u);
    let needles_a = ridged_periodic(vec2f(uv.x * 4.0 + uv.y * 2.0, uv.y * 4.0 - uv.x * 2.0), 8, 3, seed + 41u);
    let needles_b = ridged_periodic(vec2f(uv.x * 3.0 - uv.y * 3.0, uv.y * 3.0 + uv.x * 3.0), 8, 3, seed + 67u);
    let needle_mat = max(needles_a, needles_b);
    let pebbles = voronoi_periodic(uv, 24, seed + 89u, 0.95);
    let moss_patch = smoothstep(0.46, 0.70, fbm_periodic(uv, 4, 4, seed + 127u) + (wear - 0.5) * 0.35);

    let humus = tint * (0.58 + 0.42 * broad);
    let needle_col = vec3f(0.18, 0.105, 0.048) * (0.75 + 0.45 * needle_mat);
    let moss_col = vec3f(0.058, 0.122, 0.025) * (0.75 + 0.5 * fbm_periodic(uv, 16, 3, seed + 151u));

    albedo = mix(humus, needle_col, smoothstep(0.48, 0.78, needle_mat) * 0.65);
    albedo = mix(albedo, moss_col, moss_patch * 0.72);
    albedo = mix(albedo, vec3f(0.18, 0.17, 0.15), smoothstep(0.84, 0.94, pebbles.z) * (1.0 - pebbles.x) * 0.45);

    rough = clamp(0.82 + 0.12 * moss_patch - 0.08 * broad, 0.68, 0.98);
    metal = 0.0;
    ao = clamp(0.58 + 0.42 * (0.5 * broad + 0.5 * needle_mat), 0.36, 1.0);
    height = 0.35 + 0.25 * broad + 0.22 * needle_mat + 0.14 * moss_patch + 0.06 * (1.0 - pebbles.x);
  } else if (params.kind == 8u) {
    // 8: meadow_turf — sunlit alpine grass soil, root thatch & clover highlights
    let broad = fbm_periodic(uv, 4, 5, seed + 23u);
    let thatch = fbm_periodic(uv, 24, 4, seed + 51u);
    let blades = ridged_periodic(vec2f(uv.x * 3.0 + uv.y, uv.y * 3.0 - uv.x), 12, 3, seed + 79u);
    let soil_gap = smoothstep(0.62, 0.84, 1.0 - broad);

    let turf_col = mix(tint * 0.72, tint * vec3f(1.25, 1.32, 0.95), clamp(thatch * 0.65 + blades * 0.35, 0.0, 1.0));
    let soil_col = vec3f(0.11, 0.082, 0.052) * (0.8 + 0.4 * thatch);
    albedo = mix(turf_col, soil_col, soil_gap * 0.55);

    rough = clamp(0.84 + (thatch - 0.5) * 0.14, 0.70, 0.97);
    metal = 0.0;
    ao = clamp(0.62 + 0.38 * blades * (1.0 - soil_gap * 0.35), 0.40, 1.0);
    height = 0.38 + 0.26 * broad + 0.24 * blades + 0.10 * thatch - 0.16 * soil_gap;
  } else {
    // 9: gravel_trail — compacted sandy loam + multi-scale Voronoi gravel stones
    let broad = fbm_periodic(uv, 4, 4, seed + 31u);
    let stones_lg = voronoi_periodic(uv, 16, seed + 53u, 0.92);
    let stones_sm = voronoi_periodic(uv, 40, seed + 77u, 0.95);
    let stone_mask_lg = smoothstep(0.16, 0.42, 0.55 - stones_lg.x) * smoothstep(0.35, 0.85, stones_lg.z);
    let stone_mask_sm = smoothstep(0.18, 0.44, 0.56 - stones_sm.x);

    let dirt = tint * (0.76 + 0.36 * broad);
    let pebble_col_a = tint * (0.88 + 0.46 * stones_lg.z) + vec3f(0.04, 0.038, 0.035);
    let pebble_col_b = tint * (0.74 + 0.42 * stones_sm.z);

    albedo = mix(dirt, pebble_col_b, stone_mask_sm * 0.58);
    albedo = mix(albedo, pebble_col_a, stone_mask_lg * 0.78);

    rough = clamp(0.86 - stone_mask_lg * 0.14 + (broad - 0.5) * 0.10, 0.62, 0.98);
    metal = 0.0;
    ao = clamp(0.62 + 0.22 * stone_mask_lg + 0.16 * stone_mask_sm, 0.42, 1.0);
    height = 0.32 + 0.18 * broad + 0.30 * stone_mask_lg + 0.18 * stone_mask_sm;
  }

  let idx = gid.y * params.width + gid.x;
  out_albedo[idx] = pack_srgb_rgba8(albedo, 1.0);
  out_orm[idx] = pack_rgba8(ao, rough, metal, 1.0);
  out_height[idx] = height;
}
`;

const HEIGHT_TO_NORMAL_WGSL = /* wgsl */ `
struct BakeUniforms {
  width: u32,
  height: u32,
  kind: u32,
  seed: u32,
  tile_x: f32,
  tile_y: f32,
  bump_meters: f32,
  wear: f32,
  tint_r: f32,
  tint_g: f32,
  tint_b: f32,
  aux: f32,
};

@group(0) @binding(0) var<uniform> params: BakeUniforms;
@group(0) @binding(1) var<storage, read> in_height: array<f32>;
@group(0) @binding(2) var<storage, read_write> out_normal: array<u32>;

fn sample_h(x: i32, y: i32) -> f32 {
  let w = i32(params.width);
  let h = i32(params.height);
  let wx = ((x % w) + w) % w;
  let wy = ((y % h) + h) % h;
  return in_height[u32(wy) * params.width + u32(wx)];
}

fn pack_rgba8(r: f32, g: f32, b: f32, a: f32) -> u32 {
  let ur = u32(clamp(r, 0.0, 1.0) * 255.0 + 0.5);
  let ug = u32(clamp(g, 0.0, 1.0) * 255.0 + 0.5);
  let ub = u32(clamp(b, 0.0, 1.0) * 255.0 + 0.5);
  let ua = u32(clamp(a, 0.0, 1.0) * 255.0 + 0.5);
  return ur | (ug << 8u) | (ub << 16u) | (ua << 24u);
}

@compute @workgroup_size(8, 8, 1)
fn main(@builtin(global_invocation_id) gid: vec3u) {
  if (gid.x >= params.width || gid.y >= params.height) {
    return;
  }
  let x = i32(gid.x);
  let y = i32(gid.y);

  // Scharr 3x3 derivative kernel for isotropic high-frequency tangent normals.
  let tl = sample_h(x - 1, y - 1);
  let tc = sample_h(x,     y - 1);
  let tr = sample_h(x + 1, y - 1);
  let ml = sample_h(x - 1, y);
  let mr = sample_h(x + 1, y);
  let bl = sample_h(x - 1, y + 1);
  let bc = sample_h(x,     y + 1);
  let br = sample_h(x + 1, y + 1);

  let dh_du = ((3.0 * tr + 10.0 * mr + 3.0 * br) - (3.0 * tl + 10.0 * ml + 3.0 * bl)) * (1.0 / 32.0);
  let dh_dv = ((3.0 * bl + 10.0 * bc + 3.0 * br) - (3.0 * tl + 10.0 * tc + 3.0 * tr)) * (1.0 / 32.0);

  let texel_dx = max(params.tile_x / f32(params.width), 1e-5);
  let texel_dy = max(params.tile_y / f32(params.height), 1e-5);
  let sx = (dh_du * params.bump_meters) / texel_dx;
  let sy = (dh_dv * params.bump_meters) / texel_dy;

  // OpenGL tangent-space convention (+X right, +Y up in UV space, +Z out of surface).
  let n = normalize(vec3f(-sx, sy, 1.0));
  let idx = gid.y * params.width + gid.x;
  out_normal[idx] = pack_rgba8(n.x * 0.5 + 0.5, n.y * 0.5 + 0.5, n.z * 0.5 + 0.5, 1.0);
}
`;

function srgbByteToLinear(byteValue: number): number {
  const s = byteValue / 255;
  if (s <= 0.04045) {
    return s / 12.92;
  }
  return Math.pow((s + 0.055) / 1.055, 2.4);
}

function computeLinearAlbedoMean(rgba: Uint8Array): readonly [number, number, number] {
  const pixelCount = rgba.length >>> 2;
  if (pixelCount === 0) {
    return [0.5, 0.5, 0.5];
  }
  // Subsample stride keeps mean estimation sub-millisecond even on 2K textures.
  const stride = Math.max(1, pixelCount >>> 14);
  let r = 0;
  let g = 0;
  let b = 0;
  let samples = 0;
  for (let i = 0; i < pixelCount; i += stride) {
    const o = i * 4;
    r += srgbByteToLinear(rgba[o]!);
    g += srgbByteToLinear(rgba[o + 1]!);
    b += srgbByteToLinear(rgba[o + 2]!);
    samples++;
  }
  const inv = 1 / Math.max(1, samples);
  return [r * inv, g * inv, b * inv];
}

function createProceduralTexture(
  data: Uint8Array,
  size: number,
  colorSpace: 0 | 1,
  label: string,
  versionKey: string
): Texture {
  const image = TextureImage.fromSampler2D({
    width: size,
    height: size,
    itemSize: 4,
    data
  });
  image.color_space = colorSpace;
  const texture = Texture.from(image);
  texture.label = label;
  texture.flags = TextureFlags.GenerateMipMaps;
  texture.wrapS = 1;
  texture.wrapT = 1;
  texture.appearance_content_version = versionKey;
  return texture;
}

function writeRecipeUniforms(recipe: ProceduralMaterialRecipe): ArrayBuffer {
  const buffer = new ArrayBuffer(BAKE_UNIFORM_BYTES);
  const u32 = new Uint32Array(buffer);
  const f32 = new Float32Array(buffer);
  const tint = recipe.tint ?? [0.5, 0.5, 0.5];
  u32[0] = recipe.size >>> 0;
  u32[1] = recipe.size >>> 0;
  u32[2] = MATERIAL_KIND_ID[recipe.kind];
  u32[3] = recipe.seed >>> 0;
  f32[4] = Math.max(0.01, recipe.tileMeters[0]);
  f32[5] = Math.max(0.01, recipe.tileMeters[1]);
  f32[6] = Math.max(0.0, recipe.bumpMeters);
  f32[7] = recipe.wear ?? 0.45;
  f32[8] = tint[0];
  f32[9] = tint[1];
  f32[10] = tint[2];
  f32[11] = recipe.aux ?? 2.0;
  return buffer;
}

interface BakerDevicePipelines {
  readonly evalBindGroupLayout: GPUBindGroupLayout;
  readonly normalBindGroupLayout: GPUBindGroupLayout;
  readonly evalPipeline: GPUComputePipeline;
  readonly normalPipeline: GPUComputePipeline;
}

const bakerPipelineCache = new WeakMap<GPUDevice, Promise<BakerDevicePipelines>>();

function getOrCreateBakerPipelines(device: GPUDevice): Promise<BakerDevicePipelines> {
  let pending = bakerPipelineCache.get(device);
  if (pending !== undefined) return pending;
  const evalBindGroupLayout = device.createBindGroupLayout({
    label: "procedural-pbr-eval-bgl",
    entries: [
      { binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: "uniform" } },
      { binding: 1, visibility: GPUShaderStage.COMPUTE, buffer: { type: "storage" } },
      { binding: 2, visibility: GPUShaderStage.COMPUTE, buffer: { type: "storage" } },
      { binding: 3, visibility: GPUShaderStage.COMPUTE, buffer: { type: "storage" } }
    ]
  });
  const normalBindGroupLayout = device.createBindGroupLayout({
    label: "procedural-pbr-normal-bgl",
    entries: [
      { binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: "uniform" } },
      { binding: 1, visibility: GPUShaderStage.COMPUTE, buffer: { type: "read-only-storage" } },
      { binding: 2, visibility: GPUShaderStage.COMPUTE, buffer: { type: "storage" } }
    ]
  });
  const evalModule = device.createShaderModule({
    label: "procedural-pbr-eval-wgsl",
    code: PROCEDURAL_EVAL_WGSL
  });
  const normalModule = device.createShaderModule({
    label: "procedural-pbr-normal-wgsl",
    code: HEIGHT_TO_NORMAL_WGSL
  });
  const queue = PipelineCompilationQueue.forDevice(device);
  const evalTracked = queue.runTracked(
    () =>
      device.createComputePipelineAsync({
        label: "procedural-pbr-eval-pipeline",
        layout: device.createPipelineLayout({
          label: "procedural-pbr-eval-layout",
          bindGroupLayouts: [evalBindGroupLayout]
        }),
        compute: { module: evalModule, entryPoint: "main" }
      }),
    { label: "procedural-pbr-eval-pipeline", caller: "ProceduralMaterialBaker", phase: "runtime-demand" }
  );
  const normalTracked = queue.runTracked(
    () =>
      device.createComputePipelineAsync({
        label: "procedural-pbr-normal-pipeline",
        layout: device.createPipelineLayout({
          label: "procedural-pbr-normal-layout",
          bindGroupLayouts: [normalBindGroupLayout]
        }),
        compute: { module: normalModule, entryPoint: "main" }
      }),
    {
      label: "procedural-pbr-normal-pipeline",
      caller: "ProceduralMaterialBaker",
      phase: "runtime-demand",
      dependencies: [evalTracked.jobId]
    }
  );
  pending = Promise.all([evalTracked.promise, normalTracked.promise]).then(([evalPipeline, normalPipeline]) => ({
    evalBindGroupLayout,
    normalBindGroupLayout,
    evalPipeline,
    normalPipeline
  }));
  bakerPipelineCache.set(device, pending);
  void pending.catch(() => {
    if (bakerPipelineCache.get(device) === pending) {
      bakerPipelineCache.delete(device);
    }
  });
  return pending;
}

/**
 * Explicit offline/authoring WebGPU Compute procedural PBR material baker.
 * Runtime example startup must load prebaked immutable AssetReleases via `loadAssetRelease`
 * instead of invoking online bake + GPU->CPU `mapAsync` readbacks during scene setup.
 * Retained for explicit authoring CLIs (e.g. `cook:hello-standard`) and asset tools.
 */
export class ProceduralMaterialBaker {
  readonly #device: GPUDevice;
  readonly #pipelinesReady: Promise<BakerDevicePipelines>;
  #disposed = false;

  constructor(device: GPUDevice) {
    this.#device = device;
    this.#pipelinesReady = getOrCreateBakerPipelines(device);
  }

  async bakeBatch(recipes: readonly ProceduralMaterialRecipe[]): Promise<ProceduralBakeBatchResult> {
    if (this.#disposed) {
      throw new Error("ProceduralMaterialBaker has been disposed");
    }
    const startMs = performance.now();
    const sets = new Map<string, BakedProceduralTextureSet>();
    if (recipes.length === 0) {
      return {
        sets,
        totalTextures: 0,
        totalBytes: 0,
        bakeMs: 0,
        backend: "webgpu-compute"
      };
    }

    let maxPixels = 0;
    let totalReadbackBytes = 0;
    const offsets: Array<{
      readonly recipe: ProceduralMaterialRecipe;
      readonly byteLength: number;
      readonly albedoOffset: number;
      readonly normalOffset: number;
      readonly ormOffset: number;
    }> = [];

    for (const recipe of recipes) {
      const size = recipe.size >>> 0;
      if (size < 16 || size > 4096 || (size & (size - 1)) !== 0) {
        throw new RangeError(`Procedural recipe '${recipe.id}' size must be a power of 2 in [16, 4096]`);
      }
      const pixels = size * size;
      if (pixels > maxPixels) {
        maxPixels = pixels;
      }
      const byteLength = pixels * 4;
      const albedoOffset = totalReadbackBytes;
      const normalOffset = albedoOffset + byteLength;
      const ormOffset = normalOffset + byteLength;
      totalReadbackBytes = ormOffset + byteLength;
      offsets.push({ recipe, byteLength, albedoOffset, normalOffset, ormOffset });
    }

    const scratchBytes = maxPixels * 4;
    const albedoGpu = this.#device.createBuffer({
      label: "procedural-bake-albedo-scratch",
      size: scratchBytes,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC
    });
    const ormGpu = this.#device.createBuffer({
      label: "procedural-bake-orm-scratch",
      size: scratchBytes,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC
    });
    const heightGpu = this.#device.createBuffer({
      label: "procedural-bake-height-scratch",
      size: scratchBytes,
      usage: GPUBufferUsage.STORAGE
    });
    const normalGpu = this.#device.createBuffer({
      label: "procedural-bake-normal-scratch",
      size: scratchBytes,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC
    });
    const readbackBuffer = this.#device.createBuffer({
      label: "procedural-bake-readback",
      size: totalReadbackBytes,
      usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ
    });

    const { evalBindGroupLayout, normalBindGroupLayout, evalPipeline, normalPipeline } = await this.#pipelinesReady;
    if (this.#disposed) {
      throw new Error("ProceduralMaterialBaker has been disposed");
    }

    const uniformBuffers: GPUBuffer[] = [];
    try {
      const encoder = this.#device.createCommandEncoder({
        label: "procedural-pbr-bake-batch"
      });
      const compileQueue = PipelineCompilationQueue.forDevice(this.#device);
      if (compileQueue.shouldObserveFirstUse) {
        compileQueue.attachEncoderFirstUseObserver(encoder);
      }

      for (const item of offsets) {
        const uniformBuffer = this.#device.createBuffer({
          label: `procedural-bake-ubo-${item.recipe.id}`,
          size: BAKE_UNIFORM_BYTES,
          usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
        });
        uniformBuffers.push(uniformBuffer);
        this.#device.queue.writeBuffer(uniformBuffer, 0, writeRecipeUniforms(item.recipe));

        const evalGroup = this.#device.createBindGroup({
          label: `procedural-eval-bg-${item.recipe.id}`,
          layout: evalBindGroupLayout,
          entries: [
            { binding: 0, resource: { buffer: uniformBuffer } },
            { binding: 1, resource: { buffer: albedoGpu } },
            { binding: 2, resource: { buffer: ormGpu } },
            { binding: 3, resource: { buffer: heightGpu } }
          ]
        });

        const normalGroup = this.#device.createBindGroup({
          label: `procedural-normal-bg-${item.recipe.id}`,
          layout: normalBindGroupLayout,
          entries: [
            { binding: 0, resource: { buffer: uniformBuffer } },
            { binding: 1, resource: { buffer: heightGpu } },
            { binding: 2, resource: { buffer: normalGpu } }
          ]
        });

        const groups = Math.ceil(item.recipe.size / WORKGROUP_SIZE);
        const pass = encoder.beginComputePass({
          label: `procedural-bake-${item.recipe.id}`
        });
        pass.setPipeline(evalPipeline);
        pass.setBindGroup(0, evalGroup);
        pass.dispatchWorkgroups(groups, groups, 1);

        pass.setPipeline(normalPipeline);
        pass.setBindGroup(0, normalGroup);
        pass.dispatchWorkgroups(groups, groups, 1);
        pass.end();

        encoder.copyBufferToBuffer(albedoGpu, 0, readbackBuffer, item.albedoOffset, item.byteLength);
        encoder.copyBufferToBuffer(normalGpu, 0, readbackBuffer, item.normalOffset, item.byteLength);
        encoder.copyBufferToBuffer(ormGpu, 0, readbackBuffer, item.ormOffset, item.byteLength);
      }

      this.#device.queue.submit([encoder.finish()]);
      await readbackBuffer.mapAsync(GPUMapMode.READ);
      const mapped = new Uint8Array(readbackBuffer.getMappedRange());

      for (const item of offsets) {
        const albedoBytes = mapped.slice(item.albedoOffset, item.albedoOffset + item.byteLength);
        const normalBytes = mapped.slice(item.normalOffset, item.normalOffset + item.byteLength);
        const ormBytes = mapped.slice(item.ormOffset, item.ormOffset + item.byteLength);
        const r = item.recipe;
        const versionBase = `proc-pbr:v1:${r.id}:${r.kind}:${r.size}:${r.seed}:${(r.wear ?? 0.45).toFixed(2)}`;

        const albedo = createProceduralTexture(albedoBytes, r.size, 1, `${r.id}:albedo`, `${versionBase}:albedo`);
        const normal = createProceduralTexture(normalBytes, r.size, 0, `${r.id}:normal`, `${versionBase}:normal`);
        const orm = createProceduralTexture(ormBytes, r.size, 0, `${r.id}:orm`, `${versionBase}:orm`);

        sets.set(r.id, {
          id: r.id,
          kind: r.kind,
          size: r.size,
          tileMeters: r.tileMeters,
          albedo,
          normal,
          orm,
          linearAlbedoMean: computeLinearAlbedoMean(albedoBytes),
          rawBytes: {
            albedo: albedoBytes,
            normal: normalBytes,
            orm: ormBytes
          }
        });
      }
      readbackBuffer.unmap();
    } finally {
      for (const ubo of uniformBuffers) {
        ubo.destroy();
      }
      albedoGpu.destroy();
      ormGpu.destroy();
      heightGpu.destroy();
      normalGpu.destroy();
      readbackBuffer.destroy();
    }

    return {
      sets,
      totalTextures: sets.size * 3,
      totalBytes: totalReadbackBytes,
      bakeMs: performance.now() - startMs,
      backend: "webgpu-compute"
    };
  }

  dispose(): void {
    this.#disposed = true;
  }
}

export interface ProceduralStandardMaterialOptions {
  readonly name?: string;
  readonly uvScale?: readonly [number, number];
  readonly normalScale?: number;
  readonly roughnessFactor?: number;
  readonly metallicFactor?: number;
  readonly occlusionStrength?: number;
  readonly weatherResponse?: boolean;
  readonly diffuseTint?: readonly [number, number, number];
}

/**
 * Wraps a GPU-baked procedural PBR texture set into a ready-to-render StandardMaterial
 * with metric tiling calibrated to `tileMeters`.
 */
export function createStandardMaterialFromProceduralSet(
  set: BakedProceduralTextureSet,
  options: ProceduralStandardMaterialOptions = {}
): StandardMaterial {
  const material = new StandardMaterial();
  material.name = options.name ?? `procedural:${set.id}`;
  material.texture_albedo = set.albedo;
  material.texture_normal = set.normal;
  material.texture_orm = set.orm;
  const scaleX = options.uvScale?.[0] ?? 1 / Math.max(0.01, set.tileMeters[0]);
  const scaleY = options.uvScale?.[1] ?? 1 / Math.max(0.01, set.tileMeters[1]);
  material.base_color_uv_scale = [scaleX, scaleY];
  material.normal_uv_scale = [scaleX, scaleY];
  material.orm_uv_scale = [scaleX, scaleY];
  material.normal_scale = options.normalScale ?? 1.0;
  material.roughness_factor = options.roughnessFactor ?? 1.0;
  material.metallic_factor = options.metallicFactor ?? 1.0;
  material.ambient_factors.a = options.occlusionStrength ?? 1.0;
  material.weather_response = options.weatherResponse ?? true;
  if (options.diffuseTint) {
    material.diffuse_color.set(options.diffuseTint[0], options.diffuseTint[1], options.diffuseTint[2], 1.0);
  }
  return material;
}

/**
 * CPU deterministic reference baker (for Node unit tests or headless environments without GPUDevice).
 * Produces valid finite sRGB albedo, OpenGL tangent normal, and ORM textures matching the same contract.
 */
export function bakeProceduralMaterialSetCpu(recipe: ProceduralMaterialRecipe): BakedProceduralTextureSet {
  const size = recipe.size >>> 0;
  if (size < 4 || size > 2048 || (size & (size - 1)) !== 0) {
    throw new RangeError(`Procedural recipe '${recipe.id}' size must be a power of 2 in [4, 2048]`);
  }
  const pixels = size * size;
  const albedoBytes = new Uint8Array(pixels * 4);
  const normalBytes = new Uint8Array(pixels * 4);
  const ormBytes = new Uint8Array(pixels * 4);
  const heights = new Float32Array(pixels);
  const tint = recipe.tint ?? [0.5, 0.5, 0.5];
  const wear = Math.min(1, Math.max(0, recipe.wear ?? 0.45));
  const seed = recipe.seed >>> 0;

  const hash2 = (ix: number, iy: number, s: number): number => {
    let h = (Math.imul(ix, 374761393) + Math.imul(iy, 668265263) + Math.imul(s, 1442695041)) >>> 0;
    h = Math.imul(h ^ (h >>> 13), 1274126177) >>> 0;
    h = (h ^ (h >>> 16)) >>> 0;
    return (h & 0x00ffffff) / 16777216;
  };
  const noiseP = (u: number, v: number, period: number, s: number): number => {
    const px = u * period;
    const py = v * period;
    const cx = Math.floor(px);
    const cy = Math.floor(py);
    const fx = px - cx;
    const fy = py - cy;
    const ux = fx * fx * (3 - 2 * fx);
    const uy = fy * fy * (3 - 2 * fy);
    const x0 = ((cx % period) + period) % period;
    const y0 = ((cy % period) + period) % period;
    const x1 = (x0 + 1) % period;
    const y1 = (y0 + 1) % period;
    const a = hash2(x0, y0, s);
    const b = hash2(x1, y0, s);
    const c = hash2(x0, y1, s);
    const d = hash2(x1, y1, s);
    return (a + (b - a) * ux) * (1 - uy) + (c + (d - c) * ux) * uy;
  };
  const toSrgbByte = (linear: number): number => {
    const c = Math.min(1, Math.max(0, linear));
    const srgb = c <= 0.0031308 ? c * 12.92 : 1.055 * Math.pow(c, 1 / 2.4) - 0.055;
    return Math.round(srgb * 255);
  };

  const isMetal =
    recipe.kind === "anodized_alloy" || recipe.kind === "painted_steel" || recipe.kind === "corrugated_steel";
  for (let y = 0; y < size; y++) {
    const v = (y + 0.5) / size;
    for (let x = 0; x < size; x++) {
      const u = (x + 0.5) / size;
      const n0 = noiseP(u, v, 4, seed + 11);
      const n1 = noiseP(u, v, 16, seed + 47);
      const h = 0.25 + 0.5 * n0 + 0.25 * n1;
      const idx = y * size + x;
      heights[idx] = h;
      const o = idx * 4;
      const shade = 0.78 + 0.36 * h;
      albedoBytes[o] = toSrgbByte(tint[0] * shade);
      albedoBytes[o + 1] = toSrgbByte(tint[1] * shade);
      albedoBytes[o + 2] = toSrgbByte(tint[2] * shade);
      albedoBytes[o + 3] = 255;

      const ao = Math.min(1, Math.max(0.35, 0.55 + 0.45 * h));
      const rough = isMetal
        ? Math.min(0.95, Math.max(0.18, 0.32 + wear * 0.35 + (1 - h) * 0.18))
        : Math.min(0.98, Math.max(0.55, 0.76 + (0.5 - h) * 0.16));
      const metal = recipe.kind === "anodized_alloy" ? 0.85 : isMetal ? 0.25 * (1 - wear * 0.5) : 0.0;
      ormBytes[o] = Math.round(ao * 255);
      ormBytes[o + 1] = Math.round(rough * 255);
      ormBytes[o + 2] = Math.round(metal * 255);
      ormBytes[o + 3] = 255;
    }
  }

  const dx = Math.max(recipe.tileMeters[0] / size, 1e-5);
  const dy = Math.max(recipe.tileMeters[1] / size, 1e-5);
  const sampleH = (x: number, y: number): number => {
    const wx = ((x % size) + size) % size;
    const wy = ((y % size) + size) % size;
    return heights[wy * size + wx]!;
  };
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const dhDu =
        (3 * sampleH(x + 1, y - 1) +
          10 * sampleH(x + 1, y) +
          3 * sampleH(x + 1, y + 1) -
          (3 * sampleH(x - 1, y - 1) + 10 * sampleH(x - 1, y) + 3 * sampleH(x - 1, y + 1))) /
        32;
      const dhDv =
        (3 * sampleH(x - 1, y + 1) +
          10 * sampleH(x, y + 1) +
          3 * sampleH(x + 1, y + 1) -
          (3 * sampleH(x - 1, y - 1) + 10 * sampleH(x, y - 1) + 3 * sampleH(x + 1, y - 1))) /
        32;
      const sx = (dhDu * recipe.bumpMeters) / dx;
      const sy = (dhDv * recipe.bumpMeters) / dy;
      const invLen = 1 / Math.hypot(-sx, sy, 1);
      const o = (y * size + x) * 4;
      normalBytes[o] = Math.round((-sx * invLen * 0.5 + 0.5) * 255);
      normalBytes[o + 1] = Math.round((sy * invLen * 0.5 + 0.5) * 255);
      normalBytes[o + 2] = Math.round((invLen * 0.5 + 0.5) * 255);
      normalBytes[o + 3] = 255;
    }
  }

  const versionBase = `proc-pbr:cpu:v1:${recipe.id}:${recipe.kind}:${size}:${seed}:${wear.toFixed(2)}`;
  return {
    id: recipe.id,
    kind: recipe.kind,
    size,
    tileMeters: recipe.tileMeters,
    albedo: createProceduralTexture(albedoBytes, size, 1, `${recipe.id}:albedo`, `${versionBase}:albedo`),
    normal: createProceduralTexture(normalBytes, size, 0, `${recipe.id}:normal`, `${versionBase}:normal`),
    orm: createProceduralTexture(ormBytes, size, 0, `${recipe.id}:orm`, `${versionBase}:orm`),
    linearAlbedoMean: computeLinearAlbedoMean(albedoBytes),
    rawBytes: {
      albedo: albedoBytes,
      normal: normalBytes,
      orm: ormBytes
    }
  };
}
