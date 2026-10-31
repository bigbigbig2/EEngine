import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { fileURLToPath } from "node:url";

for (const name of [
  "build-native-cooker",
  "build-web-geometry-cooker-oracle",
  "publish-web-geometry-cooker",
  "build-geometry-meshlet-reference-harness",
  "build-geometry-model-reference-harness",
  "build-geometry-shader-reference-harness",
  "validate-geometry-function-map",
]) {
  test(`${name} requires an explicitly configured upstream source root`, () => {
    const script = new URL(`../../engine/tools/${name}.mjs`, import.meta.url);
    const result = spawnSync(process.execPath, [fileURLToPath(script)], {
      encoding: "utf8",
      windowsHide: true,
      timeout: 10_000,
      env: { ...process.env, UPSTREAM_GEOMETRY_SOURCE_DIR: "" },
    });
    assert.equal(result.error, undefined);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /Set UPSTREAM_GEOMETRY_SOURCE_DIR to the pinned upstream checkout/);
  });
}
