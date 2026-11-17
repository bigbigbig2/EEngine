import assert from "node:assert/strict";
import {
  AppearanceGraphBuilder,
  snapshotAppearanceTexture,
} from "../../../.test-dist/material/AppearanceGraph.js";
import { fixtureImageSource } from "../texture-fixture.mjs";
import { Texture } from "../../../.test-dist/texture/Texture.js";
import { createNativeMaterialBindings } from "../../../.test-dist/gpu/NativeMaterialBindings.js";
import { encodeGpuTextureRef } from "../../../.test-dist/gpu/GpuTextureRefAbi.js";
import { compileAppearanceGraph } from "../../../.test-dist/material/AppearanceGraphCompiler.js";
import { lowerNativeMaterial } from "../../../.test-dist/shaders/native_material.js";
import { nativeSurfaceDescriptor } from "../../../.test-dist/shaders/native_surface.js";
import { GpuNativeMaterialPublication } from "../../../.test-dist/gpu/GpuNativeMaterialPublication.js";
import { AppearanceProgramRegistry } from "../../../.test-dist/gpu/AppearanceProgramRegistry.js";
import { GiScreenGuide } from "../../../.test-dist/render/gi/v3/GiScreenGuide.js";
import { GPU_FRAME_INSTANCE_STRIDE } from "../../../.test-dist/gpu/GpuFrameInstanceAbi.js";
import { packGpuInstanceRecord } from "../../../.test-dist/gpu/GpuInstanceAbi.js";
import { NativeSurface } from "../../../.test-dist/render/surface/NativeSurface.js";
import { mat4 } from "/__gpu-oracle/vendor/gl-matrix/esm/index.js";

// Current G5 resident heap + real native material publication, no retired arena.
// A large front-facing plane outside world bounds gives analytically unoccluded
// hemispheres. One differently identified pixel forces the supplementary queue.
export async function giScreenFixture(device, width = 17, height = 19, accounting, options = {}) {
  const buffers = [],
    textures = [];
  const buffer = (
    size,
    usage = GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC,
    data,
  ) => {
    const value = device.createBuffer({ label: "M5 fixture", size: Math.max(16, size), usage });
    buffers.push(value);
    if (data) device.queue.writeBuffer(value, 0, data);
    return value;
  };
  const texture = (format, usage) => {
    const value = device.createTexture({ label: "M5 fixture image", size: [width, height], format, usage });
    textures.push(value);
    return value;
  };
  const projection = mat4.fromValues(1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0, -1, 0, 0, 0.1, 0);
  const view = mat4.fromTranslation(mat4.create(), [0, 0, -6]);
  const vp = mat4.multiply(mat4.create(), projection, view),
    inverse = mat4.invert(mat4.create(), vp);
  const camera = { view, projection, inverseViewProjection: inverse, position: [0, 0, 6] };
  const builder = new AppearanceGraphBuilder();
  builder.output("baseColor", builder.constant([0.4, 0.5, 0.6]));
  builder.output("metallic", builder.constant(0));
  builder.output("occlusion", builder.constant(0.35));
  builder.output("emissive", builder.constant([0.1, 0.2, 0.3]));
  const normalTexels = new Uint8Array([
    153, 0, 204, 255, 153, 0, 204, 255, 153, 0, 204, 255, 153, 0, 204, 255,
  ]);
  const image = await fixtureImageSource("data-rgb", [
    { width: 2, height: 2, rgba: normalTexels },
    { width: 1, height: 1, rgba: new Uint8Array([0, 153, 204, 255]) },
  ]);
  const logical = Texture.fromImageSource(image.source);
  const atlas = device.createTexture({
    label: "M5 normal atlas",
    size: [2, 2, 2],
    format: "rgba8unorm",
    mipLevelCount: 2,
    usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
  });
  textures.push(atlas);
  device.queue.writeTexture({ texture: atlas, origin: [0, 0, 1] }, normalTexels, { bytesPerRow: 8 }, [2, 2]);
  device.queue.writeTexture(
    { texture: atlas, origin: [0, 0, 1], mipLevel: 1 },
    new Uint8Array([0, 153, 204, 255]),
    { bytesPerRow: 4 },
    [1, 1],
  );
  const sample = builder.texture(
    snapshotAppearanceTexture(logical, "linear-rgb"),
    builder.operation(
      "multiply",
      builder.input("uv0", 2, "surface", undefined, "uv0"),
      builder.constant(options.uvScale ?? 1),
    ),
  );
  builder.output("normalTS", builder.swizzle(sample, [0, 1, 2]));
  if (options.coat) {
    builder.output("coatWeight", builder.constant(0.7));
    builder.output("coatRoughness", builder.constant(0.2));
  }
  const graph = compileAppearanceGraph(builder.build());
  const bound = createNativeMaterialBindings({
    graph,
    program: lowerNativeMaterial(graph),
    bindingSet: {
      id: 0,
      generation: 1,
      bankDescriptors: [{ bindingSlot: 0, formatClass: "rgba8unorm", sizeClass: 2, segment: 0 }],
      textureBanks: [atlas.createView({ dimension: "2d-array" })],
    },
    textureRoutingRefs: new Map([[logical, encodeGpuTextureRef(0, 1)]]),
    textureMipRanges: new Map([[logical, [0, 1]]]),
    texturePublications: new Map(),
    obtainSampler: (d) => device.createSampler(d),
  });
  const program = bound.program;
  const descriptor = nativeSurfaceDescriptor(program, bound.layoutEntries, {
    compact: !!options.compact,
    unlit: false,
    reactive: false,
    localLights: false,
    giDiffuse: true,
    giOutgoing: true,
  });
  const registry = new AppearanceProgramRegistry(device);
  const publication = new GpuNativeMaterialPublication(
    device,
    registry,
    [
      { materialSlot: 0, bindingSet: 0, program, descriptor, valueRevision: 1 },
      ...(options.compact ? [{ materialSlot: 1, bindingSet: 1, program, descriptor, valueRevision: 1 }] : []),
    ],
    accounting,
  );
  await publication.ready;
  publication.commit();
  const vertices = new Uint32Array(64),
    vf = new Float32Array(vertices.buffer);
  vf.set([-10, 30, -10, -10, -10, 30, ...Array(3).fill(options.planeZ ?? 4)]);
  vertices.set([0, 0, 0], 9);
  vertices.set([0x00007fff, 0x00007fff, 0x00007fff], 12);
  vertices.set([0, 0x00003c00, 0x3c000000], 15);
  new Uint8Array(vertices.buffer).set([0, 1, 2], 76);
  const bank = buffer(vertices.byteLength, undefined, vertices),
    empty = buffer(16);
  const heap = new Uint32Array(40);
  heap[0] = 2;
  heap.set([0, 0, 76, 3 | (1 << 8), 15 | (1 << 6), 1, 0, 0, 0, 0, 1], 20);
  const resident = buffer(heap.byteLength, undefined, heap);
  const instances = new ArrayBuffer(GPU_FRAME_INSTANCE_STRIDE * 2),
    words = new Uint32Array(instances),
    floats = new Float32Array(instances);
  const model = mat4.create();
  for (let instance = 0; instance < 2; instance++) {
    if (instance === 1) {
      model[0] = -1;
    }
    new Uint8Array(instances, instance * GPU_FRAME_INSTANCE_STRIDE, 176).set(
      packGpuInstanceRecord({
        geometryRecordIndex: 0,
        geometryGeneration: 1,
        productTableSlot: 1,
        instanceLifetimeGeneration: 1,
        materialHandle: options.compact && instance === 1 ? 1 : 0,
        flags: 17,
        debugId: instance,
        boundsSphere: [0, 0, 0, 40],
        boundsMin: [-10, -10, 4],
        boundsMax: [30, 30, 4],
        currentObjectToWorld: model,
        previousObjectToWorld: model,
      }),
    );
    const at = (instance * GPU_FRAME_INSTANCE_STRIDE) / 4;
    floats.set(mat4.multiply(mat4.create(), vp, model), at + 44);
    floats.set([1, 0, 0, model[0], 0, model[0], 0, 0, 0, 0, model[0], 0], at + 60);
    words[at + 67] = 1;
  }
  const instanceBuffer = buffer(instances.byteLength, undefined, instances);
  const completion = buffer(96, undefined, new Uint32Array([0, 0, 1]));
  const lineage = buffer(32, undefined, new Uint32Array([1, 1, 0, 1, 1, 1, 1, 1]));
  const visibility = texture("rg32uint", GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST);
  const keys = new Uint32Array(width * height * 2);
  for (let pixel = 0; pixel < width * height; pixel++) keys.set([0, 1], pixel * 2);
  keys.set([0xffffffff, 0xffffffff], 0);
  const tiny = Math.floor(height / 2) * width + Math.floor(width / 2);
  keys[tiny * 2] = 1;
  device.queue.writeTexture({ texture: visibility }, keys, { bytesPerRow: width * 8 }, [width, height]);
  const depth = texture("depth32float", GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.RENDER_ATTACHMENT);
  const encoder = device.createCommandEncoder();
  const pass = encoder.beginRenderPass({
    colorAttachments: [],
    depthStencilAttachment: {
      view: depth.createView(),
      depthLoadOp: "clear",
      depthStoreOp: "store",
      depthClearValue: 0.1 / (6 - (options.planeZ ?? 4)),
    },
  });
  pass.end();
  device.queue.submit([encoder.finish()]);
  const geometry = {
    completion,
    residentClusters: resident,
    instances: instanceBuffer,
    banks: [bank, empty, empty, empty],
  };
  let leases = 0;
  let guide;
  try {
    guide = await GiScreenGuide.create(
      device,
      {
        geometry,
        visibility,
        publication,
        routes: publication.bins.map((bin) => ({
          programIndex: bin.programIndex,
          bindingSet: bin.bindingSet,
          materialEntries: bound.entries,
          frameInputs: new Float32Array(0),
          unlit: false,
        })),
        instanceIdentities: lineage,
        generation: 1,
        retain: () => {
          leases++;
          return { valid: true, release: () => leases-- };
        },
      },
      width,
      height,
      8 * 1024 ** 2,
      accounting,
    );
  } catch (error) {
    await publication.retire(Promise.resolve());
    registry.destroy();
    image.source.close();
    image.preparation.dispose();
    buffers.forEach((b) => b.destroy());
    textures.forEach((t) => t.destroy());
    throw error;
  }
  const neutral = new NativeSurface(device);
  const shaderSettings = buffer(208, GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST);
  const shading = buffer(
    16,
    GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    new Uint32Array([width, height, 0, 0]),
  );
  const ranges = buffer(32, GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST);
  const route = buffer(16, GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST);
  const inputs = buffer(16, GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST);
  const hdr = texture("rgba16float", GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.COPY_SRC);
  const nativePipeline = publication.pipeline(0);
  const groups = new Map();
  const shade = (command, diffuse, outgoing, exposure = 1) => {
    const settings = new ArrayBuffer(208),
      u = new Uint32Array(settings),
      f = new Float32Array(settings);
    u.set([width, height, 0, 1], 8);
    f.set([0, 0, 6, exposure], 12);
    f.set(view, 16);
    f.set(inverse, 36);
    command.uploadRegions([
      { destination: shaderSettings, destinationOffset: 0, bytes: new Uint8Array(settings) },
    ]);
    let variant = groups.get(outgoing);
    if (!variant) {
      const resources = [
        [
          { binding: 0, resource: { buffer: shaderSettings } },
          { binding: 1, resource: { buffer: completion } },
          { binding: 2, resource: { buffer: resident } },
          { binding: 4, resource: { buffer: instanceBuffer } },
          { binding: 5, resource: visibility.createView() },
          { binding: 7, resource: hdr.createView() },
          ...[bank, empty, empty, empty].map((b, i) => ({ binding: 11 + i, resource: { buffer: b } })),
          { binding: 16, resource: { buffer: outgoing } },
        ],
        [
          ...neutral.neutralLightingEntries,
          ...neutral.absentEnvironmentEntries,
          { binding: 4, resource: { buffer: shading } },
          { binding: 9, resource: { buffer: ranges } },
          { binding: 17, resource: diffuse.createView() },
        ],
        [
          { binding: 0, resource: { buffer: publication.data } },
          { binding: 3, resource: { buffer: route } },
          { binding: 4, resource: { buffer: inputs } },
        ],
        bound.entries,
      ];
      variant = resources.map((entries, i) =>
        device.createBindGroup({
          layout: nativePipeline.layouts[i],
          entries: entries.filter((e) => descriptor.groups[i].some((x) => x.binding === e.binding)),
        }),
      );
      groups.set(outgoing, variant);
    }
    const pass = command.gpu_encoder.beginComputePass({ label: "M5 real native D/outgoing" });
    pass.setPipeline(nativePipeline.pipeline);
    variant.forEach((g, i) => pass.setBindGroup(i, g));
    pass.dispatchWorkgroups(Math.ceil(width / 8), Math.ceil(height / 8));
    pass.end();
  };
  return {
    guide,
    depth,
    camera,
    vp,
    tiny,
    hdr,
    shade,
    instances: instanceBuffer,
    width,
    height,
    move(command, cameraX = 0, rigidX = 0) {
      mat4.fromTranslation(view, [-cameraX, 0, -6]);
      mat4.multiply(vp, projection, view);
      mat4.invert(inverse, vp);
      camera.position = [cameraX, 0, 6];
      for (let instance = 0; instance < 2; instance++) {
        const current = mat4.create();
        current[0] = instance === 1 ? -1 : 1;
        current[12] = rigidX;
        const previous = mat4.create();
        previous[0] = current[0];
        const record = packGpuInstanceRecord({
          geometryRecordIndex: 0,
          geometryGeneration: 1,
          productTableSlot: 1,
          instanceLifetimeGeneration: 1,
          materialHandle: 0,
          flags: 17,
          debugId: instance,
          boundsSphere: [0, 0, 0, 40],
          boundsMin: [-10, -10, 4],
          boundsMax: [30, 30, 4],
          currentObjectToWorld: current,
          previousObjectToWorld: previous,
        });
        new Uint8Array(instances, instance * GPU_FRAME_INSTANCE_STRIDE, 176).set(record);
        floats.set(
          mat4.multiply(mat4.create(), vp, current),
          (instance * GPU_FRAME_INSTANCE_STRIDE) / 4 + 44,
        );
      }
      command.uploadRegions([
        { destination: instanceBuffer, destinationOffset: 0, bytes: new Uint8Array(instances) },
      ]);
    },
    changeTinyIdentity(command) {
      command.uploadRegions([
        {
          destination: lineage,
          destinationOffset: 16,
          bytes: new Uint8Array(new Uint32Array([1, 2, 1, 1]).buffer),
        },
      ]);
    },
    async retire(lost = false) {
      await guide.retire();
      if (lost) {
        publication.destroy();
      } else {
        await publication.retire(Promise.resolve());
      }
      neutral.destroy();
      registry.destroy();
      image.source.close();
      image.preparation.dispose();
      buffers.forEach((b) => b.destroy());
      textures.forEach((t) => t.destroy());
      assert.equal(leases, 0);
    },
  };
}
