// Compare real screenshots in a canvas; no production image substitution.
import { readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { chromium } from "../node_modules/playwright-core/index.mjs";
const root = resolve(".local/validation/xegtao-v31");
const scenarios = [
  {
    name: "dungeon-interior",
    file: "dungeon-interior",
    regions: [
      { name: "left-barrel-contact", x: 90, y: 780, w: 190, h: 160 },
      { name: "central-floor", x: 850, y: 830, w: 220, h: 160 },
      { name: "wall-base", x: 700, y: 650, w: 240, h: 120 }
    ]
  },
  {
    name: "room-book",
    file: "room-book",
    regions: [
      { name: "backboard", x: 290, y: 330, w: 130, h: 155 },
      { name: "lower-back", x: 300, y: 570, w: 120, h: 95 },
      { name: "pillar", x: 790, y: 300, w: 120, h: 400 },
      { name: "books-contact", x: 440, y: 380, w: 150, h: 190 }
    ]
  }
];
const sources = await Promise.all(
  scenarios.map(async (scenario) => ({
    ...scenario,
    images: await Promise.all(
      [
        `quality-old/${scenario.file}-fast-ao.png`,
        `quality-cost-final/${scenario.file}-fast-ao.png`,
        `quality-cost-final/${scenario.file}-reference-ao.png`
      ].map(
        async (file) => "data:image/png;base64," + (await readFile(resolve(root, file))).toString("base64")
      )
    )
  }))
);
const browser = await chromium.launch({
  executablePath: "C:/Program Files/Google/Chrome/Application/chrome.exe",
  headless: true
});
try {
  const page = await browser.newPage();
  const result = await page.evaluate(async (scenarios) => {
    return await Promise.all(
      scenarios.map(async (scenario) => {
        const sources = scenario.images;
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
        const regions = scenario.regions;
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
      })
    );
  }, sources);
  await writeFile(resolve(root, "spatial-analysis.json"), JSON.stringify(result, null, 2));
  console.log(JSON.stringify(result));
} finally {
  await browser.close();
}
