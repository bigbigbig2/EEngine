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
    // selection (6 + banks) + hzb (3) + dispatch (1)
    assert.equal(viewGeometryStorageBuffersPerStage(banks), banks + 10);
  }
});
