import { spawnSync } from "node:child_process";
import { mkdir, open, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { compilerProbe } from "./native-compiler.mjs";
import { AssetCompilerStore, DEFAULT_ASSET_COMPILER_STORE, contentHash } from "./asset-compiler-store.mjs";

const root = fileURLToPath(new URL("../../", import.meta.url));
const source = join(root, "engine/tools/texture-codec/AlphaCoverage.cpp");
const executable = join(root, ".local/alpha-coverage-build/alpha-coverage.exe");
const store = new AssetCompilerStore(DEFAULT_ASSET_COMPILER_STORE);
let prepared;

export async function prepareAlphaCoverage() {
  return prepared ??= (async () => {
    const sourceHash = contentHash(await readFile(source));
    const prior = await readFile(executable + ".json", "utf8").then(JSON.parse, error => {
      if (error.code !== "ENOENT") throw error;
      return null;
    });
    if (prior?.sourceHash === sourceHash && contentHash(await readFile(executable)) === prior.binaryHash) {
      return prior;
    }
    await mkdir(resolve(executable, ".."), { recursive: true });
    const probe = compilerProbe();
    if (!probe.usable) throw new Error(probe.reason);
    const msvcTarget =
      process.platform === "win32" &&
      /windows-msvc/u.test(spawnSync(probe.compiler, ["-dumpmachine"], { encoding: "utf8", windowsHide: true }).stdout ?? "");
    const result = spawnSync(probe.compiler, [
      "-std=c++17", "-O2", "-ffp-contract=off",
      ...(process.platform === "win32" && !msvcTarget ? ["-static"] : []),
      source, "-o", executable
    ], { encoding: "utf8", windowsHide: true });
    if (result.status !== 0) throw new Error(result.error?.message ?? result.stderr);
    const identity = { sourceHash, binaryHash: contentHash(await readFile(executable)),
      revision: "aeddd65f81d36d8cb7b169b469ef25156666077e", profile: "nvtt-bilinear-coverage-v1" };
    await writeFile(executable + ".json", JSON.stringify(identity, null, 2) + "\n");
    return identity;
  })();
}

export async function fitAlphaCoverage(inputs, profile) {
  const identity = await prepareAlphaCoverage();
  if (profile.method !== identity.profile || !(profile.cutoff > 0 && profile.cutoff <= 1) ||
      profile.alphaFactor !== 1) {
    throw new Error("Coverage fitting requires its declared standard alpha-one MASK profile");
  }
  const address = value => ["clamp-to-edge", "repeat", "mirror-repeat"].indexOf(value);
  const action = await store.action({ stage: "alpha-coverage-v1", tools: identity, recipe: profile,
    inputs: inputs.map(mip => contentHash(mip.rgba)), dependencies: [] }, async work => {
    let desired;
    const reports = [], files = [], mips = [];
    for (let level = 0; level < inputs.length; level++) {
      const mip = inputs[level];
      const input = join(work, "input.rgba"), name = `coverage-${level}.rgba`, output = join(work, name);
      await writeFile(input, mip.rgba);
      // Keep the asset store in charge of paths. Inherit file descriptors so
      // neither the child nor Node's captured stdio must reopen or buffer the pixels.
      const inputFile = await open(input, "r");
      let result;
      try {
        const outputFile = await open(output, "w");
        try {
          result = spawnSync(executable, [mip.width, mip.height, profile.cutoff,
            address(profile.addressU), address(profile.addressV), desired ?? -1].map(String),
          { encoding: "utf8", windowsHide: true, stdio: [inputFile.fd, outputFile.fd, "pipe"] });
        } finally {
          await outputFile.close();
        }
      } finally {
        await inputFile.close();
      }
      if (result.status !== 0) {
        const details = result.error?.message || result.stderr?.trim() || result.signal || `exit ${result.status}`;
        throw new Error(`Alpha coverage failed: ${details}`);
      }
      const report = JSON.parse(result.stderr);
      desired ??= report.before;
      reports.push({ level, width: mip.width, height: mip.height, desired, ...report });
      files.push(name);
      mips.push({ name, width: mip.width, height: mip.height });
    }
    return { files, value: { mips, reports } };
  });
  const coverage = [];
  for (const mip of action.value.mips) {
    const blob = action.outputs.find(output => output.name === mip.name);
    const bytes = await store.readBlob(blob.id, blob.bytes, { maxBytes: 1024 ** 3 });
    if (bytes.length !== mip.width * mip.height * 4) throw new Error("Coverage mip bytes differ from domain");
    coverage.push({ width: mip.width, height: mip.height,
      rgba: new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength) });
  }
  return { coverage, reports: action.value.reports, action: action.key };
}
