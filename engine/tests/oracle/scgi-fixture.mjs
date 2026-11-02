import { ScgiReceiverSnapshot } from "../../.test-dist/render/gi/ScgiReceiverSnapshot.js";
import { GPUCommandContext } from "../../.test-dist/framegraph/GPUCommandContext.js";
import { GPUBufferAllocator } from "../../.test-dist/gpu/GPUBufferAllocator.js";
import { GPUStagingBufferAllocator } from "../../.test-dist/gpu/GPUStagingBufferAllocator.js";
import { ScgiSupport } from "../../.test-dist/render/gi/ScgiSupport.js";

export const scgiProfile = {
  width: 7,
  height: 5,
  resolution: 2,
  cascades: 2,
  patches: 8,
  requests: 16,
  bounceRequests: 4,
  updates: 4,
  rayBatch: 8
};

export async function createScgiSupportFixture(device, plan) {
  const owner = await ScgiSupport.create(device, plan);
  return (encoder, world, output) => owner.encode({
    state: "encoded",
    workset: { plan },
    publication: { world: { buffer: world }, supportIndex: { buffer: output } },
    command: { device, gpu_encoder: encoder, clearBuffer: (...args) => encoder.clearBuffer(...args) }
  });
}

/** Real command context and real pooled staging with diagnostics absent.
 * This is a transaction fixture, not a substitute renderer or GI producer. */
export function scgiGraphics(device) {
  return {
    device,
    diagnosticExperiment: {},
    buffer_allocator_main: new GPUBufferAllocator(device),
    buffer_allocator_staging: new GPUStagingBufferAllocator(device)
  };
}

export function scgiCommand(graphics) {
  return GPUCommandContext.create(graphics, "Renderer/visibility-frame");
}

export function scgiWriteKnown(transaction, value) {
  const { command, publication } = transaction;
  const world = publication.world;
  const regions = [
    {
      destination: world.buffer,
      destinationOffset: world.plan.ranges.map.offset,
      bytes: new Uint8Array(new Uint32Array([value, 17]).buffer)
    },
    {
      destination: world.buffer,
      destinationOffset: world.plan.ranges.patches.offset + 160,
      bytes: new Uint8Array(new Float32Array([value + 0.25, -2, 3, 4]).buffer)
    },
    {
      destination: world.buffer,
      destinationOffset: world.plan.ranges.patches.offset + 208,
      bytes: new Uint8Array(new Float32Array([value + 0.5, -6, 7, 8]).buffer)
    },
    {
      destination: world.buffer,
      destinationOffset: 64,
      bytes: new Uint8Array(new Uint32Array([value + 3, value + 4, value + 5, value + 6]).buffer)
    },
    {
      destination: publication.privateScratch.buffer,
      destinationOffset: publication.privateScratch.plan.ranges.bounceRequests.offset,
      bytes: new Uint8Array(new Uint32Array([value + 7]).buffer)
    },
    {
      destination: publication.candidateWorldField.segments[0].buffer,
      destinationOffset: 0,
      bytes: new Uint8Array(new Uint32Array([value + 8]).buffer)
    }
  ];
  command.uploadRegions(regions);
  transaction.markFieldComplete();
}

/** Isolated GPU input: literal snapshot facts; production identity recovery and
 * screen-role leases still run unchanged. No production fallback is installed. */
export async function scgiReceiverFixture(transaction, identities = [new Uint32Array(16)]) {
  const snapshot = await ScgiReceiverSnapshot.create(transaction.command.device, identities.length);
  const data = new Uint32Array(Math.max(1, identities.length) * 28);
  const floats = new Float32Array(data.buffer);
  identities.forEach((identity, slot) => {
    data.set(identity, slot * 28);
    data.fill(0, slot * 28 + 13, slot * 28 + 16);
    floats.set([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0], slot * 28 + 16);
  });
  snapshot.initialize(transaction.command);
  transaction.owner.attachReceiverSnapshot(transaction, snapshot);
  transaction.command.uploadRegions([
    { destination: snapshot.buffer, destinationOffset: 16, bytes: new Uint8Array(data.buffer) }
  ]);
  transaction.command.observeSubmission({
    submitted: (fence) => snapshot.release(fence),
    aborted: () => snapshot.release(),
    failed: () => {}
  });
  return snapshot;
}
