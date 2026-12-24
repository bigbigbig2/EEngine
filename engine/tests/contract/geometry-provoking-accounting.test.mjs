import assert from "node:assert/strict";
import test from "node:test";
import { accountMeshletTriangleStreamV5 } from "../../tools/asset-size-geometry.mjs";
import { GEOMETRY_V5_MESHLET_FLAGS } from "../../.test-dist/assets/GeometryAbiV5.js";

test("V5 triangle accounting preserves raw and pre-baked provoking extents and rejects malformed headers", () => {
  const bytes = new ArrayBuffer(128), view = new DataView(bytes);
  const raw = { triangleCount: 3, vertexCount: 5, triangleByteOffset: 16, flags: 0 };
  assert.deepEqual(accountMeshletTriangleStreamV5(view, raw, 28), { streamBytes: 12, provokingBytes: 0 });
  assert.throws(() => accountMeshletTriangleStreamV5(view, raw, 27), /Invalid meshlet triangle extent/);
  const baked = { ...raw, flags: GEOMETRY_V5_MESHLET_FLAGS.provoking8Bit };
  // 3 triangles, 5 slots: 12 rotated-index bytes, 4 header, 8 secondary,
  // 8 reorder, 4 rotations. Only the first 12 bytes are the raw index span.
  view.setUint32(28, 5 | (1 << 16), true);
  assert.deepEqual(accountMeshletTriangleStreamV5(view, baked, 52), { streamBytes: 36, provokingBytes: 24 });
  assert.throws(() => accountMeshletTriangleStreamV5(view, baked, 51), /Invalid meshlet provoking extent/);
  view.setUint32(28, 2, true);
  assert.throws(() => accountMeshletTriangleStreamV5(view, baked, 128), /Invalid meshlet provoking extent/);
  view.setUint32(28, 8, true); // 3 triangles + 5 vertices - 1 is the maximum.
  assert.throws(() => accountMeshletTriangleStreamV5(view, baked, 128), /Invalid meshlet provoking extent/);
  view.setUint32(28, 5 | (3 << 16), true);
  assert.throws(() => accountMeshletTriangleStreamV5(view, baked, 128), /Invalid meshlet provoking extent/);
});
