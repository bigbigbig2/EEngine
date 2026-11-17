import assert from "node:assert/strict";
import { verifyGiV3Coverage } from "./reference/gi-v3-coverage.mjs";
import { fixtureImageSource } from "./texture-fixture.mjs";
import { bppGiApertureFixture } from "../helpers/bpp-gi-aperture-fixture.mjs";
import { GraphicsContext } from "../../.test-dist/gpu/GraphicsContext.js";
import { GPUCommandContext } from "../../.test-dist/framegraph/GPUCommandContext.js";
import { GeometryProductMultiRuntimeV1 } from "../../.test-dist/gpu/GeometryProductMultiRuntime.js";
import {
  createDefaultWebGeometryCookerModule,
  encodeWebCanonicalGeometryV1,
  encodeWebGeometryCookRecipeV1
} from "../../.test-dist/assets/web-cook/wasm/WebGeometryCookerAbi.js";
import { cookWasmGeometryProductRevisionV1 } from "../../.test-dist/assets/geometry-product/WasmGeometryProductV1.js";
import { geometryQueryCut } from "../../.test-dist/gpu/GeometryQueryCut.js";
import { GeometryQueryInstanceSnapshot } from "../../.test-dist/gpu/GeometryQueryInstanceSnapshot.js";
import { GiBrickPoolSnapshot } from "../../.test-dist/render/gi/v3/GiBrickPool.js";
import { GiVoxelStore } from "../../.test-dist/render/gi/v3/GiVoxelStore.js";
import {
  AppearanceGraphBuilder,
  snapshotAppearanceTexture
} from "../../.test-dist/material/AppearanceGraph.js";
import { Texture } from "../../.test-dist/texture/Texture.js";
import { encodeGpuTextureRef } from "../../.test-dist/gpu/GpuTextureRefAbi.js";
import { VT_ATLAS_SIZE, virtualTextureFeedbackLayout } from "../../.test-dist/gpu/VirtualTextureAbi.js";
import { ResourceAccounting } from "../../.test-dist/gpu/ResourceAccounting.js";
import { compileAppearanceGraph } from "../../.test-dist/material/AppearanceGraphCompiler.js";
import { createNativeGiBindings } from "../../.test-dist/gpu/NativeGiMaterial.js";
import { decodeFloat16 } from "../../.test-dist/core/Float16.js";
import { planWorldRayMaterials } from "../../.test-dist/render/rayquery/WorldRayMaterial.js";

export async function runGiV3VoxelGpu(device, verifyHybridQuery) {
  const coverage = await verifyGiV3Coverage(device);
  const graphics = new GraphicsContext(device),
    products = new GeometryProductMultiRuntimeV1(device);
  const buffers = [],
    stores = [],
    textures = [];
  const accounting = new ResourceAccounting();
  let command, source, snapshot, releaseAssets, product, imageFixture;
  const read = async (buffer) => {
    const staging = device.createBuffer({
      size: buffer.size,
      usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST
    });
    const encoder = device.createCommandEncoder();
    encoder.copyBufferToBuffer(buffer, 0, staging, 0, buffer.size);
    device.queue.submit([encoder.finish()]);
    await staging.mapAsync(GPUMapMode.READ);
    const data = new Uint32Array(staging.getMappedRange()).slice();
    staging.unmap();
    staging.destroy();
    return data;
  };
  try {
    const module = await createDefaultWebGeometryCookerModule();
    const revision = await cookWasmGeometryProductRevisionV1(
      module,
      encodeWebCanonicalGeometryV1([
        bppGiApertureFixture(),
        {
          vertices: new Float32Array([
            -1, -1, 1, 0, 0, 1, 1, 0, 0, 1, 0, 0, 0, 0, 1, 1, 1, 1, 1, -1, 1, 0, 0, 1, 1, 0, 0, 1, 1, 0, 0, 0,
            1, 1, 1, 1, -1, 1, 1, 0, 0, 1, 1, 0, 0, 1, 0, 1, 0, 0, 1, 1, 1, 1
          ]),
          indices: new Uint32Array([0, 1, 2]),
          materialId: 0,
          meshletFlags: 1,
          attributeMask: 15,
          generateNormals: false
        }
      ]),
      encodeWebGeometryCookRecipeV1(),
      {
        producerId: "gi-v3-m2",
        producerVersion: "1",
        revision: 0,
        sourceIdentityKind: "content-sha256",
        sourceIdentityHash: new Uint8Array(32),
        maxDecodedProductBytes: 64 * 1024 ** 2
      }
    );
    product = await products.load({
      descriptor: revision.product,
      readPage: (page) => revision.readPage(page),
      release: () => revision.release()
    });
    releaseAssets = await product.residency.retainAssets([0, 1], undefined, true);
    const builder = new AppearanceGraphBuilder();
    builder.output("baseColor", builder.constant([0.25, 0.5, 0.75]));
    builder.output("metallic", builder.constant([0.2]));
    builder.output("emissive", builder.constant([2, 4, 8]));
    const binding = createNativeGiBindings(
      {
        graph: compileAppearanceGraph(builder.build()),
        bindingSet: { id: 0, generation: 1, bankDescriptors: [], textureBanks: [] },
        textureRoutingRefs: new Map(),
        textureMipRanges: new Map(),
        texturePublications: new Map(),
        obtainSampler: (d) => graphics.samplers.obtain(d)
      },
      false,
      true
    );
    const materials = [{ materialSlot: 0, binding, constants: Float32Array.from(binding.program.constants) }];
    const plan = planWorldRayMaterials(materials);
    const material = device.createBuffer({
      size: plan.directory.byteLength,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST
    });
    buffers.push(material);
    device.queue.writeBuffer(material, 0, plan.directory);
    command = GPUCommandContext.create(graphics, "Renderer/visibility-frame");
    const handle = graphics.gpu_scene.instantiate(
      {
        count: 2,
        geometryHandles: [],
        virtualGeometry: {
          productTableSlot: product.productTableSlot,
          productGeneration: product.productGeneration,
          assetCount: 2
        },
        geometryIndices: new Uint32Array([product.assetReferenceBegin, product.assetReferenceBegin + 1]),
        materialHandles: new Uint32Array([0, 0]),
        currentTransforms: new Float32Array([
          1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1
        ]),
        flags: new Uint32Array([147, 131]),
        boundsSpheres: new Float32Array([0, 0, 0, 2, 0, 0, 1, 2]),
        boundsMin: new Float32Array([-1, -1, 0, -1, -1, 1]),
        boundsMax: new Float32Array([1, 1, 0.02, 1, 1, 1])
      },
      command
    );
    source = new GeometryQueryInstanceSnapshot(device, graphics.gpu_scene, handle, undefined, command);
    const lease = product.residency.retainQueryGeometry(
      command,
      undefined,
      geometryQueryCut(product.descriptor)
    );
    snapshot = await GiBrickPoolSnapshot.create({
      device,
      generation: 1,
      bricks: [
        {
          key: "0/0/0/0",
          level: 0,
          ringIndex: 0,
          coord: [0, 0, 0],
          bounds: { min: [-1.2, -1.2, -0.3], max: [1.2, 1.2, 2.1] }
        }
      ],
      source,
      leases: [lease],
      materialDirectory: material,
      materialRevision: 1,
      sourceSignature: "voxel",
      referenceCapacity: 1024,
      physicalCapacity: 8,
      maximumBytes: 32 * 1024 ** 2,
      materialLease: { valid: true, isCurrent: () => true, release: () => {} }
    });
    snapshot.encode(command);
    const store = await GiVoxelStore.create({
      source: snapshot,
      materials,
      accounting,
      capacity: { fragmentCapacity: 65536, attachmentCapacity: 65536, maximumBytes: 32 * 1024 ** 2 }
    });
    stores.push(store);
    store.encode(command);
    command.finish();
    await command.gpuDone;
    const data = await read(store.data);
    assert.equal(data[0], 0, "voxel candidate fault-free");
    assert.equal(data[4], 1, "geometry published");
    assert.ok(data[1] > 0 && data[2] > 0, "nonzero fragments and both-side exact attachments");
    const attributes = await read(store.attributes),
      fragments = await read(store.fragments),
      attachments = await read(store.attachments);
    let occupied = 0,
      exact = 0,
      ordinary = 0;
    const half = (word, high = false) => decodeFloat16(high ? word >>> 16 : word & 65535);
    for (let cell = 0; cell < 512; cell++) {
      const at = 32 + cell * 8;
      if (data[at] === 0) continue;
      occupied++;
      assert.ok(Math.abs(half(attributes[cell * 16]) - 0.2) < 0.00025, "native rho red from metallic");
      assert.ok(Math.abs(half(attributes[cell * 16], true) - 0.4) < 0.0005);
      assert.equal(half(attributes[cell * 16 + 4]), 2);
      assert.equal(half(attributes[cell * 16 + 4], true), 4);
      assert.equal(half(attributes[cell * 16 + 5]), 8, "native emissive retained");
      assert.equal(attributes[cell * 16 + 9], 1, "geometry revision");
      if (data[at + 6] === 2) exact++;
      else ordinary++;
      for (let index = data[at + 3]; index < data[at + 3] + data[at]; index++) {
        const numeric = new Float32Array(fragments.buffer, index * 32 + 16, 4);
        assert.ok(
          numeric[0] >= -1e-6 && numeric[1] >= -1e-6 && numeric[0] + numeric[1] <= 1.000001,
          "fragment representative lies on triangle"
        );
      }
    }
    assert.ok(ordinary > 0 && exact > 0, "normal and exception cells both valid");
    const ordinaryCell = Array.from({ length: 512 }, (_, i) => i).find(
      (i) => data[32 + i * 8] > 0 && data[32 + i * 8 + 6] === 1
    );
    const ordinaryOrigin = [
      -1.2 + ((ordinaryCell % 8) + 0.5) * 0.3,
      -1.2 + ((Math.floor(ordinaryCell / 8) % 8) + 0.5) * 0.3,
      0.9
    ];
    const planeQueries = device.createBuffer({
      size: 96,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST
    });
    buffers.push(planeQueries);
    const planeBytes = new ArrayBuffer(96),
      pf = new Float32Array(planeBytes),
      pu = new Uint32Array(planeBytes);
    pf.set([...ordinaryOrigin, 0, 0, 0, -1, 0.3]);
    pu[8] = ordinaryCell;
    pf.set([...ordinaryOrigin, 0, 0, 0, -1, 0.05], 12);
    pu[20] = ordinaryCell;
    // The chosen triangle is at z=1, face +z: start above it for front hit.
    pf[2] = 1.1;
    pf[14] = 1.1;
    device.queue.writeBuffer(planeQueries, 0, planeBytes);
    const planeResults = device.createBuffer({
      size: 64,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC
    });
    buffers.push(planeResults);
    const planeBatch = store.prepareOrdinaryQueries(planeQueries, planeResults, 2);
    command = GPUCommandContext.create(graphics, "Renderer/visibility-frame");
    planeBatch.encode(command);
    command.finish();
    await command.gpuDone;
    const planes = await read(planeResults);
    assert.equal(planes[0], 0, "ordinary plane hit without source decoder");
    assert.equal(planes[8], 1, "ordinary inflated cell boundary cannot fabricate early hit");
    assert.ok(Math.abs(new Float32Array(new Uint32Array([planes[4]]).buffer)[0] - 0.1) < 1e-5);
    for (let i = 0; i < data[2]; i++) {
      assert.equal(attachments[i * 24 + 4], product.productTableSlot);
      assert.equal(attachments[i * 24 + 5], product.productGeneration);
      assert.equal(attachments[i * 24 + 10], 1, "attachment material revision");
      assert.equal(attachments[i * 24 + 16], 1, "attachment geometry revision");
      assert.equal(attachments[i * 24 + 20], 0, "radiance previous uninitialized");
      assert.equal(attachments[i * 24 + 22], 0, "radiance candidate uninitialized");
    }
    // Exact interval from either side of a real 2cm wall. A tighter interval
    // ending before the wall confirms no local hit; it cannot fabricate sky.
    const cell = 1 + 8 * 1 + 64 * 1;
    const queries = device.createBuffer({
      size: 3 * 48,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST
    });
    buffers.push(queries);
    const queryBytes = new ArrayBuffer(3 * 48),
      qf = new Float32Array(queryBytes),
      qu = new Uint32Array(queryBytes);
    qf.set([-0.75, -0.75, -0.2, 0, 0, 0, 1, 0.5], 0);
    qu[8] = cell;
    qf.set([-0.75, -0.75, 0.2, 0, 0, 0, -1, 0.5], 12);
    qu[20] = cell;
    qf.set([-0.75, -0.75, -0.2, 0, 0, 0, 1, 0.1], 24);
    qu[32] = cell;
    device.queue.writeBuffer(queries, 0, queryBytes);
    const results = device.createBuffer({
      size: store.exact.shards.length * 1024,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC
    });
    buffers.push(results);
    command = GPUCommandContext.create(graphics, "Renderer/visibility-frame");
    const queryBatch = store.prepareExactQueries(queries, results, 3);
    const offsets = queryBatch.offsets;
    queryBatch.encode(command);
    command.finish();
    await command.gpuDone;
    const exactResults = await read(results);
    for (let ray = 0; ray < 3; ray++) {
      const hits = offsets
        .map((offset) => Array.from(exactResults.subarray(offset / 4 + ray * 8, offset / 4 + ray * 8 + 8)))
        .filter((row) => row[0] === 0);
      if (ray < 2) {
        assert.ok(hits.length > 0, "local exact accepted side hit");
      } else {
        assert.equal(hits.length, 0, "local exact honours interval end");
      }
    }
    const createStore = async (binding, extra = {}, feedback) => {
      const candidate = await GiVoxelStore.create({
        source: snapshot,
        materials: [
          { materialSlot: 0, binding, constants: Float32Array.from(binding.program.constants), ...extra }
        ],
        accounting,
        feedback,
        capacity: { fragmentCapacity: 65536, attachmentCapacity: 65536, maximumBytes: 32 * 1024 ** 2 }
      });
      stores.push(candidate);
      command = GPUCommandContext.create(graphics, "Renderer/visibility-frame");
      candidate.encode(command);
      command.finish();
      await command.gpuDone;
      return candidate;
    };
    const emissionBuilder = new AppearanceGraphBuilder();
    emissionBuilder.output("baseColor", emissionBuilder.constant([0.2, 0.4, 0.6]));
    emissionBuilder.output(
      "emissive",
      emissionBuilder.input("position", 3, "surface", undefined, "position")
    );
    const emissionStore = await createStore(
      createNativeGiBindings(
        {
          graph: compileAppearanceGraph(emissionBuilder.build()),
          bindingSet: { id: 0, generation: 1, bankDescriptors: [], textureBanks: [] },
          textureRoutingRefs: new Map(),
          textureMipRanges: new Map(),
          texturePublications: new Map(),
          obtainSampler: (d) => graphics.samplers.obtain(d)
        },
        false,
        true
      )
    );
    const emissionFragments = await read(emissionStore.fragments),
      emissionAttributes = await read(emissionStore.attributes),
      emissionData = await read(emissionStore.data),
      sourceReferences = await read(snapshot.references);
    const wallSheetTriangles = (48 * 48 - 8 * 16) * 2;
    let independentEmission = 0;
    for (let i = 0; i < emissionData[1]; i++) {
      const assignment = Math.floor(emissionFragments[i * 8] / 128);
      const instance = sourceReferences[assignment * 4];
      const expected = instance === 1 ? 1 : emissionFragments[i * 8 + 1] < wallSheetTriangles ? 0 : 0.02;
      const leBlue = half(emissionAttributes[512 * 16 + i * 12 + 2], true);
      assert.ok(
        Math.abs(leBlue - expected) < 1e-4,
        "every exact fragment retains its own native emissive, not the cell winner"
      );
      if (expected > 0.01) {
        independentEmission++;
      }
    }
    assert.ok(independentEmission > 0);
    imageFixture = await fixtureImageSource("data-rgb", [
      {
        width: 2,
        height: 2,
        rgba: new Uint8Array([51, 102, 153, 255, 51, 102, 153, 255, 51, 102, 153, 255, 51, 102, 153, 255])
      },
      { width: 1, height: 1, rgba: new Uint8Array([255, 0, 0, 255]) }
    ]);
    const texture = Texture.fromImageSource(imageFixture.source),
      atlas = device.createTexture({
        size: [2, 2, 2],
        format: "rgba8unorm",
        mipLevelCount: 2,
        usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST
      });
    textures.push(atlas);
    const texels = new Uint8Array(16);
    for (let i = 0; i < 4; i++) texels.set([51, 102, 153, 255], i * 4);
    device.queue.writeTexture({ texture: atlas, origin: [0, 0, 1] }, texels, { bytesPerRow: 8 }, [2, 2]);
    device.queue.writeTexture(
      { texture: atlas, origin: [0, 0, 1], mipLevel: 1 },
      new Uint8Array([255, 0, 0, 255]),
      { bytesPerRow: 4 },
      [1, 1]
    );
    const textureBuilder = new AppearanceGraphBuilder();
    const sample = textureBuilder.texture(
      snapshotAppearanceTexture(texture, "linear-rgb"),
      textureBuilder.input("uv0", 2, "surface", undefined, "uv0")
    );
    textureBuilder.output("baseColor", textureBuilder.swizzle(sample, [0, 1, 2]));
    const graph = compileAppearanceGraph(textureBuilder.build());
    const nativeSource = {
      graph,
      bindingSet: {
        id: 0,
        generation: 1,
        bankDescriptors: [{ bindingSlot: 0, formatClass: "rgba8unorm", sizeClass: 2, segment: 0 }],
        textureBanks: [atlas.createView({ dimension: "2d-array" })]
      },
      textureRoutingRefs: new Map([[texture, encodeGpuTextureRef(0, 1)]]),
      textureMipRanges: new Map([[texture, [0, 1]]]),
      texturePublications: new Map(),
      obtainSampler: (d) => graphics.samplers.obtain(d)
    };
    const textured = await createStore(createNativeGiBindings(nativeSource, false, true));
    const textureState = await read(textured.data),
      textureValues = await read(textured.attributes);
    assert.equal(textureState[0], 0, "native textured candidate publishes");
    for (let cell = 0; cell < 512; cell++)
      if (textureState[32 + cell * 8]) {
        assert.ok(Math.abs(half(textureValues[cell * 16]) - 0.2) < 0.00025, "native texture decode red");
        assert.ok(Math.abs(half(textureValues[cell * 16], true) - 0.4) < 0.0005, "native UV footprint mip0");
      }
    const mipBuilder = new AppearanceGraphBuilder();
    const stretched = mipBuilder.operation(
      "multiply",
      mipBuilder.input("uv0", 2, "surface", undefined, "uv0"),
      mipBuilder.constant([64, 64])
    );
    const mipSample = mipBuilder.texture(snapshotAppearanceTexture(texture, "linear-rgb"), stretched);
    mipBuilder.output("baseColor", mipBuilder.swizzle(mipSample, [0, 1, 2]));
    const mipStore = await createStore(
      createNativeGiBindings(
        { ...nativeSource, graph: compileAppearanceGraph(mipBuilder.build()) },
        false,
        true
      )
    );
    const mipValues = await read(mipStore.attributes);
    assert.equal(half(mipValues[ordinaryCell * 16]), 1, "native transformed UV footprint reaches red mip1");
    assert.equal(half(mipValues[ordinaryCell * 16], true), 0, "native LOD is not fixed mip0");
    const vtAtlas = device.createTexture({
      size: [VT_ATLAS_SIZE, VT_ATLAS_SIZE, 1],
      format: "rgba8unorm",
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST
    });
    const vtTable = device.createTexture({
      size: [1024, 1, 1],
      format: "rg32uint",
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST
    });
    textures.push(vtAtlas, vtTable);
    const tile = new Uint8Array(144 * 144 * 4);
    for (let i = 0; i < 144 * 144; i++) tile.set([51, 102, 153, 255], i * 4);
    device.queue.writeTexture({ texture: vtAtlas }, tile, { bytesPerRow: 144 * 4 }, [144, 144]);
    const feedbackLayout = virtualTextureFeedbackLayout(1, 1),
      feedback = device.createBuffer({
        size: feedbackLayout.bytes,
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST
      });
    buffers.push(feedback);
    const feedbackWords = new Uint32Array(feedbackLayout.bytes / 4);
    feedbackWords.set([
      1,
      1,
      0,
      1,
      0,
      0,
      feedbackLayout.wanted,
      feedbackLayout.used,
      feedbackLayout.union,
      feedbackLayout.queue
    ]);
    device.queue.writeBuffer(feedback, 0, feedbackWords);
    const virtualSource = {
        ...nativeSource,
        bindingSet: { id: 0, generation: 1, bankDescriptors: [], textureBanks: [] },
        textureRoutingRefs: new Map(),
        textureMipRanges: new Map(),
        texturePublications: new Map([
          [
            texture,
            {
              slot: 0,
              generation: 1,
              revision: 1,
              virtual: {
                table: vtTable,
                tableView: vtTable.createView({ dimension: "2d-array" }),
                atlas: vtAtlas,
                atlasView: vtAtlas.createView({ dimension: "2d-array" }),
                tailFirst: 0,
                mips: [{ width: 2, height: 2, gridWidth: 1, base: 0, origin: [0, 0] }]
              }
            }
          ]
        ])
      };
    const virtualBinding = createNativeGiBindings(
      virtualSource,
      false,
      true
    );
    const missing = await createStore(virtualBinding, {}, feedback);
    const missingState = await read(missing.data),
      wanted = await read(feedback);
    assert.ok(missingState[0] & 2048, "missing VT rejects geometry instead of caching black");
    assert.equal(missingState[4], 0);
    assert.ok(wanted[feedbackLayout.wanted] & 1, "missing VT records wanted feedback");
    device.queue.writeTexture({ texture: vtTable }, new Uint32Array([0, 1]), { bytesPerRow: 8 }, [1, 1]);
    const resident = await createStore(virtualBinding, {}, feedback),
      residentState = await read(resident.data),
      used = await read(feedback);
    assert.equal(residentState[0], 0, "VT retry recovers without truncated work");
    assert.equal(residentState[4], 1);
    assert.ok(used[feedbackLayout.used] & 1, "resident VT records used feedback");
    // First wall sheet rejected by native alpha, the second at z=.02 accepted.
    const maskBuilder = new AppearanceGraphBuilder();
    maskBuilder.output("baseColor", maskBuilder.constant([0.2, 0.4, 0.6]));
    const position = maskBuilder.input("position", 3, "surface", undefined, "position");
    maskBuilder.output("alpha", maskBuilder.swizzle(position, [2]));
    const maskBinding = createNativeGiBindings(
      {
        ...nativeSource,
        graph: compileAppearanceGraph(maskBuilder.build()),
        bindingSet: { id: 0, generation: 1, bankDescriptors: [], textureBanks: [] },
        textureRoutingRefs: new Map()
      },
      true,
      true
    );
    const maskStore = await createStore(maskBinding, { alphaCutoff: 0.01 });
    const maskBatch = maskStore.prepareExactQueries(queries, results, 3);
    command = GPUCommandContext.create(graphics, "Renderer/visibility-frame");
    maskBatch.encode(command);
    command.finish();
    await command.gpuDone;
    const maskResults = await read(results);
    const forward = maskBatch.offsets
      .map((offset) => Array.from(maskResults.subarray(offset / 4, offset / 4 + 8)))
      .filter((row) => row[0] === 0);
    assert.ok(forward.length > 0, "MASK reject continues to accepted back sheet");
    assert.ok(
      forward.every((row) => Math.abs(new Float32Array(new Uint32Array([row[4]]).buffer)[0] - 0.22) < 1e-5),
      "nearest accepted distance excludes rejected sheet"
    );
    let hybrid;
    if (verifyHybridQuery !== undefined) {
      const alphaBuilder = new AppearanceGraphBuilder();
      const alphaSample = alphaBuilder.texture(snapshotAppearanceTexture(texture, "linear-rgb"),
        alphaBuilder.input("uv0", 2, "surface", undefined, "uv0"));
      alphaBuilder.output("alpha", alphaBuilder.swizzle(alphaSample, [0]));
      alphaBuilder.output("baseColor", alphaBuilder.constant([0.2, 0.4, 0.6]));
      const alphaBinding = createNativeGiBindings({ ...virtualSource,
        graph: compileAppearanceGraph(alphaBuilder.build()) }, true, true);
      const alphaStore = await createStore(alphaBinding, { alphaCutoff: 0.1 }, feedback);
      hybrid = await verifyHybridQuery({
        graphics, source, snapshot, store, maskStore, alphaStore, vtTable, feedback, feedbackLayout,
        materials, product, read, module
      });
    }
    const normalBuilder = new AppearanceGraphBuilder();
    normalBuilder.output("baseColor", normalBuilder.constant([0.2, 0.4, 0.6]));
    normalBuilder.output("normalTS", normalBuilder.constant([0.6, 0, 0.8]));
    const normalStore = await createStore(
      createNativeGiBindings(
        {
          ...nativeSource,
          graph: compileAppearanceGraph(normalBuilder.build()),
          bindingSet: { id: 0, generation: 1, bankDescriptors: [], textureBanks: [] },
          textureRoutingRefs: new Map()
        },
        false,
        true
      )
    );
    const normalValues = await read(normalStore.attributes);
    const packed = normalValues[ordinaryCell * 16 + 2],
      snorm = (n) => Math.max(-1, ((n << 16) >> 16) / 32767);
    const nx = snorm(packed & 65535),
      ny = snorm(packed >>> 16),
      nz = 1 - Math.abs(nx) - Math.abs(ny),
      length = Math.hypot(nx, ny, nz);
    assert.ok(
      Math.abs(nx / length - 0.6) < 0.001 &&
        Math.abs(ny / length) < 0.001 &&
        Math.abs(nz / length - 0.8) < 0.001,
      "native tangent-space normal projection"
    );
    for (const cap of [
      { fragmentCapacity: 1, attachmentCapacity: 65536 },
      { fragmentCapacity: 65536, attachmentCapacity: 1 }
    ]) {
      const rejected = await GiVoxelStore.create({
        source: snapshot,
        materials,
        capacity: { ...cap, maximumBytes: 32 * 1024 ** 2 }
      });
      stores.push(rejected);
      command = GPUCommandContext.create(graphics, "Renderer/visibility-frame");
      rejected.encode(command);
      command.finish();
      await command.gpuDone;
      const failed = await read(rejected.data);
      assert.ok(failed[0] & 64);
      assert.equal(failed[4], 0, "capacity refusal cannot publish partial geometry");
    }
    const aborted = await GiVoxelStore.create({
      source: snapshot,
      materials,
      capacity: { fragmentCapacity: 65536, attachmentCapacity: 65536, maximumBytes: 32 * 1024 ** 2 }
    });
    stores.push(aborted);
    command = GPUCommandContext.create(graphics, "Renderer/visibility-frame");
    aborted.encode(command);
    command.abort(new Error("M2 deliberately aborted geometry candidate"));
    await aborted.retire();
    command = GPUCommandContext.create(graphics, "Renderer/visibility-frame");
    const pinUsage = store.captureSourceUsage(command);
    command.finish();
    await command.gpuDone;
    const required = await pinUsage;
    assert.ok(
      required.some((value) => value !== 0),
      "long-lived exact source clusters accounted"
    );
    // Isolate the production resolve bank-addressing ABI with a real decoded
    // fragment. This is a boundary probe, not a fabricated geometry publication.
    const bankProbe = await GiVoxelStore.create({
      source: snapshot,
      materials,
      accounting,
      capacity: { fragmentCapacity: 65536, attachmentCapacity: 1048578, maximumBytes: 160 * 1024 ** 2 }
    });
    stores.push(bankProbe);
    const twoSided = Array.from({ length: data[1] }, (_, i) => i).find((i) => fragments[i * 8 + 3] === 2);
    const actual = fragments.slice(twoSided * 8, twoSided * 8 + 8),
      bankCell = actual[2];
    actual[7] = 1048575;
    const probeWords = new Uint32Array(bankProbe.data.size / 4);
    probeWords[1] = 1;
    probeWords[32 + bankCell * 8] = 1;
    probeWords[32 + bankCell * 8 + 1] = 0xffffffff;
    probeWords[32 + bankCell * 8 + 4] = 1048575;
    probeWords[32 + bankCell * 8 + 6] = 2;
    device.queue.writeBuffer(bankProbe.data, 0, probeWords);
    device.queue.writeBuffer(bankProbe.fragments, 0, actual);
    command = GPUCommandContext.create(graphics, "Renderer/visibility-frame");
    for (const binding of bankProbe.bindings)
      if (binding.phase === 1) {
        const pass = command.gpu_encoder.beginComputePass({
          label: "M2 actual resolve bank boundary ABI probe"
        });
        pass.setPipeline(bankProbe.pipeline[binding.bin].get("resolve"));
        binding.groups.get("resolve").forEach((group, i) => pass.setBindGroup(i, group));
        pass.dispatchWorkgroups(1);
        pass.end();
      }
    bankProbe.observeUse(command);
    command.finish();
    await command.gpuDone;
    const bank0 = await read(bankProbe.attachmentBanks[0]),
      bank1 = await read(bankProbe.attachmentBanks[1]);
    assert.equal(bank0[1048575 * 24 + 11], 0, "first side occupies last record of bank0");
    assert.equal(bank1[11], 1, "opposite side occupies first record of bank1");
    assert.equal(bank0[1048575 * 24 + 7], actual[1]);
    assert.equal(bank1[7], actual[1]);
    snapshot.releaseOrdinarySourcePages(required);
    assert.equal(snapshot.acceptsGeometryBuilds, false);
    command = GPUCommandContext.create(graphics, "Renderer/visibility-frame");
    planeBatch.encode(command);
    queryBatch.encode(command);
    command.finish();
    await command.gpuDone;
    const selectedKeys = snapshot.exactClusterKeys(required);
    for (const candidate of stores) {
      candidate.exact?.releaseOrdinaryShards(selectedKeys);
    }
    const allPages = snapshot.leases.reduce((sum, lease) => sum + lease.pages.length, 0);
    assert.ok(
      snapshot.leases.every((lease) => lease.retainedPageCount <= lease.pages.length),
      "pin ownership only retains necessary exact pages"
    );
    for (const store of stores) await store.retire();
    const ordinaryOnlyLease = product.residency.retainQueryGeometry(
      undefined,
      undefined,
      geometryQueryCut(product.descriptor)
    );
    assert.ok(ordinaryOnlyLease.retainedPageCount > 0);
    ordinaryOnlyLease.releaseUnusedPages(new Set());
    assert.equal(
      ordinaryOnlyLease.retainedPageCount,
      0,
      "ordinary-only source pages actually drop their query references after fence"
    );
    ordinaryOnlyLease.release();
    assert.equal(
      accounting.snapshot().totalBytes,
      0,
      "geometry/BLAS/scratch/bindings return to zero after fences"
    );
    return {
      scope: "M2 real Product to surface candidate",
      coverage,
      fragments: data[1],
      attachments: data[2],
      occupied,
      exact,
      ordinary,
      localExactQueries: 3,
      capacityRejects: 2,
      nativeTexture: true,
      vtMissingAndRetry: true,
      maskContinuation: true,
      fragmentMaterial: true,
      bankBoundary: true,
      ordinaryPinsReleased: true,
      ...(hybrid === undefined ? {} : { hybrid }),
      retiredBytes: 0
    };
  } finally {
    if (command && !command.closed) command.abort();
    for (const store of stores) await store.retire();
    if (snapshot) await snapshot.retire();
    source?.destroy();
    releaseAssets?.();
    product?.release?.();
    products.destroy();
    for (const buffer of buffers) buffer.destroy();
    for (const texture of textures) texture.destroy();
    imageFixture?.source.close();
    imageFixture?.preparation.dispose();
    graphics.destroy();
  }
}
