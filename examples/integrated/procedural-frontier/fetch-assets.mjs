#!/usr/bin/env node
/**
 * Fetches curated CC0 photogrammetry 3D models & 2K scanned PBR textures from Poly Haven
 * into `.local/assets/procedural-frontier-src/` (gitignored local cache).
 *
 * Uses Poly Haven's public API (`https://api.polyhaven.com/files/<id>`) and downloads
 * only the required resolution (`1k` or `2k`) with full skip-if-exists resume support.
 */
import { createWriteStream, existsSync } from "node:fs";
import { mkdir, rename, stat, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, "../../..");
const SRC_ROOT = resolve(REPO_ROOT, ".local/assets/procedural-frontier-src");

/** Curated CC0 3D photogrammetry models (res = "2k" for hero structures/trees, "1k" for props/clutter). */
export const POLYHAVEN_MODELS = [
  // Photogrammetry conifers & deadwood
  { id: "pine_tree_01", res: "2k", group: "trees" },
  { id: "fir_tree_01", res: "2k", group: "trees" },
  { id: "fir_sapling_medium", res: "1k", group: "trees" },
  { id: "pine_sapling_medium", res: "1k", group: "trees" },
  { id: "dead_tree_trunk", res: "1k", group: "trees" },
  { id: "tree_stump_01", res: "1k", group: "trees" },
  { id: "root_cluster_01", res: "1k", group: "trees" },

  // Photogrammetry mossy boulders, shoreline rocks & alpine cliffs
  { id: "rock_moss_set_01", res: "2k", group: "rocks" },
  { id: "rock_moss_set_02", res: "1k", group: "rocks" },
  { id: "boulder_01", res: "1k", group: "rocks" },
  { id: "rock_face_01", res: "2k", group: "rocks" },
  { id: "rock_face_02", res: "2k", group: "rocks" },
  { id: "coastal_cliff_02", res: "2k", group: "rocks" },
  { id: "coastal_cliff_04", res: "2k", group: "rocks" },
  { id: "coast_line_01", res: "2k", group: "rocks" },
  { id: "coast_line_02", res: "2k", group: "rocks" },
  { id: "mountainside", res: "2k", group: "rocks" },

  // Lakeside pier, historic stone bastion, secondary architecture & storytelling props (100% real scans!)
  { id: "modular_wooden_pier", res: "2k", group: "lakeside" },
  { id: "modular_fort_01", res: "2k", group: "lakeside" },
  { id: "modular_urban_apartments_facade", res: "2k", group: "lakeside" },
  { id: "large_iron_gate", res: "1k", group: "lakeside" },
  { id: "wooden_lantern_01", res: "1k", group: "lakeside" },
  { id: "wooden_barrels_01", res: "1k", group: "lakeside" },
  { id: "wooden_crate_01", res: "1k", group: "lakeside" },
  { id: "wooden_picnic_table", res: "1k", group: "lakeside" },
  { id: "lifebuoy", res: "1k", group: "lakeside" },
  { id: "barrel_stove", res: "1k", group: "lakeside" },
  { id: "street_lamp_02", res: "1k", group: "lakeside" },

  // Real 3D PBR understory meshes for EEngine Channel B GroundCover
  { id: "fern_02", res: "1k", group: "groundcover" },
  { id: "shrub_01", res: "1k", group: "groundcover" },
  { id: "shrub_02", res: "1k", group: "groundcover" },
  { id: "grass_medium_01", res: "1k", group: "groundcover" },
  { id: "moss_01", res: "1k", group: "groundcover" },
  { id: "dry_branches_medium_01", res: "1k", group: "groundcover" },
  { id: "bark_debris_01", res: "1k", group: "groundcover" },

  // Industrial / research outpost architecture kits & hero equipment
  { id: "modular_factory_facade", res: "2k", group: "outpost" },
  { id: "modular_fire_escape", res: "1k", group: "outpost" },
  { id: "modular_chainlink_fence", res: "1k", group: "outpost" },
  { id: "modular_industrial_pipes_01", res: "1k", group: "outpost" },
  { id: "modular_airduct_rectangular_01", res: "1k", group: "outpost" },
  { id: "modular_electricity_poles", res: "1k", group: "outpost" },
  { id: "modular_electric_cables", res: "1k", group: "outpost" },
  { id: "rollershutter_door", res: "2k", group: "outpost" },
  { id: "portable_generator", res: "2k", group: "outpost" },
  { id: "old_military_compressor", res: "1k", group: "outpost" },
  { id: "exterior_aircon_unit", res: "1k", group: "outpost" },
  { id: "flood_lights", res: "1k", group: "outpost" },
  { id: "portable_searchlight", res: "1k", group: "outpost" },
  { id: "security_light", res: "1k", group: "outpost" },
  { id: "industrial_wall_lamp", res: "1k", group: "outpost" },
  { id: "security_camera_01", res: "1k", group: "outpost" },
  { id: "power_box_01", res: "1k", group: "outpost" },
  { id: "utility_box_01", res: "1k", group: "outpost" },
  { id: "concrete_road_barrier", res: "1k", group: "outpost" },
  { id: "concrete_road_barrier_02", res: "1k", group: "outpost" },
  { id: "Barrel_01", res: "1k", group: "outpost" },
  { id: "Barrel_02", res: "1k", group: "outpost" },
  { id: "propane_tank", res: "1k", group: "outpost" },
  { id: "old_military_crate", res: "1k", group: "outpost" },
  { id: "metal_jerrycan_green", res: "1k", group: "outpost" },
  { id: "water_manhole_cover", res: "1k", group: "outpost" },
  { id: "steel_frame_shelves_01", res: "1k", group: "outpost" },
  { id: "covered_car", res: "1k", group: "outpost" },
  { id: "street_lamp_01", res: "1k", group: "outpost" },
  { id: "overhead_crane", res: "1k", group: "outpost" },
  { id: "industrial_storage_cart", res: "1k", group: "outpost" },
  { id: "portable_welding_cart", res: "1k", group: "outpost" },
  { id: "mounted_fluorescent_lights", res: "1k", group: "outpost" }
];

/** Curated CC0 2K scanned PBR surface textures (albedo + normal_gl + arm). */
export const POLYHAVEN_TEXTURES = [
  // Architectural & outpost surfaces
  { id: "asphalt_02", res: "2k", group: "arch" },
  { id: "concrete_panels", res: "2k", group: "arch" },
  { id: "corrugated_iron_02", res: "2k", group: "arch" },
  { id: "blue_metal_plate", res: "2k", group: "arch" },
  { id: "rusty_metal_04", res: "2k", group: "arch" },
  { id: "metal_grate_rusty", res: "2k", group: "arch" },
  // Natural terrain detail layers
  { id: "forest_ground_04", res: "2k", group: "terrain" },
  { id: "aerial_grass_rock", res: "2k", group: "terrain" },
  { id: "bicolour_gravel", res: "2k", group: "terrain" },
  { id: "dark_rock", res: "2k", group: "terrain" }
];

const USER_AGENT = "EEngine-ProceduralFrontier-Fetcher/1.0 (+https://polyhaven.com CC0)";

async function fetchJson(url, retries = 3) {
  let lastErr;
  for (let i = 0; i < retries; i++) {
    try {
      const res = await fetch(url, { headers: { "User-Agent": USER_AGENT } });
      if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
      return await res.json();
    } catch (err) {
      lastErr = err;
      await new Promise((r) => setTimeout(r, 600 * (i + 1)));
    }
  }
  throw lastErr;
}

async function downloadFile(url, destPath, expectedSize = 0, retries = 3) {
  if (existsSync(destPath)) {
    const st = await stat(destPath);
    if (st.size > 0 && (expectedSize === 0 || st.size === expectedSize)) {
      return { skipped: true, bytes: st.size };
    }
  }
  await mkdir(dirname(destPath), { recursive: true });
  const tmpPath = `${destPath}.part`;
  let lastErr;
  for (let i = 0; i < retries; i++) {
    try {
      const res = await fetch(url, { headers: { "User-Agent": USER_AGENT } });
      if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
      if (!res.body) throw new Error(`Empty response body for ${url}`);
      await pipeline(Readable.fromWeb(res.body), createWriteStream(tmpPath));
      await rename(tmpPath, destPath);
      const st = await stat(destPath);
      return { skipped: false, bytes: st.size };
    } catch (err) {
      lastErr = err;
      await new Promise((r) => setTimeout(r, 800 * (i + 1)));
    }
  }
  throw lastErr;
}

function collectModelDownloadJobs(id, filesJson, preferredRes) {
  const gltfSection = filesJson.gltf;
  if (!gltfSection) throw new Error(`Model ${id} has no gltf section`);
  const res = gltfSection[preferredRes]
    ? preferredRes
    : gltfSection["1k"]
      ? "1k"
      : Object.keys(gltfSection)[0];
  const entry = gltfSection[res]?.gltf;
  if (!entry?.url) throw new Error(`Model ${id} missing gltf entry for ${res}`);

  const baseDir = join(SRC_ROOT, "models", id);
  const gltfName = `${id}_${res}.gltf`;
  const jobs = [{ url: entry.url, dest: join(baseDir, gltfName), size: entry.size ?? 0 }];
  const alphaMaps = {};

  if (entry.include && typeof entry.include === "object") {
    for (const [relPath, meta] of Object.entries(entry.include)) {
      if (!meta?.url) continue;
      jobs.push({ url: meta.url, dest: join(baseDir, relPath), size: meta.size ?? 0 });
    }
  }

  // Poly Haven glTF converts diffuse maps to JPG and omits separate Alpha/Opacity masks.
  // Download all *alpha* / *opacity* PNG maps alongside the glTF so foliage & wire fences cut out cleanly.
  for (const [key, section] of Object.entries(filesJson)) {
    if (!/(^|_)alpha$|(^|_)opacity$/i.test(key)) continue;
    if (!section || typeof section !== "object") continue;
    const mapRes = section[res] ? res : section["1k"] ? "1k" : Object.keys(section)[0];
    const resObj = section[mapRes];
    const picked = resObj?.png?.url ? { ext: "png", ...resObj.png } : pickImageVariant(resObj);
    if (!picked) continue;
    const fileName = `${id}_${key.toLowerCase()}_${mapRes}.${picked.ext}`;
    const dest = join(baseDir, "textures", fileName);
    alphaMaps[key.toLowerCase()] = dest;
    jobs.push({ url: picked.url, dest, size: picked.size ?? 0 });
  }

  return { res, gltfPath: join(baseDir, gltfName), alphaMaps, jobs };
}

function pickImageVariant(resObj) {
  if (!resObj) return null;
  // Prefer png for normals/masks or jpg for fast lightweight download; jpg/png both work cleanly in sharp & Blender
  if (resObj.jpg?.url) return { ext: "jpg", ...resObj.jpg };
  if (resObj.png?.url) return { ext: "png", ...resObj.png };
  return null;
}

function collectTextureDownloadJobs(id, filesJson, preferredRes) {
  const baseDir = join(SRC_ROOT, "textures", id);
  const jobs = [];
  const maps = {};
  const mapSpecs = [
    { key: "diffuse", candidates: ["Diffuse", "col"] },
    { key: "normal", candidates: ["nor_gl", "Normal"] },
    { key: "arm", candidates: ["arm"] },
    { key: "rough", candidates: ["Rough", "roughness"] },
    { key: "ao", candidates: ["AO", "ao"] },
    { key: "disp", candidates: ["Displacement"] }
  ];

  for (const spec of mapSpecs) {
    let section = null;
    for (const c of spec.candidates) {
      if (filesJson[c]) {
        section = filesJson[c];
        break;
      }
    }
    if (!section) continue;
    const res = section[preferredRes] ? preferredRes : section["1k"] ? "1k" : Object.keys(section)[0];
    // For normals & displacement prefer png if available for zero JPEG normal artifacts; for diffuse/arm jpg/png
    const resObj = section[res];
    let picked = null;
    if (spec.key === "normal" || spec.key === "arm") {
      picked = resObj?.png?.url ? { ext: "png", ...resObj.png } : pickImageVariant(resObj);
    } else {
      picked = pickImageVariant(resObj);
    }
    if (!picked) continue;
    const fileName = `${id}_${spec.key}_${res}.${picked.ext}`;
    const dest = join(baseDir, fileName);
    maps[spec.key] = dest;
    jobs.push({ url: picked.url, dest, size: picked.size ?? 0 });
  }
  return { maps, jobs };
}

async function runPool(items, concurrency, worker) {
  let cursor = 0;
  const results = new Array(items.length);
  const runners = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (cursor < items.length) {
      const idx = cursor++;
      results[idx] = await worker(items[idx], idx);
    }
  });
  await Promise.all(runners);
  return results;
}

export async function fetchAllPolyHavenAssets() {
  const t0 = performance.now();
  await mkdir(SRC_ROOT, { recursive: true });
  console.log(
    `[fetch-assets] Resolving ${POLYHAVEN_MODELS.length} models + ${POLYHAVEN_TEXTURES.length} 2K PBR textures from Poly Haven API...`
  );

  const manifest = {
    source: "Poly Haven CC0 (https://polyhaven.com)",
    fetchedAt: new Date().toISOString(),
    models: {},
    textures: {}
  };

  const allJobs = [];

  await runPool(POLYHAVEN_MODELS, 8, async (item) => {
    const filesJson = await fetchJson(`https://api.polyhaven.com/files/${encodeURIComponent(item.id)}`);
    const info = collectModelDownloadJobs(item.id, filesJson, item.res);
    manifest.models[item.id] = {
      id: item.id,
      group: item.group,
      res: info.res,
      gltfPath: info.gltfPath,
      alphaMaps: info.alphaMaps,
      fileCount: info.jobs.length
    };
    for (const j of info.jobs) allJobs.push({ ...j, assetId: item.id });
  });

  await runPool(POLYHAVEN_TEXTURES, 8, async (item) => {
    const filesJson = await fetchJson(`https://api.polyhaven.com/files/${encodeURIComponent(item.id)}`);
    const info = collectTextureDownloadJobs(item.id, filesJson, item.res);
    manifest.textures[item.id] = {
      id: item.id,
      group: item.group,
      maps: info.maps
    };
    for (const j of info.jobs) allJobs.push({ ...j, assetId: item.id });
  });

  console.log(`[fetch-assets] Queued ${allJobs.length} files. Downloading with concurrency=8 (cached files skipped)...`);
  let downloadedBytes = 0;
  let cachedBytes = 0;
  let downloadedFiles = 0;
  let cachedFiles = 0;

  await runPool(allJobs, 8, async (job) => {
    const res = await downloadFile(job.url, job.dest, job.size);
    if (res.skipped) {
      cachedFiles++;
      cachedBytes += res.bytes;
    } else {
      downloadedFiles++;
      downloadedBytes += res.bytes;
    }
  });

  const manifestPath = join(SRC_ROOT, "polyhaven-manifest.json");
  await writeFile(manifestPath, JSON.stringify(manifest, null, 2), "utf8");

  const totalMiB = (downloadedBytes + cachedBytes) / (1024 * 1024);
  console.log(
    `[fetch-assets] DONE in ${((performance.now() - t0) / 1000).toFixed(1)}s: ` +
      `${downloadedFiles} downloaded (${(downloadedBytes / (1024 * 1024)).toFixed(1)} MiB), ` +
      `${cachedFiles} cached (${(cachedBytes / (1024 * 1024)).toFixed(1)} MiB), ` +
      `total raw source=${totalMiB.toFixed(1)} MiB -> ${manifestPath}`
  );
  return manifest;
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))) {
  fetchAllPolyHavenAssets().catch((err) => {
    console.error("[fetch-assets] FAILED:", err);
    process.exit(1);
  });
}
