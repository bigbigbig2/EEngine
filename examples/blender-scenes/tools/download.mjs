import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readdir, stat, writeFile } from "node:fs/promises";
import { extname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = fileURLToPath(new URL("../../../", import.meta.url));

export const SOURCES = [
  {
    id: "classroom",
    url: "https://download.blender.org/demo/test/classroom.zip",
    archiveFile: "classroom.zip",
    isZip: true
  },
  {
    id: "barcelona",
    url: "https://download.blender.org/demo/test/pabellon_barcelona_v1.scene_.zip",
    archiveFile: "pabellon_barcelona_v1.scene_.zip",
    isZip: true
  },
  {
    id: "lone-monk",
    url: "https://download.blender.org/demo/cycles/lone-monk_cycles_and_exposure-node_demo.blend",
    archiveFile: "lone-monk_cycles_and_exposure-node_demo.blend",
    isZip: false
  }
];

async function findBlendFiles(dir) {
  const out = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name.startsWith("__MACOSX")) continue;
      out.push(...(await findBlendFiles(full)));
    } else if (extname(entry.name).toLowerCase() === ".blend") {
      out.push(full);
    }
  }
  return out.sort();
}

export async function ensureSourceDownloaded(spec) {
  const dir = resolve(REPO_ROOT, ".local/blender-sources", spec.id);
  await mkdir(dir, { recursive: true });
  const archivePath = resolve(dir, spec.archiveFile);

  if (!existsSync(archivePath)) {
    console.log(`[download] Fetching ${spec.id} from ${spec.url} ...`);
    const res = await fetch(spec.url, { redirect: "follow" });
    if (!res.ok) {
      throw new Error(`Download failed for ${spec.id}: HTTP ${res.status}`);
    }
    const buf = Buffer.from(await res.arrayBuffer());
    await writeFile(archivePath, buf);
    const sha = createHash("sha256").update(buf).digest("hex");
    console.log(`[download] Saved ${spec.id}: ${(buf.length / 1048576).toFixed(2)} MiB (sha256=${sha.slice(0, 12)})`);
  } else {
    const info = await stat(archivePath);
    console.log(`[download] Cached ${spec.id}: ${(info.size / 1048576).toFixed(2)} MiB`);
  }

  let blendCandidates;
  if (spec.isZip) {
    const extracted = resolve(dir, "extracted");
    if (!existsSync(extracted)) {
      await mkdir(extracted, { recursive: true });
      console.log(`[extract] Unzipping ${spec.archiveFile} ...`);
      execFileSync(
        "powershell",
        [
          "-NoProfile",
          "-Command",
          `Expand-Archive -Force -LiteralPath '${archivePath.replaceAll("'", "''")}' -DestinationPath '${extracted.replaceAll("'", "''")}'`
        ],
        { stdio: "inherit" }
      );
    }
    blendCandidates = await findBlendFiles(extracted);
  } else {
    blendCandidates = [archivePath];
  }

  if (!blendCandidates.length) {
    throw new Error(`No .blend files found for ${spec.id} in ${dir}`);
  }
  return { dir, archivePath, blendFiles: blendCandidates };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const filter = process.argv.slice(2);
  const targets = filter.length ? SOURCES.filter((s) => filter.includes(s.id)) : SOURCES;
  for (const spec of targets) {
    const res = await ensureSourceDownloaded(spec);
    console.log(`[source] ${spec.id} ->`, res.blendFiles);
  }
}
