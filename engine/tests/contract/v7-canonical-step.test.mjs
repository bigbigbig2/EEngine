import assert from "node:assert/strict";
import test from "node:test";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join, relative, sep } from "node:path";
import { NATIVE_TOOL_OUTPUTS, nativeToolPath } from "../../tools/native-tool-paths.mjs";

// M2-1c-i: native `--pack-format 7` accepts canonical (OECAN003) input and an explicit
// `--position-step-log2 <k>` (step = 2^k m). Without it the default rule (0.125 mm / largest
// placement scale) applies, so exactly one explicit k reproduces the default output byte for byte,
// and any other k must change the output.
const root = fileURLToPath(new URL("../../../", import.meta.url));
const out = join(root, ".local/v7-canonical-step");
const cooker = nativeToolPath(NATIVE_TOOL_OUTPUTS.cooker, "EENGINE_NATIVE_COOKER_OUTPUT");
const input = join(root, "engine/tests/fixtures/vegetation-pack-v7/opaque-part.canonical");

const walk = (dir) => readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(join(dir, e.name)) : [join(dir, e.name)]));
function cook(name, extra = []) {
  const dir = join(out, name);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  const r = spawnSync(cooker, [input, "--out", dir, "--threads", "2", "--pack-format", "7", "--canonical-input", "1", ...extra], { encoding: "utf8" });
  return { r, dir };
}
function digest(dir) {
  return walk(dir).map((f) => `${relative(dir, f).split(sep).join("/")} ${createHash("sha256").update(readFileSync(f)).digest("hex")}`).sort().join("\n");
}
const packsOf = (dir) => walk(dir).filter((f) => f.endsWith(".oegpack"));

test("M2-1c-i: canonical input cooks to OEGPACK 7 and validates; explicit step matches default, other steps differ", { timeout: 300_000 }, (t) => {
  if (!existsSync(cooker)) return t.skip("native cooker not built");
  const base = cook("default");
  assert.equal(base.r.status, 0, base.r.stderr);
  const packs = packsOf(base.dir);
  assert.equal(packs.length, 1);
  const v = spawnSync(cooker, ["validate", packs[0]], { encoding: "utf8" });
  assert.equal(v.status, 0, `validate failed: ${v.stderr}`);
  const expected = digest(base.dir);

  const matches = [];
  for (let k = -24; k <= -4; ++k) {
    const c = cook(`k${-k}`, ["--position-step-log2", String(k)]);
    assert.equal(c.r.status, 0, `k=${k}: ${c.r.stderr}`);
    if (digest(c.dir) === expected) matches.push(k);
  }
  assert.equal(matches.length, 1, `exactly one explicit step must reproduce the default, got [${matches}]`);
  const k = matches[0];
  for (const other of [k - 1, k + 1]) {
    const c = cook(`other${-other}`, ["--position-step-log2", String(other)]);
    assert.equal(c.r.status, 0, c.r.stderr);
    assert.notEqual(digest(c.dir), expected, `k=${other} must change the output`);
  }
  // Negative cases.
  for (const bad of [["--position-step-log2", "1"], ["--position-step-log2", "-41"], ["--position-step-log2", "-3x"]]) {
    assert.notEqual(cook("bad", bad).r.status, 0, `${bad.join(" ")} must be rejected`);
  }
  const v6 = spawnSync(cooker, [input, "--out", join(out, "v6"), "--canonical-input", "1", "--pack-format", "6", "--position-step-log2", "-10"], { encoding: "utf8" });
  assert.notEqual(v6.status, 0, "--position-step-log2 without --pack-format 7 must be rejected");
});
