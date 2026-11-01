import assert from "node:assert/strict";
import test from "node:test";

installWebGpuConstants();

const [
  { buildBoxSourceGeometry },
  { createSourceGeometry },
  { createGeometryCookRecipe },
  { cookGeometryAssetPackage },
  {
    decodeGeometryColor,
    decodeGeometryNormal,
    decodeGeometryPosition,
    decodeGeometryTangent,
    decodeGeometryUv,
    GEOMETRY_VERTEX_PROFILE,
    GEOMETRY_VERTEX_STREAM_FLAGS
  },
  { RuntimeAssetResidencyState },
  { GpuAssetStore },
  { GpuScene },
  { GPU_GEOMETRY_RECORD_STRIDE, GPU_MESHLET_RECORD_STRIDE },
  {
    packGpuInstanceRecord,
    readGpuInstanceAffineMatrix,
    GPU_INSTANCE_DYNAMIC_RECORD_STRIDE,
    GPU_INSTANCE_FLAGS,
    GPU_INSTANCE_RECORD_OFFSETS,
    GPU_INSTANCE_RECORD_STRIDE,
    GPU_INSTANCE_STATIC_RECORD_STRIDE
  }
] = await Promise.all([
  import("../../.test-dist/geometry/BoxGeometry.js"),
  import("../../.test-dist/assets/SourceGeometry.js"),
  import("../../.test-dist/assets/GeometryCookRecipe.js"),
  import("../../.test-dist/geometry/GeometryCooker.js"),
  import("../../.test-dist/assets/GeometryAssetPackage.js"),
  import("../../.test-dist/assets/RuntimeAssetResidency.js"),
  import("../../.test-dist/gpu/GpuAssetStore.js"),
  import("../../.test-dist/gpu/GpuScene.js"),
  import("../../.test-dist/gpu/GpuGeometryAbi.js"),
  import("../../.test-dist/gpu/GpuInstanceAbi.js")
]);

test("Instance V2 CPU pack oracle preserves affine current/previous state and motion validity", () => {
  const current = translatedMatrices([[2, 3, 4]]);
  const previous = translatedMatrices([[1, 3, 4]]);
  const bytes = packGpuInstanceRecord({
    geometryRecordIndex: 7,
    geometryGeneration: 3,
    materialHandle: 9,
    flags: GPU_INSTANCE_FLAGS.Active,
    debugId: 11,
    boundsSphere: [0, 0, 0, 1],
    boundsMin: [-1, -1, -1],
    boundsMax: [1, 1, 1],
    currentObjectToWorld: current,
    previousObjectToWorld: previous
  });
  const decodedCurrent = new Float32Array(16);
  const decodedMotion = new Float32Array(16);
  readGpuInstanceAffineMatrix(decodedCurrent, bytes, GPU_INSTANCE_RECORD_OFFSETS.current_affine);
  readGpuInstanceAffineMatrix(decodedMotion, bytes, GPU_INSTANCE_RECORD_OFFSETS.previous_from_current_affine);
  assert.deepEqual([...decodedCurrent], [...current]);
  assert.equal(decodedMotion[12], -1);
  assert.equal(decodedMotion[13], 0);
  assert.equal(decodedMotion[14], 0);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  assert.equal(view.getUint32(GPU_INSTANCE_RECORD_OFFSETS.dynamic_revision, true), 0);
  assert.equal(view.getUint32(GPU_INSTANCE_RECORD_OFFSETS.motion_flags, true), 0);
  assert.equal(view.getUint32(GPU_INSTANCE_RECORD_OFFSETS.geometry_generation, true), 3);
  assert.throws(
    () =>
      packGpuInstanceRecord({
        geometryRecordIndex: 7,
        geometryGeneration: 0,
        materialHandle: 9,
        flags: GPU_INSTANCE_FLAGS.Active,
        debugId: 11,
        boundsSphere: [0, 0, 0, 1],
        boundsMin: [-1, -1, -1],
        boundsMax: [1, 1, 1],
        currentObjectToWorld: current,
        previousObjectToWorld: previous
      }),
    /geometryGeneration.*non-zero/
  );

  const singular = current.slice();
  singular[0] = 0;
  const invalid = packGpuInstanceRecord({
    geometryRecordIndex: 7,
    geometryGeneration: 3,
    materialHandle: 9,
    flags: GPU_INSTANCE_FLAGS.Active,
    debugId: 11,
    boundsSphere: [0, 0, 0, 1],
    boundsMin: [-1, -1, -1],
    boundsMax: [1, 1, 1],
    currentObjectToWorld: singular,
    previousObjectToWorld: previous
  });
  assert.notEqual(
    new DataView(invalid.buffer, invalid.byteOffset, invalid.byteLength).getUint32(
      GPU_INSTANCE_RECORD_OFFSETS.motion_flags,
      true
    ) & GPU_INSTANCE_FLAGS.MotionInvalid,
    0
  );
});

test("Canonical Geometry V2 is deterministic, compact, and numerically faithful", async () => {
  const source = staticPbrBox();
  const compactRecipe = createGeometryCookRecipe();
  const fallbackRecipe = createGeometryCookRecipe({
    vertexProfile: "explicit-float32-fallback-v2"
  });
  const compact = await cookGeometryAssetPackage(source, compactRecipe);
  const repeat = await cookGeometryAssetPackage(source, compactRecipe);
  const fallback = await cookGeometryAssetPackage(source, fallbackRecipe);

  assert.deepEqual(new Uint8Array(compact.bytes), new Uint8Array(repeat.bytes));
  assert.equal(compact.asset.package.manifest.formatVersion, 2);
  assert.equal(compact.asset.runtime.manifest.schemaVersion, 2);
  assert.equal(compact.asset.runtime.manifest.variants[0].profile, "static-pbr-compact-v2");
  assert.equal(compact.asset.directory.vertexProfileId, GEOMETRY_VERTEX_PROFILE.StaticPbrCompactV2);
  assert.equal(compact.asset.validate().valid, true);
  assert.ok(compact.evidence.vertexDataBytes < fallback.evidence.vertexDataBytes);
  assert.ok(compact.evidence.packageBytes < fallback.evidence.packageBytes);

  const descriptors = Object.fromEntries(
    compact.asset.vertexStreamDescriptors.map((stream) => [stream.semantic, stream])
  );
  assert.equal(descriptors.position.flags, GEOMETRY_VERTEX_STREAM_FLAGS.PositionAabbUnorm16);
  assert.equal(descriptors.normal.flags, GEOMETRY_VERTEX_STREAM_FLAGS.NormalOctSnorm16);
  assert.equal(descriptors.tangent.flags, GEOMETRY_VERTEX_STREAM_FLAGS.TangentSnorm16);
  assert.equal(descriptors.uv0.flags, GEOMETRY_VERTEX_STREAM_FLAGS.UvFloat16);
  assert.equal(descriptors.color.flags, GEOMETRY_VERTEX_STREAM_FLAGS.ColorUnorm8);

  const positions = source.attributes.get("position").data;
  const normals = source.attributes.get("normal").data;
  const tangents = source.attributes.get("tangent").data;
  const uvs = source.attributes.get("uv0").data;
  const extent = [
    source.bounds.box[3] - source.bounds.box[0],
    source.bounds.box[4] - source.bounds.box[1],
    source.bounds.box[5] - source.bounds.box[2]
  ];
  for (let vertex = 0; vertex < source.vertexCount; vertex++) {
    const position = decodeGeometryPosition(compact.asset, vertex);
    for (let component = 0; component < 3; component++) {
      assert.ok(
        Math.abs(position[component] - positions[vertex * 3 + component]) <=
          extent[component] / 65535 / 2 + 1e-6
      );
    }
    const normal = decodeGeometryNormal(compact.asset, vertex);
    const dot =
      normal[0] * normals[vertex * 3] +
      normal[1] * normals[vertex * 3 + 1] +
      normal[2] * normals[vertex * 3 + 2];
    assert.ok(Math.acos(Math.min(1, Math.max(-1, dot))) <= 0.001);
    const uv = decodeGeometryUv(compact.asset, "uv0", vertex);
    assert.ok(Math.abs(uv[0] - uvs[vertex * 2]) <= 0.0005);
    assert.ok(Math.abs(uv[1] - uvs[vertex * 2 + 1]) <= 0.0005);
    const tangent = decodeGeometryTangent(compact.asset, vertex);
    for (let component = 0; component < 4; component++) {
      assert.ok(Math.abs(tangent[component] - tangents[vertex * 4 + component]) <= 2 / 32767);
    }
    const color = decodeGeometryColor(compact.asset, vertex);
    assert.ok(Math.abs(color[0] - 1) <= 1 / 255);
    assert.ok(Math.abs(color[1] - 128 / 255) <= 1 / 255);
    assert.ok(Math.abs(color[2]) <= 1 / 255);
    assert.ok(Math.abs(color[3] - 1) <= 1 / 255);
  }
  assert.deepEqual(
    compact.asset.materialRanges.map(({ firstTriangle, triangleCount, materialId }) => [
      firstTriangle,
      triangleCount,
      materialId
    ]),
    source.materialRanges.map(({ firstTriangle, triangleCount, materialId }) => [
      firstTriangle,
      triangleCount,
      materialId
    ])
  );
});

test("Compact Geometry V2 rounds quantized Meshlet bounds outward in float32", async () => {
  // The first triangle reproduces a real large.glb failure: its local Z minimum
  // rounds above the decoded UNORM16 position unless the serialized AABB is
  // explicitly rounded toward -infinity. The second material range establishes
  // the much wider source quantization extent without sharing a Meshlet.
  const source = createSourceGeometry({
    sourceId: "fixture://compact-bounds-float32-outward-rounding",
    indices: [0, 1, 2, 3, 4, 5],
    attributes: [
      {
        semantic: "position",
        componentCount: 3,
        data: new Float32Array([
          -2072.08154296875, -85761.5625, 1320.8377685546875, -2060, -85700, 1340, -2035.2003173828125,
          -85634.4765625, 1364.0418701171875, -4621.07666015625, -88498.46875, 758.76416015625,
          3450.54541015625, 172199.515625, 1388.9639892578125, 0, 0, 1000
        ])
      }
    ],
    materialRanges: [
      {
        firstTriangle: 0,
        triangleCount: 1,
        materialId: 0,
        alphaMode: "opaque",
        doubleSided: false
      },
      {
        firstTriangle: 1,
        triangleCount: 1,
        materialId: 1,
        alphaMode: "opaque",
        doubleSided: false
      }
    ]
  });

  const cooked = await cookGeometryAssetPackage(source, createGeometryCookRecipe());
  assert.equal(cooked.asset.validate().valid, true);
  const decoded = decodeGeometryPosition(cooked.asset, 0);
  assert.ok(decoded[2] >= cooked.asset.meshlets[0].boundsBox[2]);
});

test("Runtime residency has atomic budgets, explicit ranges, retirement, and device-loss reset", async () => {
  const cooked = await cookGeometryAssetPackage(staticPbrBox(), createGeometryCookRecipe());
  const { manifest } = cooked.asset.runtime;
  const variant = manifest.variants[0];
  const reservations = [];
  const releases = [];
  const state = new RuntimeAssetResidencyState(manifest, variant, {
    reserve(request) {
      reservations.push(request);
      return true;
    },
    release(request) {
      releases.push(request);
    }
  });
  const ids = variant.chunkIds;
  const uploadBytes = ids.reduce(
    (sum, id) => sum + manifest.chunks.find((chunk) => chunk.id === id).compressedBytes,
    0
  );
  const residentBytes = ids.reduce(
    (sum, id) => sum + manifest.chunks.find((chunk) => chunk.id === id).expectedResidentBytes,
    0
  );

  assert.throws(
    () =>
      state.request(ids, {
        maxUploadBytes: uploadBytes - 1,
        maxResidentBytes: residentBytes
      }),
    /budget/
  );
  assert.ok(state.snapshot().every(({ state: requestState }) => requestState === "unrequested"));

  const aborted = state.request(ids, { maxUploadBytes: uploadBytes, maxResidentBytes: residentBytes });
  state.abort(aborted);
  assert.ok(state.snapshot().every(({ state: requestState }) => requestState === "unrequested"));

  const committed = state.request(ids, { maxUploadBytes: uploadBytes, maxResidentBytes: residentBytes });
  const physical = Object.fromEntries(
    ids.map((id, index) => [
      id,
      {
        byteOffset: index * 4096,
        byteLength: manifest.chunks.find((chunk) => chunk.id === id).expectedResidentBytes
      }
    ])
  );
  state.commit(committed, physical);
  assert.equal(state.evidence().residentChunkCount, ids.length);
  assert.equal(state.range(ids[0]).assetId, manifest.assetId);
  assert.equal(state.range(ids[0]).residentResourceId, null);
  assert.equal(state.range(ids[0]).residentByteOffset, 0);

  state.retire([ids[0]]);
  state.completeRetire([ids[0]]);
  assert.equal(state.range(ids[0]).state, "unrequested");
  state.resetAfterDeviceLoss();
  assert.ok(state.snapshot().every(({ state: requestState }) => requestState === "unrequested"));
  assert.equal(state.evidence().deviceLossResetCount, 1);
  assert.equal(reservations.length, 2);
  assert.equal(releases.length, 3);
});

test("GpuAssetStore publishes physical chunk ranges behind an unchanged opaque handle", async () => {
  const cooked = await cookGeometryAssetPackage(staticPbrBox(), createGeometryCookRecipe());
  const device = fakeDevice();
  const store = new GpuAssetStore(device);
  const command = new SceneCommand(device, []);
  const initialVertexBytes = store.bindings().highWaterCounts.vertexStreamBytes;
  const handle = store.resident(cooked.asset, command);
  const stagedHeaps = store.bindings().sparseShading;
  const residentAt = Math.ceil((initialVertexBytes + cooked.asset.vertexStreamData.byteLength) / 16) * 16;
  const requiredEnd =
    residentAt + cooked.asset.directory.vertexCount * 6 * 4 * 4 + cooked.asset.surfacePrimitiveIds.byteLength;
  assert.equal(
    store.bindings().highWaterCounts.vertexStreamBytes,
    requiredEnd,
    "current production stores decoded resident attributes and Temporal primitive ids, with no retired 64B continuity payload"
  );
  assert.equal(stagedHeaps.schemaVersion, 1);
  assert.equal(stagedHeaps.epoch, 2);
  assert.equal(stagedHeaps.geometryWordBase, 0);
  assert.equal(
    stagedHeaps.meshletWordBase,
    (store.bindings().highWaterCounts.geometryRecords * GPU_GEOMETRY_RECORD_STRIDE) / 4
  );
  assert.equal(
    stagedHeaps.geometryGenerationWordBase,
    stagedHeaps.meshletWordBase +
      (store.bindings().highWaterCounts.meshletRecords * GPU_MESHLET_RECORD_STRIDE) / 4
  );
  assert.equal(stagedHeaps.meshletVertexWordBase, 0);
  assert.equal(stagedHeaps.meshletTriangleWordBase, store.bindings().highWaterCounts.meshletVertexIndices);
  assert.equal(
    stagedHeaps.vertexDataWordBase,
    stagedHeaps.meshletTriangleWordBase + store.bindings().highWaterCounts.meshletTriangleBytes / 4
  );
  assert.equal(stagedHeaps.geometryCount, store.bindings().highWaterCounts.geometryRecords);
  assert.equal(stagedHeaps.meshletCount, store.bindings().highWaterCounts.meshletRecords);
  assert.equal(
    command.copies.filter(({ destination }) => destination === stagedHeaps.assetMetadataHeap).length,
    2
  );
  assert.equal(
    command.copies.filter(({ destination }) => destination === stagedHeaps.vertexPayloadHeap).length,
    3
  );
  const generationWrite = command.writes.find(
    ({ buffer, bufferOffset }) =>
      buffer === stagedHeaps.assetMetadataHeap && bufferOffset === stagedHeaps.geometryGenerationWordBase * 4
  );
  assert.ok(generationWrite);
  assert.equal(
    new DataView(generationWrite.data, generationWrite.dataOffset, generationWrite.size).getUint32(4, true),
    1
  );
  assert.ok(
    store
      .residencyRanges(handle)
      .every(({ state, residentResourceId }) => state === "requested" && residentResourceId === null)
  );
  command.finish();
  const ranges = store.residencyRanges(handle);
  assert.ok(ranges.every(({ state }) => state === "resident"));
  assert.ok(
    ranges.every(
      ({ residentResourceId }) => typeof residentResourceId === "string" && residentResourceId.length > 0
    )
  );
  assert.equal(store.recordIndex(handle), 1);
  assert.deepEqual(store.publicationIdentity(handle), { slot: 1, generation: 1 });
  assert.strictEqual(store.bindings().sparseShading, stagedHeaps);
  assert.deepEqual(store.evidence().sparseShadingHeaps, {
    epoch: 2,
    assetMetadataBytes: stagedHeaps.assetMetadataBytes,
    vertexPayloadBytes: stagedHeaps.vertexPayloadBytes,
    geometryCount: stagedHeaps.geometryCount,
    meshletCount: stagedHeaps.meshletCount
  });

  const abortedRelease = new SceneCommand(device, []);
  store.release(handle, abortedRelease);
  const abortedHeaps = store.bindings().sparseShading;
  assert.notStrictEqual(abortedHeaps.assetMetadataHeap, stagedHeaps.assetMetadataHeap);
  const abortedGenerationWrite = abortedRelease.writes.find(
    ({ buffer, bufferOffset }) =>
      buffer === abortedHeaps.assetMetadataHeap &&
      bufferOffset === abortedHeaps.geometryGenerationWordBase * 4
  );
  assert.equal(
    new DataView(
      abortedGenerationWrite.data,
      abortedGenerationWrite.dataOffset,
      abortedGenerationWrite.size
    ).getUint32(4, true),
    2
  );
  abortedRelease.abort();
  assert.strictEqual(store.bindings().sparseShading, stagedHeaps);
  assert.equal(abortedHeaps.assetMetadataHeap.destroyed, true);
  assert.deepEqual(store.publicationIdentity(handle), { slot: 1, generation: 1 });

  const release = new SceneCommand(device, []);
  store.release(handle, release);
  const releasedHeaps = store.bindings().sparseShading;
  assert.notStrictEqual(releasedHeaps.assetMetadataHeap, stagedHeaps.assetMetadataHeap);
  release.finish();
  assert.throws(() => store.residencyRanges(handle), /stale|resident/);
  assert.throws(() => store.publicationIdentity(handle), /stale|resident/);

  const reuse = new SceneCommand(device, []);
  const reusedHandle = store.resident(cooked.asset, reuse);
  const reusedHeaps = store.bindings().sparseShading;
  const reusedGenerationWrite = reuse.writes.find(
    ({ buffer, bufferOffset }) =>
      buffer === reusedHeaps.assetMetadataHeap && bufferOffset === reusedHeaps.geometryGenerationWordBase * 4
  );
  assert.equal(
    new DataView(
      reusedGenerationWrite.data,
      reusedGenerationWrite.dataOffset,
      reusedGenerationWrite.size
    ).getUint32(4, true),
    2
  );
  reuse.finish();
  assert.deepEqual(store.publicationIdentity(reusedHandle), { slot: 1, generation: 2 });
  store.destroy();
});

test("Instance V2 narrows stable, small, large, static, material, and visibility patches", () => {
  const writes = [];
  const device = fakeDevice();
  const scene = new GpuScene(device, {
    publicationIdentity: () => Object.freeze({ slot: 7, generation: 41 })
  });
  const source = {
    count: 4,
    geometryHandles: [{}],
    geometryIndices: new Uint32Array(4),
    materialHandles: new Uint32Array([2, 2, 2, 2]),
    deformationRevisions: new Uint32Array([0, 37, 0, 0]),
    currentTransforms: identityMatrices(4),
    boundsSpheres: new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0, 1])
  };
  const create = new SceneCommand(device, writes);
  const handle = scene.instantiate(source, create);
  const candidate = scene.queryBindings(create);
  assert.equal(candidate.highWaterCount, 5, "candidate includes newly encoded offscreen slots");
  assert.equal(scene.bindings().highWaterCount, 0, "committed count has not advanced");
  assert.throws(() => scene.queryBindings(), /mutation command/);
  assert.throws(() => scene.queryBindings(new SceneCommand(device, writes)), /mutation command/);
  assert.equal(
    candidate.instances,
    writes.find((write) => write.size === 4 * 176).buffer,
    "query reads the actual candidate allocation"
  );
  const initialUpload = writes.find((value) => value.size === source.count * GPU_INSTANCE_RECORD_STRIDE);
  const initialView = new DataView(initialUpload.data, initialUpload.dataOffset, initialUpload.size);
  const lineageUpload = writes.find((value) => value.size === source.count * 16);
  assert.ok(lineageUpload, "GpuScene publishes lineage beside the same instance transaction");
  const lineage = new Uint32Array(lineageUpload.data, lineageUpload.dataOffset, lineageUpload.size / 4);
  for (let index = 0; index < source.count; index++) {
    assert.deepEqual([...lineage.subarray(index * 4, index * 4 + 4)], [1, 1, index, 1]);
  }
  for (let index = 0; index < source.count; index++) {
    const base = index * GPU_INSTANCE_RECORD_STRIDE;
    assert.equal(initialView.getUint32(base + GPU_INSTANCE_RECORD_OFFSETS.geometry_record_index, true), 7);
    assert.equal(initialView.getUint32(base + GPU_INSTANCE_RECORD_OFFSETS.geometry_generation, true), 41);
  }
  create.finish();
  assert.equal(scene.bindings().identities, lineageUpload.buffer);
  assert.equal(scene.evidence().identityResidentBytes, 5 * 16);
  assert.equal(scene.evidence().recordStride, 176);
  assert.equal(scene.evidence().staticRecordStride, GPU_INSTANCE_STATIC_RECORD_STRIDE);
  assert.equal(scene.evidence().dynamicRecordStride, GPU_INSTANCE_DYNAMIC_RECORD_STRIDE);
  assert.equal(
    scene.evidence().cpuShadowBytes - scene.evidence().cpuAllocatorBytes,
    4 * (GPU_INSTANCE_RECORD_STRIDE + 12)
  );

  const stable = scene.patch(handle, { frameId: 1 }, new SceneCommand(device, writes));
  assert.equal(stable.uploadedBytes, 0);

  const smallCommand = new SceneCommand(device, writes);
  const small = scene.patch(
    handle,
    {
      frameId: 2,
      transforms: { indices: new Uint32Array([1]), transforms: translatedMatrices([[2, 3, 4]]) }
    },
    smallCommand
  );
  assert.equal(small.uploadedBytes, GPU_INSTANCE_DYNAMIC_RECORD_STRIDE);
  const smallUpload = writes.at(-1);
  const smallView = new DataView(smallUpload.data, smallUpload.dataOffset, smallUpload.size);
  assert.equal(
    smallView.getUint32(
      GPU_INSTANCE_RECORD_OFFSETS.dynamic_revision - GPU_INSTANCE_STATIC_RECORD_STRIDE,
      true
    ),
    37,
    "rigid motion must preserve shared deformation provenance"
  );
  smallCommand.finish();
  assert.equal(scene.queryBindings().highWaterCount, candidate.highWaterCount);
  assert.notEqual(scene.queryBindings().mutationSerial, candidate.mutationSerial);

  const largeCommand = new SceneCommand(device, writes);
  const large = scene.patch(
    handle,
    {
      frameId: 3,
      transforms: {
        indices: new Uint32Array([0, 1, 2, 3]),
        transforms: translatedMatrices([
          [1, 0, 0],
          [2, 0, 0],
          [3, 0, 0],
          [4, 0, 0]
        ])
      }
    },
    largeCommand
  );
  assert.equal(large.uploadedBytes, 4 * GPU_INSTANCE_DYNAMIC_RECORD_STRIDE);
  const largeUploads = writes.slice(-source.count);
  for (let index = 0; index < source.count; index++) {
    const upload = largeUploads[index];
    const largeView = new DataView(upload.data, upload.dataOffset, upload.size);
    assert.equal(
      largeView.getUint32(
        GPU_INSTANCE_RECORD_OFFSETS.dynamic_revision - GPU_INSTANCE_STATIC_RECORD_STRIDE,
        true
      ),
      source.deformationRevisions[index],
      "rigid frames do not fabricate deformation revisions"
    );
  }
  largeCommand.finish();

  const classified = GPU_INSTANCE_FLAGS.AlphaTested | GPU_INSTANCE_FLAGS.DoubleSided;
  const fieldsCommand = new SceneCommand(device, writes);
  const fields = scene.patch(
    handle,
    {
      frameId: 4,
      staticInstances: {
        indices: new Uint32Array([0]),
        boundsSpheres: new Float32Array([1, 2, 3, 4]),
        debugIds: new Uint32Array([99])
      },
      materials: {
        indices: new Uint32Array([0]),
        materialHandles: new Uint32Array([9]),
        flags: new Uint32Array([classified])
      },
      visibility: {
        indices: new Uint32Array([0]),
        flags: new Uint32Array([GPU_INSTANCE_FLAGS.Active | GPU_INSTANCE_FLAGS.CastsShadow])
      }
    },
    fieldsCommand
  );
  assert.equal(fields.staticCount, 1);
  assert.equal(fields.materialCount, 1);
  assert.equal(fields.visibilityCount, 1);
  assert.equal(fields.uploadedBytes, 20 + 8 + 4);
  const visibilityWrite = writes.at(-1);
  const visibilityView = new DataView(visibilityWrite.data, visibilityWrite.dataOffset, visibilityWrite.size);
  assert.equal(
    visibilityView.getUint32(0, true),
    classified | GPU_INSTANCE_FLAGS.Active | GPU_INSTANCE_FLAGS.CastsShadow,
    "cast/receive patch must preserve MASK and double-sided classification in the actual GPU upload"
  );
  fieldsCommand.finish();
  assert.equal(scene.evidence().staticPatchBytes, 20);
  assert.equal(scene.evidence().materialPatchBytes, 8);
  assert.equal(scene.evidence().visibilityPatchBytes, 4);
  assert.deepEqual(scene.profilePatchByteDeltas(), {
    staticPatchBytes: 20,
    transformPatchBytes: 5 * GPU_INSTANCE_DYNAMIC_RECORD_STRIDE,
    materialPatchBytes: 8,
    visibilityPatchBytes: 4
  });
  assert.deepEqual(scene.profilePatchByteDeltas(), {
    staticPatchBytes: 0,
    transformPatchBytes: 0,
    materialPatchBytes: 0,
    visibilityPatchBytes: 0
  });

  const abortedCommand = new SceneCommand(device, writes);
  scene.patch(
    handle,
    {
      frameId: 5,
      transforms: { indices: new Uint32Array([0]), transforms: translatedMatrices([[99, 0, 0]]) }
    },
    abortedCommand
  );
  abortedCommand.abort();
  assert.equal(scene.evidence().abortedMutationCount, 1);
  const recovery = scene.recoveryInstances(handle);
  assert.deepEqual(
    [...recovery.currentTransforms.subarray(12, 15)],
    [1, 0, 0],
    "aborted transform must not enter device recovery CPU truth"
  );
  assert.deepEqual([...recovery.boundsSpheres.subarray(0, 4)], [1, 2, 3, 4]);
  assert.equal(recovery.debugIds[0], 99);
  assert.equal(recovery.flags[0], GPU_INSTANCE_FLAGS.Active | GPU_INSTANCE_FLAGS.CastsShadow);
  recovery.currentTransforms[12] = 999;
  assert.equal(
    scene.recoveryInstances(handle).currentTransforms[12],
    1,
    "checkpoint arrays must not alias authoritative Instance bytes"
  );

  const release = new SceneCommand(device, writes);
  scene.release(handle, release);
  release.finish();
  assert.throws(() => scene.domain(handle), /stale|resident/);
  scene.destroy();
});

test("multi-Product instances publish their own slot and generation lanes", () => {
  const writes = [];
  const device = fakeDevice();
  const scene = new GpuScene(device, {
    publicationIdentity: () => {
      throw new Error("Product instances do not use package identity");
    }
  });
  const source = {
    count: 2,
    geometryHandles: [],
    virtualGeometry: {
      productTableSlot: 2,
      productGeneration: 11,
      assetCount: 2,
      productTableSlots: new Uint32Array([2, 7]),
      productGenerations: new Uint32Array([11, 29])
    },
    geometryIndices: new Uint32Array([0, 1]),
    materialHandles: new Uint32Array([0, 0]),
    currentTransforms: identityMatrices(2),
    boundsSpheres: new Float32Array([0, 0, 0, 1, 1, 0, 0, 1])
  };
  const command = new SceneCommand(device, writes);
  scene.instantiate(source, command);
  const upload = writes.find((value) => value.size === source.count * GPU_INSTANCE_RECORD_STRIDE);
  const view = new DataView(upload.data, upload.dataOffset, upload.size);
  assert.equal(view.getUint32(GPU_INSTANCE_RECORD_OFFSETS.product_table_slot, true), 2);
  assert.equal(view.getUint32(GPU_INSTANCE_RECORD_OFFSETS.geometry_generation, true), 11);
  assert.equal(
    view.getUint32(GPU_INSTANCE_RECORD_STRIDE + GPU_INSTANCE_RECORD_OFFSETS.product_table_slot, true),
    7
  );
  assert.equal(
    view.getUint32(GPU_INSTANCE_RECORD_STRIDE + GPU_INSTANCE_RECORD_OFFSETS.geometry_generation, true),
    29
  );
  command.finish();
  scene.destroy();
});

test("GpuScene appends Product instances with a stable handle and rolls back an aborted append", () => {
  const writes = [];
  const device = fakeDevice();
  const scene = new GpuScene(device, {
    publicationIdentity: () => {
      throw new Error("Product instances do not use package identity");
    }
  });
  const source = (slot, material) => ({
    count: 1,
    geometryHandles: [],
    virtualGeometry: { productTableSlot: slot, productGeneration: 1, assetCount: 1 },
    geometryIndices: new Uint32Array([0]),
    materialHandles: new Uint32Array([material]),
    currentTransforms: identityMatrices(1),
    boundsSpheres: new Float32Array([0, 0, 0, 1])
  });
  const create = new SceneCommand(device, writes);
  const handle = scene.instantiate(source(2, 7), create);
  create.finish();
  const begin = scene.domain(handle).physicalSlots[0];

  const aborted = new SceneCommand(device, writes);
  scene.append(handle, source(3, 9), new Uint32Array([8]), aborted);
  assert.equal(scene.evidence().pendingMutation, "append");
  aborted.abort();
  assert.equal(scene.domain(handle).count, 1);
  assert.equal(scene.evidence().activeInstanceCount, 1);
  assert.equal(scene.evidence().bulkInstantiateCount, 1);

  const append = new SceneCommand(device, writes);
  scene.append(handle, source(3, 9), new Uint32Array([8]), append);
  const appendedLineage = writes.findLast((write) => write.buffer.label?.includes("identity"));
  assert.deepEqual(
    [...new Uint32Array(appendedLineage.data, appendedLineage.dataOffset, 4)],
    [1, 2, 1, 1],
    "retry consumes a new physical lifetime instead of resurrecting the aborted candidate"
  );
  assert.equal(appendedLineage.bufferOffset, (begin + 1) * 16);
  const remap = writes.findLast((write) => write.size === 4);
  assert.equal(
    remap.bufferOffset,
    begin * GPU_INSTANCE_RECORD_STRIDE + GPU_INSTANCE_RECORD_OFFSETS.material_handle
  );
  append.finish();
  assert.equal(scene.domain(handle).physicalSlots[0], begin);
  assert.equal(scene.domain(handle).count, 2);
  assert.equal(scene.evidence().activeInstanceCount, 2);
  assert.equal(scene.evidence().bulkInstantiateCount, 1);
  assert.equal(scene.evidence().releaseCount, 0);

  const release = new SceneCommand(device, writes);
  scene.release(handle, release);
  release.finish();
  assert.equal(scene.evidence().activeInstanceCount, 0);
  assert.equal(scene.evidence().releaseCount, 1);
  scene.destroy();
});

test("GpuScene same-command replacement quarantines old slots and cannot duplicate later live ownership", async () => {
  const writes = [];
  const device = fakeDevice();
  const scene = new GpuScene(device, {
    publicationIdentity: () => Object.freeze({ slot: 3, generation: 9 })
  });
  const source = (count) => ({
    count,
    geometryHandles: [{}],
    geometryIndices: new Uint32Array(count),
    materialHandles: new Uint32Array(count),
    currentTransforms: identityMatrices(count),
    boundsSpheres: new Float32Array(count * 4).fill(1)
  });
  const initialCommand = new SceneCommand(device, writes);
  const initial = scene.instantiate(source(4), initialCommand);
  initialCommand.finish();
  const initialLineage = writes.find((value) => value.buffer === scene.bindings().identities);
  const initialIdentity = new Uint32Array(initialLineage.data, initialLineage.dataOffset, 4).slice();

  const replacementCommand = new SceneCommand(device, writes);
  scene.release(initial, replacementCommand);
  const replacement = scene.instantiate(source(2), replacementCommand);
  replacementCommand.finish();
  assert.ok(scene.domain(replacement).physicalSlots[0] >= 5, "unfenced old slots cannot be reused");
  assert.throws(() => scene.domain(initial), /stale/);
  assert.equal(scene.evidence().activeInstanceCount, 2);
  const replacementLineage = writes.filter((value) => value.buffer === scene.bindings().identities).at(-1);
  const replacementIdentity = new Uint32Array(replacementLineage.data, replacementLineage.dataOffset, 4);
  assert.notEqual(
    replacementIdentity[0],
    initialIdentity[0],
    "replacement has a distinct source namespace until retirement"
  );
  assert.equal(replacementIdentity[2], initialIdentity[2], "same local instance is reused");
  assert.notDeepEqual(
    [...replacementIdentity],
    [...initialIdentity],
    "full lineage distinguishes replacement"
  );

  const releaseReplacement = new SceneCommand(device, writes);
  scene.release(replacement, releaseReplacement);
  releaseReplacement.finish();
  const firstCommand = new SceneCommand(device, writes);
  const first = scene.instantiate(source(1), firstCommand);
  firstCommand.finish();
  const secondCommand = new SceneCommand(device, writes);
  const second = scene.instantiate(source(1), secondCommand);
  secondCommand.finish();
  assert.doesNotThrow(() => scene.domain(first));
  assert.notEqual(
    scene.domain(second).physicalSlots[0],
    scene.domain(first).physicalSlots[0],
    "a stale duplicate free slot must not overwrite a later live instance"
  );
  scene.destroy();
});

function staticPbrBox() {
  const box = buildBoxSourceGeometry(2, 4, 6);
  const attributes = [...box.attributes.values()].map((stream) => ({
    semantic: stream.semantic,
    componentCount: stream.componentCount,
    normalized: stream.normalized,
    data: stream.data
  }));
  const tangentStream = box.attributes.get("tangent");
  assert.ok(tangentStream, "box source geometry must provide generated tangents");
  const tangents = tangentStream.data;
  const colors = new Uint8Array(box.vertexCount * 4);
  for (let vertex = 0; vertex < box.vertexCount; vertex++) {
    colors.set([255, 128, 0, 255], vertex * 4);
  }
  attributes.push({ semantic: "color", componentCount: 4, normalized: true, data: colors });
  return createSourceGeometry({
    sourceId: "fixture://static-pbr-box-v2",
    indices: box.indices,
    attributes,
    materialRanges: box.materialRanges
  });
}

function identityMatrices(count) {
  const result = new Float32Array(count * 16);
  for (let index = 0; index < count; index++) {
    const offset = index * 16;
    result[offset] = result[offset + 5] = result[offset + 10] = result[offset + 15] = 1;
  }
  return result;
}

function translatedMatrices(translations) {
  const result = identityMatrices(translations.length);
  for (let index = 0; index < translations.length; index++) {
    result[index * 16 + 12] = translations[index][0];
    result[index * 16 + 13] = translations[index][1];
    result[index * 16 + 14] = translations[index][2];
  }
  return result;
}

class Signal {
  listeners = [];
  addOne(listener) {
    this.listeners.push(listener);
  }
  dispatch(...args) {
    const listeners = this.listeners.splice(0);
    for (const listener of listeners) listener(...args);
  }
}

class SceneCommand {
  onFinished = new Signal();
  onAborted = new Signal();
  closed = false;
  copies = [];
  observers = [];
  gpuDone = Promise.resolve();
  observeSubmission(observer) {
    this.observers.push(observer);
  }
  constructor(device, writes) {
    this.device = device;
    this.writes = writes;
  }
  writeBuffer(buffer, bufferOffset, data, dataOffset, size) {
    this.writes.push({ buffer, bufferOffset, data, dataOffset, size });
  }
  copyBufferToBuffer(source, sourceOffset, destination, destinationOffset, size) {
    this.copies.push({ source, sourceOffset, destination, destinationOffset, size });
  }
  finish() {
    this.closed = true;
    for (const observer of this.observers) observer.submitted(this.gpuDone);
    this.onFinished.dispatch();
  }
  abort() {
    this.closed = true;
    for (const observer of this.observers) observer.aborted(new Error("aborted"));
    this.onAborted.dispatch();
  }
}

function fakeDevice() {
  return {
    lost: new Promise(() => {}),
    limits: { maxBufferSize: 1 << 24, maxStorageBufferBindingSize: 1 << 24 },
    queue: { onSubmittedWorkDone: () => Promise.resolve() },
    createBuffer(descriptor) {
      const storage = new ArrayBuffer(descriptor.size);
      return {
        label: descriptor.label,
        size: descriptor.size,
        destroyed: false,
        getMappedRange: () => storage,
        unmap() {},
        destroy() {
          this.destroyed = true;
        }
      };
    }
  };
}

function installWebGpuConstants() {
  globalThis.GPUBufferUsage ??= Object.freeze({ COPY_SRC: 4, COPY_DST: 8, STORAGE: 128 });
}
