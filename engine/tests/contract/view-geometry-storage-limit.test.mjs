import assert from "node:assert/strict";
import test from "node:test";
import "../webgpu-test-globals.mjs";
import {
  viewGeometryPipelineLayoutSets,
  viewGeometryStorageBuffersPerStage
} from "../../.test-dist/render/ViewGeometryExecution.js";

const isStorage = (e) => e.buffer?.type === "storage" || e.buffer?.type === "read-only-storage";

test("view geometry storage buffer limit matches the widest pipeline layout", () => {
  for (const banks of [1, 2, 4]) {
    const counts = viewGeometryPipelineLayoutSets(banks).map((set) =>
      set.reduce((sum, entries) => sum + entries.filter(isStorage).length, 0)
    );
    assert.equal(viewGeometryStorageBuffersPerStage(banks), Math.max(...counts));
    // W2.1: selection no longer binds geometry banks (7 + hzb 3 + dispatch 1 = 11); packet binds 6 + banks + dispatch 1.
    assert.equal(viewGeometryStorageBuffersPerStage(banks), Math.max(11, banks + 7));
  }
});
