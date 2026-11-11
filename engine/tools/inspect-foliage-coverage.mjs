import { readFile, writeFile, readdir } from "node:fs/promises";
import { resolve, join } from "node:path";
import { createHash } from "node:crypto";
import { AssetCompilerStore, DEFAULT_ASSET_COMPILER_STORE } from "./asset-compiler-store.mjs";

const directory = resolve(process.argv[2]);
const output = resolve(process.argv[3]);
const receipts = [];
for (const entry of await readdir(join(directory, "textures"), { withFileTypes: true })) {
  if (!entry.isDirectory()) continue;
  const receipt = await readFile(join(directory, "textures", entry.name, "directory.json.receipt.json"), "utf8")
    .then(JSON.parse, error => {
      if (error.code !== "ENOENT") throw error;
      return null;
    });
  if (receipt?.coverage) receipts.push(receipt);
}
if (receipts.length !== 1) throw new Error("Expected one completed derived foliage alpha product");
const receipt = receipts[0];
const store = new AssetCompilerStore(DEFAULT_ASSET_COMPILER_STORE);
const action = await store.actionMetadata(receipt.coverage.action);
const mips = [];
for (const mip of action.value.mips) {
  const blob = action.outputs.find(output => output.name === mip.name);
  const bytes = await store.readBlob(blob.id, blob.bytes, { maxBytes: 1024 ** 3 });
  if (bytes.length !== mip.width * mip.height * 4) throw new Error("Canonical coverage domain mismatch");
  const pixels = Buffer.alloc(mip.width * mip.height);
  for (let index = 0; index < pixels.length; index++) pixels[index] = bytes[index * 4 + 3];
  mips.push({ width: mip.width, height: mip.height,
    sha256: createHash("sha256").update(pixels).digest("hex") });
}
const expected = { identity: receipt.identity, profile: receipt.coverage.profile,
  reports: receipt.coverage.mips, mips };
await writeFile(output, JSON.stringify(expected, null, 2) + "\n");
console.log(JSON.stringify({ output, identity: receipt.identity, mips: mips.length, reports: expected.reports }));
