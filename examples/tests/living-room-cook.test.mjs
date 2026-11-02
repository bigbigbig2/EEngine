import assert from "node:assert/strict";
import test from "node:test";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const run = promisify(execFile);
const script = fileURLToPath(new URL("../modules/xegtao-living-room/cook.mjs", import.meta.url));
const receipt = new URL("../../.local/assets/xegtao-living-room/scene-info.json", import.meta.url);
const readReceipt = () =>
  readFile(receipt).catch((error) => {
    if (error.code !== "ENOENT") throw error;
    return undefined;
  });
const sourceHash = "ca63016604a24a317ed452c7194bbcc3fb7f7c3af2f233a933ba9027aa7e758e";

test("living-room cooking requires the original source and preserves publication on missing/wrong inputs", async () => {
  const directory = await mkdtemp(join(tmpdir(), "eengine-living-room-"));
  const before = await readReceipt();
  try {
    const source = join(directory, "original source.glb");
    await assert.rejects(run(process.execPath, [script, source], { windowsHide: true }), (error) => {
      assert.match(error.stderr, /Living-room source is missing/);
      assert.ok(error.stderr.includes(sourceHash));
      assert.ok(error.stderr.includes("npm run cook:ao-room"));
      return true;
    });
    await writeFile(source, "not the original living-room GLB");
    await assert.rejects(run(process.execPath, [script, source], { windowsHide: true }), (error) => {
      assert.match(error.stderr, /Living-room source SHA256 mismatch/);
      assert.ok(error.stderr.includes(sourceHash));
      return true;
    });
    assert.deepEqual(await readReceipt(), before);
  } finally {
    assert.equal(dirname(await realpath(directory)), await realpath(tmpdir()));
    assert.ok(basename(directory).startsWith("eengine-living-room-"));
    await rm(directory, { recursive: true, force: true });
  }
});
