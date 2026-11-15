import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { readFile, writeFile, mkdir } from "node:fs/promises";
import { resolve } from "node:path";

const root = resolve(import.meta.dirname, "../..");
const out = resolve(root, process.argv[2] ?? ".local/validation/bpp-m0-freeze-2026-11-16");
const git = (...args) => execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");
const files = execFileSync(
  "rg",
  [
    "--files",
    "engine/src",
    "validation/labs/bistro-cost-map",
    "examples/modules/weather",
    "examples/integrated/bistro-texture-compression",
    "validation/tools"
  ],
  { cwd: root, encoding: "utf8" }
)
  .trim()
  .split(/\r?\n/)
  .map((path) => path.replaceAll("\\", "/"))
  .sort();
const hashes = {};
for (const path of files) hashes[path] = hash(await readFile(resolve(root, path)));
const fixtures = {};
for (const scene of ["bistro", "dungeon", "sponza", "scgi-cornell-box", "weather", "virtual-texture"]) {
  const path = `.local/assets/${scene}/release.json`;
  const bytes = await readFile(resolve(root, path));
  const release = JSON.parse(bytes);
  fixtures[scene] = {
    path,
    sha256: hash(bytes),
    releaseId: release.releaseId ?? release.id ?? null,
    content: release,
    qualification: "Frozen descriptor only; execution is reported separately"
  };
}
const fixtureCode = [
  "engine/tests/oracle/surfel-gi-renderer-gpu.mjs",
  "engine/tests/oracle/surfel-gi-parity-gpu.mjs",
  "engine/tests/oracle/surfel-gi-scenes-gpu.mjs",
  "engine/tests/oracle/sssr-production-gpu.mjs",
  "examples/modules/weather/presets.ts",
  "examples/modules/virtual-texture/main.ts",
  "validation/labs/bistro-cost-map/audit-host.mjs"
];
for (const path of fixtureCode) hashes[path] = hash(await readFile(resolve(root, path)));
const report = {
  schema: "bpp-m0-freeze-v1",
  revision: git("rev-parse", "HEAD"),
  tree: git("rev-parse", "HEAD^{tree}"),
  status: git("status", "--porcelain", "--untracked-files=all"),
  originalDirtyInventory: [
    "?? docs/design/EEngine_Bpp_Frequency_Decoupled_Architecture_2026-11-16.md",
    "?? docs/implementation/EEngine_Bpp_Implementation_Plan_2026-11-16.md"
  ],
  baselineDiff: git("diff", "ceb180152bdc6383c0134577dc64fd27e26266a4", "--stat"),
  sourceHashes: hashes,
  fixtures,
  fixtureCode,
  profiles: {
    Reference: { internalScale: 1, material: "exact; future same new backend", status: "not implemented" },
    Balanced: {
      internalScale: 1,
      material: "eligible 2x2 plus exact",
      status: "not implemented; not measured"
    },
    Performance: { internalScales: [0.8, 0.77], status: "not implemented; separate from native1.0" },
    baseline: {
      width: 1920,
      height: 1080,
      dpr: 1,
      scale: 1,
      warmupSubmitted: 120,
      measuredFrames: 120,
      censusFrames: 4,
      camera: [9, 2.020384117508198, 17],
      target: [5, 2.020384117508198, 3],
      motion: "audit-host pan(frameIndex) from frozen pose",
      quality: "captured immutable source defaults; baseline-conditions.json is required",
      note: "Current backend exact. Does not represent future B++ Reference implementation"
    },
    weather: {
      presets: ["golden", "shafts", "fog"],
      freeze: "presets.ts + scene release",
      compareSeparately: true
    },
    gi: {
      fixtures: ["sponza", "scgi-cornell-box", "thin-wall-2cm"],
      doorWindow:
        "No existing dedicated fixture found; M3 must implement aperture truth before proxy qualification"
    },
    streaming: {
      fixture: "virtual-texture Island Tree",
      sequence: "cold -> warm -> rotate away -> return",
      zorah: "not launched; target-device explicit capacity qualification required"
    }
  },
  createdAt: new Date().toISOString()
};
await mkdir(out, { recursive: true });
await writeFile(resolve(out, "freeze.json"), JSON.stringify(report, null, 2) + "\n");
console.log(
  JSON.stringify(
    {
      out,
      revision: report.revision,
      files: Object.keys(hashes).length,
      fixtures: Object.fromEntries(Object.entries(fixtures).map(([key, value]) => [key, value.sha256]))
    },
    null,
    2
  )
);
