import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, readFile, writeFile, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { zstdCompressSync, zstdDecompressSync, constants } from "node:zlib";
import { writeInstanceProduct, readInstanceProduct } from "../../.test-dist/assets/InstanceProduct.js";
import {
  compileMaterialProduct,
  instantiateMaterialProduct
} from "../../.test-dist/assets/MaterialProduct.js";
import { StandardMaterial } from "../../.test-dist/material/StandardMaterial.js";
import { compileCanonicalMaterial } from "../../.test-dist/material/CanonicalMaterial.js";
import { cookImageTexture } from "../../.test-dist/assets/codec/ImageTextureCook.js";
import {
  imagePlaneConstant,
  validateImageTextureDirectory
} from "../../.test-dist/assets/ImageTextureProduct.js";
import { mat4Identity, mat4FromTRS } from "../../.test-dist/core/math/Mat4.js";
import { AssetCompilerStore, contentHash } from "../../tools/asset-compiler-store.mjs";
import {
  planAssetRelease,
  verifyAssetRelease,
  collectReleaseGarbage,
  imageBootstrapPayloads
} from "../../tools/asset-package-planner.mjs";
import { ImageTexturePages } from "../../.test-dist/assets/ImageTexturePages.js";
import { ReusableGeometryProducts } from "../../.test-dist/assets/geometry-product/ReusableGeometryProducts.js";
import { MemoryWebGeometryPageSpillStoreV1 } from "../../.test-dist/assets/geometry-product/WebGeometryPageSpillStoreV1.js";
import { streamingProductFixture } from "../helpers/geometry-product-fixture.mjs";

test("replayable geometry reads only demand and reader cancellation cannot revoke a sibling", async () => {
  const fixture = await streamingProductFixture(4);
  const products = new ReusableGeometryProducts(
    {
      async *revisions() {
        yield { ...fixture.source, replayable: true };
      }
    },
    new MemoryWebGeometryPageSpillStoreV1({ maxBytes: 1024 })
  );
  const a = products.acquire(),
    b = products.acquire();
  await products.settled;
  assert.equal(fixture.reads, 0, "settlement cannot materialize the declared page domain");
  const first = (await a.revisions().next()).value,
    second = (await b.revisions().next()).value;
  products.release();
  a.release();
  await assert.rejects(first.readPage(2), /released/);
  assert.equal(fixture.releases, 0);
  const page = await second.readPage(2);
  assert.equal(page.pageId, 2);
  assert.equal(fixture.reads, 1);
  b.release();
  await products.waitForRelease();
  assert.equal(fixture.releases, 1);
  await assert.rejects(second.readPage(2), /released/);
});

test("columnar instances preserve F32 bits, shear, zero/negative scales and stable IDs; corrupt columns reject", () => {
  const matrix = [
    mat4Identity(),
    mat4FromTRS(
      new Float32Array(16),
      { x: 2, y: -3, z: 0 },
      { x: 0, y: 0, z: 0, w: 1 },
      { x: -2, y: 0, z: 3 }
    ),
    mat4Identity()
  ];
  matrix[2][4] = 0.375;
  matrix[2][12] = -0;
  const input = {
    ids: new Uint32Array([17, 31, 0xfffffffe]),
    matrices: Float32Array.from(matrix.flatMap((m) => [...m])),
    flags: new Uint32Array([7, 3, 1])
  };
  const bytes = writeInstanceProduct(input),
    result = readInstanceProduct(bytes);
  assert.deepEqual(new Uint32Array(result.matrices.buffer), new Uint32Array(input.matrices.buffer));
  assert.deepEqual(result.flags, input.flags);
  assert.deepEqual(result.ids, input.ids);
  assert.ok(new DataView(bytes.buffer).getUint32(24, true) >= 2, "zero/shear matrices are exact exceptions");
  for (const offset of [8, 12, 20, 28, 36, 44, 112, 120]) {
    const corrupt = bytes.slice();
    corrupt[offset] ^= 1;
    assert.throws(() => readInstanceProduct(corrupt));
  }
  const many = {
    ids: Uint32Array.from({ length: 100 }, (_, i) => i),
    matrices: Float32Array.from(Array.from({ length: 100 }, () => [...mat4Identity()]).flat()),
    flags: new Uint32Array(100).fill(7)
  };
  assert.equal(
    writeInstanceProduct(many).length,
    528,
    "identity/default columns allocate only the stable-ID column"
  );
});

test("Material definitions intern independently of mutable parameters and preserve numerical graph semantics", () => {
  const a = new StandardMaterial(),
    b = new StandardMaterial();
  a.diffuse_color.r = 0.125;
  b.diffuse_color.r = 0.75;
  a.emissive_factor.r = -0;
  b.alpha_cutoff = 0.125;
  const product = compileMaterialProduct([a, b], () => assert.fail("No texture expected"));
  assert.equal(product.definitions.length, 1);
  assert.equal(product.parameters.length, 2);
  const [ra, rb] = instantiateMaterialProduct(JSON.parse(JSON.stringify(product)), new Map());
  assert.notEqual(ra, rb);
  assert.equal(rb.alpha_cutoff, 0.125);
  for (const [source, output] of [
    [a, ra],
    [b, rb]
  ]) {
    const expected = compileCanonicalMaterial(source).appearance,
      actual = compileCanonicalMaterial(output).appearance;
    assert.deepEqual(actual.outputs, expected.outputs);
    assert.deepEqual(actual.instructions, expected.instructions);
  }
  ra.appearance_inputs.set("base color 0", [0.5]);
  assert.notEqual(ra.appearance_inputs, rb.appearance_inputs);
  ra.roughness_factor = 0.375;
  const roughness = compileCanonicalMaterial(ra).appearance;
  assert.ok(
    roughness.instructions.some(
      (instruction) => instruction.parameter === "roughness" && instruction.value === 0.375
    )
  );
  assert.equal(rb.roughness_factor, 1);
});

test("Image6 folds only whole mip constants, extracts live G, and exact grayscale masks roundtrip without raw padding", async () => {
  const payloads = new Map(),
    encodes = [];
  const sink = {
    imageCodec: "png",
    encodeAvif: async (input) => {
      encodes.push(input.rgba);
      return new Uint8Array([1, 2, 3]);
    },
    put: async (id, bytes) => {
      payloads.set(id, bytes);
      return id;
    },
    encodeExact: async (bytes) => ({
      codec: "zstd",
      bytes: new Uint8Array(zstdCompressSync(bytes, { params: { [constants.ZSTD_c_checksumFlag]: 1 } }))
    })
  };
  const base = {
    semantic: "data-rgba",
    channelMask: 2,
    quality: "high",
    mode: "resident",
    mips: "provided",
    toolHash: "a".repeat(64)
  };
  const rgba = new Uint8Array([1, 31, 3, 255, 4, 190, 6, 255, 7, 127, 9, 255, 10, 33, 12, 255]);
  const result = await cookImageTexture(
    {
      ...base,
      inputs: [
        { width: 2, height: 2, rgba },
        { width: 1, height: 1, rgba: new Uint8Array([0, 67, 0, 255]) }
      ]
    },
    sink
  );
  assert.equal(result.directory.schemaVersion, 6);
  assert.equal(result.directory.planes[0].target, "bc4-r");
  assert.deepEqual(result.directory.channelMap, [0, 0, 2, 3]);
  assert.deepEqual(
    [...encodes[0]],
    [31, 31, 31, 255, 190, 190, 190, 255, 127, 127, 127, 255, 33, 33, 33, 255]
  );
  assert.equal(Object.hasOwn(result.directory.items[0], "uri"), false);
  const repeat = await cookImageTexture(
    {
      ...base,
      addressU: "repeat",
      addressV: "mirror-repeat",
      inputs: [
        { width: 2, height: 2, rgba },
        { width: 1, height: 1, rgba: new Uint8Array([0, 67, 0, 255]) }
      ]
    },
    sink
  );
  assert.deepEqual(
    repeat.bytes,
    result.bytes,
    "sampler/address bindings do not alter interior Image Product identity"
  );
  const rg = await cookImageTexture(
    {
      ...base,
      channelMask: 10,
      inputs: [
        { width: 2, height: 2, rgba },
        { width: 1, height: 1, rgba: new Uint8Array([0, 67, 0, 127]) }
      ]
    },
    sink
  );
  assert.equal(rg.directory.planes[0].target, "bc5-rg");
  assert.deepEqual(rg.directory.channelMap, [0, 0, 2, 1]);
  const constant = await cookImageTexture(
    {
      ...base,
      inputs: [
        { width: 2, height: 2, rgba: new Uint8Array(16).fill(127) },
        { width: 1, height: 1, rgba: new Uint8Array(4).fill(127) }
      ]
    },
    sink
  );
  assert.equal(constant.directory.items.length, 0);
  assert.ok(imagePlaneConstant(constant.directory.planes[0]));
  const changedMip = await cookImageTexture(
    {
      ...base,
      inputs: [
        { width: 2, height: 2, rgba: new Uint8Array(16).fill(127) },
        { width: 1, height: 1, rgba: new Uint8Array(4).fill(128) }
      ]
    },
    sink
  );
  assert.equal(changedMip.directory.items.length, 2);
  const inputs = [];
  for (let size = 64; ; size = Math.max(1, size >> 1)) {
    const rgba = new Uint8Array(size * size * 4).fill(255);
    for (let i = 3; i < rgba.length; i += 4) rgba[i] = (i >> 2) % 7 === 0 ? 73 : 255;
    inputs.push({ width: size, height: size, rgba });
    if (size === 1) break;
  }
  const exact = await cookImageTexture({ ...base, channelMask: 15, inputs, exactCoverage: inputs }, sink);
  for (const item of exact.directory.items.filter((item) => item.kind === "exact")) {
    const encoded = payloads.get(item.sha256),
      decoded = item.codec === "zstd" ? zstdDecompressSync(encoded) : encoded;
    const expected = Uint8Array.from(
      { length: item.decodedBytes },
      (_, i) => inputs[item.mip].rgba[i * 4 + 3]
    );
    assert.deepEqual(new Uint8Array(decoded), expected);
  }
  assert.ok(exact.directory.items.some((item) => item.codec === "zstd"));
  validateImageTextureDirectory(exact.directory);
  assert.throws(() => validateImageTextureDirectory({ ...exact.directory, schemaVersion: 4 }));
});

test("global planner verifies closure, repacks without changing blobs, retains old roots and rejects corruption/abort", async () => {
  const directory = await mkdtemp(join(tmpdir(), "eengine-release-")),
    store = new AssetCompilerStore(join(directory, "cas")),
    output = join(directory, "release");
  const materialPath = join(directory, "material");
  await writeFile(materialPath, JSON.stringify({ schema: "eengine-material-product-v1", bindings: [] }));
  const materialBlob = await store.put(materialPath);
  const blobs = [];
  for (let i = 0; i < 7; i++) {
    const file = join(directory, `input-${i}`);
    await writeFile(
      file,
      i === 0
        ? JSON.stringify({
            schema: "eengine-scene-product-v1",
            material: materialBlob.id,
            images: [],
            models: [],
            cellPages: []
          })
        : Buffer.alloc(400, i)
    );
    blobs.push({
      ...(await store.put(file)),
      kind: i ? "image" : "scene",
      priority: i ? 1 : 0,
      affinity: i ? "same-image" : "root",
      decodedBytes: 400
    });
  }
  blobs.push({ ...materialBlob, kind: "material", priority: 0, affinity: "material" });
  const first = await planAssetRelease({ output, store, blobs, scene: blobs[0].id, shardBytes: 1024 });
  const second = await planAssetRelease({ output, store, blobs, scene: blobs[0].id, shardBytes: 2048 });
  assert.notEqual(first.root.releaseId, second.root.releaseId);
  assert.deepEqual(first.rows.map((row) => row.id).sort(), second.rows.map((row) => row.id).sort());
  const removed = await collectReleaseGarbage(output, [first.root], { graceMs: 0, now: Date.now() + 1000 });
  assert.deepEqual(removed, []);
  await verifyAssetRelease(output, first.root);
  const published = await readFile(join(output, "release.json"));
  const controller = new AbortController();
  controller.abort(new Error("cancelled"));
  await assert.rejects(
    planAssetRelease({ output, store, blobs, scene: blobs[0].id, signal: controller.signal }),
    /cancelled/
  );
  assert.deepEqual(await readFile(join(output, "release.json")), published);
  const shard = join(output, second.rows[0].uri),
    bytes = await readFile(shard);
  bytes[0] ^= 1;
  await writeFile(shard, bytes);
  await assert.rejects(verifyAssetRelease(output), /hash/);
});

test("access-aware layout is deterministic, closes bootstrap dependencies and keeps bounded geometry/query units adjacent", async () => {
  const directory = await mkdtemp(join(tmpdir(), "eengine-locality-")),
    store = new AssetCompilerStore(join(directory, "cas")),
    blobs = [];
  async function put(name, bytes, hints) {
    const path = join(directory, name);
    await writeFile(path, bytes);
    const blob = { ...(await store.put(path)), ...hints };
    blobs.push(blob);
    return blob.id;
  }
  const dependency = await put("first-use", Buffer.alloc(100, 99), { kind: "image", priority: 1 });
  const material = await put(
    "material",
    JSON.stringify({ schema: "eengine-material-product-v1", bindings: [] }),
    { kind: "material", priority: 1, dependencies: [dependency] }
  );
  const scene = await put(
    "scene",
    JSON.stringify({ schema: "eengine-scene-product-v1", material, images: [], models: [], cellPages: [] }),
    { kind: "scene", priority: 0, dependencies: [material] }
  );
  const pairs = [];
  const dependencies = [];
  for (let index = 0; dependencies.length < 3; index++) {
    const key = `prototype-${index}`;
    if (contentHash(key)[0] === "a") dependencies.push(key);
  }
  for (let pair = 0; pair < 3; pair++) {
    const ids = [];
    for (let side = 0; side < 2; side++)
      ids.push(
        await put(`pair-${pair}-${side}`, Buffer.alloc(300, pair * 2 + side), {
          kind: side ? "query" : "geometry",
          priority: 1,
          dependencyGroup: dependencies[pair],
          affinity: `page-${pair}`,
          accessUnit: `page-${pair}`,
          firstUseClass: 5,
          order: side
        })
      );
    pairs.push(ids);
  }
  const plan = (name, input, trace = []) =>
    planAssetRelease({
      output: join(directory, name),
      store,
      blobs: input,
      scene,
      shardBytes: 1400,
      trace,
      layout: trace.length ? "trace" : "cost"
    });
  const a = await plan("a", blobs),
    b = await plan("b", [...blobs].reverse()),
    traced = await plan("trace", blobs, [pairs[2][0], pairs[0][0], pairs[1][0]]),
    repeated = await plan("trace-repeat", [...blobs].reverse(), [pairs[2][0], pairs[0][0], pairs[1][0]]);
  assert.equal(traced.root.releaseId, repeated.root.releaseId);
  const realTrace = pairs
    .slice()
    .reverse()
    .map((ids, order) => ({
      ids,
      cacheHit: false,
      startedMs: order * 10,
      bytes: 600,
      usefulBytes: 600,
      ranges: 1
    }));
  const eventPlan = await plan("event-trace", blobs, realTrace);
  assert.notEqual(eventPlan.root.releaseId, a.root.releaseId, "real first-use events change physical order");
  const physicalOrder = eventPlan.shards
    .flatMap((shard) =>
      eventPlan.rows
        .filter((row) => row.uri === shard.uri)
        .sort((a, b) => Number(BigInt(a.offset) - BigInt(b.offset)))
    )
    .filter((row) => pairs.flat().includes(row.id))
    .map((row) => row.id);
  assert.deepEqual(
    physicalOrder,
    pairs.slice().reverse().flat(),
    "trace demand outranks distinct dependency-group lexical order inside a stable bucket"
  );
  assert.equal(a.root.releaseId, b.root.releaseId, "enumeration order cannot affect fallback layout");
  assert.notEqual(a.root.releaseId, traced.root.releaseId);
  assert.equal(a.root.scene, traced.root.scene);
  assert.deepEqual(
    a.rows.map((row) => row.id),
    traced.rows.map((row) => row.id)
  );
  for (const release of [a, traced]) {
    for (const id of [material, dependency])
      assert.equal(release.rows.find((row) => row.id === id).priority, 0);
    for (const [geometry, query] of pairs) {
      const g = release.rows.find((row) => row.id === geometry),
        q = release.rows.find((row) => row.id === query);
      assert.equal(g.uri, q.uri);
      assert.equal(BigInt(g.offset) + BigInt(g.bytes), BigInt(q.offset));
    }
    assert.ok(release.shards.every((shard) => shard.bytes <= 1400));
    for (const card of release.layoutCosts) {
      if (card.selected === "locality" && release === a)
        assert.ok(card.local.accessRuns <= card.affinity.accessRuns);
    }
  }
});

test("image bootstrap closure covers the actual complete protected NPOT tail and all resident exact planes", async () => {
  const inputs = [];
  for (let mip = 0; mip < 8; mip++) {
    const width = Math.max(1, Math.floor(131 / 2 ** mip)),
      height = Math.max(1, Math.floor(67 / 2 ** mip)),
      rgba = Uint8Array.from({ length: width * height * 4 }, (_, index) => (index * 17 + mip * 19) % 256);
    inputs.push({ width, height, rgba });
  }
  const product = await cookImageTexture(
    {
      semantic: "color-rgba",
      quality: "high",
      mode: "virtual",
      mips: "provided",
      toolHash: "b".repeat(64),
      inputs,
      exactCoverage: inputs,
      cellSize: 128
    },
    {
      imageCodec: "png",
      encodeAvif: async (input) => input.rgba,
      encodeBcPage: async (input, target) => ({
        codec: "raw",
        bytes: input.rgba.slice(0, target === "bc4-r" ? 10368 : 20736)
      }),
      put: async (id) => id
    }
  );
  const directory = product.directory,
    pages = new ImageTexturePages(directory),
    expected = new Set(
      directory.items
        .filter((item) => directory.planes[item.plane].mode === "resident")
        .map((item) => item.sha256)
    );
  assert.equal(pages.tail(0).first, 2);
  for (const level of pages.tail(0).levels)
    for (const id of level.page.owners) expected.add(directory.items[id].sha256);
  const actual = imageBootstrapPayloads(directory);
  assert.deepEqual(actual, expected);
  assert.ok(
    directory.items.some((item) => item.plane === 0 && item.mip === 2 && actual.has(item.sha256)),
    "last-four-mip heuristic misses the largest protected level"
  );
  assert.ok(
    directory.items.some((item) => item.plane === 0 && item.mip === 0 && !actual.has(item.sha256)),
    "refinement must not be promoted to bootstrap"
  );
});
