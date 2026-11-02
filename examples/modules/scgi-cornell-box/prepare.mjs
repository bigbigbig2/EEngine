import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { spawn } from "node:child_process";
import { resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { publishScenePackage } from "../../../engine/tools/extreme-web-asset/scene-package.mjs";
import { verifyAssetRelease } from "../../../engine/tools/asset-package-planner.mjs";
import { readBlob } from "../../../engine/tools/asset-release-accounting.mjs";
import { readInstanceProduct } from "../../../engine/.test-dist/assets/InstanceProduct.js";

import { localAssetPaths } from "../../lib/local-asset-paths.mjs";

export const THREE_REVISION = "7e89746a687bb88271253698fa108b1dd59825d0";
const THREE_VERSION = "0.187.0";
const INTEGRITY = "Qiu7R+Cmh8CstZsY1uJOSWnVlfo7ZtNLV7mF8Jltk3LB3AtDu9cRZlcnRKkAk8Y4z6KKw35z7Y7Urd7jWY8etA==";
const root = fileURLToPath(new URL("../../../", import.meta.url));
const directory = fileURLToPath(new URL("./", import.meta.url));
const source = resolve(directory, "assets/source");
const paths = localAssetPaths(root, "scgi-cornell-box");
const scratch = paths.cook;
const vendor = resolve(root, `.local/three-cornell/${THREE_VERSION}`);
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

function run(command, args) {
  return new Promise((accept, reject) => {
    const child = spawn(command, args, { cwd: root, windowsHide: true, stdio: "inherit" });
    child.once("error", reject);
    child.once("exit", (code) => (code === 0 ? accept() : reject(new Error(`${command}: exit ${code}`))));
  });
}

async function download(url) {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`${url}: HTTP ${response.status}`);
  return Buffer.from(await response.arrayBuffer());
}

// Execute the pinned upstream scene construction, not a hand-authored lookalike.
export function buildReferenceScene(THREE, html) {
  const start = html.indexOf("// Cornell Box inspired scene");
  const end = html.indexOf("window.addEventListener( 'resize'", start);
  assert(start >= 0 && end > start, "Pinned Cornell scene section missing");
  const scene = new THREE.Scene();
  new Function("THREE", "scene", html.slice(start, end))(THREE, scene);
  const names = [
    "Left red wall",
    "Right green wall",
    "Floor",
    "Back wall",
    "Ceiling",
    "Tall box",
    "Short box",
    "Unlit ceiling fixture",
    "Point light",
    "Ambient light"
  ];
  assert.equal(scene.children.length, names.length);
  scene.children.forEach((object, index) => {
    object.name = names[index];
  });
  scene.updateMatrixWorld(true);
  return scene;
}

async function main() {
  await mkdir(source, { recursive: true });
  await mkdir(vendor, { recursive: true });
  await mkdir(scratch, { recursive: true });
  const sourceFiles = [
    "examples/webgpu_postprocessing_ssgi.html",
    "examples/jsm/tsl/display/SSGINode.js",
    "examples/jsm/tsl/display/TRAANode.js",
    "LICENSE"
  ];
  const provenance = [];
  for (const path of sourceFiles) {
    const url = `https://raw.githubusercontent.com/mrdoob/three.js/${THREE_REVISION}/${path}`;
    const filename = path.split("/").at(-1);
    const dest = resolve(source, filename);
    let bytes;
    try {
      bytes = await readFile(dest);
    } catch {
      bytes = await download(url);
      await writeFile(dest, bytes);
    }
    provenance.push({ url, file: filename, bytes: bytes.length, sha256: sha256(bytes) });
  }
  const archivePath = resolve(vendor, "three.tgz");
  let archive;
  try {
    archive = await readFile(archivePath);
  } catch {
    archive = await download(`https://registry.npmjs.org/three/-/three-${THREE_VERSION}.tgz`);
    await writeFile(archivePath, archive);
  }
  assert.equal(createHash("sha512").update(archive).digest("base64"), INTEGRITY);
  await run("tar", ["-xf", archivePath, "-C", vendor]);
  const THREE = await import(pathToFileURL(resolve(vendor, "package/build/three.module.js")).href);
  const { GLTFExporter } = await import(
    pathToFileURL(resolve(vendor, "package/examples/jsm/exporters/GLTFExporter.js")).href
  );
  // GLTFExporter uses only Blob -> ArrayBuffer here (the scene has no images).
  globalThis.FileReader = class {
    readAsArrayBuffer(blob) {
      blob.arrayBuffer().then(
        (result) => {
          this.result = result;
          this.onloadend?.();
        },
        (error) => {
          this.error = error;
          this.onerror?.(error);
        }
      );
    }
  };
  const html = await readFile(resolve(source, "webgpu_postprocessing_ssgi.html"), "utf8");
  const scene = buildReferenceScene(THREE, html);
  const meshes = scene.children.filter((object) => object.isMesh);
  const point = scene.children.find((object) => object.isPointLight);
  const ambient = scene.children.find((object) => object.isAmbientLight);
  const box = new THREE.Box3().setFromObject(scene);
  const geometry = new THREE.Scene();
  // Lighting remains example-owned. Export unchanged mesh/material data only;
  // glTF does not represent AmbientLight or shadow-map/cast/receive settings.
  for (const mesh of meshes) {
    const clone = mesh.clone();
    // Existing cooker reads explicit node extras; glTF has no shadow flags.
    clone.userData = { ...clone.userData, castShadow: mesh.castShadow, receiveShadow: mesh.receiveShadow };
    geometry.add(clone);
  }
  const bytes = Buffer.from(await new GLTFExporter().parseAsync(geometry, { binary: true }));
  const glbPath = resolve(source, "three-ssgi-cornell.glb");
  await writeFile(glbPath, bytes);
  await run(process.execPath, [
    resolve(root, "engine/tools/cook-offline-scene.mjs"),
    glbPath,
    scratch,
    "1",
    "--vt",
    "--fixed",
    "--resume"
  ]);
  const publication = await publishScenePackage(scratch, paths.root);
  const manifest = JSON.parse(await readFile(resolve(scratch, "cook-receipt.json"), "utf8"));
  assert.equal(manifest.source.sha256, sha256(bytes));
  const { readOfflineCatalog } = await import("../../../engine/tools/offline-asset-catalog.mjs");
  const catalog = await readOfflineCatalog(glbPath);
  assert.equal(catalog.placements.length, meshes.length);
  meshes.forEach((mesh, index) =>
    assert.equal(
      catalog.placements[index].flags & 6,
      Number(mesh.castShadow) * 2 + Number(mesh.receiveShadow) * 4
    )
  );
  const closure = await verifyAssetRelease(paths.root);
  const product = JSON.parse(await readBlob(paths.root, closure.rows, closure.root.scene));
  const cookedFlags = new Map();
  for (const page of product.cellPages) {
    for (const cell of JSON.parse(await readBlob(paths.root, closure.rows, page))) {
      const record = JSON.parse(await readBlob(paths.root, closure.rows, cell.blob));
      for (const block of record.blocks) {
        const instances = readInstanceProduct(await readBlob(paths.root, closure.rows, block.blob));
        instances.ids.forEach((id, index) => cookedFlags.set(id, instances.flags[index]));
      }
    }
  }
  const info = {
    upstream: { revision: THREE_REVISION, version: THREE_VERSION, license: "MIT", files: provenance },
    source: "assets/source/three-ssgi-cornell.glb",
    sourceSha256: sha256(bytes),
    metersPerWorldUnit: 1,
    camera: { position: [0, 10, 30], target: [0, 7, 0], fovDegrees: 40, near: 0.1, far: 100 },
    orbit: { minDistance: 1, maxDistance: 100, enablePan: true },
    background: { srgb: "#aaaaaa", linear: new THREE.Color(0xaaaaaa).toArray() },
    point: {
      position: point.position.toArray(),
      color: point.color.toArray(),
      intensityCandela: point.intensity,
      distance: point.distance,
      decay: point.decay,
      castShadow: point.castShadow,
      shadowMapSize: point.shadow.mapSize.toArray()
    },
    ambient: { linearColor: ambient.color.toArray(), intensity: ambient.intensity },
    meshes: meshes.map((mesh) => ({
      name: mesh.name,
      type: mesh.geometry.type,
      parameters: mesh.geometry.parameters,
      position: mesh.position.toArray(),
      rotation: mesh.rotation.toArray().slice(0, 3),
      scale: mesh.scale.toArray(),
      castShadow: mesh.castShadow,
      receiveShadow: mesh.receiveShadow,
      material: {
        type: mesh.material.type,
        color: mesh.material.color.toArray(),
        roughness: mesh.material.roughness ?? null,
        metalness: mesh.material.metalness ?? null
      }
    })),
    bounds: { min: box.min.toArray(), max: box.max.toArray() },
    triangles: meshes.reduce((sum, mesh) => sum + mesh.geometry.index.count / 3, 0),
    uniqueSourceTriangles: manifest.source.triangles,
    cookedInstanceFlags: [...cookedFlags].sort(([a], [b]) => a - b).map(([, flags]) => flags),
    cook: { profile: "full source geometry; fixed offline product; no images", publication },
    differences: [
      "No external model exists upstream; GLB exports the exact pinned procedural mesh construction.",
      "SCGI world-space transport is not three.js screen-space SSGI; no algorithm port is claimed.",
      "Main-view point shadows are not implemented in EEngine; the requested 1024 cube shadow cannot be matched.",
      "No independent solid Scene.background or AmbientLight owner: default black background, ambient off. Optional constant-IBL approximation is labelled.",
      "The fixture stays KHR_materials_unlit white, with no added emissiveFactor or area light. Existing SCGI treats an Unlit hit as outgoing base-color radiance, unlike a non-emissive physical surface.",
      "FSR3 Native AA is optional, not TRAA. EEngine neutral present is not three.js NoToneMapping."
    ]
  };
  await mkdir(paths.root, { recursive: true });
  await writeFile(resolve(paths.root, "scene-info.json"), JSON.stringify(info, null, 2) + "\n");
  console.log(
    JSON.stringify({ sourceSha256: info.sourceSha256, triangles: info.triangles, publication }, null, 2)
  );
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
