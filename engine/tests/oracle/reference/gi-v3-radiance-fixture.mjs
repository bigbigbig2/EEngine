import assert from "node:assert/strict";
import { GPUCommandContext } from "../../../.test-dist/framegraph/GPUCommandContext.js";
import { GeometryQueryInstanceSnapshot } from "../../../.test-dist/gpu/GeometryQueryInstanceSnapshot.js";
import { GiBrickPoolSnapshot } from "../../../.test-dist/render/gi/v3/GiBrickPool.js";
import { GiVoxelStore } from "../../../.test-dist/render/gi/v3/GiVoxelStore.js";
import { geometryQueryCut } from "../../../.test-dist/gpu/GeometryQueryCut.js";
import { planWorldRayMaterials } from "../../../.test-dist/render/rayquery/WorldRayMaterial.js";
import { GiHybridQuery } from "../../../.test-dist/render/gi/v3/GiHybridQuery.js";
import { GraphicsContext } from "../../../.test-dist/gpu/GraphicsContext.js";
import { GeometryProductMultiRuntimeV1 } from "../../../.test-dist/gpu/GeometryProductMultiRuntime.js";
import {
  encodeWebCanonicalGeometryV1,
  encodeWebGeometryCookRecipeV1,
} from "../../../.test-dist/assets/web-cook/wasm/WebGeometryCookerAbi.js";
import { cookWasmGeometryProductRevisionV1 } from "../../../.test-dist/assets/geometry-product/WasmGeometryProductV1.js";

// Actual existing cooked triangle, new independent Scene snapshot: two opposing
// surfaces, no fake query outputs or test-only production branch.
export async function giRadianceFixture(device, fixture, accounting, twoPlanes = true, doubleSided = false) {
  const { materials } = fixture;
  let product = fixture.product,
    products,
    releaseAssets;
  const graphics = new GraphicsContext(device);
  const owners = [],
    buffers = [];
  let command, source, handle;
  const read = async (buffer) => {
    const staging = device.createBuffer({
      size: buffer.size,
      usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST,
    });
    const encoder = device.createCommandEncoder();
    encoder.copyBufferToBuffer(buffer, 0, staging, 0, buffer.size);
    device.queue.submit([encoder.finish()]);
    await staging.mapAsync(GPUMapMode.READ);
    const words = new Uint32Array(staging.getMappedRange()).slice();
    staging.unmap();
    staging.destroy();
    return words;
  };
  try {
    if (fixture.module) {
      const vertices = new Float32Array([
        -1, -1, 1, 0, 0, 1, 1, 0, 0, 1, 0, 0, 0, 0, 1, 1, 1, 1, 1, -1, 1, 0, 0, 1, 1, 0, 0, 1, 1, 0, 0, 0, 1,
        1, 1, 1, -1, 1, 1, 0, 0, 1, 1, 0, 0, 1, 0, 1, 0, 0, 1, 1, 1, 1,
      ]);
      const input = {
        vertices,
        indices: new Uint32Array([0, 1, 2]),
        materialId: 0,
        meshletFlags: 1,
        attributeMask: 15,
        generateNormals: false,
      };
      const revision = await cookWasmGeometryProductRevisionV1(
        fixture.module,
        encodeWebCanonicalGeometryV1([input, input]),
        encodeWebGeometryCookRecipeV1(),
        {
          producerId: "gi-v3-m4-numeric",
          producerVersion: "1",
          revision: 0,
          sourceIdentityKind: "content-sha256",
          sourceIdentityHash: new Uint8Array(32),
          maxDecodedProductBytes: 8 * 1024 ** 2,
        },
      );
      products = new GeometryProductMultiRuntimeV1(device);
      product = await products.load({
        descriptor: revision.product,
        readPage: (p) => revision.readPage(p),
        release: () => revision.release(),
      });
      releaseAssets = await product.residency.retainAssets([0, 1], undefined, true);
    }
    const plan = planWorldRayMaterials(materials);
    const material = device.createBuffer({
      size: plan.directory.byteLength,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
    });
    buffers.push(material);
    device.queue.writeBuffer(material, 0, plan.directory);
    command = GPUCommandContext.create(graphics, "Renderer/visibility-frame");
    const count = twoPlanes ? 2 : 1;
    handle = graphics.gpu_scene.instantiate(
      {
        count,
        geometryHandles: [],
        virtualGeometry: {
          productTableSlot: product.productTableSlot,
          productGeneration: product.productGeneration,
          assetCount: 2,
        },
        geometryIndices: new Uint32Array(count).fill(product.assetReferenceBegin + 1),
        materialHandles: new Uint32Array(count),
        currentTransforms: new Float32Array([
          1,
          0,
          0,
          0,
          0,
          1,
          0,
          0,
          0,
          0,
          1,
          0,
          0,
          0,
          -1,
          1,
          ...(twoPlanes ? [-1, 0, 0, 0, 0, 1, 0, 0, 0, 0, -1, 0, 0, 0, 2, 1] : []),
        ]),
        flags: new Uint32Array(count).fill(doubleSided ? 147 : 131),
        boundsSpheres: new Float32Array(count * 4).fill(2),
        boundsMin: new Float32Array(Array.from({ length: count }, () => [-1, -1, 1]).flat()),
        boundsMax: new Float32Array(Array.from({ length: count }, () => [1, 1, 1]).flat()),
      },
      command,
    );
    source = new GeometryQueryInstanceSnapshot(device, graphics.gpu_scene, handle, accounting, command);
    const snapshot = await GiBrickPoolSnapshot.create({
      device,
      generation: 31,
      source,
      bricks: [
        {
          key: "0/0/0/0",
          level: 0,
          coord: [0, 0, 0],
          ringIndex: 0,
          bounds: { min: [-1.2, -1.2, -0.3], max: [1.2, 1.2, 2.1] },
        },
      ],
      leases: [
        product.residency.retainQueryGeometry(command, undefined, geometryQueryCut(product.descriptor)),
      ],
      materialDirectory: material,
      materialRevision: 1,
      sourceSignature: "M4 opposing planes",
      referenceCapacity: 256,
      physicalCapacity: 2,
      maximumBytes: 8 * 1024 ** 2,
      materialLease: { valid: true, isCurrent: () => true, release() {} },
      accounting,
    });
    owners.push(snapshot);
    snapshot.encode(command);
    const store = await GiVoxelStore.create({
      source: snapshot,
      materials,
      capacity: { fragmentCapacity: 1024, attachmentCapacity: 1024, maximumBytes: 8 * 1024 ** 2 },
      accounting,
    });
    owners.unshift(store);
    store.encode(command);
    command.finish();
    await command.gpuDone;
    assert.equal((await read(store.data))[4], 31, "small real geometry publishes");
    const query = await GiHybridQuery.create({
      source: snapshot,
      windows: [{ begin: 0, store }],
      maximumBytes: 64 * 1024 ** 2,
      accounting,
    });
    owners.unshift(query);
    command = GPUCommandContext.create(graphics, "Renderer/visibility-frame");
    query.encode(command);
    command.finish();
    await command.gpuDone;
    return {
      query,
      store,
      source,
      graphics,
      async retire() {
        for (const owner of owners) await owner.retire();
        source.destroy();
        for (const buffer of buffers) buffer.destroy();
        releaseAssets?.();
        product.release?.();
        products?.destroy();
        graphics.destroy();
      },
    };
  } catch (error) {
    if (command && !command.closed) command.abort();
    for (const owner of owners) await owner.retire();
    source?.destroy();
    for (const buffer of buffers) buffer.destroy();
    releaseAssets?.();
    products?.destroy();
    graphics.destroy();
    throw error;
  }
}
