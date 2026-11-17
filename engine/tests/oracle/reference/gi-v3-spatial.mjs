import assert from "node:assert/strict";
import { GiBrickPoolSnapshot } from "../../../.test-dist/render/gi/v3/GiBrickPool.js";
import { GiVoxelStore } from "../../../.test-dist/render/gi/v3/GiVoxelStore.js";
import { GiHybridQuery } from "../../../.test-dist/render/gi/v3/GiHybridQuery.js";
import { geometryQueryCut } from "../../../.test-dist/gpu/GeometryQueryCut.js";
import { planWorldRayMaterials } from "../../../.test-dist/render/rayquery/WorldRayMaterial.js";
import { GPUCommandContext } from "../../../.test-dist/framegraph/GPUCommandContext.js";
import { GI_QUERY_ABI as ABI } from "../../../.test-dist/render/gi/v3/GiQueryAbi.js";

export async function verifyGiSpatial(device, fixture, accounting) {
  const { graphics, source, product, materials, read } = fixture;
  const owners = [],
    buffers = [];
  let command;
  const submit = async (encode) => {
    command = GPUCommandContext.create(graphics, "Renderer/visibility-frame");
    encode(command);
    command.finish();
    await command.gpuDone;
  };
  const makeBuffer = (size, usage) => {
    const buffer = device.createBuffer({ size, usage });
    buffers.push(buffer);
    return buffer;
  };
  const materialPlan = planWorldRayMaterials(materials);
  const directory = makeBuffer(
    materialPlan.directory.byteLength,
    GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST
  );
  device.queue.writeBuffer(directory, 0, materialPlan.directory);
  const epoch = { device: 1, origin: 1, light: 1, environment: 1, camera: 0 };
  const rays = [
    // From coarse space through the fine slab: nearest real hit is in fine.
    { o: [-1.8, -0.753, -0.2], d: [1, 0, 0.2], max: 1.5, t: 1 },
    { o: [1.8, -0.753, -0.2], d: [-1, 0, 0.2], max: 1.5, t: 1 },
    // Plane at a neighbouring brick boundary; +/- zero and reverse travel.
    { o: [0, -0.753, -0.2], d: [0, 0, 1], max: 0.5, t: 0.2 },
    { o: [0, -0.753, 0.2], d: [-0, 0, -1], max: 0.5, t: 0.18 },
    // Exact corner/tie intervals must progress through both fine bricks.
    { o: [-0.1, -0.1, 0.5], d: [1, 1, 0], max: 0.2, miss: true },
    // Leaving fine and returning on a second finite segment never fabricates a hit.
    { o: [-0.9, 0.8, 1.4], d: [-1, 0, 0], max: 1, miss: true }
  ];
  const input = makeBuffer(rays.length * ABI.inputBytes, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST);
  const bytes = new ArrayBuffer(input.size),
    f = new Float32Array(bytes);
  rays.forEach((ray, i) => f.set([...ray.o, 0, ...ray.d, ray.max], i * 20));
  device.queue.writeBuffer(input, 0, bytes);
  const prepareBatch = async (query) => {
    const batch = await query.prepareBatch(
      input,
      {
        rayCount: rays.length,
        queueCapacity: rays.length,
        stepsPerRound: 32,
        rounds: 8,
        epoch,
        maximumBytes: 8 * 1024 ** 2
      },
      accounting
    );
    owners.unshift(batch);
    return batch;
  };
  const windows = [
    {
      key: "0/0/0/0",
      level: 0,
      coord: [0, 0, 0],
      ringIndex: 0,
      bounds: { min: [-1.2, -1.2, -0.3], max: [0, 1.2, 2.1] }
    },
    {
      key: "0/1/0/0",
      level: 0,
      coord: [1, 0, 0],
      ringIndex: 1,
      bounds: { min: [0, -1.2, -0.3], max: [1.2, 1.2, 2.1] }
    },
    {
      key: "1/0/0/0",
      level: 1,
      coord: [0, 0, 0],
      ringIndex: 2,
      bounds: { min: [-2.4, -2.4, -0.6], max: [2.4, 2.4, 4.2] }
    }
  ];
  try {
    command = GPUCommandContext.create(graphics, "Renderer/visibility-frame");
    const snapshot = await GiBrickPoolSnapshot.create({
      device,
      generation: 7,
      bricks: windows,
      source,
      leases: [
        product.residency.retainQueryGeometry(command, undefined, geometryQueryCut(product.descriptor))
      ],
      materialDirectory: directory,
      materialRevision: 1,
      sourceSignature: "spatial",
      referenceCapacity: 4096,
      physicalCapacity: 8,
      maximumBytes: 32 * 1024 ** 2,
      materialLease: { valid: true, isCurrent: () => true, release() {} },
      accounting
    });
    owners.push(snapshot);
    snapshot.encode(command);
    const store = await GiVoxelStore.create({
      source: snapshot,
      materials,
      capacity: { fragmentCapacity: 131072, attachmentCapacity: 262144, maximumBytes: 64 * 1024 ** 2 },
      accounting
    });
    owners.unshift(store);
    store.encode(command);
    command.finish();
    await command.gpuDone;
    assert.equal((await read(store.data))[4], 7);
    const query = await GiHybridQuery.create({
      source: snapshot,
      windows: [{ begin: 0, store }],
      maximumBytes: 8 * 1024 ** 2,
      diagnostics: true,
      accounting
    });
    owners.unshift(query);
    await submit((command) => query.encode(command));
    const batch = await prepareBatch(query);
    await submit((command) => batch.encode(command));
    const output = await read(batch.states),
      result = new Float32Array(output.buffer);
    rays.forEach((ray, i) => {
      const status = output[i * 32 + 24];
      if (ray.miss) assert.equal(status, ABI.status.miss, `spatial empty/tie ${i}`);
      else {
        assert.ok(
          status === ABI.status.exactHit || status === ABI.status.voxelHit,
          `spatial accepted ${i}: ${status}`
        );
        assert.ok(
          Math.abs(result[i * 32 + 28] - ray.t) < 2e-5,
          `nearest across layers ray=${i}: ${result[i * 32 + 28]}`
        );
        assert.ok(
          output[i * 32 + 21] === 0 && output[i * 32 + 22] < 1024,
          "fine window owns hit after coarse entry"
        );
      }
    });
    const nodes = await read(query.nodes);
    // Fields are not interchangeable: each node explicitly stores class and
    // exact spatial coverage; a mixed/fault parent cannot be marked empty.
    assert.ok(
      nodes.some((value, i) => i % ABI.nodeWords === 13 && value === 2),
      "risk hierarchy nonzero"
    );
    command = GPUCommandContext.create(graphics, "Renderer/visibility-frame");
    command.uploadRegions([
      {
        destination: snapshot.rows,
        destinationOffset: 12,
        bytes: new Uint8Array(new Uint32Array([0]).buffer)
      }
    ]);
    const unknown = await GiHybridQuery.create({
      source: snapshot,
      windows: [{ begin: 0, store }],
      maximumBytes: 8 * 1024 ** 2,
      accounting
    });
    owners.unshift(unknown);
    unknown.encode(command);
    command.uploadRegions([
      {
        destination: snapshot.rows,
        destinationOffset: 12,
        bytes: new Uint8Array(new Uint32Array([2]).buffer)
      }
    ]);
    command.finish();
    await command.gpuDone;
    const unknownBatch = await prepareBatch(unknown);
    await submit((command) => unknownBatch.encode(command));
    assert.equal(
      (await read(unknownBatch.states))[24],
      ABI.status.missing,
      "fine Unknown never becomes a coarse accepted occluder or sky"
    );
    // Missing coverage outside the only fine slab intersects actual scene AABB.
    const partial = await GiHybridQuery.create({
      source: snapshot,
      windows: [],
      maximumBytes: 8 * 1024 ** 2,
      accounting
    });
    owners.unshift(partial);
    await submit((command) => partial.encode(command));
    const partialBatch = await prepareBatch(partial);
    await submit((command) => partialBatch.encode(command));
    assert.equal((await read(partialBatch.states))[24], ABI.status.missing);
    return { rays: rays.length, neighbourBricks: true, coarseToFine: true, unknownPriority: true };
  } finally {
    if (command && !command.closed) command.abort();
    // Batches before their query, queries before the store, then M1 snapshot.
    const rank = (owner) => (owner.states ? 0 : owner.distance ? 1 : owner.fragments ? 2 : 3);
    owners.sort((a, b) => rank(a) - rank(b));
    for (const owner of owners) await owner.retire();
    for (const buffer of buffers) buffer.destroy();
  }
}
