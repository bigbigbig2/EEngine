import { Renderer } from "../../.test-dist/render/pipeline/RendererCore.js";
import { ModelAsset } from "../../.test-dist/assets/ModelAsset.js";
import { ModelDefinition } from "../../.test-dist/assets/ModelDefinition.js";
import { InstanceSet } from "../../.test-dist/scene/InstanceSet.js";
import { Scene } from "../../.test-dist/scene/Scene.js";
import { PerspectiveCamera } from "../../.test-dist/camera/PerspectiveCamera.js";
import { StandardMaterial } from "../../.test-dist/material/StandardMaterial.js";
import { MemoryWebGeometryPageSpillStoreV1 } from "../../.test-dist/assets/geometry-product/WebGeometryPageSpillStoreV1.js";
import { triangleProductFixture } from "../helpers/geometry-product-fixture.mjs";
import { forestRegionTransforms } from "../../../examples/shared/forest.mjs";
import {
  GPU_INSTANCE_RECORD_STRIDE,
  GPU_INSTANCE_RECORD_OFFSETS
} from "../../.test-dist/gpu/GpuInstanceAbi.js";
import { WORLD_INSTANCE_STRIDE, WORLD_INSTANCE_HEADER_BYTES } from "../../.test-dist/gpu/WorldInstanceAbi.js";

const identity = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
const check = (value, message) => {
  if (!value) throw new Error(message);
};
const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

/** Actual formal source -> shared Product residency -> GPU Scene -> Renderer.
 * Counts remain 100k; culling never substitutes a smaller authored population. */
export async function runSourcePublicationGpu(device) {
  const { descriptor, page } = triangleProductFixture();
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", page));
  descriptor.pageRecords.set(digest.subarray(0, 16));
  let producerReads = 0,
    producerCalls = 0,
    releases = 0;
  const material = new StandardMaterial();
  material.is_unlit = true;
  const asset = ModelAsset.from(
    new ModelDefinition({
      nodes: [{ id: 0, parentId: null, localMatrix: identity }],
      primitives: [{ nodeId: 0, geometryIndex: 0, materialSlot: 0 }],
      materials: [{ materialIndex: 0, alphaMode: "OPAQUE", doubleSided: false }]
    }),
    {
      store: new MemoryWebGeometryPageSpillStoreV1({ maxBytes: 1024 * 1024 }),
      task: {
        provider: {
          async *revisions() {
            producerCalls++;
            yield {
              descriptor,
              async readPage(pageId) {
                producerReads++;
                return {
                  productId: descriptor.productId,
                  revision: 0,
                  pageId,
                  decodedHash128: digest.subarray(0, 16),
                  decodedPageHash128: digest.subarray(0, 16),
                  bytes: page.slice().buffer,
                  queryBytes: descriptor.queryPages[pageId].slice().buffer
                };
              },
              release() {
                releases++;
              }
            };
          }
        },
        finish: async () => {},
        release() {}
      },
      mapProduct: async () => ({
        materials: [material],
        profiles: [
          {
            hasAuthoredVertexColor: false,
            hasUv0: false,
            hasUv1: false,
            hasUv2: false,
            hasNormal: false,
            hasTangent: false
          }
        ]
      }),
      release() {}
    }
  );
  const renderer = new Renderer({ screenSpaceReflections: { enabled: false } });
  const scene = new Scene();
  const camera = new PerspectiveCamera();
  camera.position.z = 5;
  const regions = [],
    ids = [];
  try {
    await renderer.initialize({ device, adapter: await navigator.gpu.requestAdapter() });
    renderer.resize(48, 48);
    renderer.fsr3_enabled = false;
    for (let region = 0; region < 10; region++) {
      const set = new InstanceSet(asset);
      const transforms = forestRegionTransforms(region);
      ids.push(set.addMany(transforms));
      regions.push(set);
      scene.add(set);
    }
    await renderer.prepare(scene);
    let world = renderer.graphics.render_world.runtime(scene);
    check(world !== null, `initial world missing: ${JSON.stringify(renderer.sourcePublicationEvidence())}`);
    check(world.instanceCount === 100_000, "all forest placements must be published");
    check(producerCalls === 1 && producerReads === 1, "instances must share one cook/materialization");
    check(renderer.sourcePublicationEvidence().admissions === 1, "one shared device admission");
    const otherScene = new Scene();
    otherScene.add(regions[0]);
    await renderer.prepare(otherScene);
    const otherWorld = renderer.graphics.render_world.runtime(otherScene);
    const otherSlots = renderer.graphics.gpu_scene.domain(otherWorld.instanceHandle).physicalSlots.slice();
    check(otherWorld.instanceCount === 10_000, "another world owns independent membership");
    check(
      renderer.sourcePublicationEvidence().admissions === 1,
      "worlds must share actual admission, not just a byte pool"
    );
    const original = renderer.graphics.gpu_scene.domain(world.instanceHandle).physicalSlots.slice();
    const draw = async () => {
      const target = renderer.frame_count + 1;
      for (let attempt = 0; attempt < 1000 && renderer.frame_count < target; attempt++) {
        renderer.render(scene, camera);
        await tick();
      }
      check(renderer.frame_count === target, "formal Renderer frame must submit");
      await device.queue.onSubmittedWorkDone();
    };
    await draw();
    await draw();
    const before = renderer.graphics.gpu_scene.evidence();
    const moved = new Float32Array(100 * 16);
    for (let i = 0; i < 100; i++) {
      moved.set(identity, i * 16);
      moved[i * 16 + 12] = 1000 + i;
    }
    regions[3].setTransforms(ids[3].subarray(0, 100), moved);
    await draw();
    const after = renderer.graphics.gpu_scene.evidence();
    check(
      after.patchedTransformCount - before.patchedTransformCount === 100,
      "only dirty instances must patch"
    );
    check(
      after.transformPatchBytes - before.transformPatchBytes === 100 * 112,
      "exact expanded dynamic records"
    );
    check(renderer.sourcePublicationEvidence().admissions === 1, "moving cannot restart admission");
    scene.remove(regions[4]);
    await renderer.prepare(scene);
    world = renderer.graphics.render_world.runtime(scene);
    check(world.instanceCount === 90_000, "middle region unload must compact active membership");
    const remaining = renderer.graphics.gpu_scene.domain(world.instanceHandle).physicalSlots;
    check(remaining.length === 90_000, "active domain must not scan tombstones");
    const expected = new Set([...original.subarray(0, 40_000), ...original.subarray(50_000)]);
    check(
      remaining.every((slot) => expected.has(slot)),
      "surviving physical identity must not relocate"
    );
    await draw();
    const peak = renderer.graphics.gpu_scene.evidence().highWaterInstanceCount;
    for (let cycle = 0; cycle < 4; cycle++) {
      scene.add(regions[4]);
      await renderer.prepare(scene);
      check(
        renderer.graphics.render_world.runtime(scene).instanceCount === 100_000,
        "region reload must restore its full population"
      );
      await draw();
      scene.remove(regions[4]);
      await renderer.prepare(scene);
      await draw();
      check(
        renderer.graphics.gpu_scene.evidence().highWaterInstanceCount <= peak + 10_000,
        "fenced churn cannot grow an unbounded tombstone domain"
      );
      check(
        renderer.graphics.gpu_scene
          .domain(otherWorld.instanceHandle)
          .physicalSlots.every((slot, i) => slot === otherSlots[i]),
        "another world's identities must remain unchanged"
      );
    }
    const buffers = renderer.graphics.gpu_scene.bindings();
    const read = device.createBuffer({
      size: GPU_INSTANCE_RECORD_STRIDE,
      usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST
    });
    try {
      const encoder = device.createCommandEncoder();
      encoder.copyBufferToBuffer(
        buffers.instances,
        WORLD_INSTANCE_HEADER_BYTES + original[30_000] * WORLD_INSTANCE_STRIDE,
        read,
        0,
        GPU_INSTANCE_RECORD_STRIDE
      );
      device.queue.submit([encoder.finish()]);
      await read.mapAsync(GPUMapMode.READ);
      const record = new DataView(read.getMappedRange());
      check(
        record.getFloat32(GPU_INSTANCE_RECORD_OFFSETS.current_affine + 12, true) === 1000,
        "real GPU must observe the dirty transform"
      );
      read.unmap();
    } finally {
      read.destroy();
    }
    await renderer.releaseScene(scene);
    check(
      renderer.graphics.gpu_scene.evidence().activeInstanceCount === 10_000,
      "scene retirement must preserve another world's placements"
    );
    check(
      renderer.sourcePublicationEvidence().contents === 1,
      "a remaining world lease must keep content resident"
    );
    await renderer.releaseScene(otherScene);
    check(
      renderer.graphics.gpu_scene.evidence().activeInstanceCount === 0,
      "last world must withdraw every placement"
    );
    check(
      renderer.sourcePublicationEvidence().contents === 0,
      "last content lease must retire device admission"
    );
    return {
      pass: true,
      instances: 100_000,
      dirtyTransforms: 100,
      unloaded: 10_000,
      producerCalls,
      producerReads,
      releases
    };
  } finally {
    renderer.destroy();
    for (const region of regions) region.dispose();
    asset.release();
    await asset.released;
  }
}
