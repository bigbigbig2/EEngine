import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { copyFile, mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { publishScenePackage } from "../../../engine/tools/extreme-web-asset/scene-package.mjs";
import { auditSceneIdentity } from "../../../tools/diagnostics/lib/scene-identity.mjs";
import { localAssetPaths } from "../../lib/local-asset-paths.mjs";
import { ensureSourceDownloaded, SOURCES } from "./download.mjs";

const REPO_ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const TOOLS_DIR = fileURLToPath(new URL(".", import.meta.url));

const MAIN_BLEND_HINTS = {
  classroom: "classroom.blend",
  barcelona: "pavillon_barcelone_v1.2.blend",
  "lone-monk": "lone-monk_cycles_and_exposure-node_demo.blend"
};

async function findBlenderExe() {
  const manifestPath = resolve(REPO_ROOT, ".local/tools/toolchain-manifest.json");
  if (existsSync(manifestPath)) {
    const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
    if (manifest.blender?.exe && existsSync(manifest.blender.exe)) {
      return manifest.blender.exe;
    }
  }
  const fallback = "D:\\blender\\blender.exe";
  if (existsSync(fallback)) return fallback;
  throw new Error("Blender executable not found (checked .local/tools/toolchain-manifest.json and D:\\blender\\blender.exe)");
}

function runProcess(command, args, cwd = REPO_ROOT, extraEnv = {}) {
  return new Promise((accept, reject) => {
    const child = spawn(command, args, {
      cwd,
      windowsHide: true,
      stdio: "inherit",
      env: { ...process.env, ...extraEnv }
    });
    child.once("error", reject);
    child.once("close", (code) =>
      code === 0 ? accept() : reject(new Error(`${command} ${args.join(" ")}: exit ${code}`))
    );
  });
}

function resolveNativeToolEnv() {
  if (process.env.EENGINE_NATIVE_TOOL_DIR) return {};
  if (process.platform === "win32" && process.env.LOCALAPPDATA) {
    const staged = resolve(process.env.LOCALAPPDATA, "EEngine", "native-tools");
    if (existsSync(resolve(staged, "eengine-asset-cooker.exe"))) {
      return { EENGINE_NATIVE_TOOL_DIR: staged };
    }
  }
  return {};
}

async function prepareOne(spec, blenderExe, skipBuild) {
  const localKey = `blender-${spec.id}`;
  const paths = localAssetPaths(REPO_ROOT, localKey);
  const { dir, blendFiles } = await ensureSourceDownloaded(spec);
  const hint = MAIN_BLEND_HINTS[spec.id];
  const blendPath =
    blendFiles.find((p) => p.toLowerCase().endsWith(hint?.toLowerCase() ?? "")) ?? blendFiles.at(-1);
  if (!blendPath) {
    throw new Error(`Could not resolve main .blend for ${spec.id}`);
  }

  const glbPath = resolve(dir, `${spec.id}.source.glb`);
  const metaPath = resolve(dir, "scene-meta.json");

  console.log(`\n========== [1/3] Exporting ${spec.id} (.blend -> .glb + scene-meta.json) ==========`);
  await runProcess(blenderExe, [
    "-b",
    blendPath,
    "--python-exit-code",
    "1",
    "--python",
    resolve(TOOLS_DIR, "export-blend.py"),
    "--",
    "--scene-id",
    spec.id,
    "--source-root",
    dir,
    "--out-glb",
    glbPath,
    "--out-meta",
    metaPath
  ]);

  const nativeEnv = resolveNativeToolEnv();
  if (!skipBuild) {
    console.log(`\n========== [2/3] Ensuring test-build & staged native tools ==========`);
    await runProcess(process.execPath, [resolve(REPO_ROOT, "tools/test-build.mjs")]);
    if (
      process.platform === "win32" &&
      !nativeEnv.EENGINE_NATIVE_TOOL_DIR &&
      existsSync(resolve(REPO_ROOT, "engine/tools/stage-native-tools.mjs"))
    ) {
      await runProcess(process.execPath, [resolve(REPO_ROOT, "engine/tools/stage-native-tools.mjs")]);
      Object.assign(nativeEnv, resolveNativeToolEnv());
    }
  }

  console.log(`\n========== [3/3] Cooking offline AssetRelease for ${spec.id} ==========`);
  await mkdir(paths.cook, { recursive: true });
  const workers = process.env.EENGINE_COOK_WORKERS ?? "1";
  await runProcess(
    process.execPath,
    [
      resolve(REPO_ROOT, "engine/tools/cook-offline-scene.mjs"),
      glbPath,
      paths.cook,
      workers,
      "--vt",
      "--fixed"
    ],
    REPO_ROOT,
    {
      VIPS_CONCURRENCY: "2",
      ...nativeEnv
    }
  );

  const meta = JSON.parse(await readFile(metaPath, "utf8"));
  const receipt = JSON.parse(await readFile(resolve(paths.cook, "cook-receipt.json"), "utf8"));
  const compilerReceipt = (meta.directionalPortalProfiles?.length || meta.sourceMaterialContracts?.length)
    ? JSON.parse(await readFile(resolve(paths.cook,"compiler-release.json"),"utf8")) : undefined;
  const authoredPortalBinding = compilerReceipt?.authoredPortalBinding;
  if (meta.directionalPortalProfiles?.length && (!authoredPortalBinding ||
      authoredPortalBinding.releaseId !== compilerReceipt.root.releaseId ||
      authoredPortalBinding.sourceSha256 !== receipt.source.sha256 ||
      authoredPortalBinding.materialId !== compilerReceipt.sceneProduct.material))
    throw new Error("Authored portal source/product mapping missing or stale");
  const sourceMaterialBinding = compilerReceipt?.sourceMaterialBinding;
  if (meta.sourceMaterialContracts?.length) {
    if (!sourceMaterialBinding || sourceMaterialBinding.releaseId!==compilerReceipt.root.releaseId ||
        sourceMaterialBinding.sourceSha256!==receipt.source.sha256 ||
        sourceMaterialBinding.materialId!==compilerReceipt.sceneProduct.material)
      throw new Error("Source material contract product mapping missing or stale");
    const contracts=new Map(meta.sourceMaterialContracts.map(p=>[p.material,p]));
    if (meta.sourceMaterialContracts.some(p=>typeof p.payload!=="string" ||
        createHash("sha256").update(p.payload).digest("hex")!==p.digest ||
        JSON.parse(p.payload).material!==p.material) ||
        sourceMaterialBinding.entries.some(e=>contracts.get(e.exportMaterial)?.digest!==e.digest) ||
        sourceMaterialBinding.entries.length!==contracts.size)
      throw new Error("Source material contract GLB/product slots differ");
  }
  const published = await publishScenePackage(paths.cook, paths.root, { prune: true });
  // Source payloads are content-addressed and lossless; they remain separate
  // from normal product images, and only a qualified actual consumer fetches.
  for (const envelope of meta.sourceMaterialContracts ?? []) {
    const contract=JSON.parse(envelope.payload);
    for (const node of contract.sourceNodes ?? []) {
      const image=node.image;
      if (!image?.asset) continue;
      if (!/^source-material-assets\/[a-f0-9]{64}\.(png|jpg)$/.test(image.asset) ||
          !image.asset.includes(image.sha256)) throw new Error("Invalid source material image identity");
      const source=resolve(metaPath,"..",image.asset), bytes=await readFile(source);
      if (bytes.length!==image.bytes || createHash("sha256").update(bytes).digest("hex")!==image.sha256)
        throw new Error("Stale source material image");
      await mkdir(resolve(paths.root,"source-material-assets"),{recursive:true});
      await writeFile(resolve(paths.root,image.asset),bytes);
    }
  }
  const heightProducts=[];
  const heightImages=new Map();
  for(const envelope of meta.sourceMaterialContracts??[]){
    const contract=JSON.parse(envelope.payload);
    if(contract.kind==="pure-glass"&&contract.height)heightImages.set(contract.height.image.sha256,contract.height.image);
  }
  if(heightImages.size){
    const {cookAuthoredHeightProduct}=await import("./authored-height-product.mjs");
    const resampler=nativeEnv.EENGINE_NATIVE_TOOL_DIR?resolve(nativeEnv.EENGINE_NATIVE_TOOL_DIR,"image-resample.exe"):undefined;
    for(const image of heightImages.values())heightProducts.push(await cookAuthoredHeightProduct(paths.root,image,resampler));
  }
  const combinedInfo = {
    ...meta,
    ...(heightProducts.length?{authoredHeightProducts:heightProducts}:{}),
    ...(authoredPortalBinding ? {authoredPortalBinding} : {}),
    ...(sourceMaterialBinding ? {sourceMaterialBinding} : {}),
    cook: {
      source: receipt.source,
      evidence: receipt.evidence,
      published
    }
  };
  await writeFile(resolve(paths.root, "scene-info.json"), JSON.stringify(combinedInfo, null, 2) + "\n");
  await copyFile(metaPath, resolve(paths.root, "scene-meta.json"));
  if (meta.world?.kind === "environment-map" && meta.world.file) {
    const srcEnv = resolve(dir, meta.world.file);
    if (!existsSync(srcEnv)) {
      throw new Error(`Exported environment map missing: ${srcEnv}`);
    }
    if(meta.world.fileSha256 && createHash("sha256").update(await readFile(srcEnv)).digest("hex")!==meta.world.fileSha256)
      throw new Error("Authored World source identity mismatch");
    await copyFile(srcEnv, resolve(paths.root, meta.world.file));
  }
  const release = JSON.parse(await readFile(resolve(paths.root, "release.json"), "utf8"));
  const audit = auditSceneIdentity(combinedInfo, release);
  const sha256File = async (filePath) => createHash("sha256").update(await readFile(filePath)).digest("hex");
  const snapshotDir = resolve(REPO_ROOT, ".local/validation/references", spec.id, "original");
  await mkdir(snapshotDir, { recursive: true });
  const snapshot = {
    protocol: "eengine-source-snapshot-v1",
    sceneId: spec.id,
    blendFile: meta.blendFile,
    sourceHash: await sha256File(blendPath),
    exporterHash: await sha256File(resolve(TOOLS_DIR, "export-blend.py")),
    recordedAt: new Date().toISOString(),
    identity: audit.identity
  };
  await writeFile(resolve(snapshotDir, "source-snapshot.json"), JSON.stringify(snapshot, null, 2) + "\n");
  console.log(
    `[prepare] Published ${spec.id} -> ${paths.root} (tris=${receipt.source?.triangles}, mats=${receipt.source?.materials}, imgs=${receipt.source?.images}, snapshot=${snapshotDir})`
  );
}

const rawArgs = process.argv.slice(2);
const skipBuildFlag = rawArgs.includes("--skip-build");
const ids = rawArgs.filter((a) => !a.startsWith("--"));
const targets =
  ids.length === 0 || ids.includes("all")
    ? SOURCES
    : SOURCES.filter((s) => ids.includes(s.id));

if (!targets.length) {
  throw new Error(`Unknown Blender scene id(s): ${ids.join(", ")}. Available: ${SOURCES.map((s) => s.id).join(", ")}`);
}

const blenderExe = await findBlenderExe();
for (let i = 0; i < targets.length; i++) {
  await prepareOne(targets[i], blenderExe, skipBuildFlag || i > 0);
}
