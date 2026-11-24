// voxel-budget (vegetation M1-9, D5): CPU proxy cut over 8 viewpoints on Pine layout-v3 + stage-a assembly report.
// Run: node validation/labs/pine-forest/voxel-budget.mjs  (expects .local/pine-vegetation/{layout-v3,stage-a-m19}).
// Proxy only: no occlusion, no real SSE; brick counts are upper bounds (decision 27).
// Model: 1080p, vfov 60°. Per top-level unit (plant / patch) projected radius r px.
// Triangle cut at 1 px SSE: finest DAG level whose triangle count ≤ 0.5 tri/px over the covered
// disc (π r² · 0.4 occupancy), clamped to [root level, level 0].
// Voxel cut (same switch): bricks of 4³ voxels, voxel ≈ 0.5 px (brick ≈ 2 px, X2 setup),
// visible shell 2 bricks thick: bricks = π r² · 0.4 / 4 · 2. Voxel region = units with r in [4, 64] px.
import { readFileSync } from "node:fs";
const dir = ".local/pine-vegetation/";
const L = JSON.parse(readFileSync(dir + "layout-v3/vegetation-layout.json"));
const R = JSON.parse(readFileSync(dir + "stage-a-m19/assembly-report.json"));
const tris = R.assemblies.map(a => { const t = new Array(16).fill(0); for (const d of a.domains) (d.result?.trianglesPerDepth ?? []).forEach((v, i) => t[i] += v); return t; });
const rad = L.assemblies.map(a => Math.hypot(...a.boundsMax.map((v, i) => (v - a.boundsMin[i]) / 2)));
const ctr = L.assemblies.map(a => a.boundsMax.map((v, i) => (v + a.boundsMin[i]) / 2));
const units = [];
const pi = readFileSync(dir + "layout-v3/plant-instances.bin");
for (let o = 0; o < pi.length; o += 80) { const as = pi.readUInt32LE(o + 4); const m = i => pi.readFloatLE(o + 16 + i * 4); const s = Math.hypot(m(0), m(1), m(2)); const c = ctr[as]; units.push({ as, s, p: [m(12) + c[0] * s, m(13) + c[1] * s, m(14) + c[2] * s] }); }
L.patches.forEach((p, i) => { const as = L.assemblies.findIndex(a => a.kind === "patch" && a.name.endsWith(`_${i}`)); const k = as >= 0 ? as : 17 + i; const c = ctr[k]; units.push({ as: k, s: 1, p: c }); });
const H = 1080, W = 1920, f = (H / 2) / Math.tan(Math.PI / 6);
let worst = null; const rows = [];
for (let v = 0; v < 8; v++) {
  const yaw = v * Math.PI / 4, eye = [0, 1.7, 0], dirv = [Math.sin(yaw), 0, Math.cos(yaw)];
  let triNo = 0, triYes = 0, bricks = 0, triReplaced = 0;
  for (const u of units) {
    const d = u.p.map((x, i) => x - eye[i]); const z = d[0] * dirv[0] + d[2] * dirv[2]; const rr = rad[u.as] * u.s;
    if (z < -rr) continue; const x = d[0] * dirv[2] - d[2] * dirv[0];
    const zc = Math.max(z, 0.5); if (Math.abs(x) - rr > zc * W / (2 * f) || Math.abs(d[1]) - rr > zc * H / (2 * f)) continue;
    const r = rr / zc * f, area = Math.PI * r * r * 0.4, t = tris[u.as].filter(n => n > 0);
    let n = t[t.length - 1] ?? 0; for (const c of t) if (c <= 0.5 * area) { n = c; break; }
    triNo += n;
    if (r >= 4 && r <= 64) { bricks += area / 4 * 2; triReplaced += n; } else triYes += n;
  }
  const row = { view: v, trianglesNoVoxel: Math.round(triNo), bricks: Math.round(bricks), trianglesInVoxelRegion: Math.round(triReplaced), ratio: +(triReplaced / Math.max(1, bricks)).toFixed(2) };
  rows.push(row); if (!worst || row.bricks > worst.bricks) worst = row;
}
console.log(JSON.stringify({ units: units.length, rows, worst }, null, 1));
