import assert from "node:assert/strict";
import test from "node:test";
import { instanceSceneFixture } from "../helpers/instance-scene-fixture.mjs";
import { GPU_INSTANCE_FLAGS } from "../../.test-dist/gpu/GpuInstanceAbi.js";
import {
  GPU_INSTANCE_GROUP_EMPTY_SLOT,
  GPU_INSTANCE_GROUP_RECORD_STRIDE,
  GPU_INSTANCE_GROUP_SIZE
} from "../../.test-dist/gpu/GpuInstanceGroups.js";

function makeTransforms(positions) {
  const out = new Float32Array(positions.length * 16);
  for (let i = 0; i < positions.length; i++) {
    const [x, y, z] = positions[i];
    out.set([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, x, y, z, 1], i * 16);
  }
  return out;
}

function makeSource(positions, options = {}) {
  const count = positions.length;
  const boundsSpheres = new Float32Array(count * 4);
  const boundsMin = new Float32Array(count * 3);
  const boundsMax = new Float32Array(count * 3);
  for (let i = 0; i < count; i++) {
    boundsSpheres.set([0, 0, 0, 1], i * 4);
    boundsMin.set([-1, -1, -1], i * 3);
    boundsMax.set([1, 1, 1], i * 3);
  }
  return {
    count,
    geometryHandles: [{}],
    geometryIndices: options.geometryIndices ?? new Uint32Array(count),
    materialHandles: options.materialHandles ?? new Uint32Array(count).fill(1),
    currentTransforms: makeTransforms(positions),
    boundsSpheres,
    boundsMin: options.boundsMin ?? boundsMin,
    boundsMax: options.boundsMax ?? boundsMax,
    flags: options.flags ?? new Uint32Array(count).fill(GPU_INSTANCE_FLAGS.Active | GPU_INSTANCE_FLAGS.CastsShadow)
  };
}

function readGroupRecord(bytes, groupId) {
  const view = new DataView(bytes.buffer, bytes.byteOffset + groupId * GPU_INSTANCE_GROUP_RECORD_STRIDE, GPU_INSTANCE_GROUP_RECORD_STRIDE);
  const meta = view.getUint32(12, true);
  return {
    min: [view.getFloat32(0, true), view.getFloat32(4, true), view.getFloat32(8, true)],
    max: [view.getFloat32(16, true), view.getFloat32(20, true), view.getFloat32(24, true)],
    count: meta & 0xff,
    flagsAnd: (meta >>> 8) & 0xffff,
    unbounded: (meta & 0x01000000) !== 0,
    flagsUnion: view.getUint32(28, true)
  };
}

test("GpuScene spatial groups partition cells, separate opaque/transparent, and track flags_union/flags_and", () => {
  const f = instanceSceneFixture();
  const cmd = f.command();
  const positions = [
    [2, 0, 3],
    [10, 2, 5],
    [200, 0, 0],
    [4, 1, 4]
  ];
  const flags = new Uint32Array([
    GPU_INSTANCE_FLAGS.Active | GPU_INSTANCE_FLAGS.CastsShadow,
    GPU_INSTANCE_FLAGS.Active | GPU_INSTANCE_FLAGS.CastsShadow | GPU_INSTANCE_FLAGS.DoubleSided,
    GPU_INSTANCE_FLAGS.Active | GPU_INSTANCE_FLAGS.CastsShadow,
    GPU_INSTANCE_FLAGS.Active | GPU_INSTANCE_FLAGS.Transparent
  ]);
  const handle = f.scene.instantiate(makeSource(positions, { flags }), cmd);
  cmd.finish();

  const bindings = f.scene.instanceGroups(handle);
  // Cell (0,0) opaque (2), Cell (3,0) opaque (1), Cell (0,0) transparent (1) -> 3 groups
  assert.equal(bindings.groupCount, 3);
  const g0 = readGroupRecord(bindings.groups.bytes, 0);
  const g1 = readGroupRecord(bindings.groups.bytes, 1);
  const g2 = readGroupRecord(bindings.groups.bytes, 2);

  assert.equal(g0.count, 2);
  assert.ok(g0.min[0] <= 1 && g0.max[0] >= 11);
  assert.equal((g0.flagsUnion & GPU_INSTANCE_FLAGS.Transparent) === 0, true);
  assert.equal((g0.flagsUnion & GPU_INSTANCE_FLAGS.DoubleSided) !== 0, true);
  assert.equal((g0.flagsAnd & GPU_INSTANCE_FLAGS.DoubleSided) === 0, true);
  assert.equal((g0.flagsAnd & GPU_INSTANCE_FLAGS.CastsShadow) !== 0, true);

  assert.equal(g1.count, 1);
  assert.ok(g1.min[0] <= 199 && g1.max[0] >= 201);

  assert.equal(g2.count, 1);
  assert.equal((g2.flagsUnion & GPU_INSTANCE_FLAGS.Transparent) !== 0, true);
  assert.equal((g2.flagsAnd & GPU_INSTANCE_FLAGS.Transparent) !== 0, true);

  const memberWords = new Uint32Array(bindings.members.bytes.buffer);
  assert.equal(memberWords[2], GPU_INSTANCE_GROUP_EMPTY_SLOT);
  assert.equal(memberWords[GPU_INSTANCE_GROUP_SIZE + 1], GPU_INSTANCE_GROUP_EMPTY_SLOT);

  f.scene.destroy();
  assert.equal(f.scene.evidence().allocatedBytes, 0);
});

test("GpuScene patch updates only touched spatial groups and rolls back cleanly on abort", () => {
  const f = instanceSceneFixture();
  const initCmd = f.command();
  const handle = f.scene.instantiate(
    makeSource([
      [0, 0, 0],
      [100, 0, 0]
    ]),
    initCmd
  );
  initCmd.finish();

  const before = readGroupRecord(f.scene.instanceGroups(handle).groups.bytes, 0);
  assert.ok(before.max[0] < 2);

  // Aborted transform patch (even if flushed into the aborted command) must not mutate committed group bounds.
  const abortCmd = f.command();
  f.scene.patch(
    handle,
    {
      frameId: 2,
      transforms: {
        indices: new Uint32Array([0]),
        transforms: makeTransforms([[50, 0, 0]])
      }
    },
    abortCmd
  );
  f.scene.instanceGroups(handle, abortCmd);
  abortCmd.abort();

  // Subsequent unrelated visibility patch on group 1 should not inherit aborted group 0 bounds.
  const commitCmd = f.command();
  f.scene.patch(
    handle,
    {
      frameId: 3,
      visibility: {
        indices: new Uint32Array([1]),
        flags: new Uint32Array([0]) // deactivate instance 1
      }
    },
    commitCmd
  );
  f.scene.instanceGroups(handle, commitCmd);
  commitCmd.finish();

  const g0 = readGroupRecord(f.scene.instanceGroups(handle, commitCmd).groups.bytes, 0);
  const g1 = readGroupRecord(f.scene.instanceGroups(handle, commitCmd).groups.bytes, 1);
  assert.ok(g0.max[0] < 2, "aborted transform must remain rolled back");
  assert.equal(g1.flagsUnion, 0, "deactivated group must report flags_union == 0");

  // Committed transform patch updates group 0 bounds incrementally.
  const moveCmd = f.command();
  f.scene.patch(
    handle,
    {
      frameId: 4,
      transforms: {
        indices: new Uint32Array([0]),
        transforms: makeTransforms([[30, 5, -10]])
      }
    },
    moveCmd
  );
  f.scene.instanceGroups(handle, moveCmd);
  moveCmd.finish();

  const movedG0 = readGroupRecord(f.scene.instanceGroups(handle, moveCmd).groups.bytes, 0);
  assert.ok(movedG0.min[0] <= 29 && movedG0.max[0] >= 31);
  assert.ok(movedG0.min[1] <= 4 && movedG0.max[1] >= 6);
  assert.ok(movedG0.min[2] <= -11 && movedG0.max[2] >= -9);

  f.scene.destroy();
  assert.equal(f.scene.evidence().allocatedBytes, 0);
});

test("GpuScene append, remove, reconcile, and release retire spatial group buffers cleanly", async () => {
  const f = instanceSceneFixture();
  const c1 = f.command();
  const handle = f.scene.instantiate(makeSource([[0, 0, 0], [10, 0, 0]]), c1);
  c1.finish();
  c1.complete();

  const firstGroups = f.scene.instanceGroups(handle).groups;
  assert.equal(f.scene.instanceGroups(handle).groupCount, 1);

  // Append into a second cell -> 2 groups, old group buffers retire after fence.
  const c2 = f.command();
  f.scene.append(handle, makeSource([[200, 0, 0]]), new Uint32Array([1, 1]), c2);
  // Candidate domain is visible before commit.
  assert.equal(f.scene.instanceGroups(handle).groupCount, 2);
  c2.finish();
  c2.complete();
  await Promise.resolve();
  assert.equal(firstGroups.destroyed, true);

  // Remove with abort restores prior groupCount.
  const c3 = f.command();
  f.scene.remove(handle, new Uint32Array([2]), c3);
  assert.equal(f.scene.instanceGroups(handle).groupCount, 1);
  c3.abort();
  assert.equal(f.scene.instanceGroups(handle).groupCount, 2);

  // Committed remove drops back to 1 group.
  const c4 = f.command();
  f.scene.remove(handle, new Uint32Array([2]), c4);
  c4.finish();
  c4.complete();
  await Promise.resolve();
  assert.equal(f.scene.instanceGroups(handle).groupCount, 1);

  // Reconcile adding 2 new instances in distant cells.
  const c5 = f.command();
  f.scene.reconcile(
    handle,
    makeSource([[0, 0, 0], [10, 0, 0], [300, 0, 0], [-300, 0, 0]]),
    new Int32Array([0, 1, -1, -1]),
    5,
    c5
  );
  c5.finish();
  c5.complete();
  await Promise.resolve();
  assert.equal(f.scene.instanceGroups(handle).groupCount, 3);

  const c6 = f.command();
  f.scene.release(handle, c6);
  c6.finish();
  c6.complete();
  await Promise.resolve();

  f.scene.destroy();
  assert.equal(f.scene.evidence().allocatedBytes, 0);
  assert.equal(f.scene.evidence().retiringBytes, 0);
});

test("GpuScene spatial groups apply column-major rotation/shear transforms and fail-open on huge world bounds", () => {
  const f = instanceSceneFixture();
  const cmd = f.command();
  // Column-major affine transform:
  //   col0 = (0, 2, 0)   -> local X maps to +2Y
  //   col1 = (-3, 0, 5)  -> local Y maps to -3X + 5Z (asymmetric rotation + shear)
  //   col2 = (1, 0, 0)   -> local Z maps to +1X
  //   trans = (10, 20, 30)
  // Off-origin local AABB: min = (1, 10, -2), max = (3, 14, 2).
  // A transposed 3x3 read would put world X/Z in completely different cells and miss corners.
  const m = [
    0, 2, 0, 0,
    -3, 0, 5, 0,
    1, 0, 0, 0,
    10, 20, 30, 1
  ];
  const localMin = [1, 10, -2];
  const localMax = [3, 14, 2];

  // Exact 8-corner ground truth under column-major matrix m.
  let expectedMin = [Infinity, Infinity, Infinity];
  let expectedMax = [-Infinity, -Infinity, -Infinity];
  for (let corner = 0; corner < 8; corner++) {
    const lx = (corner & 1) ? localMax[0] : localMin[0];
    const ly = (corner & 2) ? localMax[1] : localMin[1];
    const lz = (corner & 4) ? localMax[2] : localMin[2];
    const wx = m[0] * lx + m[4] * ly + m[8] * lz + m[12];
    const wy = m[1] * lx + m[5] * ly + m[9] * lz + m[13];
    const wz = m[2] * lx + m[6] * ly + m[10] * lz + m[14];
    expectedMin = [Math.min(expectedMin[0], wx), Math.min(expectedMin[1], wy), Math.min(expectedMin[2], wz)];
    expectedMax = [Math.max(expectedMax[0], wx), Math.max(expectedMax[1], wy), Math.max(expectedMax[2], wz)];
  }
  // Instance 1 has world translation >= 1e19 -> must fail open (unbounded = true) in its own distant cell.
  const transforms = new Float32Array(32);
  transforms.set(m, 0);
  transforms.set([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 2e19, 0, 0, 1], 16);

  const handle = f.scene.instantiate(
    {
      count: 2,
      geometryHandles: [{}],
      geometryIndices: new Uint32Array([0, 0]),
      materialHandles: new Uint32Array([1, 1]),
      currentTransforms: transforms,
      boundsSpheres: new Float32Array([2, 12, 0, 5, 0, 0, 0, 1]),
      boundsMin: new Float32Array([...localMin, -1, -1, -1]),
      boundsMax: new Float32Array([...localMax, 1, 1, 1]),
      flags: new Uint32Array([
        GPU_INSTANCE_FLAGS.Active | GPU_INSTANCE_FLAGS.CastsShadow,
        GPU_INSTANCE_FLAGS.Active | GPU_INSTANCE_FLAGS.CastsShadow
      ])
    },
    cmd
  );
  cmd.finish();

  const bindings = f.scene.instanceGroups(handle);
  assert.equal(bindings.groupCount, 2);
  const memberWords = new Uint32Array(bindings.members.bytes.buffer);
  const groupForInstance0 = memberWords[0] === 0 ? 0 : 1;
  const groupForInstance1 = 1 - groupForInstance0;
  const gRotated = readGroupRecord(bindings.groups.bytes, groupForInstance0);
  const gHuge = readGroupRecord(bindings.groups.bytes, groupForInstance1);

  assert.equal(gRotated.unbounded, false);
  for (let axis = 0; axis < 3; axis++) {
    assert.ok(
      gRotated.min[axis] <= expectedMin[axis] + 1e-4,
      `axis ${axis} min ${gRotated.min[axis]} must conservatively enclose ${expectedMin[axis]}`
    );
    assert.ok(
      gRotated.max[axis] >= expectedMax[axis] - 1e-4,
      `axis ${axis} max ${gRotated.max[axis]} must conservatively enclose ${expectedMax[axis]}`
    );
    // Tightness: must be within 1e-2 of the exact 8-corner world AABB (would differ by > 50 if transposed!).
    assert.ok(
      Math.abs(gRotated.min[axis] - expectedMin[axis]) < 1e-2 &&
        Math.abs(gRotated.max[axis] - expectedMax[axis]) < 1e-2,
      `axis ${axis} group AABB [${gRotated.min[axis]}, ${gRotated.max[axis]}] does not match exact [${expectedMin[axis]}, ${expectedMax[axis]}]`
    );
  }
  assert.equal(gHuge.unbounded, true, "world center >= 1e19 must mark group unbounded to match GPU fail-open");

  f.scene.destroy();
  assert.equal(f.scene.evidence().allocatedBytes, 0);
});
