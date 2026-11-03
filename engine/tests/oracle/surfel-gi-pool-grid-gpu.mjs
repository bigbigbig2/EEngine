import assert from "node:assert/strict";
import { GraphicsContext } from "../../.test-dist/gpu/GraphicsContext.js";
import { GPUCommandContext } from "../../.test-dist/framegraph/GPUCommandContext.js";
import { SurfelGiPool } from "../../.test-dist/render/gi/surfel/SurfelGiPool.js";
import { SurfelGiSpawn } from "../../.test-dist/render/gi/surfel/SurfelGiSpawn.js";
import { SurfelGiGrid } from "../../.test-dist/render/gi/surfel/SurfelGiGrid.js";
import { surfelGridWgsl } from "../../.test-dist/shaders/surfel_grid.js";

export async function runSurfelGiPoolGridGpu(device) {
  const graphics = new GraphicsContext(device),
    pool = new SurfelGiPool(device, 96);
  const grid = await SurfelGiGrid.create(pool, 8);
  const spawn = await SurfelGiSpawn.create(pool, grid.buffer, 8);
  const candidates = device.createBuffer({
    label: "Surfel oracle/frozen candidate seeds",
    size: 96 * 400,
    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST
  });
  const identity = device.createBuffer({
    label: "Surfel oracle/current identity",
    size: 48,
    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST
  });
  const rows = new Uint32Array(96 * 100),
    floats = new Float32Array(rows.buffer);
  const lineage = new Uint32Array([1, 1, 0, 1, 1, 1, 0, 1, 1, 1, 0, 0]);
  const positions = [];
  for (let i = 0; i < 96; i++) {
    const at = i * 100;
    rows[at] = 1;
    const p = i < 70 ? [-0.04, 0.01, 0.01] : [(i - 82) * 0.7, -0.04, (i % 3) * 0.11];
    positions.push(p);
    floats.set([...p, 0, 0, 0, 1, 0], at + 4);
    rows.set(lineage, at + 12);
    floats.set([0.5, 0.25, 0, 1], at + 24);
    for (let j = 0; j < 64; j++) floats[at + 28 + j] = 1;
    for (let j = 64; j < 72; j++) floats[at + 28 + j] = 8;
  }
  device.queue.writeBuffer(candidates, 0, rows);
  device.queue.writeBuffer(identity, 0, lineage);
  const read = async (buffer) => {
    const destination = device.createBuffer({
      size: buffer.size,
      usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ
    });
    try {
      const command = GPUCommandContext.create(graphics, "Renderer/visibility-frame");
      command.copyBufferToBuffer(buffer, 0, destination, 0, buffer.size);
      command.finish();
      await command.gpuDone;
      await destination.mapAsync(GPUMapMode.READ);
      const value = destination.getMappedRange().slice(0);
      destination.unmap();
      return value;
    } finally {
      destination.destroy();
    }
  };
  const origin = [0.001, 0.001, 0.001];
  const frame = async (serial, previousParity, parity, count) => {
    const command = GPUCommandContext.create(graphics, "Renderer/visibility-frame");
    spawn.prepare(command, candidates, identity, [0, 0, 0], origin, serial, previousParity, parity, count, 1);
    spawn.allocate(command, candidates, identity, count);
    grid.encode(command, [0, 0, 0], parity);
    command.finish();
    await command.gpuDone;
  };
  try {
    await frame(1, 1, 0, 96);
    const controls = new Uint32Array(await read(pool.control));
    assert.equal(controls[0], 0);
    assert.equal(controls[1], 96);
    assert.equal(controls[2], 96);
    assert.equal(controls[8], 0, "grid complete membership capacity");
    const world = new Uint32Array(await read(pool.buffer));
    const data = new Uint32Array(await read(grid.buffer));
    const cellCount = 8 * 32768,
      list = cellCount + 1;
    const actual = Array.from(
      { length: cellCount },
      (_, cell) => new Set(data.subarray(list + data[cell], list + data[cell + 1]))
    );
    const expected = Array.from({ length: cellCount }, () => new Set());
    // Independent brute force against all 8*32^3 AABBs, rather than reusing the
    // shader's integer candidate-box traversal. Restrict only donor cascades.
    for (let lane = 0; lane < 96; lane++) {
      const slot = world[pool.layout.active[0] + lane];
      const p = Array.from(new Float32Array(world.buffer, (pool.layout.spatial + slot * 8) * 4, 3));
      const relative = p.map((x, a) => x - Math.fround(origin[a]));
      const coord = relative.map((x) => Math.floor(x / 0.2));
      const cf = Math.log2(Math.max(...coord.map((x) => Math.abs(x + 0.5))) / 16);
      const c0 = Math.max(0, Math.min(7, Math.ceil(Math.max(0, cf - 0.2))));
      const c1 = Math.max(0, Math.min(7, Math.ceil(Math.max(0, cf + 0.2))));
      const radius = 0.24 * Math.max(1, Math.hypot(...p) / 3.2);
      for (const cascade of new Set([c0, c1])) {
        const scale = 2 ** cascade,
          half = 0.1 * scale;
        for (let z = 0; z < 32; z++)
          for (let y = 0; y < 32; y++)
            for (let x = 0; x < 32; x++) {
              const center = [x, y, z].map((v, a) => Math.fround(origin[a]) + (v + 0.5 - 16) * 0.2 * scale);
              const local = p.map((v, a) => v - center[a]);
              const offset = local.map((v) => v - Math.max(-half, Math.min(half, v)));
              if (Math.hypot(...offset) * (1 + Math.abs(offset[2]) * 2) < radius)
                expected[x + y * 32 + z * 1024 + cascade * 32768].add(slot);
            }
      }
    }
    let membership = 0,
      maximum = 0;
    for (let cell = 0; cell < cellCount; cell++) {
      assert.deepEqual(
        [...actual[cell]].sort((a, b) => a - b),
        [...expected[cell]].sort((a, b) => a - b),
        `cell ${cell}`
      );
      assert.equal(
        data[cell + 1] - data[cell],
        actual[cell].size,
        "no duplicate membership or scatter holes"
      );
      maximum = Math.max(maximum, actual[cell].size);
      membership += actual[cell].size;
    }
    assert.equal(controls[9], membership);
    assert.ok(maximum >= 70, "cell lists do not truncate at 64");
    // Full pool rejects new requests, preserving all existing slots.
    await frame(2, 0, 1, 96);
    const full = new Uint32Array(await read(pool.control));
    assert.equal(full[1], 96);
    assert.equal(full[2], 0);
    assert.equal(full[4], 96);
    // Current instance revision retires every old slot. New seeds initialize both
    // numeric/radial roles directly; no old slot history survives ABA reuse.
    lineage[8]++;
    device.queue.writeBuffer(identity, 0, lineage);
    for (let i = 0; i < 96; i++) rows.set(lineage, i * 100 + 12);
    device.queue.writeBuffer(candidates, 0, rows);
    await frame(3, 1, 0, 16);
    const retired = new Uint32Array(await read(pool.control));
    assert.equal(retired[3], 96);
    assert.equal(retired[2], 16);
    assert.equal(retired[1], 16);
    assert.equal(retired[0], 80);
    const frozenSeed = [0.125, 0.5, 0.75, 4];
    for (let i = 0; i < 96; i++) {
      rows[i * 100 + 1] = world[pool.layout.active[0]];
      floats.set(frozenSeed, i * 100 + 24);
    }
    // A parent can be killed/reused after Find has copied its numeric seed.
    // Force complete same-frame retirement/allocation at full capacity, then
    // check both roles and guiding: no post-retirement parent dereference.
    lineage[8]++;
    device.queue.writeBuffer(identity, 0, lineage);
    for (let i = 0; i < 96; i++) rows.set(lineage, i * 100 + 12);
    device.queue.writeBuffer(candidates, 0, rows);
    await frame(4, 0, 1, 96);
    const seeded = new Float32Array(await read(pool.buffer)),
      seededWords = new Uint32Array(seeded.buffer);
    for (let lane = 0; lane < 96; lane++) {
      const slot = seededWords[pool.layout.active[1] + lane];
      for (const parity of [0, 1]) {
        assert.deepEqual(
          [
            ...seeded.slice(
              pool.layout.moments[parity] + slot * 12,
              pool.layout.moments[parity] + slot * 12 + 4
            )
          ],
          frozenSeed
        );
        assert.ok(
          seeded
            .slice(pool.layout.radial[parity] + slot * 64, pool.layout.radial[parity] + (slot + 1) * 64)
            .every((v) => v === 0)
        );
      }
      assert.equal(seeded[pool.layout.guiding + slot * 72], 1);
      assert.equal(seeded[pool.layout.guiding + slot * 72 + 64], 8);
    }
    // Force all diagnostic slot generations through u32 wrap before recycling.
    // No persistent generation reference crosses allocation; both numeric and
    // radial roles are overwritten before any later consumer can observe them.
    for (let slot = 0; slot < 96; slot++) {
      device.queue.writeBuffer(
        pool.buffer,
        (pool.layout.lifecycle + slot * 12 + 10) * 4,
        new Uint32Array([0xffffffff])
      );
    }
    lineage[8]++;
    device.queue.writeBuffer(identity, 0, lineage);
    for (let i = 0; i < 96; i++) rows.set(lineage, i * 100 + 12);
    device.queue.writeBuffer(candidates, 0, rows);
    await frame(0xffffffff, 1, 0, 16);
    const wrapped = new Uint32Array(await read(pool.buffer));
    for (let lane = 0; lane < 16; lane++) {
      const slot = wrapped[pool.layout.active[0] + lane];
      assert.equal(wrapped[pool.layout.lifecycle + slot * 12 + 10], 1);
      assert.equal(wrapped[pool.layout.spatial + slot * 8 + 3], 0xffffffff);
    }
    await frame(0, 0, 1, 0);
    const afterWrap = new Uint32Array(await read(pool.control));
    assert.equal(afterWrap[1], 16, "frame wrap does not retire valid cache");
    assert.equal(afterWrap[8], 0);
    // Inject counted memberships, not a smaller production capacity. Exercise
    // the real scan/collect/prefix/merge with u32 overflow and sentinel tails.
    const group0 = device.createBindGroupLayout({ entries: [] });
    const group1 = device.createBindGroupLayout({
      entries: [
        ...[0, 1, 2].map((binding) => ({
          binding,
          visibility: GPUShaderStage.COMPUTE,
          buffer: { type: "storage" }
        })),
        { binding: 3, visibility: GPUShaderStage.COMPUTE, buffer: { type: "uniform" } }
      ]
    });
    const module = device.createShaderModule({ code: surfelGridWgsl(pool.layout, 8) });
    const pipelineLayout = device.createPipelineLayout({ bindGroupLayouts: [group0, group1] });
    const entries = ["grid_scan", "grid_collect", "grid_prefix_sums", "grid_merge", "grid_slot"];
    const pipelines = [];
    for (const entryPoint of entries)
      pipelines.push(
        await device.createComputePipelineAsync({
          layout: pipelineLayout,
          compute: { module, entryPoint }
        })
      );
    const group = device.createBindGroup({
      layout: group1,
      entries: [pool.buffer, grid.buffer, pool.control, grid.frame].map((buffer, binding) => ({
        binding,
        resource: { buffer }
      }))
    });
    const listCapacity = (cellCount + 1) * 64;
    const counts = new Uint32Array(cellCount + 1);
    counts[0] = 0xffffff00;
    counts[511] = 0x1000;
    counts[cellCount - 1] = 0xffffffff;
    device.queue.writeBuffer(grid.buffer, 0, counts);
    device.queue.writeBuffer(grid.buffer, list * 4, new Uint32Array([0xdeadbeef]));
    const overflowCommand = GPUCommandContext.create(graphics, "Renderer/visibility-frame");
    const sizes = [grid.segments, Math.ceil(grid.segments / 64), 1, Math.ceil((cellCount + 1) / 256), 1];
    for (let i = 0; i < entries.length; i++) {
      const pass = overflowCommand.gpu_encoder.beginComputePass();
      pass.setPipeline(pipelines[i]);
      pass.setBindGroup(1, group);
      pass.dispatchWorkgroups(sizes[i]);
      pass.end();
    }
    overflowCommand.finish();
    await overflowCommand.gpuDone;
    const overflow = new Uint32Array(await read(pool.control));
    const saturated = new Uint32Array(await read(grid.buffer));
    assert.equal(overflow[8] & 1, 1, "overflow invalidates the whole grid");
    assert.equal(overflow[9], listCapacity + 1, "saturating prefix never wraps u32");
    assert.equal(saturated[cellCount], listCapacity + 1, "non-block-aligned sentinel included");
    assert.equal(saturated[list], 0xdeadbeef, "fault prevents all scatter writes");
    // Rebuild from actual active membership: clear removes only grid fault,
    // the pool survives and the next complete publication is usable again.
    const recoveryCommand = GPUCommandContext.create(graphics, "Renderer/visibility-frame");
    grid.encode(recoveryCommand, [0, 0, 0], 1);
    recoveryCommand.finish();
    await recoveryCommand.gpuDone;
    const recovered = new Uint32Array(await read(pool.control));
    assert.equal(recovered[8], 0);
    assert.ok(recovered[9] > 0 && recovered[9] < listCapacity);
    return {
      capacity: 96,
      membership,
      maximumCellOccupancy: maximum,
      exactCells: cellCount,
      retired: retired[3],
      activeAfterReuse: retired[1],
      generationAndFrameWrap: true,
      frozenParentKillReuse: true,
      overflowWholeGridRejectionAndRecovery: true
    };
  } finally {
    spawn.destroy();
    grid.destroy();
    pool.destroy();
    candidates.destroy();
    identity.destroy();
    graphics.destroy();
  }
}
