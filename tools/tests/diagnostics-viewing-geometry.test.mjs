// R0-1 (refactoring plan V2 §2.9): FLIP and ColorVideoVDP share one viewing geometry; a mismatch is INVALID.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const ROOT = resolve(import.meta.dirname, "../..");
const GEOMETRY = join(ROOT, "tools/diagnostics/viewing-geometry.json");
const geometry = () => JSON.parse(readFileSync(GEOMETRY, "utf8"));

function geometricPpd(g) {
  const [w, h] = g.resolution;
  const pixelM = (g.diagonalInches * 0.0254 * w) / Math.hypot(w, h) / w;
  return 1 / ((2 * Math.atan(pixelM / (2 * g.distanceM)) * 180) / Math.PI);
}

/** Audit Python: EENGINE_PYTHON, else the toolchain manifest's pythonAudit, else PATH python. */
function auditPython() {
  if (process.env.EENGINE_PYTHON) return { exe: process.env.EENGINE_PYTHON, path: process.env.PYTHONPATH ?? "" };
  const mf = join(ROOT, ".local/tools/toolchain-manifest.json");
  if (existsSync(mf)) {
    const py = JSON.parse(readFileSync(mf, "utf8")).pythonAudit;
    if (py?.exe && existsSync(py.exe)) return { exe: py.exe, path: py.sitePackages ?? "" };
  }
  return { exe: "python", path: "" };
}

function runMetrics(script, geometryPath) {
  const py = auditPython();
  const dir = mkdtempSync(join(tmpdir(), "eengine-vg-"));
  const r = spawnSync(py.exe, [join(ROOT, "tools/diagnostics", script), dir], {
    encoding: "utf8",
    env: { ...process.env, PYTHONPATH: py.path, PYTHONIOENCODING: "utf-8", EENGINE_VIEWING_GEOMETRY: geometryPath }
  });
  const invalid = r.stdout.split(/\r?\n/).map((l) => { try { return JSON.parse(l); } catch { return null; } }).find((j) => j?.stage === "invalid");
  return { r, invalid };
}

function tampered(patch) {
  const p = join(mkdtempSync(join(tmpdir(), "eengine-vg-")), "viewing-geometry.json");
  writeFileSync(p, JSON.stringify({ ...geometry(), ...patch }));
  return p;
}

test("viewing geometry is self-consistent and stricter than FLIP's 67 px/deg default", () => {
  const g = geometry();
  assert.ok(Math.abs(geometricPpd(g) - g.ppd) <= 0.01, `ppd ${g.ppd} vs geometry ${geometricPpd(g)}`);
  assert.ok(g.ppd < 67, "a lower ppd makes FLIP stricter; the shared geometry must not loosen it");
  assert.equal(g.cvvdpDisplay, "standard_fhd");
});

for (const script of ["compare-metrics.py", "video-metrics.py"]) {
  test(`${script}: ppd inconsistent with its own geometry is INVALID (exit 2) before scoring`, (t) => {
    const { r, invalid } = runMetrics(script, tampered({ ppd: 67 }));
    if (r.error?.code === "ENOENT") { t.skip("no audit Python (set EENGINE_PYTHON)"); return; }
    assert.equal(r.status, 2, r.stderr || r.stdout);
    assert.match(invalid?.reason ?? "", /disagrees with its own geometry/);
  });

  test(`${script}: geometry that differs from the ColorVideoVDP display model is INVALID (exit 2)`, (t) => {
    const g = geometry();
    const far = { ...g, distanceM: 0.7 };
    const { r, invalid } = runMetrics(script, tampered({ distanceM: 0.7, ppd: Number(geometricPpd(far).toFixed(4)) }));
    if (r.error?.code === "ENOENT") { t.skip("no audit Python (set EENGINE_PYTHON)"); return; }
    if (/pycvvdp unavailable/.test(invalid?.reason ?? "")) { t.skip("pycvvdp not installed in the audit Python"); return; }
    assert.equal(r.status, 2, r.stderr || r.stdout);
    assert.match(invalid?.reason ?? "", /viewing_distance_meters/);
  });
}

test("compare-metrics.py: matching geometry passes the check and fails later on the missing summary, not as INVALID", (t) => {
  const { r, invalid } = runMetrics("compare-metrics.py", GEOMETRY);
  if (r.error?.code === "ENOENT") { t.skip("no audit Python (set EENGINE_PYTHON)"); return; }
  if (/pycvvdp unavailable/.test(invalid?.reason ?? "")) { t.skip("pycvvdp not installed in the audit Python"); return; }
  assert.equal(invalid, undefined, invalid?.reason);
  assert.notEqual(r.status, 0);
  assert.notEqual(r.status, 2);
  assert.match(r.stderr, /summary\.json/);
});
