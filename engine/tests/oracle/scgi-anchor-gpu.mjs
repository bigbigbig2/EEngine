import { ScgiRuntime } from "../../.test-dist/render/gi/ScgiRuntime.js";
import { ScgiAnchors } from "../../.test-dist/render/gi/ScgiAnchors.js";
import { ScgiReceiverSnapshot } from "../../.test-dist/render/gi/ScgiReceiverSnapshot.js";
import { GeometryProductMultiRuntimeV1 } from "../../.test-dist/gpu/GeometryProductMultiRuntime.js";
import { triangleProductFixture } from "../helpers/geometry-product-fixture.mjs";
import { scgiGraphics, scgiCommand, scgiProfile } from "./scgi-fixture.mjs";
import { packGpuInstanceRecord, GPU_INSTANCE_FLAGS } from "../../.test-dist/gpu/GpuInstanceAbi.js";
import {
  GPU_FRAME_INSTANCE_STRIDE,
  GPU_FRAME_INSTANCE_OFFSETS
} from "../../.test-dist/gpu/GpuFrameInstanceAbi.js";
import {
  packGpuMeshletWorkQueueHeader,
  packGpuMeshletRasterWork
} from "../../.test-dist/gpu/GpuMeshletRasterWorkAbi.js";
const identity = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
const check = (condition, message) => {
  if (!condition) throw new Error(message);
};

/** Real resident multi-Product decode and physical relocation, compact ABI.
 * Seed/motion/lifetime semantics are independently covered by R6/publication. */
export async function runScgiAnchorGpuOracle(device) {
  const graphics = scgiGraphics(device),
    runtime = new ScgiRuntime(device, 1),
    resources = [];
  const storage = (data) => {
    const buffer = device.createBuffer({
      size: data.byteLength,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST
    });
    device.queue.writeBuffer(buffer, 0, data);
    resources.push(buffer);
    return buffer;
  };
  const read = (command, source) => {
    const buffer = device.createBuffer({
      size: source.size,
      usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST
    });
    resources.push(buffer);
    command.copyBufferToBuffer(source, 0, buffer, 0, buffer.size);
    return async () => {
      await buffer.mapAsync(GPUMapMode.READ);
      const bytes = buffer.getMappedRange().slice(0);
      buffer.unmap();
      return bytes;
    };
  };
  const visibility = device.createTexture({
    size: [1, 1],
    format: "r32uint",
    usage: GPUTextureUsage.COPY_DST | GPUTextureUsage.TEXTURE_BINDING
  });
  resources.push(visibility);
  device.queue.writeTexture({ texture: visibility }, new Uint32Array([0]), {}, [1, 1]);
  const materials = new Uint32Array(12);
  materials.set([4, 1]);
  materials[5] = 0;
  materials[9] = 23;
  const unused = storage(new Uint32Array(4));
  const input = {
    identities: storage(new Uint32Array([1, 7, 0, 1])),
    materials: storage(materials),
    visibility: visibility.createView(),
    metadata: unused,
    vertices: unused,
    source: [0, 0, 0, 0],
    sourcePayload: [0, 0, 0, 0]
  };
  const view = {
    currentView: identity,
    inverseViewProjection: identity,
    previousView: identity,
    previousProjection: identity,
    previousInverseViewProjection: identity,
    camera: [0, 0, 1],
    previousValid: false
  };
  try {
    const plan = await runtime.configure(
      { enabled: true, hasGeometry: true, hasLitMaterials: true },
      { ...scgiProfile, width: 1, height: 1 }
    );
    await checkProductAnchors(device, graphics, runtime, plan, null, input, view, storage, read);
    return {
      compactProductReceivers: true,
      multiProductExactIdentity: true,
      staleGenerationSlotGroupRejected: true,
      physicalRelocationInvariant: true
    };
  } finally {
    await device.queue.onSubmittedWorkDone();
    runtime.destroy();
    for (const resource of resources) resource.destroy();
    graphics.buffer_allocator_main.destroy();
    graphics.buffer_allocator_staging.destroy();
  }
}

async function checkProductAnchors(device, graphics, runtime, plan, fixture, input, view, storage, read) {
  const products = new GeometryProductMultiRuntimeV1(device);
  try {
    const handles = [];
    const pages = [];
    for (let index = 0; index < 2; index++) {
      const { descriptor, page } = triangleProductFixture();
      descriptor.productId.fill(index + 17);
      const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", page)).slice(0, 16);
      descriptor.pageRecords.set(hash);
      handles.push(
        await products.load({
          descriptor,
          async readPage(pageId) {
            check(pageId === 0, "Product fixture page");
            return {
              productId: descriptor.productId,
              revision: descriptor.revision,
              pageId,
              decodedHash128: hash,
              decodedPageHash128: hash,
              bytes: page.slice().buffer
            };
          },
          release() {}
        })
      );
      pages.push(page);
    }
    const owner = await ScgiAnchors.create(device, plan, true);
    const current = [...identity];
    current[14] = 0.5;
    const values = [];
    for (let index = 0; index < handles.length; index++) {
      const handle = handles[index];
      const frame = new Uint8Array(GPU_FRAME_INSTANCE_STRIDE);
      frame.set(
        packGpuInstanceRecord({
          geometryRecordIndex: handle.assetReferenceBegin,
          geometryGeneration: handle.productGeneration,
          productTableSlot: handle.productTableSlot,
          instanceLifetimeGeneration: 7,
          materialHandle: 0,
          flags: GPU_INSTANCE_FLAGS.Active | GPU_INSTANCE_FLAGS.VirtualGeometry,
          debugId: 0,
          boundsSphere: [0, 0, 0, 1],
          boundsMin: [-1, -1, 0],
          boundsMax: [1, 1, 0],
          currentObjectToWorld: current,
          previousObjectToWorld: current,
          dynamicRevision: 0
        })
      );
      new Float32Array(frame.buffer).set(current, GPU_FRAME_INSTANCE_OFFSETS.objectToClip / 4);
      new DataView(frame.buffer).setUint32(GPU_FRAME_INSTANCE_OFFSETS.generation, 11, true);
      const work = new Uint8Array(56);
      work.set(
        packGpuMeshletWorkQueueHeader({
          attemptedCount: 1,
          writtenCount: 1,
          consumedCount: 0,
          capacity: 1,
          overflowCount: 0,
          generation: 11,
          invalidCount: 0
        })
      );
      work.set(
        packGpuMeshletRasterWork({
          instanceSlot: 0,
          geometrySlot: handle.assetReferenceBegin,
          meshletSlot: products.tableRecord(handle.productTableSlot).groupBegin * 128,
          materialSlotOrRange: 0,
          packedRasterFlags: 0,
          packedProfileLod: 0
        }),
        32
      );
      const binding = products.bindings();
      const product = [binding.metadata, ...binding.banks];
      const productInput = { ...input, instances: storage(frame), work: storage(work), product };
      const evaluate = async (selected, expectedValid = true) => {
        const command = scgiCommand(graphics);
        const tx = runtime.prepare(command, { scene: 1, view: 1 });
        runtime.encode(tx);
        const snapshot = await ScgiReceiverSnapshot.create(device, 1);
        const sourceCopy = storage(new Uint8Array(176));
        command.copyBufferToBuffer(selected.instances, 0, sourceCopy, 0, 176);
        snapshot.encode(command, sourceCopy, selected.identities, selected.materials);
        runtime.attachReceiverSnapshot(tx, snapshot);
        command.observeSubmission({
          submitted: (fence) => snapshot.release(fence),
          aborted: () => snapshot.release(),
          failed: () => {}
        });
        owner.encodeAnchors(tx, selected, view);
        const get = read(command, tx.publication.anchors[0].buffer);
        const getFacts = read(command, snapshot.buffer);
        command.finish();
        await command.gpuDone;
        const bytes = await get();
        const u = new Uint32Array(bytes),
          f = new Float32Array(bytes);
        if (!expectedValid) {
          check(
            u.every((value, lane) => value === (lane % 16 === 7 ? 0xffffffff : 0)),
            "stale Product generation/slot/group fully overwrites invalid anchors"
          );
          return;
        }
        const reference = u.slice(12, 16);
        const facts = new Uint32Array(await getFacts());
        const exact = facts.slice(4, 20);
        exact[6] = reference[1];
        exact[8] = reference[2];
        exact[12] = reference[3];
        exact.fill(0, 13);
        check(
          f[3] === 1 && Math.abs(f[2] - 0.5) < 1e-6,
          `real resident Product position ${index}: ${[...f.slice(0, 4)]}, identity ${[...u.slice(12, 16)]}, reference ${handle.assetReferenceBegin}, slot ${handle.productTableSlot}`
        );
        check(
          exact[4] === handle.productTableSlot &&
            exact[5] === handle.productGeneration &&
            exact[6] === 0 &&
            exact[8] === 0,
          "global Product reference resolves exact local asset zero"
        );
        return exact;
      };
      const before = await evaluate(productInput);
      device.queue.writeBuffer(productInput.instances, 44, new Uint32Array([handle.productGeneration + 100]));
      await evaluate(productInput, false);
      device.queue.writeBuffer(productInput.instances, 44, new Uint32Array([handle.productGeneration]));
      device.queue.writeBuffer(productInput.instances, 168, new Uint32Array([handle.productTableSlot + 100]));
      await evaluate(productInput, false);
      device.queue.writeBuffer(productInput.instances, 168, new Uint32Array([handle.productTableSlot]));
      device.queue.writeBuffer(
        productInput.work,
        40,
        new Uint32Array([(products.tableRecord(handle.productTableSlot).groupBegin + 1) * 128])
      );
      await evaluate(productInput, false);
      device.queue.writeBuffer(
        productInput.work,
        40,
        new Uint32Array([products.tableRecord(handle.productTableSlot).groupBegin * 128])
      );
      // Physical-address perturbation isolates identity from residency. Original
      // pages come from the real owner above; this deliberate address-table input
      // is not evidence for SCGI-2 page-lease/relocation transaction completion.
      const location = handle.residency.pageLocation(0);
      const address = products.pageLocationAddress(handle.productTableSlot, handle.productGeneration, 0);
      const relocated = new Uint8Array(512 + pages[index].byteLength);
      relocated.set(pages[index], 512);
      const replacement = storage(relocated);
      const alteredBanks = [...product];
      alteredBanks[location.bankIndex + 1] = replacement;
      device.queue.writeBuffer(address.buffer, address.byteOffset + 4, new Uint32Array([512]));
      const after = await evaluate({ ...productInput, product: alteredBanks });
      check(
        before.every((value, lane) => value === after[lane]),
        "page relocation preserves exact identity"
      );
      device.queue.writeBuffer(
        address.buffer,
        address.byteOffset + 4,
        new Uint32Array([location.byteOffset])
      );
      values.push(before);
    }
    check(values[0][4] !== values[1][4], "same asset and primitive in different Products never alias");
  } finally {
    await device.queue.onSubmittedWorkDone();
    products.destroy();
  }
}
