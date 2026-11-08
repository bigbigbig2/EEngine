import assert from "node:assert/strict";
import test from "node:test";
import { fixtureImageSource } from "../oracle/texture-fixture.mjs";

globalThis.GPUBufferUsage ??= Object.freeze({
  COPY_DST: 1 << 3,
  STORAGE: 1 << 7
});

const [
  { GpuMaterialStore, GPU_MATERIAL_CAPACITY },
  {
    GPU_SHADING_MATERIAL_RECORD_STRIDE,
    GPU_SHADING_MATERIAL_FLAGS,
    GPU_SHADING_TEXTURE_ROUTES_PER_MATERIAL,
    GPU_SHADING_TEXTURE_ROUTE_STRIDE,
    unpackGpuShadingMaterialHeader,
    unpackGpuShadingTextureRoute
  },
  { StandardMaterial },
  { Texture },
  { TextureImage },
  { Sampler2D }
] = await Promise.all([
  import("../../.test-dist/gpu/GpuMaterialStore.js"),
  import("../../.test-dist/gpu/GpuShadingMaterialAbi.js"),
  import("../../.test-dist/material/StandardMaterial.js"),
  import("../../.test-dist/texture/Texture.js"),
  import("../../.test-dist/texture/TextureImage.js"),
  import("../../.test-dist/texture/Sampler2D.js")
]);

test("material publication certifies only resident one-texel unlit base textures", () => {
  const device = createDevice();
  const store = new GpuMaterialStore(device);
  const material = (width, pixels) => {
    const result = new StandardMaterial();
    result.is_unlit = true;
    result.texture_albedo = Texture.from(
      TextureImage.fromSampler2D(new Sampler2D(new Uint8Array(pixels), 4, width, 1))
    );
    return result;
  };
  const uniform = material(1, [32, 96, 160, 255]);
  const varying = material(2, [32, 96, 160, 255, 240, 32, 64, 255]);
  const missing = material(1, [32, 96, 160, 255]);
  const associations = [uniform, varying, missing].map((material) => ({
    material,
    programId: 2,
    textureBindingSetId: 0
  }));
  const refs = new Map([
    [uniform, new Map([[uniform.texture_albedo, 1]])],
    [varying, new Map([[varying.texture_albedo, 2]])],
    [missing, new Map()]
  ]);
  const command = new FakeMaterialCommand(device);
  const stage = store.stage(associations, refs, command);
  command.finish();
  const flags = stage.associationSlots.map(
    (slot) =>
      unpackGpuShadingMaterialHeader(
        stage.bindings.materialRecords.bytes,
        slot * GPU_SHADING_MATERIAL_RECORD_STRIDE
      ).flags
  );
  assert.deepEqual(flags, [GPU_SHADING_MATERIAL_FLAGS.UniformBaseTexture, 0, 0]);
  store.destroy();
});

test("material store publishes geometry-dependent association records in one generation", async () => {
  const device = createDevice();
  const store = new GpuMaterialStore(device);
  const material = new StandardMaterial();
  material.name = "association-unlit";
  material.is_unlit = true;
  const associations = [
    { material, programId: 0, textureBindingSetId: 0 },
    { material, programId: 1, textureBindingSetId: 0 }
  ];
  const routes = new Map([[material, new Map()]]);

  const aborted = new FakeMaterialCommand(device);
  const first = store.stage(associations, routes, aborted);
  assert.equal(first.materialGeneration, 1);
  assert.equal(store.evidence().freeMaterialSlotCount, GPU_MATERIAL_CAPACITY - 2);
  aborted.abort();
  assert.equal(store.evidence().freeMaterialSlotCount, GPU_MATERIAL_CAPACITY);
  assert.equal(store.evidence().residentPublicationCount, 0);

  const committed = new FakeMaterialCommand(device);
  const stage = store.stage(associations, routes, committed);
  assert.equal(committed.uploadCalls, 1);
  assert.ok(committed.uploadCopies <= 4, "routes share slot-run copies rather than ten uploads per slot");
  assert.equal(stage.materialGeneration, 1, "aborted publication must not advance generation");
  assert.equal(stage.textureGeneration, 1);
  assert.equal(stage.publicationRevision, 1);
  assert.equal(stage.appearancePrograms.length, stage.associationSlots.length);
  assert.equal(
    stage.appearancePrograms[0],
    stage.appearancePrograms[1],
    "geometry associations of one material share its immutable compile product"
  );
  assert.deepEqual(Object.keys(stage.appearancePrograms[0].outputs).sort(), ["alpha", "baseColor"]);
  committed.finish();

  const materialBytes = stage.bindings.materialRecords.bytes;
  assert.deepEqual(
    stage.associationSlots.map(
      (slot) =>
        unpackGpuShadingMaterialHeader(materialBytes, slot * GPU_SHADING_MATERIAL_RECORD_STRIDE).programId
    ),
    [0, 1]
  );
  for (const slot of stage.associationSlots) {
    const header = unpackGpuShadingMaterialHeader(materialBytes, slot * GPU_SHADING_MATERIAL_RECORD_STRIDE);
    assert.equal(header.materialGeneration, 1);
    assert.equal(header.textureGeneration, 1);
    assert.equal(header.publicationRevision, 1);
    for (let routeIndex = 0; routeIndex < GPU_SHADING_TEXTURE_ROUTES_PER_MATERIAL; routeIndex++) {
      const route = unpackGpuShadingTextureRoute(
        stage.bindings.textureRouteRecords.bytes,
        (slot * GPU_SHADING_TEXTURE_ROUTES_PER_MATERIAL + routeIndex) * GPU_SHADING_TEXTURE_ROUTE_STRIDE
      );
      assert.equal(route.textureGeneration, 1);
      assert.equal(route.publicationRevision, 1);
      assert.equal(route.textureBindingSetId, 0);
    }
  }
  assert.equal(store.evidence().residentPublicationCount, 1);
  assert.equal(store.evidence().residentMaterialSlotCount, 2);

  const abortedRelease = new FakeMaterialCommand(device);
  store.release(stage.handle, abortedRelease);
  abortedRelease.abort();
  assert.equal(store.evidence().residentPublicationCount, 1);

  const release = new FakeMaterialCommand(device);
  store.release(stage.handle, release);
  release.finish();
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(store.evidence().residentPublicationCount, 0);
  assert.equal(store.evidence().freeMaterialSlotCount, GPU_MATERIAL_CAPACITY);

  const nextCommand = new FakeMaterialCommand(device);
  const next = store.stage([associations[0]], routes, nextCommand);
  assert.equal(next.materialGeneration, 2);
  nextCommand.abort();
  store.destroy();
});

test("folded image roles publish and abort/retry atomically without dead residency routes", async () => {
  const { source, preparation } = await fixtureImageSource("color-rgba", [
    {
      width: 1,
      height: 1,
      rgba: new Uint8Array([64, 128, 192, 255])
    }
  ]);
  const device = createDevice();
  const store = new GpuMaterialStore(device);
  try {
    const material = new StandardMaterial();
    material.texture_albedo = Texture.fromImageSource(source);
    material.texture_specular_color = material.texture_albedo;
    const associations = [{ material, programId: 3, textureBindingSetId: 0 }];
    const refs = new Map([[material, new Map()]]);
    const aborted = new FakeMaterialCommand(device);
    store.stage(associations, refs, aborted);
    aborted.abort();
    assert.equal(store.evidence().freeMaterialSlotCount, GPU_MATERIAL_CAPACITY);
    const command = new FakeMaterialCommand(device);
    const staged = store.stage(associations, refs, command);
    command.finish();
    assert.equal(staged.materialGeneration, 1);
    assert.equal(store.evidence().textureFallbackCount, 0);
    for (const role of [0, 6]) {
      const slot = staged.associationSlots[0] * GPU_SHADING_TEXTURE_ROUTES_PER_MATERIAL + role;
      const route = unpackGpuShadingTextureRoute(
        staged.bindings.textureRouteRecords.bytes,
        slot * GPU_SHADING_TEXTURE_ROUTE_STRIDE
      );
      assert.equal(route.textureRef, 0xffffffff);
      assert.equal(route.residencyRevision, 0);
    }
  } finally {
    store.destroy();
    source.close();
    preparation.dispose();
  }
});

test("material association preflight rejects invalid identity without reserving slots", () => {
  const device = createDevice();
  const store = new GpuMaterialStore(device);
  const material = new StandardMaterial();
  material.is_unlit = true;
  const command = new FakeMaterialCommand(device);
  assert.throws(
    () =>
      store.stage(
        [{ material, programId: 16, textureBindingSetId: 0 }],
        new Map([[material, new Map()]]),
        command
      ),
    /program id must be in \[0, 15\]/i
  );
  assert.equal(store.evidence().freeMaterialSlotCount, GPU_MATERIAL_CAPACITY);
  assert.equal(store.evidence().residentPublicationCount, 0);
  store.destroy();
});

test("field versions commit once per material association and abort never advances changed fields", () => {
  const device = createDevice(),
    store = new GpuMaterialStore(device),
    material = new StandardMaterial();
  const associations = [
    { material, programId: 3, textureBindingSetId: 0 },
    { material, programId: 3, textureBindingSetId: 0 }
  ];
  const refs = new Map([[material, new Map()]]);
  const firstCommand = new FakeMaterialCommand(device),
    first = store.stage(associations, refs, firstCommand);
  firstCommand.finish();
  assert.equal(first.appearanceFieldVersions[0], first.appearanceFieldVersions[1]);
  assert.ok([...first.appearanceFieldVersions[0].values()].every((v) => v.version === 1 && v.changed));
  material.roughness_factor = 0.75;
  const abortedCommand = new FakeMaterialCommand(device),
    aborted = store.stage(associations, refs, abortedCommand);
  abortedCommand.abort();
  assert.equal(aborted.appearanceFieldVersions[0].get("roughness").version, 2);
  const commitCommand = new FakeMaterialCommand(device),
    committed = store.stage(associations, refs, commitCommand);
  commitCommand.finish();
  assert.equal(
    committed.appearanceFieldVersions[0].get("roughness").version,
    2,
    "aborted revision must not enter committed state"
  );
  assert.equal(committed.appearanceFieldVersions[0].get("baseColor").version, 1);
  assert.equal(committed.appearanceFieldVersions[0].get("normalTS").version, 1);
  const repeatCommand = new FakeMaterialCommand(device),
    repeat = store.stage(associations, refs, repeatCommand);
  repeatCommand.abort();
  assert.ok([...repeat.appearanceFieldVersions[0].values()].every((v) => !v.changed));
  store.destroy();
});

test("batched material upload preserves live slot holes and aborted bytes through recycle", async () => {
  const device = createDevice(), store = new GpuMaterialStore(device);
  const material = new StandardMaterial();
  material.is_unlit = true;
  const routes = new Map([[material, new Map()]]);
  const associations = count => Array.from({ length: count }, (_, index) => ({
    material, programId: index % 2, textureBindingSetId: 0
  }));
  const a = new FakeMaterialCommand(device), first = store.stage(associations(2), routes, a);
  a.finish();
  const b = new FakeMaterialCommand(device), live = store.stage(associations(2), routes, b);
  b.finish();
  const retained = live.bindings.materialRecords.bytes.slice();
  const release = new FakeMaterialCommand(device);
  store.release(first.handle, release); release.finish();
  await Promise.resolve(); await Promise.resolve();
  const aborted = new FakeMaterialCommand(device), pending = store.stage(associations(3), routes, aborted);
  assert.deepEqual(pending.associationSlots, [0, 1, 4]);
  assert.equal(aborted.uploadCalls, 1);
  assert.equal(aborted.uploadCopies, 4);
  assert.deepEqual(live.bindings.materialRecords.bytes, retained, "stage must not change GPU-visible bytes");
  aborted.abort();
  assert.deepEqual(live.bindings.materialRecords.bytes, retained, "abort discards every material and route copy");
  const command = new FakeMaterialCommand(device), retry = store.stage(associations(3), routes, command);
  command.finish();
  for (const slot of live.associationSlots) {
    const at = slot * GPU_SHADING_MATERIAL_RECORD_STRIDE;
    assert.deepEqual(live.bindings.materialRecords.bytes.slice(at, at + GPU_SHADING_MATERIAL_RECORD_STRIDE),
      retained.slice(at, at + GPU_SHADING_MATERIAL_RECORD_STRIDE));
  }
  assert.equal(retry.materialGeneration, 3);
  assert.equal(command.uploadCopies, 4);
  store.destroy();
});

test("reused material encodings match fresh packing after route, mip, residency and numeric changes", () => {
  const device = createDevice(), store = new GpuMaterialStore(device);
  const material = new StandardMaterial();
  material.texture_albedo = Texture.from(TextureImage.fromSampler2D(new Sampler2D(
    new Uint8Array([32, 96, 160, 255, 64, 128, 192, 255]), 4, 2, 1)));
  const texture = material.texture_albedo;
  const refs = new Map([[material, new Map([[texture, 1]])]]);
  const mips = new Map([[texture, [0, 1]]]);
  const publications = new Map([[texture, { slot: 2, revision: 1 }]]);
  let bindingSet = 0;
  const bytes = (owner, command) => {
    const stage = owner.stage([{ material, programId: 3, textureBindingSetId: bindingSet }], refs, command, mips, publications);
    command.finish();
    const slot = stage.associationSlots[0];
    const record = stage.bindings.materialRecords.bytes.slice(slot * GPU_SHADING_MATERIAL_RECORD_STRIDE,
      (slot + 1) * GPU_SHADING_MATERIAL_RECORD_STRIDE);
    const routes = stage.bindings.textureRouteRecords.bytes.slice(slot * GPU_SHADING_TEXTURE_ROUTES_PER_MATERIAL * GPU_SHADING_TEXTURE_ROUTE_STRIDE,
      (slot + 1) * GPU_SHADING_TEXTURE_ROUTES_PER_MATERIAL * GPU_SHADING_TEXTURE_ROUTE_STRIDE);
    // Publication generations differ by design; all content/signatures and
    // physical routing must remain byte-identical to a completely fresh owner.
    const header = new DataView(record.buffer);
    for (const at of [8, 12, 16]) header.setUint32(at, 0, true);
    const route = new DataView(routes.buffer);
    for (let index = 0; index < GPU_SHADING_TEXTURE_ROUTES_PER_MATERIAL; index++) {
      route.setUint32(index * GPU_SHADING_TEXTURE_ROUTE_STRIDE + 4, 0, true);
      route.setUint32(index * GPU_SHADING_TEXTURE_ROUTE_STRIDE + 8, 0, true);
    }
    return [record, routes];
  };
  const changes = [() => {}, () => {}, () => refs.get(material).set(texture, 4),
    () => mips.set(texture, [0, 0]), () => publications.set(texture, { slot: 5, revision: 7 }),
    () => { material.roughness_factor = 0.7; }, () => { material.diffuse_color.r = 0.31; },
    () => { bindingSet = 3; }];
  for (const change of changes) {
    change();
    const encoded = bytes(store, new FakeMaterialCommand(device));
    const fresh = new GpuMaterialStore(device);
    assert.deepEqual(encoded, bytes(fresh, new FakeMaterialCommand(device)));
    fresh.destroy();
  }
  store.destroy();
});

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

class FakeMaterialCommand {
  uploadCalls = 0;
  uploadCopies = 0;
  copies = [];
  onFinished = new Signal();
  onAborted = new Signal();
  gpuDone = Promise.resolve();
  closed = false;

  constructor(device) {
    this.device = device;
  }

  writeBuffer(buffer, bufferOffset, data, dataOffset, size) {
    buffer.bytes.set(new Uint8Array(data, dataOffset, size), bufferOffset);
  }

  uploadRegions(regions) {
    this.uploadCalls++;
    this.uploadCopies += regions.length;
    for (const region of regions) this.copies.push({ ...region, bytes: region.bytes.slice() });
  }

  finish() {
    this.closed = true;
    for (const region of this.copies) region.destination.bytes.set(region.bytes, region.destinationOffset);
    this.copies.length = 0;
    this.onFinished.dispatch(this);
  }

  abort() {
    this.closed = true;
    this.copies.length = 0;
    this.onAborted.dispatch(this, new Error("injected abort"));
  }
}

function createDevice() {
  return {
    limits: {
      maxBufferSize: 128 * 1024 * 1024,
      maxStorageBufferBindingSize: 128 * 1024 * 1024
    },
    createBuffer(descriptor) {
      const bytes = new Uint8Array(descriptor.size);
      return {
        descriptor,
        bytes,
        destroyed: false,
        getMappedRange: () => bytes.buffer,
        unmap() {},
        destroy() {
          this.destroyed = true;
        }
      };
    }
  };
}
