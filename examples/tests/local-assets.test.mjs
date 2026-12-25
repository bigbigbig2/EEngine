import assert from "node:assert/strict";
import test from "node:test";
import { createServer, request } from "node:http";
import { once } from "node:events";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { localAssetPaths, localAssetScenes } from "../lib/local-asset-paths.mjs";
import { localAssetMounts, localCookedAssets, sourceMaterialAssetClosure } from "../lib/local-assets-plugin.mjs";
import { createHash } from "node:crypto";
import { AssetCompilerStore } from "../../engine/tools/asset-compiler-store.mjs";
import { planAssetRelease, verifyAssetRelease } from "../../engine/tools/asset-package-planner.mjs";

test("all cooked example routes use a single scene-owned .local layout", () => {
  const root = resolve("fixture");
  const routes = new Set();
  for (const [scene, entry] of Object.entries(localAssetScenes)) {
    const paths = localAssetPaths(root, scene);
    assert.equal(paths.root, resolve(root, ".local/assets", scene));
    assert.equal(paths.cook, resolve(paths.root, ".cook"));
    assert(!routes.has(entry.route));
    routes.add(entry.route);
  }
  for (const scene of ["../escape", "", "C:/data", "dungeon/test"]) {
    assert.throws(() => localAssetPaths(root, scene), /Invalid local asset scene/);
  }
  assert.throws(() => localCookedAssets(root, ["unknown"]), /Unknown cooked scene/);
});

test("local asset mounts serve fresh ranges and HEAD without exposing sibling paths", async () => {
  const directory = await mkdtemp(join(tmpdir(), "eengine-local-assets-"));
  const root = join(directory, "cooked");
  await mkdir(root);
  await writeFile(join(root, "data.bin"), "0123456789");
  await writeFile(join(root, "empty.bin"), "");
  await writeFile(join(directory, "private.json"), "secret");
  let middleware;
  localAssetMounts("test-assets", [{ route: "/cooked/", root }]).configureServer({
    middlewares: {
      use(value) {
        middleware = value;
      }
    }
  });
  const server = createServer((req, res) =>
    middleware(req, res, (error) => {
      res.writeHead(error ? 500 : 404).end();
    })
  );
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const get = (path, method = "GET", headers = {}) =>
    new Promise((accept, reject) => {
      const req = request(
        { host: "127.0.0.1", port: server.address().port, path, method, headers },
        (res) => {
          const chunks = [];
          res.on("data", (chunk) => chunks.push(chunk));
          res.on("end", () =>
            accept({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString() })
          );
          res.on("error", reject);
        }
      );
      req.on("error", reject);
      req.end();
    });
  try {
    const range = await get("/cooked/data.bin", "GET", { Range: "bytes=2-5" });
    assert.equal(range.status, 206);
    assert.equal(range.body, "2345");
    assert.equal(range.headers["content-range"], "bytes 2-5/10");
    const head = await get("/cooked/data.bin", "HEAD");
    assert.equal(head.status, 200);
    assert.equal(head.headers["content-length"], "10");
    assert.equal(head.body, "");
    for (const range of ["bytes=10-", "bytes=5-2", "bytes=-4", "bytes=0-1,3-4"]) {
      assert.equal((await get("/cooked/data.bin", "GET", { Range: range })).status, 416);
    }
    await writeFile(join(root, "data.bin"), "changed");
    assert.equal((await get("/cooked/data.bin")).body, "changed");
    assert.equal((await get("/cooked/empty.bin")).status, 200);
    for (const path of [
      "%2e%2e/private.json",
      "..%5cprivate.json",
      "%2fprivate.json",
      "%zz",
      ".cook/progress.json"
    ]) {
      assert.equal((await get("/cooked/" + path)).status, 403);
    }
    assert.equal((await get("/cooked/missing.json")).status, 404);
    assert.equal((await get("/private.json")).status, 404);
  } finally {
    await new Promise((done) => server.close(done));
    await rm(directory, { recursive: true, force: true });
  }
});

test("static builds reject missing releases with the exact regeneration command", async () => {
  const directory = await mkdtemp(join(tmpdir(), "eengine-missing-release-"));
  try {
    const plugin = localCookedAssets(join(directory, "examples"), ["dungeon"]);
    await assert.rejects(
      plugin.generateBundle.call({
        emitFile() {
          assert.fail("No partial build");
        }
      }),
      /npm run cook:dungeon-base/
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("static builds emit the complete authenticated model release, not its cook workspace", async () => {
  const directory = await mkdtemp(join(tmpdir(), "eengine-local-bundle-"));
  try {
    const paths = localAssetPaths(directory, "dungeon");
    const store = new AssetCompilerStore(join(directory, "cas"));
    await mkdir(paths.cook, { recursive: true });
    const put = async (name, value) => {
      const path = join(paths.cook, name);
      await writeFile(path, JSON.stringify(value));
      return store.put(path);
    };
    const material = await put("material.json", { schema: "eengine-material-product-v1", bindings: [] });
    const scene = await put("scene.json", {
      schema: "eengine-scene-product-v1",
      material: material.id,
      images: [],
      models: [],
      cellPages: []
    });
    await planAssetRelease({
      output: paths.root,
      store,
      scene: scene.id,
      blobs: [
        { ...material, kind: "material", priority: 0 },
        { ...scene, kind: "scene", priority: 0 }
      ]
    });
    const closure = await verifyAssetRelease(paths.root);
    const plugin = localCookedAssets(join(directory, "examples"), ["dungeon"]);
    const emitted = [];
    await plugin.generateBundle.call({
      emitFile(asset) {
        emitted.push(asset);
      }
    });
    const prefix = localAssetScenes.dungeon.route;
    assert.deepEqual(
      emitted.map((asset) => asset.fileName).sort(),
      [prefix + "release.json", ...[...closure.files.keys()].map((uri) => prefix + uri)].sort()
    );
    assert(emitted.every((asset) => !asset.fileName.includes(".cook/")));
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("source material publication closes authenticated raw graph, exact height directories and item blobs", async () => {
  const root = await mkdtemp(join(tmpdir(), "eengine-source-material-publication-"));
  const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");
  try {
    const { cookImageTexture } = await import("../../engine/.test-dist/assets/codec/ImageTextureCook.js");
    const { encodeCanonicalPng } = await import("../../engine/.test-dist/assets/codec/ImageTextureImport.js");
    const { writeImageTextureDirectory } = await import("../../engine/.test-dist/assets/ImageTextureProduct.js");
    const rgb = new Uint8Array([10,20,30,255,15,25,35,255,40,50,60,255,70,80,90,255]), original = await encodeCanonicalPng({width:2,height:2,rgba:rgb});
    const sha256 = digest(original), dir = join(root, "source-material-assets", "height-"+sha256);
    await mkdir(dir, {recursive:true});
    const image = {encoding:"image/png", asset:"source-material-assets/"+sha256+".png",sha256,bytes:original.length,size:[2,2]};
    await writeFile(join(root,image.asset),original);
    const payload = JSON.stringify({schema:"eengine-source-material-contract-v1",material:"source-glass",kind:"pure-glass",sourceNodes:[{image}],height:{image}});
    const channels=[];
    for (let k=0;k<3;k++) {
      const sample={width:2,height:2,rgba:new Uint8Array([0,0,0,rgb[k],0,0,0,rgb[4+k],0,0,0,rgb[8+k],0,0,0,rgb[12+k]])};
      const mip={width:1,height:1,rgba:new Uint8Array([0,0,0,Math.round((rgb[k]+rgb[4+k]+rgb[8+k]+rgb[12+k])/4)])};
      const cooked=await cookImageTexture({semantic:"data-rgba",channelMask:8,inputs:[sample,mip],exactCoverage:[sample,mip],quality:"high",mode:"resident",mips:"provided",toolHash:"a".repeat(64),addressU:"repeat",addressV:"repeat"},
        {imageCodec:"png",encodeAvif:encodeCanonicalPng,put:async(id,bytes)=>{await writeFile(join(dir,id+".blob"),bytes);return id;}});
      const bytes=writeImageTextureDirectory({...cooked.directory,items:cooked.directory.items.map(x=>x.kind==="image"?{...x,codec:"png"}:x)});
      const name=["r","g","b"][k]+".eimg";
      await writeFile(join(dir,name),bytes);
      channels.push({channel:k,directory:"source-material-assets/height-"+sha256+"/"+name,sha256:digest(bytes),bytes:bytes.length});
    }
    const meta={sourceMaterialContracts:[{material:"source-glass",payload,digest:digest(payload)}],authoredHeightProducts:[{schema:"eengine-authored-height-product-v1",sourceSha256:sha256,width:2,height:2,channels}]};
    const files=await sourceMaterialAssetClosure(root,meta);
    assert(files.has(image.asset));
    assert(channels.every(c=>files.has(c.directory)));
    assert(files.size>4);
    const blob=[...files.keys()].find(key=>key.endsWith(".blob"));
    await writeFile(join(root,blob),"corrupt");
    await assert.rejects(sourceMaterialAssetClosure(root,meta),/Stale source material asset/);
    await assert.rejects(sourceMaterialAssetClosure(root,{...meta,authoredHeightProducts:[]}),/Missing\/extraneous source height product/);
  } finally {
    await rm(root,{recursive:true,force:true});
  }
});
