import test from "node:test";
import assert from "node:assert/strict";
import { HIERARCHY_LOD_WGSL, hierarchyShadowLodWgsl } from "../../.test-dist/shaders/hierarchy_lod.js";
import { SHADOW_TILE_QUERY_WGSL } from "../../.test-dist/shaders/shadow_tile_domain.js";
import { viewGeometrySelectionWgsl } from "../../.test-dist/shaders/view_geometry_selection.js";

const ORTHOGRAPHIC_ERROR = "return world_error / (*view).orthographic.x * (*view).sse.y;";

test("light-view LOD error is keyed by the shadow-domain flag, not a separate module", () => {
  const shadow = hierarchyShadowLodWgsl();
  // Non-shadow orthographic and perspective code paths stay byte-identical:
  // the only edit is one guarded early return ahead of the original divisor.
  const guard = "if (*view).orthographic.w != 0.0 { return hierarchy_shadow_error(world_error, sphere); }";
  assert.equal(shadow.split(guard).length, 2, "exactly one shadow guard");
  assert.equal(shadow.replace(`${guard}\n    `, ""), HIERARCHY_LOD_WGSL);
  assert.ok(shadow.includes(ORTHOGRAPHIC_ERROR), "non-shadow orthographic divisor must remain");
});

test("shadow error measures the finest intersected selected page with a coarsest fallback", () => {
  assert.match(SHADOW_TILE_QUERY_WGSL, /fn hierarchy_shadow_error\(/);
  assert.match(SHADOW_TILE_QUERY_WGSL, /var texel = hierarchy_shadow_texel\(sphere\);/);
  assert.match(SHADOW_TILE_QUERY_WGSL, /texel = hierarchy_shadow_coarsest_texel\(\)/);
  // Coarse guard pages raster at 32x the fine texel of their clip.
  assert.match(SHADOW_TILE_QUERY_WGSL, /finest = min\(finest, clip\.w \* 32\.0\)/);
});

test("view geometry selection consumes the shadow-aware LOD kernel", () => {
  const wgsl = viewGeometrySelectionWgsl(1);
  assert.ok(wgsl.includes("return hierarchy_shadow_error(world_error, sphere);"));
  assert.equal(wgsl.split("fn hierarchy_projected_error_at_position(").length, 2, "single LOD kernel");
  assert.equal(wgsl.split("fn hierarchy_shadow_error(").length, 2, "single shadow error owner");
});
