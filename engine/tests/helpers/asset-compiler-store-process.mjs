import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { AssetCompilerStore } from "../../tools/asset-compiler-store.mjs";

const [root, mode] = process.argv.slice(2);
const descriptor = { stage: mode === "crash" ? "crash-v1" : "process-v1", tools: {}, inputs: [], recipe: {} };
await new AssetCompilerStore(root).action(descriptor, async work => {
  await writeFile(join(root, `build-${process.pid}`), "entered");
  await writeFile(join(work, "output"), "immutable");
  if (mode === "crash") process.exit(7);
  await new Promise(resolve => setTimeout(resolve, 75));
  return { files: ["output"] };
});
