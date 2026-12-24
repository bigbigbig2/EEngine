import "../webgpu-test-globals.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { fixtureImageSource } from "../oracle/texture-fixture.mjs";
import { TextureResidency } from "../../.test-dist/gpu/TextureResidency.js";
import { Texture } from "../../.test-dist/texture/Texture.js";
import { StandardMaterial } from "../../.test-dist/material/StandardMaterial.js";
import { ResourceAccounting } from "../../.test-dist/gpu/ResourceAccounting.js";
const tick = async () => {
  for (let i = 0; i < 12; i++) await Promise.resolve();
};
function deferred() {
  let resolve, reject;
  const promise = new Promise((a, b) => {
    resolve = a;
    reject = b;
  });
  return { promise, resolve, reject };
}
function fixture(sampled = 19) {
  const writes = [],
    textures = [],
    fences = [];
  let failAt = -1,
    writeFailAt = -1;
  const graphics = {
    resource_accounting: new ResourceAccounting(),
    device: {
      features: new Set(["texture-compression-bc"]),
      limits: {
        maxSampledTexturesPerShaderStage: sampled,
        maxSamplersPerShaderStage: 16,
        maxTextureDimension2D: 8192,
        maxTextureArrayLayers: 256,
        maxBufferSize: 256 * 1024 ** 2
      },
      createBuffer(descriptor) {
        const bytes = new ArrayBuffer(descriptor.size);
        return { size: descriptor.size, getMappedRange: () => bytes, unmap() {}, destroy() {} };
      },
      copy(...args) {
        if (writes.length === writeFailAt) throw new Error("upload fault");
        writes.push(args);
      },
      createTexture(d) {
        if (textures.length === failAt) throw new Error("allocation fault");
        const t = {
          ...d,
          dimension: "2d",
          sampleCount: 1,
          width: d.size[0],
          height: d.size[1],
          depthOrArrayLayers: d.size[2],
          destroyed: false,
          createView() {
            return { texture: t };
          },
          destroy() {
            t.destroyed = true;
          }
        };
        textures.push(t);
        return t;
      },
      queue: {
        writeTexture(...args) {
          if (writes.length === writeFailAt) throw new Error("upload fault");
          writes.push(args);
        },
        onSubmittedWorkDone() {
          const f = deferred();
          fences.push(f);
          return f.promise;
        }
      }
    }
  };
  const prepared = new Set();
  const transcoder = {
    async prepare(planes) {
      assert.ok(planes.length > 0);
      for (const plane of planes) prepared.add(plane);
    },
    record(_command, lease, destinations) {
      assert.ok(
        prepared.has(lease.directory.planes[lease.item.plane]),
        "pipeline preparation precedes recording"
      );
      assert.ok(destinations.length > 0);
      return "recorded";
    },
    recordExact(_command, lease, destination) {
      assert.ok(
        prepared.has(lease.directory.planes[lease.item.plane]),
        "exact coverage pipeline is prepared too"
      );
      assert.equal(destination.texture.format, "r8unorm");
    },
    evidence() {
      return {};
    }
  };
  graphics.prepareImageTranscoder = async () => transcoder;
  return {
    graphics,
    transcoder,
    writes,
    textures,
    fences,
    fail(i) {
      failAt = i;
    },
    failWrite(i) {
      writeFailAt = i;
    },
    async drain() {
      for (const f of fences.splice(0)) f.resolve();
      await tick();
    }
  };
}

test("A no-BC device publishes the same color source in a filterable sRGB allocation", async () => {
  const setup = fixture();
  setup.graphics.device.features.delete("texture-compression-bc");
  const owner = new TextureResidency(setup.graphics);
  const inputs = [16, 8, 4, 2, 1].map(size => ({
    width: size, height: size,
    rgba: Uint8Array.from({ length: size * size * 4 }, (_, index) => index % 4 === 3 ? 255 : index % 253)
  }));
  const { source, preparation } = await fixtureImageSource("color-rgba", inputs);
  source.read = async (ids) => ids.map((id) => ({ directory: source.directory, item: source.directory.items[id], close() {} }));
  const material = new StandardMaterial("BC-only source");
  material.texture_albedo = Texture.fromImageSource(source);
  const transaction = command(setup.graphics.device);
  try {
    await owner.prepare();
    const staged = owner.stage([material], transaction);
    await owner.uploadImages(staged.materials, transaction, async (record) => record({}));
    transaction.finish();
    transaction.complete();
    assert.equal(owner.fullyResident(staged.materials), true);
    const texture = setup.textures.find((item) => item.format === "rgba8unorm-srgb");
    assert.ok(texture);
    assert.ok(texture.usage & GPUTextureUsage.RENDER_ATTACHMENT);
  } finally {
    if (!transaction.closed) transaction.abort();
    source.close();
    preparation.dispose();
  }
});
function command(device) {
  const finished = [],
    aborted = [],
    before = [],
    fence = deferred();
  return {
    device,
    closed: false,
    gpuDone: fence.promise,
    copyBufferToTexture(...args) {
      device.copy(...args);
    },
    onBeforeFinish: {
      addOne(fn) {
        before.push(fn);
      }
    },
    onFinished: {
      addOne(fn) {
        finished.push(fn);
      }
    },
    onAborted: {
      addOne(fn) {
        aborted.push(fn);
      }
    },
    finish() {
      for (const fn of before) fn();
      this.closed = true;
      for (const fn of finished) fn();
    },
    abort() {
      this.closed = true;
      for (const fn of aborted) fn();
    },
    complete() {
      fence.resolve();
    },
    lost() {
      fence.reject(new Error("loss"));
    }
  };
}

async function material(seed = 1) {
  const inputs = [8, 4, 2, 1].map((size) => ({
    width: size,
    height: size,
    rgba: Uint8Array.from({ length: size * size * 4 }, (_, at) => seed + (at % 7))
  }));
  const cold = await fixtureImageSource("color-rgba", inputs, { exactAlpha: true });
  // Structural GPU-owner checks inject already admitted exact-sized inputs.
  // Real assigned-Worker provenance is covered by image-texture-preparation.
  cold.source.read = async (ids) =>
    ids.map((id) => ({
      directory: cold.source.directory,
      item: cold.source.directory.items[id],
      close() {}
    }));
  const material = new StandardMaterial();
  material.texture_albedo = Texture.fromImageSource(cold.source);
  return { material, cold };
}
async function publish(owner, f, material) {
  await owner.prepare();
  const upload = command(f.graphics.device);
  const staged = owner.stage([material], upload);
  await owner.uploadImages(staged.materials, upload, async (record) => record({}));
  upload.finish();
  upload.complete();
  return staged;
}
test("schema5 mandatory images cannot publish half initialized allocations", async () => {
  const f = fixture(),
    owner = new TextureResidency(f.graphics);
  const { material: m, cold } = await material();
  try {
    await owner.prepare();
    const upload = command(f.graphics.device);
    owner.stage([m], upload);
    assert.throws(() => upload.finish(), /mandatory/);
    upload.abort();
    await f.drain();
    const publication = await publish(owner, f, m);
    assert.equal(owner.fullyResident(publication.materials), true);
    assert.ok(owner.evidence().physicalCopyBytes > 0);
  } finally {
    owner.destroy();
    cold.preparation.dispose();
  }
});

test("material texture replacement keeps old publication and query allocations through their own fence", async () => {
  const f = fixture(),
    owner = new TextureResidency(f.graphics);
  const first = await material(1),
    second = await material(37);
  try {
    const old = await publish(owner, f, first.material);
    const oldRef = old.textureRefs.get(first.material.texture_albedo);
    const query = owner.retainQuery(old.surfacePublications);
    first.material.texture_albedo = second.material.texture_albedo;
    const aborted = command(f.graphics.device);
    const rejected = owner.stage([first.material], aborted);
    aborted.abort();
    await f.drain();
    assert.ok(owner.descriptor(oldRef));
    assert.equal(owner.fullyResident(old.materials), true);
    assert.throws(() => owner.release(rejected.materials, command(f.graphics.device)), /captured/);
    const replacement = await publish(owner, f, first.material);
    const newRef = replacement.textureRefs.get(first.material.texture_albedo);
    assert.notEqual(newRef, oldRef);
    const releaseOld = command(f.graphics.device);
    owner.release(old.materials, releaseOld);
    releaseOld.finish();
    releaseOld.complete();
    await f.drain();
    assert.ok(owner.descriptor(oldRef), "exact query still owns the old image");
    assert.ok(owner.descriptor(newRef));
    query.release();
    await f.drain();
    assert.equal(owner.descriptor(oldRef), null);
    assert.ok(owner.descriptor(newRef), "old retirement cannot release the newer tuple");
    const releaseNew = command(f.graphics.device);
    owner.release(replacement.materials, releaseNew);
    releaseNew.finish();
    releaseNew.complete();
    await f.drain();
    assert.equal(owner.evidence().allocatedBytes, 0);
  } finally {
    owner.destroy();
    first.cold.preparation.dispose();
    second.cold.preparation.dispose();
  }
});
for (const rejectFence of [false, true]) {
  test("schema5 query allocation survives material release; rejected fence=" + rejectFence, async () => {
    const f = fixture(),
      owner = new TextureResidency(f.graphics);
    const { material: m, cold } = await material();
    try {
      const publication = await publish(owner, f, m);
      const query = owner.retainQuery(publication.surfacePublications);
      const release = command(f.graphics.device);
      owner.release(publication.materials, release);
      release.finish();
      release.complete();
      await tick();
      assert.ok(owner.evidence().allocatedBytes > 0);
      if (rejectFence) {
        await assert.rejects(
          query.releaseAfter(Promise.reject(new Error("query fence lost"))),
          /query fence lost/
        );
        query.release();
        await tick();
        assert.equal(query.valid, false);
        assert.ok(owner.evidence().allocatedBytes > 0);
      } else {
        const fence = deferred();
        const retirement = query.releaseAfter(fence.promise);
        await tick();
        assert.ok(owner.evidence().allocatedBytes > 0);
        fence.resolve();
        await retirement;
        await tick();
        assert.equal(owner.evidence().allocatedBytes, 0);
      }
    } finally {
      owner.destroy();
      cold.preparation.dispose();
    }
  });
}
test("cold encoded image signatures select the new import owner", async () => {
  const { TextureImage } = await import("../../.test-dist/texture/TextureImage.js");
  for (const [bytes, mime] of [
    [[137, 80, 78, 71, 13, 10, 26, 10], "image/png"],
    [[255, 216, 255], "image/jpeg"],
    [[82, 73, 70, 70, 0, 0, 0, 0, 87, 69, 66, 80], "image/webp"],
    [[171, 75, 84, 88, 32, 50, 48, 187, 13, 10, 26, 10], "image/ktx2"]
  ])
    assert.equal(TextureImage.fromEncodedImage(new Uint8Array(bytes).buffer, "").encoded_mime_type, mime);
  assert.throws(() => TextureImage.fromEncodedImage(new ArrayBuffer(1), ""), /signature/);
});
test("Uber-Standard PBR converges diverse StandardMaterials into shared fast/extended PSO keys and Group 3 entries", async () => {
  const {
    buildUberStandardSceneProfile,
    createUberStandardMaterialBindings,
    isUberStandardMaterial,
    uberStandardMaterialTier
  } = await import("../../.test-dist/gpu/UberStandardMaterialBindings.js");
  const { compileCanonicalMaterial } = await import("../../.test-dist/material/CanonicalMaterial.js");
  const { encodeGpuTextureRef } = await import("../../.test-dist/gpu/GpuTextureRefAbi.js");
  const fakeViewA = { label: "bank0" };
  const fakeViewB = { label: "bank1" };
  const fakeTable = { label: "vt-table" };
  const fakeTableView = { label: "vt-table-view" };
  const fakeAtlasSrgb = { format: "bc7-rgba-unorm-srgb" };
  const fakeAtlasSrgbView = { label: "vt-srgb" };
  const fakeAtlasBc5 = { format: "bc5-rg-unorm" };
  const fakeAtlasBc5View = { label: "vt-bc5" };
  const bindingSet = {
    id: 1,
    generation: 1,
    textureBanks: [fakeViewA, fakeViewB],
    bankDescriptors: [
      { bindingSlot: 0, formatClass: "bc7-rgba-unorm-srgb", sizeClass: 1024, segment: 1 },
      { bindingSlot: 1, formatClass: "bc5-rg-unorm", sizeClass: 1024, segment: 2 }
    ],
    textureBankMask: 3
  };
  const physicalProfile = {
    banks: [
      { segment: 1, view: fakeViewA },
      { segment: 2, view: fakeViewB }
    ],
    slots: new Map([
      [1, 0],
      [2, 1]
    ])
  };
  const samplerCache = new Map();
  const obtainSampler = (d) => {
    const k = JSON.stringify(d);
    if (!samplerCache.has(k)) samplerCache.set(k, { descriptor: d });
    return samplerCache.get(k);
  };
  const mkTex = (semantic, w) => {
    const t = new Texture();
    Object.defineProperty(t, "image_source", {
      value: {
        directory: {
          width: w,
          height: w,
          mipCount: Math.log2(w) + 1,
          planes: [
            {
              semantic,
              mode: w > 1024 ? "virtual" : "resident",
              target: semantic === "normal-xy" ? "bc5-rg" : "bc7-rgb",
              constants: [null, null, null, 255]
            }
          ]
        }
      }
    });
    return t;
  };
  const texResColor = mkTex("color-rgb", 1024);
  const texResNormal = mkTex("normal-xy", 1024);
  const texVtColor = mkTex("color-rgb", 2048);
  const texVtNormal = mkTex("normal-xy", 2048);
  const routingRefs = new Map([
    [texResColor, encodeGpuTextureRef(0, 1)],
    [texResNormal, encodeGpuTextureRef(1, 1)]
  ]);
  const publications = new Map([
    [texResColor, { slot: 1, generation: 1, revision: 1 }],
    [texResNormal, { slot: 2, generation: 1, revision: 1 }],
    [
      texVtColor,
      {
        slot: 3,
        generation: 1,
        revision: 1,
        virtual: {
          table: fakeTable,
          tableView: fakeTableView,
          atlas: fakeAtlasSrgb,
          atlasView: fakeAtlasSrgbView,
          mips: [{ width: 2048, height: 2048, gridWidth: 16, base: 0, origin: [0, 0] }],
          tailFirst: 5
        }
      }
    ],
    [
      texVtNormal,
      {
        slot: 4,
        generation: 1,
        revision: 1,
        virtual: {
          table: fakeTable,
          tableView: fakeTableView,
          atlas: fakeAtlasBc5,
          atlasView: fakeAtlasBc5View,
          mips: [{ width: 2048, height: 2048, gridWidth: 16, base: 0, origin: [0, 0] }],
          tailFirst: 5
        }
      }
    ]
  ]);
  const materials = [];
  for (let i = 0; i < 10; i++) {
    const m = new StandardMaterial(`mat_${i}`);
    if (i % 3 === 0) m.texture_albedo = texResColor;
    else if (i % 3 === 1) m.texture_albedo = texVtColor;
    if (i % 2 === 0) m.texture_normal = i % 4 === 0 ? texResNormal : texVtNormal;
    if (i >= 8) {
      m.emissive_factor.r = 2.0;
      m.clearcoat_factor = 0.5;
    }
    materials.push(m);
  }
  const compiled = materials.map((m) => ({
    material: m,
    canonical: compileCanonicalMaterial(m),
    tier: uberStandardMaterialTier(m, false)
  }));
  assert.ok(compiled.every((c) => isUberStandardMaterial(c.material, { unlit: false, transparent: false }, c.canonical.appearance)));
  const sceneProfile = buildUberStandardSceneProfile(
    compiled.map((c) => ({ samples: c.canonical.samples, masked: false })),
    new Map(),
    publications,
    obtainSampler
  );
  const fastKeys = new Set();
  const extKeys = new Set();
  const group3Identities = new Set();
  for (const c of compiled) {
    const bound = createUberStandardMaterialBindings({
      material: c.material,
      samples: c.canonical.samples,
      tier: c.tier,
      masked: false,
      bindingSet,
      physicalProfile,
      sceneProfile,
      textureRoutingRefs: routingRefs,
      textureMipRanges: new Map(),
      texturePublications: publications,
      obtainSampler
    });
    if (c.tier === "fast") fastKeys.add(bound.program.key);
    else extKeys.add(bound.program.key);
    group3Identities.add(bound.entries.map((e) => `${e.binding}:${String(e.resource?.label ?? e.resource?.descriptor?.addressModeU)}`).join("|"));
  }
  assert.equal(fastKeys.size, 1, "8 diverse fast PBR materials (absent/resident/VT mix) must collapse into 1 exact PSO key");
  assert.equal(extKeys.size, 1, "extended PBR materials must collapse into 1 exact PSO key");
  assert.equal(group3Identities.size, 1, "all Uber-Standard materials must share 1 exact Group 3 layout and bind group");
});

test("<=1K virtual bc-page texture promotes to resident 2D array via zero-decode gutter strip without transcoder", async () => {
  globalThis.GPUBufferUsage ??= { COPY_SRC: 4, COPY_DST: 8, STORAGE: 128 };
  const { cookImageTexture } = await import("../../.test-dist/assets/codec/ImageTextureCook.js");
  const { ImageTextureSource } = await import("../../.test-dist/assets/ImageTextureSource.js");
  const f = fixture(20);
  f.graphics.device.limits.maxStorageBufferBindingSize = 512 * 1024 ** 2;
  const owner = new TextureResidency(f.graphics, { promoteSmallVirtualTextures: true });
  const hash = "b".repeat(64);
  const inputs = [];
  for (let s = 256; s >= 1; s /= 2) {
    const rgba = new Uint8Array(s * s * 4);
    for (let i = 0; i < rgba.length; i += 4) {
      rgba[i] = (i * 5) & 255;
      rgba[i + 1] = (i * 13) & 255;
      rgba[i + 2] = 128;
      rgba[i + 3] = 255;
    }
    inputs.push({ width: s, height: s, rgba });
  }
  const { directory } = await cookImageTexture(
    {
      semantic: "color-rgb",
      quality: "high",
      mode: "virtual",
      mips: "provided",
      toolHash: hash,
      addressU: "repeat",
      addressV: "repeat",
      inputs
    },
    {
      async encodeBcPlane(spec) {
        const out = [];
        for (let m = 0; m < spec.tailFirst; m++) {
          const mw = spec.inputs[m].width;
          const mh = spec.inputs[m].height;
          for (let y = 0; y < mh; y += 128) {
            for (let x = 0; x < mw; x += 128) {
              out.push({ mip: m, x, y, codec: "raw", bytes: 20736, decodedBytes: 20736, sha256: hash });
            }
          }
        }
        out.push({ mip: spec.tailFirst, x: 0, y: 0, codec: "raw", bytes: 20736, decodedBytes: 20736, sha256: hash });
        return out;
      },
      async put(id) {
        return `${id}.blob`;
      }
    }
  );
  const fakeBcPage = new Uint8Array(36 * 36 * 16);
  for (let by = 0; by < 36; by++) {
    for (let bx = 0; bx < 36; bx++) {
      fakeBcPage[(by * 36 + bx) * 16] = bx;
      fakeBcPage[(by * 36 + bx) * 16 + 1] = by;
    }
  }
  const source = Object.assign(Object.create(ImageTextureSource.prototype), {
    identity: "bc-page-promo-256",
    directory,
    read: async (ids) =>
      ids.map((id) => ({
        directory,
        item: directory.items[id],
        result: { representation: "exact-bytes", bytes: fakeBcPage.buffer },
        retain() {
          return this;
        },
        close() {}
      }))
  });
  const m = new StandardMaterial("bc_promo");
  m.texture_albedo = Texture.fromImageSource(source);
  const copies = [];
  const cmd = command(f.graphics.device);
  try {
    // Deliberately do NOT call owner.prepare() — bc-page promotion requires zero ImageTextureTranscoder!
    const staged = owner.stage([m], cmd);
    assert.equal(owner.virtualTextures, null, "promoted <=1K bc-page must not allocate VT residency");
    assert.equal(staged.surfacePublications.get(m.texture_albedo)?.virtual, undefined);
    await owner.uploadImages(staged.materials, cmd, async (record) =>
      record({
        gpu_encoder: {
          copyBufferToTexture(src, dst, size) {
            copies.push({ src, dst, size });
          }
        },
        observeSubmission(obs) {
          obs.submitted(Promise.resolve());
        }
      })
    );
    cmd.finish();
    cmd.complete();
    assert.equal(owner.fullyResident(staged.materials), true);
    // 256x256: 4 mip0 (128x128) + 1 mip1 (128x128) + 7 tail mips (64..1) = 12 copies
    assert.equal(copies.length, 12);
    const mip0Copy = copies.find((c) => c.dst.mipLevel === 0 && c.dst.origin.x === 0 && c.dst.origin.y === 0);
    assert.deepEqual(mip0Copy.size, { width: 128, height: 128 });
    const mapped = new Uint8Array(mip0Copy.src.buffer.getMappedRange());
    // First copied interior block must be source block (2, 2) after stripping 8px=2-block gutter!
    assert.equal(mapped[mip0Copy.src.offset], 2);
    assert.equal(mapped[mip0Copy.src.offset + 1], 2);
  } finally {
    owner.destroy();
  }
});

test("Uber-Standard PBR preserves OEIM bc4-r roughness-only channelMap and partial plane constants", async () => {
  const {
    buildUberStandardSceneProfile,
    createUberStandardMaterialBindings
  } = await import("../../.test-dist/gpu/UberStandardMaterialBindings.js");
  const { compileCanonicalMaterial } = await import("../../.test-dist/material/CanonicalMaterial.js");
  const { encodeGpuTextureRef } = await import("../../.test-dist/gpu/GpuTextureRefAbi.js");
  const { Texture } = await import("../../.test-dist/texture/Texture.js");

  const bc4OrmTex = new Texture();
  Object.defineProperty(bc4OrmTex, "image_source", {
    value: {
      directory: {
        schemaVersion: 6,
        width: 512,
        height: 512,
        mipCount: 1,
        channelMap: [2, 0, 1, 3], // logical R(AO)->phys2(const 255), G(Rough)->phys0(live .r), B(Metal)->phys1(const 0)
        planes: [
          {
            semantic: "scalar-r",
            mode: "resident",
            mips: "runtime",
            target: "bc4-r",
            addressU: "repeat",
            addressV: "repeat",
            alphaScales: [],
            constants: [null, 0, 255, null]
          }
        ],
        items: []
      }
    }
  });
  const m = new StandardMaterial("epoxy-bc4-rough");
  m.texture_orm = bc4OrmTex;
  const canonical = compileCanonicalMaterial(m);
  const bankView = { label: "bc4-bank" };
  const bindingSet = {
    id: 1,
    generation: 1,
    bankDescriptors: [{ segment: 3, format: "bc4-r-unorm", width: 512, height: 512 }],
    textureBanks: [bankView]
  };
  const physicalProfile = {
    banks: [{ segment: 3, view: bankView }],
    slots: new Map([[3, 0]])
  };
  const routingRefs = new Map([[bc4OrmTex, encodeGpuTextureRef(0, 1, 0)]]);
  const publications = new Map();
  const obtainSampler = (descriptor) => ({ descriptor });
  const sceneProfile = buildUberStandardSceneProfile(
    [{ samples: canonical.samples, masked: false, bindingSet, textureRefs: routingRefs }],
    new Map(),
    publications,
    obtainSampler
  );
  assert.equal(sceneProfile.roleHasChannelRemap.has("orm"), true);
  const bound = createUberStandardMaterialBindings({
    material: m,
    samples: canonical.samples,
    tier: "fast",
    masked: false,
    usesVt: false,
    bindingSet,
    physicalProfile,
    sceneProfile,
    textureRoutingRefs: routingRefs,
    textureMipRanges: new Map(),
    texturePublications: publications,
    obtainSampler
  });
  assert.ok(bound.program.source.includes("uber_remap_channels"), "must emit channelMap remap for bc4-r ORM");
  // Fast tier paramConstantCount = 14; slot 2 ("orm") starts at 14 + 2 * 21 = 56.
  const ormSlot = 14 + 2 * 21;
  const slotFlags = bound.program.constants[ormSlot];
  assert.notEqual(slotFlags & (1 << 21), 0, "orm slot must set HAS_CHANNEL_REMAP flag");
  const packedRemap = bound.program.constants[ormSlot + 20];
  // logical 0 (AO) = code 4 (const 1.0), logical 1 (Rough) = code 0 (raw.r), logical 2 (Metal) = code 4 (const 0.0)
  assert.equal(packedRemap & 7, 4);
  assert.equal((packedRemap >> 3) & 7, 0);
  assert.equal((packedRemap >> 6) & 7, 4);
  assert.equal(bound.program.constants[ormSlot + 14], 1);
  assert.equal(bound.program.constants[ormSlot + 16], 0);
});
