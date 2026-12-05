/**
 * Deterministic CC0 Photorealistic PBR Texture Fetcher & Local Cache
 * for Emerald Metropolis v2 (`.local/assets/metropolis-cc0/`).
 *
 * Every asset below was visually vetted via rendered thumbnails before admission:
 *   - ambientCG CC0 (1K JPG/PNG): Modern glass/steel/concrete/brick skyscraper facades,
 *     terracotta & slate roofing tiles, lane-marked highway/arterial roads, plazas, rocks & grass.
 *   - Poly Haven CC0 (2K PNG/JPG): Real drone-scanned aerial cliff rock, forest ground,
 *     wavy coastal beach sand, rocky shore, and weathered urban asphalt for 8K Hardware VT Terrain.
 */

import { existsSync } from "node:fs";
import { mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export const AMBIENTCG_ASSETS = [
  // Skyscraper & urban architectural facades (all daytime visually vetted)
  { id: "Facade001", res: "1K-JPG" },       // Blue-steel reflective glass curtain wall
  { id: "Facade005", res: "1K-JPG" },       // Emerald-teal reflective glass curtain wall
  { id: "Facade006", res: "1K-JPG" },       // Bright silver-white modernist curtain wall
  { id: "Facade012", res: "1K-JPG" },       // Warm bronze/charcoal high-rise curtain wall
  { id: "Facade015", res: "1K-JPG" },       // Dark charcoal steel office facade
  { id: "Facade018A", res: "1K-JPG" },      // Warm terracotta brick + recessed windows
  { id: "Facade019A", res: "1K-JPG" },      // Precast light-grey concrete + recessed windows
  { id: "Facade020A", res: "1K-JPG" },      // Dark brick & steel loft facade
  // Roofs, roads, plazas & concrete
  { id: "RoofingTiles014A", res: "1K-JPG" }, // Warm Mediterranean terracotta roof tiles
  { id: "RoofingTiles013A", res: "1K-JPG" }, // Charcoal slate roof tiles
  { id: "Road007", res: "1K-JPG" },          // Multi-lane highway asphalt (dashed white lines)
  { id: "Road008A", res: "1K-JPG" },         // Arterial boulevard asphalt (yellow center line)
  { id: "Concrete034", res: "1K-JPG" },      // Clean architectural concrete
  { id: "PavingStones070", res: "1K-JPG" },  // Cobblestone plaza / promenade
  // Terrain splat layers
  { id: "Rock058", res: "2K-JPG" },          // Blue-grey alpine granite cliff
  { id: "Grass004", res: "2K-JPG" },         // Dense lush temperate meadow
  { id: "Grass001", res: "2K-JPG" }          // Deep dark park/conifer grass
];

export const POLYHAVEN_ASSETS = [
  { id: "aerial_rocks_02", res: "2k" },      // Drone-scanned aerial mossy cliff rock
  { id: "aerial_rocks_04", res: "2k" },      // Drone-scanned weathered rocky mountain slope
  { id: "forrest_ground_01", res: "2k" },    // Lush forest floor / conifer understory
  { id: "aerial_beach_01", res: "2k" },      // Wavy coastal beach sand
  { id: "coast_sand_rocks_02", res: "2k" },  // Rocky tidal shoreline
  { id: "aerial_asphalt_01", res: "2k" }     // Weathered aerial urban asphalt
];

async function extractZip(zipPath, outDir) {
  await mkdir(outDir, { recursive: true });
  await execFileAsync(
    "powershell",
    [
      "-NoProfile",
      "-Command",
      `Expand-Archive -LiteralPath '${zipPath.replace(/'/g, "''")}' -DestinationPath '${outDir.replace(/'/g, "''")}' -Force`
    ],
    { windowsHide: true }
  );
}

async function fetchAmbientCgOne(asset, cacheRoot) {
  const dir = join(cacheRoot, "ambientcg", asset.id);
  const doneFile = join(dir, ".ready.json");
  if (existsSync(doneFile)) {
    return JSON.parse(await readFile(doneFile, "utf8"));
  }
  await mkdir(dir, { recursive: true });
  const zipUrl = `https://ambientcg.com/get?file=${asset.id}_${asset.res}.zip`;
  const res = await fetch(zipUrl, {
    headers: { "User-Agent": "EEngine-Metropolis-Cooker/1.0" },
    redirect: "follow"
  });
  if (!res.ok) throw new Error(`ambientCG download failed for ${asset.id} (${zipUrl}): HTTP ${res.status}`);
  const zipBuf = Buffer.from(await res.arrayBuffer());
  const tmpZip = join(dir, `${asset.id}.zip`);
  await writeFile(tmpZip, zipBuf);
  await extractZip(tmpZip, dir);
  await rm(tmpZip, { force: true });

  const files = await readdir(dir);
  const pick = (pattern) => {
    const f = files.find((n) => pattern.test(n));
    return f ? join(dir, f) : null;
  };
  const manifest = {
    id: asset.id,
    color: pick(/_Color\.(jpg|jpeg|png)$/i),
    normal: pick(/_NormalGL\.(jpg|jpeg|png)$/i) ?? pick(/_NormalDX\.(jpg|jpeg|png)$/i),
    roughness: pick(/_Roughness\.(jpg|jpeg|png)$/i),
    metalness: pick(/_Metalness\.(jpg|jpeg|png)$/i),
    ao: pick(/_AmbientOcclusion\.(jpg|jpeg|png)$/i)
  };
  if (!manifest.color) throw new Error(`Missing Color texture in ${asset.id}: ${files.join(", ")}`);
  await writeFile(doneFile, JSON.stringify(manifest, null, 2));
  return manifest;
}

async function fetchPolyHavenOne(asset, cacheRoot) {
  const dir = join(cacheRoot, "polyhaven", asset.id);
  const doneFile = join(dir, ".ready.json");
  if (existsSync(doneFile)) {
    return JSON.parse(await readFile(doneFile, "utf8"));
  }
  await mkdir(dir, { recursive: true });
  const metaRes = await fetch(`https://api.polyhaven.com/files/${asset.id}`, {
    headers: { "User-Agent": "EEngine-Metropolis-Cooker/1.0" }
  });
  if (!metaRes.ok) throw new Error(`Poly Haven metadata failed for ${asset.id}: HTTP ${metaRes.status}`);
  const meta = await metaRes.json();

  const pickChannel = (names) => {
    for (const n of names) {
      const ch = meta[n];
      if (!ch) continue;
      const byRes = ch[asset.res] ?? ch["2k"] ?? ch["1k"];
      if (!byRes) continue;
      const fmt = byRes.jpg ?? byRes.png;
      if (fmt?.url) return { url: fmt.url, ext: byRes.jpg ? "jpg" : "png" };
    }
    return null;
  };

  const channels = {
    color: pickChannel(["Diffuse", "col", "Albedo"]),
    normal: pickChannel(["nor_gl", "Normal"]),
    roughness: pickChannel(["Rough", "rough_ao"])
  };

  const manifest = { id: asset.id, color: null, normal: null, roughness: null };
  for (const [k, info] of Object.entries(channels)) {
    if (!info) continue;
    const outPath = join(dir, `${asset.id}_${k}.${info.ext}`);
    const r = await fetch(info.url, { headers: { "User-Agent": "EEngine-Metropolis-Cooker/1.0" } });
    if (!r.ok) throw new Error(`Poly Haven download failed ${info.url}: HTTP ${r.status}`);
    await writeFile(outPath, Buffer.from(await r.arrayBuffer()));
    manifest[k] = outPath;
  }
  if (!manifest.color) throw new Error(`Missing Diffuse map for Poly Haven ${asset.id}`);
  await writeFile(doneFile, JSON.stringify(manifest, null, 2));
  return manifest;
}

export async function ensureMetropolisCc0Textures(rootDir) {
  const cacheRoot = resolve(rootDir, ".local/assets/metropolis-cc0");
  await mkdir(cacheRoot, { recursive: true });

  const catalog = { ambientcg: {}, polyhaven: {}, rooftopConcrete: null };
  const t0 = performance.now();

  // Download with bounded concurrency (6 parallel)
  const jobs = [
    ...AMBIENTCG_ASSETS.map((a) => async () => {
      catalog.ambientcg[a.id] = await fetchAmbientCgOne(a, cacheRoot);
    }),
    ...POLYHAVEN_ASSETS.map((a) => async () => {
      catalog.polyhaven[a.id] = await fetchPolyHavenOne(a, cacheRoot);
    })
  ];
  let cursor = 0;
  await Promise.all(
    Array.from({ length: 6 }, async () => {
      while (cursor < jobs.length) {
        const fn = jobs[cursor++];
        await fn();
      }
    })
  );

  // Cherry-pick the visually vetted weathered rooftop texture from local Hong Kong pack if available
  const hkZip = "D:/data/opensourceModel/full-gameready-city-buildings-iv-hongkong.zip";
  const roofOut = join(cacheRoot, "rooftop_concrete_hk.png");
  if (existsSync(roofOut)) {
    catalog.rooftopConcrete = roofOut;
  } else if (existsSync(hkZip)) {
    try {
      await execFileAsync(
        "powershell",
        [
          "-NoProfile",
          "-Command",
          `Add-Type -AssemblyName System.IO.Compression.FileSystem; $z = [System.IO.Compression.ZipFile]::OpenRead('${hkZip}'); $e = $z.GetEntry('textures/Screenshot 2025-10-03 150935_10.png'); if ($e) { [System.IO.Compression.ZipFileExtensions]::ExtractToFile($e, '${roofOut.replace(/'/g, "''")}', $true) }; $z.Dispose()`
        ],
        { windowsHide: true }
      );
      if (existsSync(roofOut)) catalog.rooftopConcrete = roofOut;
    } catch {}
  }

  console.log(
    `[metropolis-cc0] Ready in ${((performance.now() - t0) / 1000).toFixed(1)}s: ` +
      `${Object.keys(catalog.ambientcg).length} ambientCG + ${Object.keys(catalog.polyhaven).length} Poly Haven CC0 PBR sets` +
      (catalog.rooftopConcrete ? " + local weathered rooftop" : "")
  );
  return catalog;
}

// Standalone CLI execution
if (import.meta.url === `file:///${process.argv[1].replace(/\\/g, "/")}`) {
  await ensureMetropolisCc0Textures(resolve(process.cwd()));
}
