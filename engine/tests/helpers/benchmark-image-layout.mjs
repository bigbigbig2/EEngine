import { writeFile, mkdir } from "node:fs/promises";
import { resolve, join } from "node:path";
import { nativeCook, encodePng } from "../../tools/extreme-web-asset/cook.mjs";
import { prepareOfflineImage } from "../../tools/offline-image-canonical.mjs";
import { ImageTexturePages } from "../../.test-dist/assets/ImageTexturePages.js";
import { deliveryCost } from "../../tools/extreme-web-asset/delivery.mjs";
import { readOfflineCatalog } from "../../tools/offline-asset-catalog.mjs";

const output = resolve(".local/extreme-web-asset/p2-image-layout");
await mkdir(output, { recursive: true });
const width = 513,
  height = 257,
  rgba = new Uint8Array(width * height * 4);
for (let y = 0; y < height; y++)
  for (let x = 0; x < width; x++)
    rgba.set(
      [32 + ((x * 3 + y) % 192), 32 + ((y * 3 + x) % 192), 128, x % 16 < 5 ? 0 : x % 16 < 8 ? 73 : 255],
      (y * width + x) * 4
    );
const prepared = await prepareOfflineImage(
  { mimeType: "image/png", virtual: true, options: { semantic: "color-rgba", exactAlpha: true } },
  encodePng({ width, height, rgba })
);
const results = [];
for (const cellSize of [128, 256, 512]) {
  const product = await nativeCook(
    {
      semantic: prepared.semantic,
      mode: "virtual",
      mips: "provided",
      quality: "high",
      inputs: prepared.inputs,
      exactCoverage: prepared.inputs,
      canonicalToolHash: prepared.canonicalToolHash,
      cellSize
    },
    join(output, String(cellSize))
  );
  const pages = new ImageTexturePages(product.directory),
    traces = [];
  for (const demand of ["sparse", "dense", "moving"]) {
    const entries = [];
    for (let plane = 0; plane < product.directory.planes.length; plane++) {
      if (product.directory.planes[plane].mode !== "virtual") continue;
      for (let mip = 0; mip < product.directory.mipCount; mip++) {
        const columns = Math.ceil(Math.max(1, width >> mip) / 128),
          rows = Math.ceil(Math.max(1, height >> mip) / 128);
        for (let y = 0; y < rows; y++)
          for (let x = 0; x < columns; x++)
            if (demand === "dense" || (demand === "sparse" ? x === 0 && y === 0 : (x + y) % 3 !== 0))
              entries.push({ plane, mip, x, y, priority: mip > 2 ? 0 : 1 });
      }
    }
    const cost = deliveryCost(product.directory, { pages: entries });
    traces.push({ demand, ...cost, rows: undefined });
  }
  results.push({
    cellSize,
    bytes: product.bytes.length,
    items: product.directory.items.length,
    tail: pages.tail(0).levels.map((level) => ({ width: level.width, height: level.height })),
    traces
  });
}
const catalog = await readOfflineCatalog(
  "examples/integrated/dungeon-warkarma-texture-compression/assets/dungeon_warkarma.glb"
);
const cells = [];
for (const size of [32, 64, 128, 256]) {
  const counts = new Map();
  for await (const placement of catalog.placements) {
    const key = placement.transform
      .slice(12, 15)
      .map((value) => Math.floor(value / size))
      .join(",");
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  cells.push({
    size,
    cells: counts.size,
    placements: catalog.placements.length,
    maxPlacementsPerCell: Math.max(...counts.values()),
    scope: "complete source placement partition; no invented camera visibility"
  });
}
await catalog.close();
// Physical atlas bounds: 128 plus both gutters already fills a 144 slot;
// 64 leaves room for the entire smaller mip chain. 32 adds a separate 64 page.
const tail = [32, 64, 128].map((first) => ({
  first,
  largestPadded: first + 16,
  addedDedicatedPagesVersus64: first === 32 ? 1 : 0,
  fitsEntireTailIn144Slot: first < 128
}));
await writeFile(
  join(output, "results.json"),
  JSON.stringify(
    {
      results,
      cells,
      tail,
      scope: "complete NPOT mip/owner domains; synthetic demand, not captured camera telemetry"
    },
    null,
    2
  )
);
console.log(
  JSON.stringify({
    owners: results.map((r) => ({
      cell: r.cellSize,
      items: r.items,
      traces: r.traces.map((t) => ({ demand: t.demand, fetched: t.fetchedBytes, peak: t.peakDecodedBytes }))
    })),
    cells,
    tail
  })
);
