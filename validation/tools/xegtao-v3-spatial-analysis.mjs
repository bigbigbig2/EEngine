// Compare real screenshots in a canvas; no production image substitution.
import { readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { chromium } from "../node_modules/playwright-core/index.mjs";
const root = resolve(".local/validation/xegtao-v3");
const sources = await Promise.all(
  [
    "quality-book-close-baseline/fast-0.png",
    "quality-book-aligned/fast-0.png",
    "quality-book-aligned/reference-1.png"
  ].map(async (file) => "data:image/png;base64," + (await readFile(resolve(root, file))).toString("base64"))
);
const browser = await chromium.launch({
  executablePath: "C:/Program Files/Google/Chrome/Application/chrome.exe",
  headless: true
});
try {
  const page = await browser.newPage();
  const result = await page.evaluate(async (sources) => {
    const images = await Promise.all(
      sources.map(async (source) => {
        const image = new Image();
        image.src = source;
        await image.decode();
        const canvas = document.createElement("canvas");
        canvas.width = image.width;
        canvas.height = image.height;
        const ctx = canvas.getContext("2d");
        ctx.drawImage(image, 0, 0);
        return { width: image.width, data: ctx.getImageData(0, 0, image.width, image.height).data };
      })
    );
    const regions = [
      { name: "shelf-back-upper", x: 300, y: 320, w: 120, h: 150 },
      { name: "shelf-back-lower", x: 310, y: 565, w: 100, h: 70 },
      { name: "wall-pillar", x: 760, y: 400, w: 100, h: 300 },
      { name: "books-contact", x: 435, y: 385, w: 150, h: 180 }
    ];
    return regions.map((region) => {
      const stats = images.map((image) => {
        const at = (x, y) => image.data[(y * image.width + x) * 4];
        let mean = 0,
          lap2 = 0,
          n = 0;
        const values = [];
        for (let y = region.y; y < region.y + region.h; y++)
          for (let x = region.x; x < region.x + region.w; x++) {
            const v = at(x, y);
            mean += v;
            const lap = v - (at(x - 2, y) + at(x + 2, y) + at(x, y - 2) + at(x, y + 2)) / 4;
            lap2 += lap * lap;
            n++;
            values.push(v);
          }
        return { mean: mean / n, highFrequencyRms: Math.sqrt(lap2 / n), values };
      });
      const errors = stats.slice(0, 2).map((s) => {
        let sum = 0;
        for (let i = 0; i < s.values.length; i++) sum += (s.values[i] - stats[2].values[i]) ** 2;
        return Math.sqrt(sum / s.values.length);
      });
      return { region, stats: stats.map(({ values, ...s }) => s), referenceError: errors };
    });
  }, sources);
  await writeFile(resolve(root, "spatial-analysis.json"), JSON.stringify(result, null, 2));
  console.log(JSON.stringify(result));
} finally {
  await browser.close();
}
