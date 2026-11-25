import { readFile, mkdir, copyFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { openOegPackV7 as openOegPackV6 } from "../../.test-dist/assets/OegPackV7.js";
import { MemoryRangeReadablePackV6 } from "../../.test-dist/assets/OegPackRange.js";
const source = resolve(".local/p2-research/venice-current");
const output = resolve(".local/validation/geometry-transport");
await mkdir(output, { recursive: true });
const scene = JSON.parse(await readFile(join(source, "scene.oescene")));
for (const entry of scene.packs) {
  const bytes = await readFile(join(source, entry.uri));
  const pack = await openOegPackV6(new MemoryRangeReadablePackV6(bytes));
  const id = pack.pages.findIndex((page) => page.geometry.codec === 2 || page.query.codec === 2);
  if (id < 0) continue;
  await copyFile(join(source, entry.uri), join(output, "geometry.oegpack"));
  const baselineRoot = resolve(".local/p2-research/venice");
  const baselineScene = JSON.parse(await readFile(join(baselineRoot, "scene.oescene")));
  let baselineFound = false;
  for (const baseline of baselineScene.packs) {
    const path = join(baselineRoot, baseline.uri),
      prefix = await readFile(path);
    if (prefix.subarray(224, 256).toString("hex") === pack.header.productId) {
      await copyFile(path, join(output, "baseline.oegpack"));
      baselineFound = true;
      break;
    }
  }
  if (!baselineFound) throw new Error("Frozen lossless baseline product missing");
  await writeFile(
    join(output, "fixture.json"),
    JSON.stringify({
      pageId: id,
      productId: pack.header.productId,
      geometryCodec: pack.pages[id].geometry.codec,
      queryCodec: pack.pages[id].query.codec
    })
  );
  console.log(JSON.stringify({ pageId: id, productId: pack.header.productId }));
  break;
}
