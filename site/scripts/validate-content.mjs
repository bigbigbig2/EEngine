import { readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { collectExamples, siteRoot } from "./collect-examples.mjs";
import { validateRegistry } from "../lib/examples/validate.mjs";

const json = async (name) => JSON.parse(await readFile(join(siteRoot, name), "utf8"));
const examples = await collectExamples();
const presentation = await json("lib/examples/presentation.json");
const media = await json("lib/examples/media.json");
const copies = {};
for (const locale of ["en", "zh-CN"]) copies[locale] = await json(`content/${locale}/examples.json`);
validateRegistry(examples, presentation, copies, media);
for (const [id, entry] of Object.entries(media)) {
  const bytes = (await stat(join(siteRoot, "public", entry.poster))).size;
  if (bytes > 350_000) throw new Error(`Poster exceeds 350KB budget: ${id}`);
}
const english = await json("content/en/site.json");
const chinese = await json("content/zh-CN/site.json");
function checkKeys(a, b, prefix = "") {
  if (Object.keys(a).sort().join() !== Object.keys(b).sort().join())
    throw new Error(`Locale keys differ at ${prefix}`);
  for (const key of Object.keys(a)) {
    if (typeof a[key] !== typeof b[key]) throw new Error(`Locale shape differs at ${prefix}.${key}`);
    if (typeof a[key] === "object") checkKeys(a[key], b[key], `${prefix}.${key}`);
    else if (!b[key]?.trim()) throw new Error(`Empty locale copy: ${prefix}.${key}`);
  }
}
checkKeys(english, chinese);
console.log(
  `Content valid: ${examples.length} technical examples, two locales, ${Object.keys(media).length} provenance-backed posters.`
);
