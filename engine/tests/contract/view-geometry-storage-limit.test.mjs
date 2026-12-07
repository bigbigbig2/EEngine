import assert from "node:assert/strict";
import test from "node:test";
import "../webgpu-test-globals.mjs";
import {
  viewGeometryPipelineLayoutSets,
  viewGeometryStorageBuffersPerStage
} from "../../.test-dist/render/ViewGeometryExecution.js";

const isStorage = (e) => e.buffer?.type === "storage" || e.buffer?.type === "read-only-storage";

test("view geometry storage buffer limit matches the widest pipeline layout and stays <= 10", () => {
  for (const specA of [false, true]) {
    for (const banks of [1, 2, 4]) {
      const counts = viewGeometryPipelineLayoutSets(banks, specA).map((set) =>
        set.reduce((sum, entries) => sum + entries.filter(isStorage).length, 0)
      );
      const widest = Math.max(...counts);
      assert.equal(viewGeometryStorageBuffersPerStage(banks, specA), widest);
      assert.ok(widest <= 10, `expected <= 10 storage buffers per stage (banks=${banks}, specA=${specA}), got ${widest}`);
    }
  }
});
